import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";

import {
	APIError,
	createAuthMiddleware,
	isAPIError,
	sendVerificationEmailFn,
} from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";

import {
	getSignInProtection,
	type SignInProtectionSettings,
} from "@/auth/sign-in-protection-settings.js";
import {
	getReservedSignupDomains,
	isReservedDomain,
	isReservedSignupEmail,
} from "@/auth/signup-domain-guard.js";
import { sendTransactionalEmail } from "@/utils/email.js";
import { getCountryFromHeaders } from "@/utils/request-country.js";

import { and, db, eq, gt, ne, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";
import {
	getClientIpFromHeaders,
	getIpRateLimitBucket,
} from "@llmgateway/shared/client-ip";
import {
	leadingZeroBits,
	SIGN_IN_CHALLENGE_HEADER,
	SIGN_IN_CHALLENGE_REQUIRED_CODE,
} from "@llmgateway/shared/sign-in-challenge";

import type { BetterAuthPlugin } from "better-auth";
import type { Redis } from "ioredis";

const MINUTE_MS = 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;

/** Unknown-client attempts per email allowed before backoff starts. */
export const ACCOUNT_FREE_ATTEMPTS = 5;
const ACCOUNT_BACKOFF_BASE_MS = MINUTE_MS;
const ACCOUNT_BACKOFF_MAX_MS = 60 * MINUTE_MS;
const ACCOUNT_WINDOW_SECONDS = DAY_SECONDS;

const BRAKE_BUCKET_SECONDS = 5 * 60;
const CHALLENGE_TTL_MS = 5 * MINUTE_MS;

const KNOWN_IP_TTL_SECONDS = 90 * DAY_SECONDS;
const KNOWN_IP_TTL_MS = KNOWN_IP_TTL_SECONDS * 1000;
const KNOWN_IPS_PER_ACCOUNT = 50;
export const KNOWN_DEVICE_COOKIE = "llmgw_known_device";
const KNOWN_DEVICE_MAX_AGE_SECONDS = 180 * DAY_SECONDS;
const KNOWN_DEVICE_TOKENS_PER_COOKIE = 10;

const VERIFICATION_EMAILS_PER_HOUR = 3;

/** Failed sign-ins across all accounts per 10 minutes that engage the brake. */
export function getBrakeThreshold(): number {
	const value = Number(process.env.SIGN_IN_BRAKE_THRESHOLD);
	return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 20;
}

/** Leading zero bits a challenge asks for; 18 takes well under a second. */
export function getChallengeDifficulty(): number {
	const value = Number(process.env.SIGN_IN_CHALLENGE_DIFFICULTY);
	return Number.isFinite(value) && value >= 1
		? Math.min(24, Math.max(8, Math.floor(value)))
		: 18;
}

export function normalizeSignInEmail(email: unknown): string | null {
	if (typeof email !== "string") {
		return null;
	}
	const normalized = email.trim().toLowerCase();
	return normalized.includes("@") ? normalized : null;
}

function sign(purpose: string, value: string): string {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(`${purpose}:${value}`)
		.digest("base64url");
}

/** Keyed, so Redis keys and logs cannot be reversed with a list of addresses. */
export function hashSignInEmail(email: string): string {
	return sign("sign-in-email:v1", email);
}

export const accountAttemptsKey = (emailHash: string) =>
	`auth:sign-in:account:${emailHash}`;
const knownIpsKey = (emailHash: string) =>
	`auth:sign-in:known-ips:${emailHash}`;
const failureBucketKey = (bucket: number) => `auth:sign-in:failures:${bucket}`;
// Bumped when the password changes, which invalidates every device token.
const deviceEpochKey = (emailHash: string) =>
	`auth:sign-in:device-epoch:${emailHash}`;

// Atomically checks the email's backoff and records one more attempt, so
// parallel attempts from many IPs cannot all pass a check made before any of
// them landed. `monitor` records without blocking and reports what `enforce`
// would have done. Returns {allowed, retryAtMs, wouldBlock}.
const CONSUME_ACCOUNT_ATTEMPT = `
local count = tonumber(redis.call('hget', KEYS[1], 'count')) or 0
local last = tonumber(redis.call('hget', KEYS[1], 'last')) or 0
local now = tonumber(ARGV[1])
local free = tonumber(ARGV[2])
local base = tonumber(ARGV[3])
local cap = tonumber(ARGV[4])
local blocked = 0
local reset = 0
if count >= free then
	reset = last + math.min(base * 2 ^ (count - free), cap)
	if now < reset then
		blocked = 1
	end
end
if blocked == 1 and ARGV[6] == 'enforce' then
	return {0, reset, 1}
end
redis.call('hset', KEYS[1], 'count', count + 1, 'last', now)
if count == 0 or redis.call('ttl', KEYS[1]) < 0 then
	redis.call('expire', KEYS[1], ARGV[5])
end
return {1, reset, blocked}
`;

export async function consumeAccountAttempt(
	redis: Redis,
	emailHash: string,
	mode: "monitor" | "enforce",
): Promise<{
	allowed: boolean;
	retryAfterSeconds: number;
	wouldBlock: boolean;
}> {
	const now = Date.now();
	try {
		const [allowed, retryAt, wouldBlock] = (await redis.eval(
			CONSUME_ACCOUNT_ATTEMPT,
			1,
			accountAttemptsKey(emailHash),
			String(now),
			String(ACCOUNT_FREE_ATTEMPTS),
			String(ACCOUNT_BACKOFF_BASE_MS),
			String(ACCOUNT_BACKOFF_MAX_MS),
			String(ACCOUNT_WINDOW_SECONDS),
			mode,
		)) as [number, number, number];
		return {
			allowed: allowed === 1,
			retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)),
			wouldBlock: wouldBlock === 1,
		};
	} catch (error) {
		logger.error(
			"Sign-in account limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Fail open so a Redis outage does not block every sign-in.
		return { allowed: true, retryAfterSeconds: 0, wouldBlock: false };
	}
}

