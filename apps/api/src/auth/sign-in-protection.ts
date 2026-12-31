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
import { z } from "zod";

import { credentialHashOf } from "@/auth/password-reset.js";
import {
	getSignInProtection,
	type SignInProtectionSettings,
} from "@/auth/sign-in-protection-settings.js";
import {
	getReservedSignupDomains,
	isReservedDomain,
	isReservedSignupEmail,
} from "@/auth/signup-domain-guard.js";
import { EmailTimeoutError, sendTransactionalEmail } from "@/utils/email.js";
import { errorForLog } from "@/utils/error-for-log.js";
import { getCountryFromHeaders } from "@/utils/request-country.js";

import {
	and,
	db,
	desc,
	eq,
	gt,
	isNotNull,
	isNull,
	ne,
	notExists,
	or,
	sql,
	tables,
} from "@llmgateway/db";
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
import {
	coversUnverifiedAccount,
	RESERVED_EMAIL_ERROR,
} from "@llmgateway/shared/unverified-accounts";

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
const LIVE_SESSIONS_CHECKED = 200;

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
export const knownIpsKey = (emailHash: string) =>
	`auth:sign-in:known-ips:${emailHash}`;
const failureBucketKey = (bucket: number) => `auth:sign-in:failures:${bucket}`;
// A random value that device tokens are derived from. Deleted when the
// password changes; a missing epoch means no device cookie counts.
const deviceEpochKey = (emailHash: string) =>
	`auth:sign-in:device-epoch:${emailHash}`;
// Outlives every device cookie minted under it: refreshed at each mint.
const DEVICE_EPOCH_TTL_SECONDS = KNOWN_DEVICE_MAX_AGE_SECONDS + DAY_SECONDS;
const ENSURE_DEVICE_EPOCH = `
local epoch = redis.call('get', KEYS[1])
if not epoch then
	epoch = ARGV[1]
	redis.call('set', KEYS[1], epoch)
end
redis.call('expire', KEYS[1], ARGV[2])
return epoch
`;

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
 * Lifts the email's backoff and drops every known device and address. Runs
 * after a password change or reset while every measure is off; with one on,
 * entries under the old password stop counting by themselves (see
 * {@link passwordFingerprint}).
 */