/**
 * After a password change or reset: lifts the email's backoff and forgets every
 * known device and address, so a client that once signed in with the old
 * password is unknown again.
 */
export async function forgetSignInClients(
	redis: Redis,
	email: string,
): Promise<void> {
	const emailHash = hashSignInEmail(email.trim().toLowerCase());
	try {
		await redis
			.multi()
			.del(accountAttemptsKey(emailHash), knownIpsKey(emailHash))
			.incr(deviceEpochKey(emailHash))
			// Outlives every device cookie minted before the bump.
			.expire(
				deviceEpochKey(emailHash),
				KNOWN_DEVICE_MAX_AGE_SECONDS + DAY_SECONDS,
			)
			.exec();
	} catch (error) {
		logger.error(
			"Failed to forget sign-in clients",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/** Counts a failed sign-in towards the global brake. */
export async function recordSignInFailure(redis: Redis): Promise<void> {
	const bucket = Math.floor(Date.now() / 1000 / BRAKE_BUCKET_SECONDS);
	try {
		await redis
			.multi()
			.incr(failureBucketKey(bucket))
			.expire(failureBucketKey(bucket), BRAKE_BUCKET_SECONDS * 3)
			.exec();
	} catch (error) {
		logger.error(
			"Failed to record sign-in failure",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/** Whether failed sign-ins in the current and previous 5 minutes spiked. */
export async function isBrakeEngaged(redis: Redis): Promise<boolean> {
	const bucket = Math.floor(Date.now() / 1000 / BRAKE_BUCKET_SECONDS);
	try {
		const counts = await redis.mget(
			failureBucketKey(bucket),
			failureBucketKey(bucket - 1),
		);
		const total = counts.reduce((sum, value) => sum + Number(value ?? 0), 0);
		return total >= getBrakeThreshold();
	} catch (error) {
		logger.error(
			"Sign-in brake check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		return false;
	}
}

/** A signed, expiring challenge: `<expiresAt>.<difficulty>.<nonce>.<signature>`. */
export function issueSignInChallenge(now = Date.now()): {
	challenge: string;
	difficulty: number;
} {
	const difficulty = getChallengeDifficulty();
	const payload = `${now + CHALLENGE_TTL_MS}.${difficulty}.${randomBytes(16).toString("hex")}`;
	return {
		challenge: `${payload}.${sign("sign-in-challenge:v1", payload)}`,
		difficulty,
	};
}

export type ChallengeVerdict = "ok" | "missing" | "invalid" | "replayed";

/** Checks a solved challenge and spends it so it answers one attempt only. */
export async function verifySignInChallenge(
	redis: Redis,
	solution: string | null | undefined,
): Promise<ChallengeVerdict> {
	if (!solution) {
		return "missing";
	}
	const separator = solution.lastIndexOf(":");
	const challenge = solution.slice(0, separator);
	const parts = challenge.split(".");
	if (separator < 0 || parts.length !== 4) {
		return "invalid";
	}
	const [expiresAt, difficulty, nonce, signature] = parts as [
		string,
		string,
		string,
		string,
	];
	const expected = Buffer.from(
		sign("sign-in-challenge:v1", `${expiresAt}.${difficulty}.${nonce}`),
	);
	const given = Buffer.from(signature);
	const ttlMs = Number(expiresAt) - Date.now();
	if (
		expected.length !== given.length ||
		!timingSafeEqual(expected, given) ||
		!(ttlMs > 0)
	) {
		return "invalid";
	}
	const digest = createHash("sha256").update(solution).digest();
	const words = Array.from({ length: 8 }, (_, i) => digest.readUInt32BE(i * 4));
	if (leadingZeroBits(words) < Number(difficulty)) {
		return "invalid";
	}
	try {
		const fresh = await redis.set(
			`auth:sign-in:challenge:${nonce}`,
			"1",
			"PX",
			Math.ceil(ttlMs),
			"NX",
		);
		return fresh === "OK" ? "ok" : "replayed";
	} catch (error) {
		logger.error(
			"Sign-in challenge replay check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		return "ok";
	}
}

async function deviceToken(redis: Redis, emailHash: string): Promise<string> {
	let epoch = "0";
	try {
		epoch = (await redis.get(deviceEpochKey(emailHash))) ?? "0";
	} catch (error) {
		logger.error(
			"Sign-in device epoch lookup failed",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
	return sign("sign-in-known-device:v1", `${emailHash}:${epoch}`).slice(0, 22);
}

function holdsToken(tokens: string[], token: string): boolean {
	const expected = Buffer.from(token);
	return tokens.some((candidate) => {
		const given = Buffer.from(candidate);
		return given.length === expected.length && timingSafeEqual(given, expected);
	});
}

function cookieTokens(cookie: string | null | undefined): string[] {
	return (cookie ?? "").split(".").filter(Boolean);
}

/**
 * A device or address the account has signed in from before: the browser
 * holds this email's device token, or the IP (per /64 for IPv6) completed a
 * sign-in in the last 90 days or owns a live session. Unknown emails are
 * never known, so the answer reveals nothing.
 */
export async function isKnownSignInClient(params: {
	redis: Redis;
	email: string;
	emailHash: string;
	ip: string | null;
	deviceCookie: string | null | undefined;
	/** The session this sign-in just created, which must not vouch for itself. */
	excludeSessionId?: string;
}): Promise<boolean> {
	const { redis, email, emailHash, ip, deviceCookie, excludeSessionId } =
		params;
	if (
		holdsToken(cookieTokens(deviceCookie), await deviceToken(redis, emailHash))
	) {
		return true;
	}
	if (!ip) {
		return false;
	}
	try {
		const score = await redis.zscore(
			knownIpsKey(emailHash),
			getIpRateLimitBucket(ip),
		);
		// Each address expires on its own, not with the whole set.
		if (score !== null && Number(score) > Date.now() - KNOWN_IP_TTL_MS) {
			return true;
		}
	} catch (error) {
		logger.error(
			"Known sign-in address lookup failed",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
	// Covers addresses that signed in before this check existed.
	const [liveSession] = await db
		.select({ id: tables.session.id })
		.from(tables.session)
		.innerJoin(tables.user, eq(tables.user.id, tables.session.userId))
		.where(
			and(
				eq(tables.user.email, email),
				eq(tables.session.ipAddress, ip),
				gt(tables.session.expiresAt, new Date()),
				excludeSessionId ? ne(tables.session.id, excludeSessionId) : undefined,
			),
		)
		.limit(1);
	return liveSession !== undefined;
}

/** Remembers the address, clears the backoff and returns the device cookie value. */
async function rememberSignInClient(params: {
	redis: Redis;
	emailHash: string;
	ip: string | null;
	deviceCookie: string | null | undefined;
}): Promise<string> {
	const { redis, emailHash, ip, deviceCookie } = params;
	try {
		const pipeline = redis.multi().del(accountAttemptsKey(emailHash));
		if (ip) {
			const key = knownIpsKey(emailHash);
			const now = Date.now();
			pipeline
				.zadd(key, now, getIpRateLimitBucket(ip))
				.zremrangebyscore(key, 0, now - KNOWN_IP_TTL_MS)
				.zremrangebyrank(key, 0, -(KNOWN_IPS_PER_ACCOUNT + 1))
				.expire(key, KNOWN_IP_TTL_SECONDS);
		}
		await pipeline.exec();
	} catch (error) {
		logger.error(
			"Failed to remember sign-in client",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
	const token = await deviceToken(redis, emailHash);
	return [token, ...cookieTokens(deviceCookie).filter((t) => t !== token)]
		.slice(0, KNOWN_DEVICE_TOKENS_PER_COOKIE)
		.join(".");
}

export function requiresEmailVerification(
	settings: Pick<
		SignInProtectionSettings,
		"verification" | "verificationSince"
	>,
	user: { emailVerified: boolean; createdAt: Date | string },
): boolean {
	if (user.emailVerified || settings.verification === "off") {
		return false;
	}
	if (settings.verification === "all") {
		return true;
	}
	const since = settings.verificationSince
		? Date.parse(settings.verificationSince)
		: Number.NaN;
	// `new` without a recorded start (set only by env) covers every account.
	return Number.isNaN(since) || new Date(user.createdAt).getTime() >= since;
}

function jsonResponse(
	status: number,
	body: Record<string, unknown>,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

async function consumeQuota(
	redis: Redis,
	key: string,
	limit: number,
	windowSeconds: number,
): Promise<boolean> {
	try {
		const results = await redis
			.multi()
			.set(key, 0, "EX", windowSeconds, "NX")
			.incr(key)
			.exec();
		const count = Number(results?.[1]?.[1] ?? 0);
		return count <= limit;
	} catch (error) {
		logger.error(
			"Sign-in email quota check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		return false;
	}
}

function newDeviceAlertText(params: {
	name: string | null | undefined;
	ip: string | null;
	country: string | undefined;
	userAgent: string | null | undefined;
	uiUrl: string;
}): string {
	const { name, ip, country, userAgent, uiUrl } = params;
	return `Hey${name ? ` ${name}` : ""},

Your LLM Gateway account was just signed in to with your password from a device and network it has not used before.

Time: ${new Date().toUTCString()}
IP address: ${ip ?? "unknown"}${country ? ` (${country})` : ""}
Browser or client: ${(userAgent ?? "unknown").slice(0, 200)}

If this was you, there is nothing to do.

If it was not you, reset your password now at ${uiUrl}/forgot-password. Resetting signs out every session. Then review your API keys in the dashboard.

— The LLM Gateway Team`;
}

export interface SignInProtectionOptions {
	redis: Redis;
	isHosted: boolean;
	uiUrl: string;
	cookieDomain: string;
	secureCookies: boolean;
	/** Spends a per-IP account-creation slot, as a real sign-up does. */
	consumeAccountCreationSlot: (
		ip: string,
	) => Promise<{ allowed: boolean; retryAfterSeconds: number }>;
	accountCreationLimitError: (retryAfterSeconds: number) => APIError;
}

/**
 * Credential-stuffing defences for email and password sign-in and sign-up.
 * Runs after the app's own hooks; every measure is switched in
 * {@link getSignInProtection}.
 */
export function signInProtection(
	options: SignInProtectionOptions,
): BetterAuthPlugin {
	const { redis } = options;
	const deviceCookieAttributes = {
		httpOnly: true,
		secure: options.secureCookies,
		sameSite: "lax" as const,
		path: "/",
		maxAge: KNOWN_DEVICE_MAX_AGE_SECONDS,
		...(options.cookieDomain !== "localhost" && {
			domain: options.cookieDomain,
		}),
	};

	return {
		id: "llmgateway-sign-in-protection",
		hooks: {
			before: [
				{
					matcher: (ctx) => ctx.path === "/sign-in/email",
					handler: createAuthMiddleware(async (ctx) => {
						const email = normalizeSignInEmail(
							(ctx.body as { email?: unknown } | undefined)?.email,
						);
						if (!email) {
							return;
						}
						const settings = await getSignInProtection();
						if (settings.accountLimit === "off" && settings.brake === "off") {
							return;
						}
						const ip = getClientIpFromHeaders(ctx.headers);
						const emailHash = hashSignInEmail(email);
						if (
							await isKnownSignInClient({
								redis,
								email,
								emailHash,
								ip,
								deviceCookie: ctx.getCookie(KNOWN_DEVICE_COOKIE),
							})
						) {
							return;
						}

						if (
							settings.brake === "always" ||
							(settings.brake === "auto" && (await isBrakeEngaged(redis)))
						) {
							const verdict = await verifySignInChallenge(
								redis,
								ctx.headers?.get(SIGN_IN_CHALLENGE_HEADER),
							);
							if (verdict !== "ok") {
								if (verdict !== "missing") {
									logger.warn("Sign-in challenge rejected", { ip, verdict });
								}
								return jsonResponse(
									429,
									{
										code: SIGN_IN_CHALLENGE_REQUIRED_CODE,
										message:
											"Additional verification is required to sign in. Please try again.",
										challenge: issueSignInChallenge(),
									},
									{ "Retry-After": "0" },
								);
							}
						}

						if (settings.accountLimit !== "off") {
							const result = await consumeAccountAttempt(
								redis,
								emailHash,
								settings.accountLimit,
							);
							if (result.wouldBlock) {
								logger.warn("Sign-in account limit reached", {
									ip,
									emailHash: emailHash.slice(0, 16),
									mode: settings.accountLimit,
									retryAfterSeconds: result.retryAfterSeconds,
								});
							}
							if (!result.allowed) {
								// Same answer for every email, registered or not.
								return jsonResponse(
									429,
									{
										code: "TOO_MANY_SIGN_IN_ATTEMPTS",
										message:
											"Too many failed sign-in attempts for this account. Try again later, sign in another way, or reset your password.",
										retryAfter: result.retryAfterSeconds,
									},
									{ "Retry-After": String(result.retryAfterSeconds) },
								);
							}
						}
						// eslint-disable-next-line no-useless-return
						return;
					}),
				},
				{
					matcher: (ctx) => ctx.path === "/sign-up/email",
					handler: createAuthMiddleware(async (ctx) => {
						const email = normalizeSignInEmail(
							(ctx.body as { email?: unknown } | undefined)?.email,
						);
						if (email && (await isReservedSignupEmail(email))) {
							logger.warn("Sign-up refused for a reserved email domain", {
								ip: getClientIpFromHeaders(ctx.headers),
								domain: email.split("@")[1],
							});
							return jsonResponse(403, {
								error: "signup_not_available",
								message:
									"Sign-up with this email domain needs an invitation. Ask your administrator to invite you.",
							});
						}
						// eslint-disable-next-line no-useless-return
						return;
					}),
				},
			],
			after: [
				{
					matcher: (ctx) => ctx.path === "/sign-in/email",
					handler: createAuthMiddleware(async (ctx) => {
						const returned = ctx.context.returned;
						if (isAPIError(returned) && returned.statusCode === 401) {
							await recordSignInFailure(redis);
							return;
						}
						const newSession = ctx.context.newSession;
						if (
							!newSession ||
							returned instanceof Response ||
							isAPIError(returned)
						) {
							return;
						}

						const settings = await getSignInProtection();
						const { user } = newSession;
						const email = user.email.toLowerCase();
						if (
							options.isHosted &&
							(requiresEmailVerification(settings, user) ||
								(!user.emailVerified &&
									isReservedDomain(email, getReservedSignupDomains())))
						) {
							await ctx.context.internalAdapter.deleteSession(
								newSession.session.token,
							);
							deleteSessionCookie(ctx);
							if (
								await consumeQuota(
									redis,
									`auth:sign-in:verification-email:${hashSignInEmail(user.email.toLowerCase())}`,
									VERIFICATION_EMAILS_PER_HOUR,
									60 * 60,
								)
							) {
								try {
									await sendVerificationEmailFn(ctx, user);
								} catch (error) {
									// Still answer 403: the session is gone either way.
									logger.error(
										"Failed to send sign-in verification email",
										error instanceof Error ? error : new Error(String(error)),
									);
								}
							}
							throw APIError.from("FORBIDDEN", {
								code: "EMAIL_NOT_VERIFIED",
								message:
									"Please verify your email address to sign in. We sent a verification link to your inbox.",
							});
						}

						const emailHash = hashSignInEmail(email);
						const ip = getClientIpFromHeaders(ctx.headers);
						const deviceCookie = ctx.getCookie(KNOWN_DEVICE_COOKIE);
						const wasKnown = settings.newDeviceAlerts
							? await isKnownSignInClient({
									redis,
									email,
									emailHash,
									ip,
									deviceCookie,
									excludeSessionId: newSession.session.id,
								})
							: true;
						ctx.setCookie(
							KNOWN_DEVICE_COOKIE,
							await rememberSignInClient({
								redis,
								emailHash,
								ip,
								deviceCookie,
							}),
							deviceCookieAttributes,
						);

						// A brand-new account has no history to compare against.
						const accountAgeMs =
							Date.now() - new Date(user.createdAt).getTime();
						if (
							!wasKnown &&
							user.emailVerified &&
							accountAgeMs > DAY_SECONDS * 1000 &&
							(await consumeQuota(
								redis,
								`auth:sign-in:new-device-alert:${emailHash}:${ip ? getIpRateLimitBucket(ip) : "unknown"}`,
								1,
								DAY_SECONDS,
							))
						) {
							void sendTransactionalEmail({
								to: user.email,
								subject: "New sign-in to your LLM Gateway account",
								text: newDeviceAlertText({
									name: user.name,
									ip,
									country: getCountryFromHeaders(ctx.headers),
									userAgent: ctx.headers?.get("user-agent"),
									uiUrl: options.uiUrl,
								}),
							}).catch((error: unknown) =>
								logger.error(
									"Failed to send new sign-in alert",
									error instanceof Error ? error : new Error(String(error)),
								),
							);
						}
					}),
				},
				{
					matcher: (ctx) => ctx.path === "/change-password",
					handler: createAuthMiddleware(async (ctx) => {
						const email = ctx.context.session?.user.email;
						if (email && !isAPIError(ctx.context.returned)) {
							await forgetSignInClients(redis, email);
						}
					}),
				},
				{
					matcher: (ctx) => ctx.path === "/sign-up/email",
					handler: createAuthMiddleware(async (ctx) => {
						if (!options.isHosted) {
							return;
						}
						const body = ctx.body as
							| {
									email?: string;
									name?: string;
									password?: string;
									image?: string | null;
							  }
							| undefined;
						const email = normalizeSignInEmail(body?.email) ?? "";
						const settings = await getSignInProtection();
						// A reserved-domain address must prove its mailbox whatever
						// the setting: an invite alone is not proof.
						if (
							settings.verification === "off" &&
							!isReservedDomain(email, getReservedSignupDomains())
						) {
							return;
						}
						const returned = ctx.context.returned;
						// Built from the request alone, so a new and an existing email
						// get the same reply.
						const reply = (id: string, createdAt: Date | string = new Date()) =>
							jsonResponse(200, {
								token: null,
								user: {
									id,
									email,
									name: body?.name ?? "",
									image: body?.image ?? null,
									emailVerified: false,
									createdAt,
									updatedAt: createdAt,
								},
							});
						// Sign-up never issues a session while verification is
						// required, and answers an existing email exactly like a new
						// one, so the form no longer tells who has an account.
						if (
							isAPIError(returned) &&
							returned.body?.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"
						) {
							const ip = getClientIpFromHeaders(ctx.headers);
							if (ip) {
								const slot = await options.consumeAccountCreationSlot(ip);
								if (!slot.allowed) {
									throw options.accountCreationLimitError(
										slot.retryAfterSeconds,
									);
								}
							}
							await ctx.context.password.hash(body?.password ?? "");
							// A Response, not ctx.json: that keeps the endpoint's 422.
							return reply(
								ctx.context.generateId({ model: "user" }) ||
									randomBytes(16).toString("hex"),
							);
						}
						const newSession = ctx.context.newSession;
						if (!newSession || isAPIError(returned)) {
							return;
						}
						await ctx.context.internalAdapter.deleteSession(
							newSession.session.token,
						);
						deleteSessionCookie(ctx);
						return reply(newSession.user.id, newSession.user.createdAt);
					}),
				},
			],
		},
	};
}