export async function forgetSignInClients(
	redis: Redis,
	email: string,
): Promise<void> {
	const emailHash = hashSignInEmail(email.trim().toLowerCase());
	try {
		await redis.del(
			accountAttemptsKey(emailHash),
			knownIpsKey(emailHash),
			deviceEpochKey(emailHash),
		);
	} catch (error) {
		logger.error(
			"Failed to forget sign-in clients",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * Counts a failed sign-in towards the global brake; `delta` -1 takes one back.
 * An issued challenge counts as a failure until it is solved, so a client that
 * never solves keeps the brake engaged instead of letting it lapse.
 */
export async function recordSignInFailure(
	redis: Redis,
	delta: 1 | -1 = 1,
): Promise<void> {
	const bucket = Math.floor(Date.now() / 1000 / BRAKE_BUCKET_SECONDS);
	try {
		await redis
			.multi()
			.incrby(failureBucketKey(bucket), delta)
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

/** What a challenge is bound to: the email and the client address (per /64). */
export function signInChallengeBinding(
	emailHash: string,
	ip: string | null,
): string {
	return `${emailHash}:${ip ? getIpRateLimitBucket(ip) : ""}`;
}

/**
 * A signed, expiring challenge: `<expiresAt>.<difficulty>.<nonce>.<signature>`.
 * The signature also covers `binding`, so a solution answers only the email
 * and address it was issued for.
 */
export function issueSignInChallenge(
	binding: string,
	now = Date.now(),
): {
	challenge: string;
	difficulty: number;
} {
	const difficulty = getChallengeDifficulty();
	const payload = `${now + CHALLENGE_TTL_MS}.${difficulty}.${randomBytes(16).toString("hex")}`;
	return {
		challenge: `${payload}.${sign("sign-in-challenge:v2", `${payload}|${binding}`)}`,
		difficulty,
	};
}

export type ChallengeVerdict = "ok" | "missing" | "invalid" | "replayed";

/** Checks a solved challenge and spends it so it answers one attempt only. */
export async function verifySignInChallenge(
	redis: Redis,
	solution: string | null | undefined,
	binding: string,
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
		sign(
			"sign-in-challenge:v2",
			`${expiresAt}.${difficulty}.${nonce}|${binding}`,
		),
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

/**
 * Keyed fingerprint of a password hash. Every remembered address and device
 * token carries the one it was earned with and counts only while it matches
 * the account's current hash, so a write by an old-password or intruder
 * client that lands after a change or reset is dead on arrival. The server
 * secret keeps a Redis reader from relating it to the hash.
 */
export function passwordFingerprint(passwordHash: string): string {
	return sign("sign-in-password:v1", passwordHash).slice(0, 22);
}

// Stands in when the email has no password, so the lookups still run and the
// answer takes the same time; never written.
const NO_PASSWORD_FINGERPRINT = "-";

/** A known address entry: the password fingerprint, then the IP bucket. */
export function knownIpMember(fingerprint: string, ip: string): string {
	return `${fingerprint}:${getIpRateLimitBucket(ip)}`;
}

function deviceToken(
	emailHash: string,
	epoch: string,
	fingerprint: string,
): string {
	return sign(
		"sign-in-known-device:v2",
		`${emailHash}:${epoch}:${fingerprint}`,
	).slice(0, 22);
}

/** The email's device epoch, or null when none exists (or Redis failed). */
async function readDeviceEpoch(
	redis: Redis,
	emailHash: string,
): Promise<string | null> {
	try {
		return await redis.get(deviceEpochKey(emailHash));
	} catch (error) {
		logger.error(
			"Sign-in device epoch lookup failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

async function ensureDeviceEpoch(
	redis: Redis,
	emailHash: string,
): Promise<string | null> {
	try {
		return (await redis.eval(
			ENSURE_DEVICE_EPOCH,
			1,
			deviceEpochKey(emailHash),
			randomBytes(16).toString("hex"),
			String(DEVICE_EPOCH_TTL_SECONDS),
		)) as string;
	} catch (error) {
		logger.error(
			"Sign-in device epoch update failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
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

// When the credential password was last set: Better Auth bumps `updatedAt` on
// every password change and reset, and creates the row on a first reset.
const passwordSetAt = sql<Date>`coalesce(${tables.account.updatedAt}, ${tables.account.createdAt})`;

/** Whether the user's password was set after `since` (epoch ms). */
async function passwordSetSince(
	userId: string,
	since: number,
): Promise<boolean> {
	const rows = await db
		.select({ id: tables.account.id })
		.from(tables.account)
		.where(
			and(
				eq(tables.account.userId, userId),
				eq(tables.account.providerId, "credential"),
				// Column comparisons, so the date is encoded like the stored ones.
				or(
					gt(tables.account.updatedAt, new Date(since)),
					and(
						isNull(tables.account.updatedAt),
						gt(tables.account.createdAt, new Date(since)),
					),
				),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** Fingerprint of the email's current credential password hash, if any. */
async function currentPasswordFingerprint(
	email: string,
): Promise<string | null> {
	const [account] = await db
		.select({ password: tables.account.password })
		.from(tables.account)
		.innerJoin(tables.user, eq(tables.user.id, tables.account.userId))
		.where(
			and(
				eq(tables.user.email, email),
				eq(tables.account.providerId, "credential"),
			),
		)
		.limit(1);
	return account?.password ? passwordFingerprint(account.password) : null;
}

/**
 * A device or address the account has signed in from before with its current
 * password: the browser holds this email's device token, or the IP (per /64
 * for IPv6) completed a sign-in in the last 90 days or owns a live session.
 * Unknown emails are never known, so the answer reveals nothing.
 */
export async function isKnownSignInClient(params: {
	redis: Redis;
	email: string;
	emailHash: string;
	ip: string | null;
	deviceCookie: string | null | undefined;
	/** The session this sign-in just created, which must not vouch for itself. */
	excludeSessionId?: string;
	/** The current password's fingerprint when the caller has it; else read. */
	passwordFingerprint?: string | null;
}): Promise<boolean> {
	const { redis, email, emailHash, ip, deviceCookie, excludeSessionId } =
		params;
	if (!deviceCookie && !ip) {
		return false;
	}
	const fingerprint =
		(params.passwordFingerprint === undefined
			? await currentPasswordFingerprint(email)
			: params.passwordFingerprint) ?? NO_PASSWORD_FINGERPRINT;
	const epoch = deviceCookie ? await readDeviceEpoch(redis, emailHash) : null;
	if (
		epoch &&
		holdsToken(
			cookieTokens(deviceCookie),
			deviceToken(emailHash, epoch, fingerprint),
		)
	) {
		return true;
	}
	if (!ip) {
		return false;
	}
	try {
		const score = await redis.zscore(
			knownIpsKey(emailHash),
			knownIpMember(fingerprint, ip),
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
	// Covers addresses that signed in before this check existed. Only sessions
	// created after the password was last set count: one from before a change
	// or reset may be an intruder's. Compared by bucket, since Better Auth
	// stores IPv6 as a zero-padded /64.
	const bucket = getIpRateLimitBucket(ip);
	const liveSessions = await db
		.select({ ipAddress: tables.session.ipAddress })
		.from(tables.session)
		.innerJoin(tables.user, eq(tables.user.id, tables.session.userId))
		.where(
			and(
				eq(tables.user.email, email),
				isNotNull(tables.session.ipAddress),
				gt(tables.session.expiresAt, new Date()),
				excludeSessionId ? ne(tables.session.id, excludeSessionId) : undefined,
				notExists(
					db
						.select({ id: tables.account.id })
						.from(tables.account)
						.where(
							and(
								eq(tables.account.userId, tables.session.userId),
								eq(tables.account.providerId, "credential"),
								gt(passwordSetAt, tables.session.createdAt),
							),
						),
				),
			),
		)
		.orderBy(desc(tables.session.expiresAt))
		.limit(LIVE_SESSIONS_CHECKED);
	return liveSessions.some(
		(session) =>
			session.ipAddress !== null &&
			getIpRateLimitBucket(session.ipAddress) === bucket,
	);
}

/**
 * Remembers the address under the password it was earned with, clears the
 * backoff and returns the device cookie value, or null when no device token
 * could be minted. No lock: a write under a password that is no longer
 * current never counts (see {@link passwordFingerprint}).
 */
async function rememberSignInClient(params: {
	redis: Redis;
	emailHash: string;
	ip: string | null;
	deviceCookie: string | null | undefined;
	/** Hash of the password this client signed in with or just set. */
	passwordHash: string;
}): Promise<string | null> {
	const { redis, emailHash, ip, deviceCookie } = params;
	const fingerprint = passwordFingerprint(params.passwordHash);
	try {
		const pipeline = redis.multi().del(accountAttemptsKey(emailHash));
		if (ip) {
			const key = knownIpsKey(emailHash);
			const now = Date.now();
			pipeline
				.zadd(key, now, knownIpMember(fingerprint, ip))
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
	const epoch = await ensureDeviceEpoch(redis, emailHash);
	if (!epoch) {
		return null;
	}
	const token = deviceToken(emailHash, epoch, fingerprint);
	return [token, ...cookieTokens(deviceCookie).filter((t) => t !== token)]
		.slice(0, KNOWN_DEVICE_TOKENS_PER_COOKIE)
		.join(".");
}

// The user a password reset request is for, from the before hook (while the
// token still exists) to the after hook.
const resettingUsers = new WeakMap<Request, { email: string }>();

export function requiresEmailVerification(
	settings: Pick<
		SignInProtectionSettings,
		"verification" | "verificationSince"
	>,
	user: { emailVerified: boolean; createdAt: Date | string },
): boolean {
	return coversUnverifiedAccount(
		settings.verification,
		settings.verificationSince,
		user,
	);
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

/** Takes a slot: how long its window still runs, or null when none is left. */
async function consumeQuota(
	redis: Redis,
	key: string,
	limit: number,
	windowSeconds: number,
): Promise<number | null> {
	try {
		const results = await redis
			.multi()
			.set(key, 0, "EX", windowSeconds, "NX")
			.incr(key)
			.pttl(key)
			.exec();
		const count = Number(results?.[1]?.[1] ?? 0);
		return count <= limit ? Number(results?.[2]?.[1] ?? 0) : null;
	} catch (error) {
		logger.error(
			"Sign-in email quota check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

/** Gives a slot back, unless its window has ended: a later one runs longer. */
async function refundQuota(
	redis: Redis,
	key: string,
	windowLeftMs: number,
): Promise<void> {
	try {
		await redis.eval(
			"local left = redis.call('pttl', KEYS[1]) if left >= 0 and left <= tonumber(ARGV[1]) then redis.call('decr', KEYS[1]) end",
			1,
			key,
			windowLeftMs,
		);
	} catch (error) {
		logger.error(
			"Sign-in email quota refund failed",
			error instanceof Error ? error : new Error(String(error)),
		);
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

interface SignUpBody {
	email?: string;
	name?: string;
	password?: string;
	image?: string | null;
	newsletterRequestedFor?: unknown;
}

/**
 * The sign-up answer while sign-up issues no session. Built from the request
 * alone, so a new, an existing and a refused email get the same reply.
 */
function signUpReply(
	body: SignUpBody | undefined,
	email: string,
	id: string,
	createdAt: Date | string = new Date(),
): Response {
	return jsonResponse(200, {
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
}

/**
 * The checks Better Auth's sign-up endpoint makes before it looks up the
 * email: body shape, email format, password length and account fields no
 * request may set (`input: false`).
 */
function passesSignUpValidation(
	body: SignUpBody | undefined,
	config: { minPasswordLength: number; maxPasswordLength: number },
): boolean {
	return (
		typeof body?.name === "string" &&
		z.email().safeParse(body.email).success &&
		typeof body.password === "string" &&
		body.password.length >= Math.max(1, config.minPasswordLength) &&
		body.password.length <= config.maxPasswordLength &&
		!body.newsletterRequestedFor
	);
}

/**
 * Whether a measure that reads known clients is on (`monitor` included).
 * Otherwise sign-in sets no device cookie and records nothing, as before
 * these measures existed.
 */
export function tracksKnownClients(
	settings: Pick<
		SignInProtectionSettings,
		"accountLimit" | "brake" | "newDeviceAlerts"
	>,
): boolean {
	return (
		settings.accountLimit !== "off" ||
		settings.brake !== "off" ||
		settings.newDeviceAlerts
	);
}

/**
 * Whether email sign-up hides whether an account exists (hosted): while
 * verification is required, or for a reserved-domain address. Its answers are
 * then padded to {@link SIGN_UP_ANSWER_MS} and its verification mail goes out
 * in the background, so neither the work nor the mail provider shows in the
 * time.
 */
export async function signUpHidesExistingAccounts(
	email: string,
): Promise<boolean> {
	const settings = await getSignInProtection();
	return (
		settings.verification !== "off" ||
		isReservedDomain(
			email.trim().toLowerCase(),
			getReservedSignupDomains(settings.reservedDomains),
		)
	);
}

/**
 * While verification is required, every sign-up answer takes at least this
 * long, so a new email (user, account and mail) and a taken or refused one
 * (one hash) take the same time.
 */
export const SIGN_UP_ANSWER_MS = 1000;

// When each sign-in request reached this plugin, before its password check.
const signInStarts = new WeakMap<Request, number>();

// The settings a sign-in request was checked under, for its after hook.
const signInSettings = new WeakMap<Request, SignInProtectionSettings>();

// When each sign-up request reached this plugin.
const signUpStarts = new WeakMap<Request, number>();

async function padSignUpAnswer(request: Request | undefined): Promise<void> {
	const start = request ? signUpStarts.get(request) : undefined;
	const wait = start === undefined ? 0 : start + SIGN_UP_ANSWER_MS - Date.now();
	if (wait > 0) {
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
}

function randomUserId(ctx: {
	context: { generateId: (options: { model: string }) => string | false };
}): string {
	return (
		ctx.context.generateId({ model: "user" }) || randomBytes(16).toString("hex")
	);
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

	const spendAccountCreationSlot = async (ip: string | null) => {
		if (!ip) {
			return;
		}
		const slot = await options.consumeAccountCreationSlot(ip);
		if (!slot.allowed) {
			throw options.accountCreationLimitError(slot.retryAfterSeconds);
		}
	};

	const rememberAndSetCookie = async (
		ctx: {
			headers?: Headers;
			getCookie: (name: string) => string | null | undefined;
			setCookie: (
				name: string,
				value: string,
				attributes: typeof deviceCookieAttributes,
			) => unknown;
		},
		emailHash: string,
		passwordHash: string,
	) => {
		const value = await rememberSignInClient({
			redis,
			emailHash,
			ip: getClientIpFromHeaders(ctx.headers),
			deviceCookie: ctx.getCookie(KNOWN_DEVICE_COOKIE),
			passwordHash,
		});
		if (value) {
			ctx.setCookie(KNOWN_DEVICE_COOKIE, value, deviceCookieAttributes);
		}
	};

	/**
	 * After a password change or reset. With every measure off, only forgets
	 * the email's clients, as before. Otherwise remembers the browser that set
	 * the password under the hash it wrote, and forgets nothing: entries under
	 * the old password stop counting by themselves, and a forget that runs late
	 * would wipe what a later reset earned.
	 */
	const rememberPasswordSetter = async (
		ctx: Parameters<typeof rememberAndSetCookie>[0] & {
			context: { returned?: unknown };
		},
		email: string,
	) => {
		if (!tracksKnownClients(await getSignInProtection())) {
			await forgetSignInClients(redis, email);
			return;
		}
		const passwordHash = credentialHashOf(ctx.context.returned);
		if (passwordHash) {
			await rememberAndSetCookie(
				ctx,
				hashSignInEmail(email.toLowerCase()),
				passwordHash,
			);
		}
	};

	return {
		id: "llmgateway-sign-in-protection",
		hooks: {
			before: [
				{
					matcher: (ctx) => ctx.path === "/sign-in/email",
					handler: createAuthMiddleware(async (ctx) => {
						if (ctx.request) {
							signInStarts.set(ctx.request, Date.now());
						}
						const email = normalizeSignInEmail(
							(ctx.body as { email?: unknown } | undefined)?.email,
						);
						if (!email) {
							return;
						}
						const settings = await getSignInProtection();
						if (ctx.request) {
							signInSettings.set(ctx.request, settings);
						}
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
							const binding = signInChallengeBinding(emailHash, ip);
							const verdict = await verifySignInChallenge(
								redis,
								ctx.headers?.get(SIGN_IN_CHALLENGE_HEADER),
								binding,
							);
							if (verdict === "ok") {
								// Takes back the count its issue added.
								await recordSignInFailure(redis, -1);
							} else {
								if (verdict !== "missing") {
									logger.warn("Sign-in challenge rejected", { ip, verdict });
								}
								await recordSignInFailure(redis);
								return jsonResponse(
									429,
									{
										code: SIGN_IN_CHALLENGE_REQUIRED_CODE,
										message:
											"Additional verification is required to sign in. Please try again.",
										challenge: issueSignInChallenge(binding),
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
						if (ctx.request) {
							signUpStarts.set(ctx.request, Date.now());
						}
						const email = normalizeSignInEmail(
							(ctx.body as { email?: unknown } | undefined)?.email,
						);
						if (!email) {
							return;
						}
						const { reservedDomains } = await getSignInProtection();
						if (
							!(await isReservedSignupEmail(
								email,
								getReservedSignupDomains(reservedDomains),
							))
						) {
							return;
						}
						const ip = getClientIpFromHeaders(ctx.headers);
						logger.warn("Sign-up refused for a reserved email domain", {
							ip,
							domain: email.split("@")[1],
						});
						if (!options.isHosted) {
							// No verification mail to hide behind: an allowed address
							// gets a session here, so a refusal cannot look the same.
							return jsonResponse(403, {
								error: "signup_not_available",
								message:
									"Sign-up with this email domain needs an invitation. Ask your administrator to invite you.",
							});
						}
						const body = ctx.body as SignUpBody | undefined;
						// A request the endpoint would reject goes on to it, so a
						// refused and an allowed address get the same 400.
						if (!passesSignUpValidation(body, ctx.context.password.config)) {
							return;
						}
						// Answered like an allowed address, which gets a verification
						// link, so the form does not tell who is staff or invited.
						await spendAccountCreationSlot(ip);
						await ctx.context.password.hash(body?.password ?? "");
						await padSignUpAnswer(ctx.request);
						return signUpReply(body, email, randomUserId(ctx));
					}),
				},
				{
					matcher: (ctx) => ctx.path === "/reset-password",
					handler: createAuthMiddleware(async (ctx) => {
						const body = ctx.body as { token?: unknown } | undefined;
						const token = body?.token ?? ctx.query?.token;
						if (typeof token !== "string" || !token || !ctx.request) {
							return;
						}
						const verification =
							await ctx.context.internalAdapter.findVerificationValue(
								`reset-password:${token}`,
							);
						if (!verification || verification.expiresAt < new Date()) {
							return;
						}
						const user = await ctx.context.internalAdapter.findUserById(
							verification.value,
						);
						if (!user) {
							return;
						}
						resettingUsers.set(ctx.request, { email: user.email });
					}),
				},
			],
			after: [
				{
					matcher: (ctx) => ctx.path === "/sign-in/email",
					handler: createAuthMiddleware(async (ctx) => {
						const returned = ctx.context.returned;
						if (isAPIError(returned) && returned.statusCode === 401) {
							const settings =
								(ctx.request && signInSettings.get(ctx.request)) ??
								(await getSignInProtection());
							if (settings.brake !== "off") {
								await recordSignInFailure(redis);
							}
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
						const tracking = tracksKnownClients(settings);
						const start = ctx.request
							? signInStarts.get(ctx.request)
							: undefined;
						if (
							options.isHosted &&
							(requiresEmailVerification(settings, user) ||
								(!user.emailVerified &&
									isReservedDomain(
										email,
										getReservedSignupDomains(settings.reservedDomains),
									)))
						) {
							await ctx.context.internalAdapter.deleteSession(
								newSession.session.token,
							);
							deleteSessionCookie(ctx);
							// No attempt was made: the quota is used up or unreadable.
							let link =
								"Use the latest link in your inbox, or try again later for a new one.";
							const quotaKey = `auth:sign-in:verification-email:${hashSignInEmail(user.email.toLowerCase())}`;
							const windowLeftMs = await consumeQuota(
								redis,
								quotaKey,
								VERIFICATION_EMAILS_PER_HOUR,
								60 * 60,
							);
							if (windowLeftMs !== null) {
								try {
									await sendVerificationEmailFn(ctx, user);
									link = "We sent a verification link to your inbox.";
								} catch (error) {
									// Still answer 403: the session is gone either way.
									link =
										"We could not send the verification link. Please try again in a few minutes.";
									// Or a used-up quota would claim mails nobody got. One that
									// timed out may still arrive, so it keeps its slot.
									if (!(error instanceof EmailTimeoutError)) {
										await refundQuota(redis, quotaKey, windowLeftMs);
									}
									if (
										isAPIError(error) &&
										(error.body?.code === RESERVED_EMAIL_ERROR.code ||
											error.body?.code === "verification_preview")
									) {
										link = error.body.message ?? link;
									} else {
										logger.error(
											"Failed to send sign-in verification email",
											errorForLog(error),
										);
									}
								}
							}
							throw APIError.from("FORBIDDEN", {
								code: "EMAIL_NOT_VERIFIED",
								message: `Please verify your email address to sign in. ${link}`,
							});
						}

						const emailHash = hashSignInEmail(email);
						const ip = getClientIpFromHeaders(ctx.headers);
						const deviceCookie = ctx.getCookie(KNOWN_DEVICE_COOKIE);
						// The hash this sign-in's password matched when its session was
						// created (password-reset.ts).
						const passwordHash = credentialHashOf(returned);
						const wasKnown = settings.newDeviceAlerts
							? await isKnownSignInClient({
									redis,
									email,
									emailHash,
									ip,
									deviceCookie,
									excludeSessionId: newSession.session.id,
									passwordFingerprint: passwordHash
										? passwordFingerprint(passwordHash)
										: undefined,
								})
							: true;
						if (tracking) {
							// A reset or change that landed while this sign-in ran means
							// it used the old password: answer like a wrong one and leave
							// no session that could vouch for the address.
							if (
								start !== undefined &&
								(await passwordSetSince(user.id, start))
							) {
								await ctx.context.internalAdapter.deleteSession(
									newSession.session.token,
								);
								deleteSessionCookie(ctx);
								throw APIError.from("UNAUTHORIZED", {
									code: "INVALID_EMAIL_OR_PASSWORD",
									message: "Invalid email or password",
								});
							}
							// One that lands after this check makes the entries written
							// here dead, since they carry the old password's fingerprint.
							if (passwordHash) {
								const value = await rememberSignInClient({
									redis,
									emailHash,
									ip,
									deviceCookie,
									passwordHash,
								});
								if (value) {
									ctx.setCookie(
										KNOWN_DEVICE_COOKIE,
										value,
										deviceCookieAttributes,
									);
								}
							}
						}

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
							)) !== null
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
						if (!email || isAPIError(ctx.context.returned)) {
							return;
						}
						await rememberPasswordSetter(ctx, email);
					}),
				},
				{
					matcher: (ctx) => ctx.path === "/reset-password",
					handler: createAuthMiddleware(async (ctx) => {
						const user = ctx.request ? resettingUsers.get(ctx.request) : null;
						if (!user || isAPIError(ctx.context.returned)) {
							return;
						}
						// The browser that completed the reset proved the mailbox,
						// so a flood on the email cannot lock its owner out.
						await rememberPasswordSetter(ctx, user.email);
					}),
				},
				{
					matcher: (ctx) => ctx.path === "/sign-up/email",
					handler: createAuthMiddleware(async (ctx) => {
						if (!options.isHosted) {
							return;
						}
						const body = ctx.body as SignUpBody | undefined;
						const email = normalizeSignInEmail(body?.email) ?? "";
						// A reserved-domain address must prove its mailbox whatever
						// the setting: an invite alone is not proof.
						if (!(await signUpHidesExistingAccounts(email))) {
							return;
						}
						const returned = ctx.context.returned;
						// No session cookie or bearer token for either answer: the
						// endpoint and the bearer plugin set them before this hook.
						ctx.context.responseHeaders?.delete("set-cookie");
						ctx.context.responseHeaders?.delete("set-auth-token");
						// Sign-up never issues a session while verification is
						// required, and answers an existing email exactly like a new
						// one, so the form no longer tells who has an account.
						if (
							isAPIError(returned) &&
							returned.body?.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"
						) {
							await spendAccountCreationSlot(
								getClientIpFromHeaders(ctx.headers),
							);
							await ctx.context.password.hash(body?.password ?? "");
							await padSignUpAnswer(ctx.request);
							// A Response, not ctx.json: that keeps the endpoint's 422.
							return signUpReply(body, email, randomUserId(ctx));
						}
						const newSession = ctx.context.newSession;
						if (!newSession || isAPIError(returned)) {
							return;
						}
						await ctx.context.internalAdapter.deleteSession(
							newSession.session.token,
						);
						await padSignUpAnswer(ctx.request);
						return signUpReply(
							body,
							email,
							newSession.user.id,
							newSession.user.createdAt,
						);
					}),
				},
			],
		},
	};
}
