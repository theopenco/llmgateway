import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { instrumentBetterAuth } from "@kubiks/otel-better-auth";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { bearer, deviceAuthorization } from "better-auth/plugins";
import { Redis } from "ioredis";

import {
	CONFIRMATION_NOTICE,
	confirmAddress,
	removeDeviceCodes,
} from "@/auth/confirm-address.js";
import { createAuthDatabase } from "@/auth/database.js";
import {
	MAX_PASSWORD_LENGTH,
	MIN_PASSWORD_LENGTH,
} from "@/auth/password-policy.js";
import { serializedPasswordReset } from "@/auth/password-reset.js";
import { getAuthSecret } from "@/auth/secret.js";
import {
	getSignInProviderId,
	requireSignInMethod,
	serializedDeviceAuthorization,
	serializedPasskey,
	serializedSocialSignIn,
	startedNewSession,
} from "@/auth/sign-in-methods.js";
import {
	signInProtection,
	signUpHidesExistingAccounts,
	VerificationEmailSkipped,
} from "@/auth/sign-in-protection.js";
import { signInRecorder } from "@/auth/sign-in-recorder.js";
import {
	resolveSignupApp,
	resolveSignupMethod,
	isSelfServeSignupMethod,
} from "@/auth/signup-method.js";
import { verificationCallback } from "@/auth/verification-callback.js";
import { captureAccountCreated } from "@/lib/account-created-event.js";
import { flagUserIfAbusiveIp } from "@/lib/account-risk.js";
import { getApiBaseUrl } from "@/lib/api-url.js";
import { runInBackground } from "@/lib/background-tasks.js";
import { skipIfChildSafetyRestricted } from "@/lib/child-safety-restriction.js";
import {
	isConfirmedByPasswordReset,
	isEmailConfirmed,
} from "@/lib/email-confirmed.js";
import { getGoogleSignInEmail } from "@/lib/google-sign-in.js";
import {
	isProviderSignInPath,
	rememberProviderSignIn,
} from "@/lib/recent-provider-sign-in.js";
import { parseReferralCookie } from "@/lib/referral-cookie.js";
import {
	asksForNewsletter,
	sendRequestedNewsletter,
} from "@/lib/signup-newsletter.js";
import {
	findVerifiedSsoProviderIdForDomain,
	mayOrganizationVouchFor,
} from "@/lib/sso-domain-verification.js";
import {
	isDomainOnSsoDomains,
	isSsoAssertedEmailTrusted,
} from "@/lib/sso-domains.js";
import {
	acceptOrganizationInvites,
	acceptPendingInvitesForUser,
} from "@/lib/team-invites.js";
import { isAdminAllowlistedEmail } from "@/middleware/admin.js";
import {
	getBlockedSignupCountries,
	isCountryBlocked,
} from "@/utils/country-blocking.js";
import { getOrCreateDefaultOrganization } from "@/utils/default-org.js";
import { notifyUserSignup } from "@/utils/discord.js";
import { getBlockedSignupEmailDomains } from "@/utils/email-domain-blocking.js";
import { validateEmail } from "@/utils/email-validation.js";
import {
	EmailTimeoutError,
	sendTransactionalEmail,
	isReservedEmailAddress,
} from "@/utils/email.js";
import { resolveSignupName } from "@/utils/infer-name.js";
import { getOrCreatePersonalOrg } from "@/utils/personal-org.js";
import { getCountryFromHeaders } from "@/utils/request-country.js";
import {
	autoJoinByEmailDomain,
	autoJoinSsoProviderOrganization,
} from "@/utils/sso-domain.js";

import { logAuditEvent } from "@llmgateway/audit";
import { and, db, eq, lt, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { accountBlockMessage } from "@llmgateway/shared/account-block";
import {
	getClientIpFromHeaders,
	getClientIpHeaderName,
	getIpRateLimitBucket,
} from "@llmgateway/shared/client-ip";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import { RESERVED_EMAIL_ERROR } from "@llmgateway/shared/unverified-accounts";

// True when the request body carries one of `fields` with a value that is
// present but not a string (absent and null are fine).
export function hasNonStringBodyField(
	body: unknown,
	fields: readonly string[],
): boolean {
	if (!body || typeof body !== "object") {
		return false;
	}
	const record = body as Record<string, unknown>;
	return fields.some((field) => {
		const value = record[field];
		return value !== undefined && value !== null && typeof value !== "string";
	});
}

const apiUrl = getApiBaseUrl();
const cookieDomain = process.env.COOKIE_DOMAIN ?? "localhost";
const uiUrl = process.env.UI_URL ?? "http://localhost:3002";
const codeUrl = process.env.CODE_URL ?? "http://localhost:3004";
const playgroundUrl = process.env.PLAYGROUND_URL ?? "http://localhost:3003";
const adminUrl = process.env.ADMIN_URL ?? "http://localhost:3006";
const airsideUrl = process.env.AIRSIDE_URL ?? "http://localhost:3007";
const originUrls =
	process.env.ORIGIN_URLS ??
	"http://localhost:3002,http://localhost:3003,http://localhost:3004,http://localhost:4002,http://localhost:3006,http://localhost:3007";
const isHosted = process.env.HOSTED === "true";

function assertSignupEmail(email: string): void {
	if (
		isHosted &&
		process.env.NODE_ENV === "production" &&
		isReservedEmailAddress(email)
	) {
		throw new APIError("BAD_REQUEST", RESERVED_EMAIL_ERROR);
	}
}

// SSO-only enforcement: returns true when the email's domain has an SSO
// connection marked `enforced`, meaning non-SSO sign-in must be rejected.
export async function isSSOEnforcedForEmail(
	email: string | null | undefined,
	database: Pick<typeof db, "query"> = db,
): Promise<boolean> {
	// Keep enforcement tied to the same flag that surfaces the SSO sign-in entry
	// point: with SSO_ENABLED off there's no way to sign in via SSO, so blocking
	// password/social/passkey would just lock the domain out entirely.
	if (process.env.SSO_ENABLED !== "true") {
		return false;
	}

	const domain = email?.trim().toLowerCase().split("@")[1];
	if (!domain || !email) {
		return false;
	}
	// No connection may serve an admin-allowlisted address without DNS proof,
	// so none may require SSO for it either.
	if (!mayOrganizationVouchFor(email)) {
		return false;
	}
	// Only a connection that proved it owns the domain may lock its users out of
	// password, social and passkey sign-in.
	const providers = await database.query.ssoProvider.findMany({
		where: { enforced: { eq: true }, domainVerified: { eq: true } },
		columns: { domain: true, organizationId: true },
	});
	// Match subdomains too: the connection routes, links and vouches for them.
	const matching = providers.filter(
		(provider) =>
			provider.organizationId && isDomainOnSsoDomains(domain, provider.domain),
	);
	if (!matching.length) {
		return false;
	}

	// Only an active, enterprise org can enforce SSO. A soft-deleted org can no
	// longer be managed to turn enforcement off, so a stale enforced row must not
	// keep blocking a domain's users forever.
	const orgs = await database.query.organization.findMany({
		where: {
			id: { in: [...new Set(matching.map((p) => p.organizationId as string))] },
		},
		columns: { id: true, status: true, plan: true, enterpriseFeatures: true },
	});
	return orgs.some(
		(org) =>
			org.status !== "deleted" && hasOrganizationEnterpriseFeature(org, "sso"),
	);
}

function ssoRequiredResponse(): Response {
	return new Response(
		JSON.stringify({
			error: "sso_required",
			message:
				"Your organization requires signing in with SSO. Use the “Sign in with SSO” option.",
		}),
		{
			status: 403,
			headers: { "Content-Type": "application/json" },
		},
	);
}

function matchesOrigin(
	url: string | null | undefined,
	appUrl: string,
): boolean {
	if (!url) {
		return false;
	}
	try {
		return new URL(url).origin === new URL(appUrl).origin;
	} catch {
		return false;
	}
}

function isCodeAppOrigin(url: string | null | undefined): boolean {
	return matchesOrigin(url, codeUrl);
}

function resolveCallbackBaseUrl(request?: Request): string {
	const originHeader =
		request?.headers.get("origin") ?? request?.headers.get("referer");
	if (isCodeAppOrigin(originHeader)) {
		return codeUrl;
	}
	if (matchesOrigin(originHeader, airsideUrl)) {
		return airsideUrl;
	}
	return uiUrl;
}

export const redisClient = new Redis({
	host: process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.REDIS_PORT) || 6379,
	password: process.env.REDIS_PASSWORD,
	// Must honour the same logical database as @llmgateway/cache: session and
	// rate-limit keys are named after fixed user ids, so without this every
	// parallel test worker shares them on database 0.
	db: Number(process.env.REDIS_DB) || 0,
});

redisClient.on("error", (err: unknown) =>
	logger.error(
		"Redis Client Error for auth",
		err instanceof Error ? err : new Error(String(err)),
	),
);

// Fixed-window counter for Better Auth's rate-limit `consume`. Increment and
// expiry must land together, and the TTL check repairs a counter left without
// expiry by an earlier failure — same idiom as
// apps/api/src/utils/public-rate-limit.ts (which imports redisClient from
// here, so the helper cannot be shared without a cycle).
const CONSUME_AUTH_RATE_LIMIT = `
local count = redis.call('incr', KEYS[1])
if count == 1 or redis.call('ttl', KEYS[1]) < 0 then
	redis.call('expire', KEYS[1], ARGV[1])
end
return {count, redis.call('ttl', KEYS[1])}
`;

// Better Auth limits reset requests per IP only, so a flood spread across many
// IPs could mail one inbox without bound and exhaust the Resend send rate.
// Reset links live as long as the window (Better Auth's 1h default), so a
// recipient capped by someone else's requests still holds a working link.
export const PASSWORD_RESET_EMAILS_PER_HOUR = 5;
const HOUR_SECONDS = 60 * 60;

export function getPasswordResetRecipientRateLimitKey(email: string) {
	const hash = createHash("sha256")
		.update(email.trim().toLowerCase())
		.digest("hex");
	return `auth:password-reset:recipient:${hash}`;
}

export async function consumePasswordResetEmailQuota(
	email: string,
): Promise<boolean> {
	try {
		const [count] = (await redisClient.eval(
			CONSUME_AUTH_RATE_LIMIT,
			1,
			getPasswordResetRecipientRateLimitKey(email),
			String(HOUR_SECONDS),
		)) as [number, number];
		return count <= PASSWORD_RESET_EMAILS_PER_HOUR;
	} catch (error) {
		logger.warn("Password reset recipient rate limit unavailable", {
			error: error instanceof Error ? error.message : String(error),
		});
		return true;
	}
}

export interface RateLimitConfig {
	keyPrefix: string;
	windowSizeMs: number;
	maxRequests: number;
}

export interface RateLimitResult {
	allowed: boolean;
	resetTime: number;
	remaining: number;
}

const SIGNUP_BACKOFF_BASE_MS = 60 * 1000;
const SIGNUP_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;

// Signup backoff: read, compare and record in one script so concurrent attempts
// from one IP cannot all see the pre-attempt state and pass. The delay starts
// at ARGV[2] and doubles per attempt, capped at ARGV[3].
// Returns {allowed, resetTime, attemptCount}.
const RECORD_SIGNUP_ATTEMPT = `
local last = tonumber(redis.call('get', KEYS[1]))
local attempts = tonumber(redis.call('get', KEYS[2])) or 0
local now = tonumber(ARGV[1])
local base = tonumber(ARGV[2])
local cap = tonumber(ARGV[3])
if last and attempts > 0 then
	local reset = last + math.min(base * 2 ^ (attempts - 1), cap)
	if now < reset then
		return {0, reset, attempts}
	end
end
attempts = attempts + 1
redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[4])
redis.call('set', KEYS[2], attempts, 'EX', ARGV[4])
return {1, now + math.min(base * 2 ^ (attempts - 1), cap), attempts}
`;

/**
 * Check and record signup attempt with exponential backoff
 * This applies to ALL signup attempts regardless of success/failure
 */
export async function checkAndRecordSignupAttempt(
	ipAddress: string,
): Promise<RateLimitResult> {
	const key = `signup_rate_limit:${ipAddress}`;
	const attemptsKey = `signup_rate_limit_attempts:${ipAddress}`;
	const now = Date.now();

	try {
		const [allowed, resetTime, attemptCount] = (await redisClient.eval(
			RECORD_SIGNUP_ATTEMPT,
			2,
			key,
			attemptsKey,
			String(now),
			String(SIGNUP_BACKOFF_BASE_MS),
			String(SIGNUP_BACKOFF_MAX_MS),
			// Keys outlive the longest delay so the count survives it.
			String(SIGNUP_BACKOFF_MAX_MS / 1000),
		)) as [number, number, number];

		if (allowed === 1) {
			logger.debug("Signup attempt recorded", {
				ipAddress,
				attemptCount,
				nextResetTime: resetTime,
			});
		}

		return {
			allowed: allowed === 1,
			resetTime,
			remaining: 0,
		};
	} catch (error) {
		logger.error(
			"Signup attempt check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return {
			allowed: true,
			resetTime: now,
			remaining: 0,
		};
	}
}

// Real users stay far below this per IP per day; credential stuffing from a
// small proxy pool sends thousands per IP while slipping under the short
// per-IP window.
export const SIGN_IN_DAILY_LIMIT = 100;
// A sign-up verification mail sent after the answer gives up after this long.
const BACKGROUND_MAIL_TIMEOUT_MS = 10_000;

/**
 * Sends a verification link and says whether the mail provider took it. Every
 * failure logs this one message with the flow it broke, so an outage can be
 * counted; the address stays out of it. A mail that timed out may still arrive.
 */
async function deliverVerificationEmail(
	flow: "sign-up" | "sign-in" | "resend",
	message: { to: string; subject: string; text: string },
): Promise<"sent" | "skipped" | "failed" | "timed-out"> {
	try {
		const sent = await sendTransactionalEmail({
			...message,
			logAs: { kind: "verification", flow },
			timeoutMs: BACKGROUND_MAIL_TIMEOUT_MS,
			strict: true,
		});
		return sent ? "sent" : "skipped";
	} catch (error) {
		logger.error("Verification email not sent", { flow });
		return error instanceof EmailTimeoutError ? "timed-out" : "failed";
	}
}
const DAY_SECONDS = 24 * 60 * 60;

/**
 * Whether a device authorization request carries a non-empty user_id, in the
 * parsed body or in the form-encoded body the plugin re-reads per RFC 8628.
 */
async function requestsDeviceCodeUserBinding(
	body: unknown,
	request: Request | undefined,
): Promise<boolean> {
	// Checked value by value: spreading a request-controlled array into push()
	// throws RangeError on very large inputs.
	const isSet = (value: unknown) =>
		value !== undefined && value !== null && value !== "";
	if (body && typeof body === "object" && "user_id" in body) {
		const value = (body as { user_id?: unknown }).user_id;
		if (Array.isArray(value) ? value.some(isSet) : isSet(value)) {
			return true;
		}
	}
	const contentType = request?.headers.get("content-type")?.toLowerCase() ?? "";
	if (request && contentType.includes("application/x-www-form-urlencoded")) {
		const form = new URLSearchParams(await request.clone().text());
		for (const [key, value] of form) {
			if (key === "user_id" && isSet(value)) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Count an email sign-in attempt against a fixed 24h window per IP.
 */
export async function recordDailySignInAttempt(
	ipAddress: string,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
	const key = `sign_in_daily:${ipAddress}`;
	try {
		const results = await redisClient
			.multi()
			.set(key, 0, "EX", DAY_SECONDS, "NX")
			.incr(key)
			.ttl(key)
			.exec();
		if (!results) {
			throw new Error("Sign-in rate limit transaction aborted");
		}
		// A failed command inside MULTI still resolves; surface it so the catch
		// below fails open instead of treating `undefined <= limit` as over cap.
		for (const [commandError] of results) {
			if (commandError) {
				throw commandError;
			}
		}
		const count = results[1][1] as number;
		const ttl = results[2][1] as number;
		return {
			allowed: count <= SIGN_IN_DAILY_LIMIT,
			retryAfterSeconds: ttl > 0 ? ttl : DAY_SECONDS,
		};
	} catch (error) {
		logger.error(
			"Sign-in daily limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Fail open so a Redis outage does not block every sign-in.
		return { allowed: true, retryAfterSeconds: 0 };
	}
}

/**
 * Self-serve accounts one IP may create per window: email sign-ups and social
 * (OAuth) sign-ups. SSO and SCIM provisioning are exempt, since a company's
 * users legitimately arrive from one office address. `SIGNUP_ACCOUNTS_PER_IP_LIMIT`
 * (default 5, 0 disables) and `SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS` (default 24).
 */
export function getSignupAccountsPerIpLimit(): {
	limit: number;
	windowSeconds: number;
} {
	const limit = readEnvNumber("SIGNUP_ACCOUNTS_PER_IP_LIMIT");
	const hours = readEnvNumber("SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS");
	return {
		// Only an explicit 0 disables; 0.5 must not round down to "off".
		limit:
			limit === undefined || limit < 0
				? 5
				: limit === 0
					? 0
					: Math.max(1, Math.floor(limit)),
		// Redis EXPIRE takes whole seconds.
		windowSeconds: Math.max(
			1,
			Math.round((hours !== undefined && hours > 0 ? hours : 24) * 60 * 60),
		),
	};
}

// A blank value is an unset variable, not 0: `Number("")` is 0, which would
// switch the cap off for a deployment that templates the variable empty.
function readEnvNumber(name: string): number | undefined {
	const value = process.env[name]?.trim();
	if (!value) {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** `?error=` code and JSON `code` of a sign-up rejected by the per-IP cap. */
export const SIGNUP_IP_LIMIT_ERROR_CODE = "signup_ip_limit";

// The OAuth callback is a browser navigation: Better Auth redirects to the page
// that started the flow with `?error=<code>` only when the error carries a
// code, and answers with bare JSON on the API host otherwise.
function accountCreationLimitError(retryAfterSeconds: number): APIError {
	return new APIError(
		"TOO_MANY_REQUESTS",
		{
			code: SIGNUP_IP_LIMIT_ERROR_CODE,
			message:
				"Too many accounts have been created from your network recently. Please try again later or contact support.",
		},
		{ "Retry-After": String(retryAfterSeconds) },
	);
}

/**
 * Count one self-serve account creation for `ipAddress` in a fixed window and
 * report whether it is within the per-IP limit. Unlike the exponential sign-up
 * backoff (attempts on /sign-up only), this counts accounts actually being
 * created, including OAuth sign-ups. A limit of 0 disables it.
 *
 * IPv6 counts per /64, the smallest block a subscriber controls. The window
 * starts at the first creation and is not extended by rejected attempts, so
 * retrying while over the cap cannot lock an address out for longer.
 *
 * The slot is taken before the INSERT so admission is atomic, and it is not
 * handed back: the auth adapter runs without transactions, so a later failure
 * leaves the user row in place, and only a failing INSERT itself (a same-email
 * race, a database error) spends a slot without an account.
 */
export async function recordAccountCreationForIp(
	ipAddress: string,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
	const { limit, windowSeconds } = getSignupAccountsPerIpLimit();
	if (limit === 0) {
		return { allowed: true, retryAfterSeconds: 0 };
	}
	try {
		const [count, ttl] = (await redisClient.eval(
			CONSUME_AUTH_RATE_LIMIT,
			1,
			`signup_accounts_per_ip:${getIpRateLimitBucket(ipAddress)}`,
			String(windowSeconds),
		)) as [number, number];
		return {
			allowed: count <= limit,
			// TTL rounds to 0 in a window's last half second; the script
			// always leaves an expiry, so that means "almost over".
			retryAfterSeconds: Math.max(ttl, 1),
		};
	} catch (error) {
		logger.error(
			"Per-IP account creation limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Fail open so a Redis outage does not block every sign-up.
		return { allowed: true, retryAfterSeconds: 0 };
	}
}

export interface ExponentialRateLimitConfig {
	keyPrefix: string;
	baseDelayMs: number;
	maxDelayMs: number;
}

/**
 * Exponential backoff rate limiting function using Redis
 * Each failed attempt increases the delay exponentially
 */
export async function checkExponentialRateLimit(
	identifier: string,
	config: ExponentialRateLimitConfig,
): Promise<RateLimitResult> {
	const key = `${config.keyPrefix}:${identifier}`;
	const attemptsKey = `${config.keyPrefix}_attempts:${identifier}`;
	const now = Date.now();

	try {
		// Get the last attempt time and attempt count
		const pipeline = redisClient.pipeline();
		pipeline.get(key);
		pipeline.get(attemptsKey);
		const results = await pipeline.exec();

		if (!results) {
			throw new Error("Redis pipeline execution failed");
		}

		const lastAttemptTime = results[0][1] as string | null;
		const attemptCount = parseInt((results[1][1] as string) || "0", 10);

		if (lastAttemptTime) {
			const lastTime = parseInt(lastAttemptTime, 10);
			const delayMs = Math.min(
				config.baseDelayMs * Math.pow(2, attemptCount - 1),
				config.maxDelayMs,
			);
			const resetTime = lastTime + delayMs;

			if (now < resetTime) {
				// Still rate limited
				logger.debug("Exponential rate limit check", {
					identifier,
					attemptCount,
					delayMs,
					allowed: false,
					resetTime,
					remaining: 0,
				});

				return {
					allowed: false,
					resetTime,
					remaining: 0,
				};
			}
		}

		// Allow the request and record the attempt
		const newAttemptCount = attemptCount + 1;
		const nextDelayMs = Math.min(
			config.baseDelayMs * Math.pow(2, newAttemptCount - 1),
			config.maxDelayMs,
		);
		const nextResetTime = now + nextDelayMs;

		// Update Redis with new attempt
		const updatePipeline = redisClient.pipeline();
		updatePipeline.set(key, now.toString());
		updatePipeline.set(attemptsKey, newAttemptCount.toString());
		updatePipeline.expire(key, Math.ceil(config.maxDelayMs / 1000));
		updatePipeline.expire(attemptsKey, Math.ceil(config.maxDelayMs / 1000));
		await updatePipeline.exec();

		logger.debug("Exponential rate limit check", {
			identifier,
			attemptCount: newAttemptCount,
			nextDelayMs,
			allowed: true,
			nextResetTime,
			remaining: 0,
		});

		return {
			allowed: true,
			resetTime: nextResetTime,
			remaining: 0,
		};
	} catch (error) {
		logger.error(
			"Exponential rate limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return {
			allowed: true,
			resetTime: now + config.baseDelayMs,
			remaining: 0,
		};
	}
}

/**
 * Reset exponential backoff for successful operations
 */
export async function resetExponentialRateLimit(
	identifier: string,
	config: ExponentialRateLimitConfig,
): Promise<void> {
	const key = `${config.keyPrefix}:${identifier}`;
	const attemptsKey = `${config.keyPrefix}_attempts:${identifier}`;

	try {
		const pipeline = redisClient.pipeline();
		pipeline.del(key);
		pipeline.del(attemptsKey);
		await pipeline.exec();

		logger.debug("Exponential rate limit reset", {
			identifier,
		});
	} catch (error) {
		logger.error(
			"Failed to reset exponential rate limit",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * Generic rate limiting function using sliding window with Redis
 * (kept for backward compatibility if needed elsewhere)
 */
export async function checkRateLimit(
	identifier: string,
	config: RateLimitConfig,
): Promise<RateLimitResult> {
	const key = `${config.keyPrefix}:${identifier}`;
	const now = Date.now();
	const windowStart = now - config.windowSizeMs;

	try {
		// First, clean up expired entries and count current requests
		const cleanupPipeline = redisClient.pipeline();
		cleanupPipeline.zremrangebyscore(key, 0, windowStart);
		cleanupPipeline.zcard(key);

		const cleanupResults = await cleanupPipeline.exec();

		if (!cleanupResults) {
			throw new Error("Redis pipeline execution failed");
		}

		// Get the count after removing expired entries
		const currentCount = (cleanupResults[1][1] as number) || 0;
		const allowed = currentCount < config.maxRequests;
		const remaining = Math.max(
			0,
			config.maxRequests - currentCount - (allowed ? 1 : 0),
		);
		const resetTime = now + config.windowSizeMs;

		// Only add the request if it's allowed
		if (allowed) {
			const addPipeline = redisClient.pipeline();
			addPipeline.zadd(key, now, now);
			addPipeline.expire(key, Math.ceil(config.windowSizeMs / 1000));
			await addPipeline.exec();
		}

		logger.debug("Rate limit check", {
			identifier,
			currentCount,
			maxRequests: config.maxRequests,
			allowed,
			remaining,
			resetTime,
		});

		return {
			allowed,
			resetTime,
			remaining,
		};
	} catch (error) {
		logger.error(
			"Rate limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return {
			allowed: true,
			resetTime: now + config.windowSizeMs,
			remaining: config.maxRequests - 1,
		};
	}
}

/**
 * Malformed JSON request bodies (almost always bot/scanner traffic hitting the
 * auth endpoints) make Better Auth throw a SyntaxError while parsing the body.
 * These are client errors, not server faults, so they should not be logged at
 * error severity where they trip production error alerting.
 */
export function isClientJsonError(message: string, args: unknown[]): boolean {
	const haystack = [
		message,
		...args.map((arg) =>
			arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg),
		),
	].join(" ");
	return /in JSON at position|after property value|Unexpected (?:token|end of JSON|non-whitespace)|is not valid JSON/i.test(
		haystack,
	);
}

/**
 * Better Auth logs failed OAuth callbacks at error severity even when the
 * failure is ordinary user state rather than a server fault. `signup_disabled`
 * is emitted every time someone uses social sign-in on a login page with an
 * email that has no account yet — expected, because both social providers run
 * with `disableImplicitSignUp: true` — and the UI turns it into a "sign up
 * instead?" prompt. `account_not_linked` is emitted when an OAuth or SSO email
 * matches an existing user that cannot be implicitly linked; the UI shows a
 * "sign in with your original method" message. `Change email is disabled.` is
 * a client calling Better Auth's built-in `/change-email`, which no app uses
 * (email changes go through `PATCH /user/me`). `State not found` and a
 * `state_not_found` parse failure mean the OAuth/SSO callback had no `state`
 * param at all (bots, hand-built URLs, provider errors without state).
 * Replayed or expired callbacks still carry `state` and surface as
 * `state_mismatch`, which stays at error. `Invalid callbackURL: <url>` (and
 * the redirect/errorCallback/newUserCallback variants) is the origin check
 * rejecting an untrusted redirect target with a 403 — open-redirect probes.
 * `Invalid origin` stays at error, since a missing trustedOrigins entry
 * breaks every sign-in, except for retired hosts that no longer serve an app:
 * only stale clients send those. Logging any of these at error severity only
 * trips production alerting.
 */
const clientAuthErrorMessages = new Set([
	"signup_disabled",
	"account_not_linked",
	"Change email is disabled.",
	"State not found",
]);

const untrustedRedirectUrlMessage =
	/^Invalid (?:callbackURL|redirectURL|errorCallbackURL|newUserCallbackURL): /;

const retiredOrigins = new Set([
	"https://playground.llmgateway.io",
	"https://code.llmgateway.io",
]);

const invalidOriginMessage = /^Invalid origin: (\S+)$/;

export function isClientAuthError(
	message: string,
	args: unknown[] = [],
): boolean {
	const text = message.trim();
	const rejectedOrigin = invalidOriginMessage.exec(text)?.[1];
	if (
		clientAuthErrorMessages.has(text) ||
		untrustedRedirectUrlMessage.test(text) ||
		(rejectedOrigin !== undefined && retiredOrigins.has(rejectedOrigin))
	) {
		return true;
	}
	return (
		text === "Failed to parse state" &&
		args.some(
			(arg) =>
				arg instanceof Error &&
				(arg as Error & { code?: unknown }).code === "state_not_found",
		)
	);
}

function extractLogExtra(args: unknown[]): object | undefined {
	const errArg = args.find((arg) => arg instanceof Error);
	if (errArg) {
		return errArg as Error;
	}
	const objArg = args.find((arg) => arg && typeof arg === "object");
	if (objArg) {
		return objArg as object;
	}
	// Keep scalar details such as the provider's `?error=` code.
	const rest = args.filter((arg) => arg !== undefined && arg !== null);
	return rest.length ? { details: rest } : undefined;
}

export const apiAuth: ReturnType<typeof instrumentBetterAuth> =
	instrumentBetterAuth(
		betterAuth({
			logger: {
				log: (
					level: "info" | "success" | "warn" | "error" | "debug",
					message: string,
					...args: unknown[]
				) => {
					if (message.startsWith("Sign-up attempt for existing email:")) {
						logger.info("[Better Auth] Sign-up attempt for existing email");
						return;
					}
					const text = `[Better Auth] ${message}`;
					const effectiveLevel =
						level === "error" &&
						(isClientJsonError(message, args) ||
							isClientAuthError(message, args))
							? "warn"
							: level;
					switch (effectiveLevel) {
						case "error":
							logger.error(text, ...args);
							break;
						case "warn":
							logger.warn(text, extractLogExtra(args));
							break;
						case "debug":
							logger.debug(text, extractLogExtra(args));
							break;
						default:
							logger.info(text, extractLogExtra(args));
					}
				},
			},
			advanced: {
				// Better Auth defaults to X-Forwarded-For and rejects a multi-hop
				// chain, which is what an appending load balancer always sends:
				// session IPs came out null and its rate limiter shared one bucket.
				ipAddress: {
					ipAddressHeaders: [getClientIpHeaderName()],
				},
				crossSubDomainCookies: {
					enabled: true,
					domain: cookieDomain,
				},
				defaultCookieAttributes: {
					domain: cookieDomain,
				},
				// Better Auth keeps OAuth state for 10 minutes but its signed `state`
				// cookie for 5: a provider round trip of 5 to 10 minutes then fails
				// with "State not persisted correctly"
				// (better-auth/better-auth#11012).
				cookies: {
					state: { attributes: { maxAge: 10 * 60 } },
				},
			},
			user: {
				additionalFields: {
					newsletterRequestedFor: {
						type: "string",
						required: false,
						// Only the create hook below sets it.
						input: false,
						returned: false,
					},
				},
			},
			databaseHooks: {
				user: {
					create: {
						// Caps self-serve accounts per client IP and window. Runs
						// where the user row is created, so every route that creates
						// one is covered: the email form, the OAuth callback and an
						// ID-token sign-in on /sign-in/social. SSO provisioning and
						// creations outside an auth route are exempt.
						before: async (
							user: { email: string },
							ctx?: {
								path?: string;
								body?: unknown;
								headers?: Headers;
								request?: Request;
							} | null,
						) => {
							// Stored with the new account itself, so a taken email costs
							// and changes nothing.
							const accepted = asksForNewsletter(ctx?.path, ctx?.body)
								? { data: { newsletterRequestedFor: user.email } }
								: undefined;
							if (
								process.env.NODE_ENV === "development" ||
								!isSelfServeSignupMethod(resolveSignupMethod(ctx?.path))
							) {
								return accepted;
							}
							assertSignupEmail(user.email);
							const ipAddress = getClientIpFromHeaders(
								ctx?.headers ?? ctx?.request?.headers,
							);
							if (!ipAddress) {
								return accepted;
							}
							const result = await recordAccountCreationForIp(ipAddress);
							if (!result.allowed) {
								logger.warn("Per-IP account creation limit reached", {
									ip: ipAddress,
									path: ctx?.path,
									retryAfterSeconds: result.retryAfterSeconds,
								});
								throw accountCreationLimitError(result.retryAfterSeconds);
							}
							return accepted;
						},
						// Counted here, not in the browser: the client event is lost
						// to blockers and OAuth redirects. The user id joins it to the
						// browser's person once the dashboard identifies them.
						after: async (
							user: { id: string },
							ctx?: {
								path?: string;
								params?: Record<string, string | undefined>;
								headers?: Headers;
							} | null,
						) => {
							// The provider's callback carries no app origin, only the
							// return URL saved when the flow started. Reading it must
							// never fail a sign-up.
							const oauthState = await getOAuthState().catch(() => null);
							captureAccountCreated(user.id, {
								method: resolveSignupMethod(ctx?.path, ctx?.params),
								app: resolveSignupApp(
									[
										oauthState?.callbackURL,
										ctx?.headers?.get("origin"),
										ctx?.headers?.get("referer"),
									],
									{
										gateway: uiUrl,
										devpass: codeUrl,
										lounge: playgroundUrl,
										airside: airsideUrl,
									},
								),
								country: getCountryFromHeaders(ctx?.headers),
							});
						},
					},
				},
			},
			session: {
				cookieCache: {
					enabled: false,
				},
				expiresIn: 60 * 60 * 24 * 30, // 30 days
				updateAge: 60 * 60 * 24, // 1 day (every 1 day the session expiration is updated)
			},
			basePath: "/auth",
			trustedOrigins: originUrls.split(","),
			// Callbacks whose state carries no per-flow errorCallbackURL (missing or
			// unreadable state) land here; the login page shows `?error=` as a
			// toast. Better Auth's default `/auth/error` redirects to this API's
			// root in production.
			onAPIError: {
				errorURL: `${uiUrl}/login`,
			},
			rateLimit: {
				customStorage: {
					consume: async (
						key: string,
						rule: { window: number; max: number },
					) => {
						const [count, ttl] = (await redisClient.eval(
							CONSUME_AUTH_RATE_LIMIT,
							1,
							`auth:rate-limit:${key}`,
							String(rule.window),
						)) as [number, number];
						if (count <= rule.max) {
							return { allowed: true, retryAfter: null };
						}
						return { allowed: false, retryAfter: ttl > 0 ? ttl : rule.window };
					},
				},
				customRules: {
					// Default is 3 per 10s; credential stuffing rotates IPs at about
					// one attempt per 5s each, under that limit.
					"/sign-in/email": { window: 60, max: 5 },
					"/device/code": { window: 60, max: 30 },
					"/device/token": { window: 60, max: 120 },
					"/device": { window: 60, max: 30 },
					"/device/approve": { window: 60, max: 30 },
					"/device/deny": { window: 60, max: 30 },
				},
			},
			plugins: [
				serializedPasswordReset({
					consumeEmailQuota: consumePasswordResetEmailQuota,
				}),
				serializedSocialSignIn(),
				bearer(),
				serializedDeviceAuthorization(
					deviceAuthorization({
						verificationUri: `${uiUrl}/connect/device`,
						expiresIn: "10m",
						interval: "5s",
						validateClient: (clientId) =>
							["llmgateway-cli", "llmgateway-lounge-ios"].includes(clientId),
						onDeviceAuthRequest: async () => {
							await db
								.delete(tables.deviceCode)
								.where(lt(tables.deviceCode.expiresAt, new Date()));
						},
					}),
				),
				serializedPasskey(
					passkey({
						rpID: process.env.PASSKEY_RP_ID ?? "localhost",
						rpName: process.env.PASSKEY_RP_NAME ?? "LLMGateway",
						// Accept passkey ceremonies from the main dashboard, the DevPass
						// (code) app, the admin dashboard and the Airside provider portal,
						// which all share the same registrable rpID. Passkeys are
						// registered on the main dashboard; listing the other origins lets
						// users reuse them to sign in there.
						origin: [uiUrl, codeUrl, adminUrl, airsideUrl],
					}),
				),
				sso({
					// This app uses a custom organization model (userOrganization),
					// not Better Auth's organization plugin, so SSO login must not
					// auto-provision orgs. With provisioning disabled and no
					// organization plugin registered, the plugin only touches the
					// ssoProvider/user/account models. Org membership is provisioned
					// via SCIM (see routes/scim.ts) or JIT-joined to the connection's
					// org in the post-sign-in hook below.
					organizationProvisioning: { disabled: true },
					// Adds `domainVerified` to the plugin's ssoProvider model. The SAML
					// callback treats a provider as trusted for implicit account linking
					// only when `domainVerified` is true and the asserted email is on
					// the connection's domain — without this, SCIM-provisioned users can
					// never complete their first SAML login (`account_not_linked`). It
					// also makes SAML sign-in reject unverified providers outright, so
					// registration stamps `domainVerified: true` (see routes/sso.ts)
					// instead of using the plugin's DNS-TXT verification flow.
					domainVerification: { enabled: true },
					// The connection can know a login by a lasting id and assert another
					// address than the account's. An invitation to it counts, too.
					provisionUserOnEveryLogin: true,
					provisionUser: async ({ user, userInfo, provider }) => {
						const connection = await db.query.ssoProvider.findFirst({
							where: { providerId: { eq: provider.providerId } },
						});
						const asserted: unknown = userInfo.email;
						const loginEmail =
							typeof asserted === "string" ? asserted.toLowerCase() : null;
						if (
							connection?.organizationId &&
							loginEmail &&
							loginEmail !== user.email &&
							isSsoAssertedEmailTrusted(connection, loginEmail) &&
							mayOrganizationVouchFor(loginEmail)
						) {
							await acceptOrganizationInvites(connection.organizationId, {
								id: user.id,
								email: user.email,
								loginEmail,
							});
						}
					},
				}),
				// Registered after the app's plugins so its hooks run after the app's
				// own.
				signInProtection({
					redis: redisClient,
					isHosted,
					uiUrl,
					cookieDomain,
					secureCookies: (apiUrl || "").startsWith("https://"),
					consumeAccountCreationSlot: recordAccountCreationForIp,
					accountCreationLimitError,
				}),
				// Last: it records only what every hook above accepted.
				signInRecorder(),
			],
			emailAndPassword: {
				enabled: true,
				// Sign-in protection hooks /reset-password itself: it lifts the
				// backoff, invalidates device cookies and trusts the resetting browser.
				revokeSessionsOnPasswordReset: true,
				// Enforced on sign-up/reset/change/set-password only, never on
				// sign-in, so existing accounts with shorter passwords keep working.
				minPasswordLength: MIN_PASSWORD_LENGTH,
				maxPasswordLength: MAX_PASSWORD_LENGTH,
				sendResetPassword: async ({
					user,
					url,
				}: {
					user: { id: string; email: string; name?: string | null };
					url: string;
					token: string;
				}) => {
					const account = await db.query.user.findFirst({
						where: { id: user.id },
						columns: { email: true, emailVerified: true, status: true },
					});
					const removalNotice =
						account && isConfirmedByPasswordReset(account)
							? `

Setting a new password also confirms this email address. It signs out every device and removes the other sign-in methods of the account: passkeys and linked logins such as Google, GitHub or SSO. You have to add them again afterwards: passkeys in the dashboard, linked logins by signing in with one that uses this email address. If your company's SSO does not accept this email address, an administrator first has to add and verify its domain on the SSO connection.

Your API keys stay active. Review them in the dashboard after you sign in. Also review the members of your organization: people who were added before stay members.`
							: "";
					const text = `Hey${user.name ? ` ${user.name}` : ""},

We received a request to reset the password for your LLM Gateway account.

Click the link below to set a new password — it expires in 1 hour:

${url}${removalNotice}

If you didn't request this, you can safely ignore this email. Your password won't change.

— The LLM Gateway Team`.trim();

					if (process.env.NODE_ENV !== "production") {
						const redactedUrl = url.replace(
							/\/reset-password\/[^/?#]+/,
							"/reset-password/<redacted-token>",
						);
						logger.info("Password reset link generated (dev only)", {
							email: user.email,
							redactedUrl,
						});
					}

					try {
						await sendTransactionalEmail({
							to: user.email,
							subject: "Reset your LLM Gateway password",
							text,
							timeoutMs: 15000,
							strict: true,
							logSafe: true,
						});
					} catch (error) {
						logger.error(
							"Failed to send password reset email",
							error instanceof Error ? error : new Error(String(error)),
							{ email: user.email },
						);
						throw new Error(
							"Failed to send password reset email. Please try again.",
						);
					}
				},
			},
			baseURL: apiUrl || "http://localhost:4002",
			secret: getAuthSecret(),
			database: createAuthDatabase(db),
			socialProviders: {
				// Social sign-in must never silently create an account: the login
				// pages ask the user to confirm first and retry with
				// `requestSignUp: true`, which the signup pages send from the start.
				...(process.env.GITHUB_CLIENT_ID && {
					github: {
						clientId: process.env.GITHUB_CLIENT_ID,
						clientSecret: process.env.GITHUB_CLIENT_SECRET!,
						disableImplicitSignUp: true,
					},
				}),
				...(process.env.GOOGLE_CLIENT_ID && {
					google: {
						clientId: process.env.GOOGLE_CLIENT_ID,
						clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
						disableImplicitSignUp: true,
					},
				}),
			},
			emailVerification: isHosted
				? {
						sendOnSignUp: true,
						autoSignInAfterVerification: true,
						afterEmailVerification: async (
							user: {
								id: string;
								email: string;
								name?: string | null;
							},
							request?: Request,
						) => {
							sendRequestedNewsletter(user.id);

							// The email is now proven to belong to this user, so honor any
							// team invitations that were waiting on the address. The next
							// sign-in tries again if this fails; the steps below run once.
							try {
								await acceptPendingInvitesForUser({
									id: user.id,
									email: user.email,
								});
							} catch (error) {
								logger.error(
									"Accepting invites of a confirmed address failed",
									error instanceof Error ? error : new Error(String(error)),
								);
							}

							// Throwaway accounts are routinely registered from a clean
							// address and only activated from the abusive one, so the
							// verification click is checked as well as the sign-up.
							await flagUserIfAbusiveIp({
								userId: user.id,
								source: "email_verification",
								headers: request?.headers,
							});

							// Send Discord notification for new verified signup
							await notifyUserSignup(
								user.email,
								user.name,
								"Email",
								getCountryFromHeaders(request?.headers),
							);
						},
						sendVerificationEmail: async (
							{
								user,
								token,
								url: verificationUrl,
							}: {
								user: { id: string; email: string; name?: string | null };
								token: string;
								url: string;
							},
							request?: Request,
						) => {
							const callbackBase = resolveCallbackBaseUrl(request);
							const callback = verificationCallback(
								verificationUrl,
								callbackBase,
							);
							const url = `${apiUrl}/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent(callback)}`;

							if (process.env.NODE_ENV === "development") {
								const previewPath = join(
									tmpdir(),
									"llmgateway-verify-" + randomUUID() + ".txt",
								);
								await writeFile(previewPath, url, { flag: "wx", mode: 0o600 });
								logger.info("Verification email preview (not sent)", {
									previewPath,
								});
							}
							const path = request ? new URL(request.url).pathname : "";
							const failed = () =>
								new APIError("SERVICE_UNAVAILABLE", {
									message:
										"We could not send the verification email. Please try again in a few minutes.",
								});

							// Sign-in protection asks existing accounts to verify before
							// a session; they get a sign-in mail, not the welcome.
							if (path.endsWith("/sign-in/email")) {
								const result = await deliverVerificationEmail("sign-in", {
									to: user.email,
									subject: "Verify your email to sign in to LLM Gateway",
									text: `Hey${user.name ? ` ${user.name}` : ""},

Your LLM Gateway account was just signed in to with your password. To finish signing in, verify your email address:

${url}

${CONFIRMATION_NOTICE}

If this wasn't you, someone else knows your password. Reset it now at ${uiUrl}/forgot-password; resetting signs out every session.

— The LLM Gateway Team`,
								});
								if (result === "timed-out") {
									throw new EmailTimeoutError("Sign-in mail timed out");
								}
								if (result === "skipped") {
									throw new VerificationEmailSkipped();
								}
								if (result === "failed") {
									throw failed();
								}
								return;
							}

							const text = `Hey${user.name ? ` ${user.name}` : ""}!

Welcome to LLM Gateway — glad to have you here.

First things first, verify your email by clicking the link below:

${url}

${CONFIRMATION_NOTICE}

Quick question — what made you sign up? We'd love to know what you're building or what caught your eye. Just hit reply and let us know.

Also, if you're interested in free credits to get started, reply to this email and we'll hook you up.

If you didn't create this account, feel free to ignore this.

Cheers,
The LLM Gateway Team`.trim();

							const message = {
								to: user.email,
								subject: "Welcome to LLM Gateway — verify your email",
								text,
							};
							if (path.endsWith("/sign-up/email")) {
								// The account exists either way and can ask for another
								// link, so a refused mail never fails the sign-up. While
								// sign-up hides existing accounts, a new email must take
								// as long as a taken one whatever the mail provider does:
								// send in the background (shutdown waits for it).
								const send = () => deliverVerificationEmail("sign-up", message);
								if (await signUpHidesExistingAccounts(user.email)) {
									runInBackground("sign-up verification email", send);
								} else {
									await send();
								}
								return;
							}
							// Only the signed-in owner learns that the mail failed.
							// Without a session just an existing, unverified address
							// sends one, so neither the answer nor its delay may
							// depend on the delivery.
							const session = request
								? await apiAuth.api.getSession({ headers: request.headers })
								: null;
							const send = () => deliverVerificationEmail("resend", message);
							if (session?.user.id !== user.id) {
								runInBackground("verification email", send);
								return;
							}
							const result = await send();
							if (result === "skipped") {
								throw new APIError(
									"BAD_REQUEST",
									process.env.NODE_ENV === "development"
										? {
												code: "verification_preview",
												message:
													"No email was sent. See the API log for the local verification preview.",
											}
										: RESERVED_EMAIL_ERROR,
								);
							}
							if (result !== "sent") {
								throw failed();
							}
						},
					}
				: {
						sendOnSignUp: false,
						autoSignInAfterVerification: false,
					},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					// This hook runs before Better Auth validates the body, so a
					// non-string `email`/`domain` (e.g. an array or object) would crash
					// the string handling below with a 500. Reject it as a bad request.
					if (hasNonStringBodyField(ctx.body, ["email", "domain"])) {
						return new Response(
							JSON.stringify({
								error: "invalid_request",
								message: "Invalid request body.",
							}),
							{
								status: 400,
								headers: { "Content-Type": "application/json" },
							},
						);
					}

					if (
						ctx.path === "/change-password" &&
						ctx.body &&
						typeof ctx.body === "object"
					) {
						const body = ctx.body as { revokeOtherSessions?: boolean };
						body.revokeOtherSessions = true;
					}

					// Better Auth's device authorization endpoint accepts an optional
					// user_id that pre-binds the new code to that user. The endpoint is
					// unauthenticated and our clients never send it, so a caller could
					// bind codes to arbitrary users (and an unknown id fails the foreign
					// key with a 500). Reject it before the plugin sees it.
					if (
						ctx.path === "/device/code" &&
						(await requestsDeviceCodeUserBinding(ctx.body, ctx.request))
					) {
						return new Response(
							JSON.stringify({
								error: "invalid_request",
								error_description: "user_id is not supported",
							}),
							{
								status: 400,
								headers: {
									"Content-Type": "application/json",
									"Cache-Control": "no-store",
								},
							},
						);
					}

					if (ctx.path === "/sign-in/email") {
						const signInIp = getClientIpFromHeaders(ctx.headers);
						if (signInIp) {
							const { allowed, retryAfterSeconds } =
								await recordDailySignInAttempt(signInIp);
							if (!allowed) {
								return new Response(
									JSON.stringify({
										error: "too_many_requests",
										message:
											"Too many sign-in attempts from this network. Please try again later.",
										retryAfter: retryAfterSeconds,
									}),
									{
										status: 429,
										headers: {
											"Content-Type": "application/json",
											"Retry-After": retryAfterSeconds.toString(),
										},
									},
								);
							}
						}
					}

					// Email sign-in checks the status only once the password is
					// right (the `after` hook below), so a wrong password cannot
					// tell a deactivated account from a missing one.
					if (
						ctx.path.startsWith("/sign-in") &&
						ctx.path !== "/sign-in/email"
					) {
						const body = ctx.body as { email?: string } | undefined;
						const email = body?.email?.trim().toLowerCase();
						if (email) {
							const existingUser = await db.query.user.findFirst({
								where: { email: { eq: email } },
								columns: { status: true, blockReason: true },
							});
							if (existingUser?.status === "deactivated") {
								return new Response(
									JSON.stringify({
										error: "account_deactivated",
										message: accountBlockMessage(existingUser.blockReason),
									}),
									{
										status: 403,
										headers: { "Content-Type": "application/json" },
									},
								);
							}
						}
					}

					// SP-initiated SSO by email: Better Auth resolves the connection by
					// the email's domain and takes the first row that matches, verified
					// or not. Pin it to the verified connection that owns the domain so
					// an unverified claim on the same domain can't shadow it.
					if (
						ctx.path === "/sign-in/sso" &&
						ctx.body &&
						typeof ctx.body === "object"
					) {
						const body = ctx.body as {
							email?: string;
							domain?: string;
							providerId?: string;
							organizationSlug?: string;
						};
						const domain = body.domain ?? body.email?.split("@")[1];
						if (!body.providerId && !body.organizationSlug && domain) {
							const providerId =
								await findVerifiedSsoProviderIdForDomain(domain);
							if (providerId) {
								body.providerId = providerId;
							}
						}
					}

					// SSO-only enforcement for password sign-in/sign-up. Social and
					// passkey flows don't expose the email here; they are caught in the
					// `after` hook once the session (and user email) exist.
					if (ctx.path === "/sign-in/email" || ctx.path === "/sign-up/email") {
						const body = ctx.body as { email?: string } | undefined;
						if (await isSSOEnforcedForEmail(body?.email)) {
							return ssoRequiredResponse();
						}
					}

					const ipAddress = getClientIpFromHeaders(ctx.headers) ?? "unknown";

					// Block sign-ups from the countries configured in the admin
					// dashboard, using the country reported by the load balancer.
					// Sign-in stays open so
					// existing accounts keep working. Social sign-up goes through
					// /sign-in/social with `requestSignUp: true` (both social providers
					// run with disableImplicitSignUp), so match that too.
					const isSignupAttempt =
						ctx.path.startsWith("/sign-up") ||
						(ctx.path === "/sign-in/social" &&
							(ctx.body as { requestSignUp?: boolean } | undefined)
								?.requestSignUp === true);
					if (isSignupAttempt) {
						const blockedCountries = await getBlockedSignupCountries();
						const country = blockedCountries.length
							? getCountryFromHeaders(ctx.headers)
							: undefined;
						// An undetectable country never blocks, so surface it: with a
						// blocklist configured it means the load balancer geo header is missing.
						if (blockedCountries.length && !country) {
							logger.warn("Signup country could not be determined", {
								ip: ipAddress,
								path: ctx.path,
							});
						}
						if (isCountryBlocked(country, blockedCountries)) {
							logger.warn("Signup blocked by country policy", {
								ip: ipAddress,
								country,
								path: ctx.path,
							});
							return new Response(
								JSON.stringify({
									error: "signup_not_available",
									message: "Sign-ups are not available in your region.",
								}),
								{
									status: 403,
									headers: { "Content-Type": "application/json" },
								},
							);
						}
					}

					// Apply name fallback for email/password signup before user creation
					if (ctx.path.startsWith("/sign-up/email")) {
						const body = ctx.body as
							{ email?: string; name?: string | null } | undefined;
						if (body?.email) {
							assertSignupEmail(body.email);
							body.name = resolveSignupName(body.name, body.email);
						}
					}

					// Check and record rate limit for ALL signup attempts (skip in development)
					if (
						ctx.path.startsWith("/sign-up") &&
						process.env.NODE_ENV !== "development"
					) {
						// Check and record signup attempt with exponential backoff
						const rateLimitResult =
							await checkAndRecordSignupAttempt(ipAddress);

						if (!rateLimitResult.allowed) {
							logger.warn("Signup rate limit exceeded", {
								ip: ipAddress,
								resetTime: new Date(rateLimitResult.resetTime),
							});

							const retryAfterSeconds = Math.ceil(
								(rateLimitResult.resetTime - Date.now()) / 1000,
							);

							const minutes = Math.ceil(retryAfterSeconds / 60);
							const hours = Math.floor(minutes / 60);
							const displayMinutes = minutes % 60;

							let timeMessage = "";
							if (hours > 0) {
								timeMessage = `${hours}h ${displayMinutes}m`;
							} else {
								timeMessage = `${minutes}m`;
							}

							return new Response(
								JSON.stringify({
									error: "too_many_requests",
									message: `Too many signup attempts. Please try again in ${timeMessage}.`,
									retryAfter: retryAfterSeconds,
								}),
								{
									status: 429,
									headers: {
										"Content-Type": "application/json",
										"Retry-After": retryAfterSeconds.toString(),
									},
								},
							);
						}

						// Validate email for blocked domains and + sign (only in HOSTED mode)
						if (isHosted) {
							const body = ctx.body as { email?: string } | undefined;
							if (body?.email) {
								const emailValidation = validateEmail(
									body.email,
									await getBlockedSignupEmailDomains(),
								);
								if (!emailValidation.valid) {
									logger.warn("Signup blocked due to invalid email", {
										ip: ipAddress,
										reason: emailValidation.reason,
									});

									return new Response(
										JSON.stringify({
											error: "invalid_email",
											message: emailValidation.message,
										}),
										{
											status: 400,
											headers: {
												"Content-Type": "application/json",
											},
										},
									);
								}
							}
						}
					}
					// eslint-disable-next-line no-useless-return
					return;
				}),
				after: createAuthMiddleware(async (ctx) => {
					// Prefill the username on the IdP sign-in page for SP-initiated SAML.
					// The SSO plugin only forwards `loginHint` on its OIDC path; for SAML
					// it returns the redirect URL untouched. Microsoft Entra ID (and other
					// IdPs that support it) honor a `login_hint` query param on the SAML2
					// SSO URL, so append the email the user already typed. Scoped to the
					// SAML redirect binding via the `SAMLRequest` param; a stray
					// `login_hint` is ignored by IdPs that don't support it.
					if (ctx.path === "/sign-in/sso") {
						const returned = ctx.context.returned;
						const email = (ctx.body as { email?: string } | undefined)?.email
							?.trim()
							.toLowerCase();
						if (
							email &&
							returned &&
							typeof returned === "object" &&
							"url" in returned &&
							typeof returned.url === "string" &&
							returned.url.includes("SAMLRequest")
						) {
							const url = new URL(returned.url);
							url.searchParams.set("login_hint", email);
							ctx.context.returned = { ...returned, url: url.toString() };
						}
					}

					// Signing out everywhere also ends the device codes those sessions approved.
					if (
						(ctx.path === "/revoke-sessions" ||
							ctx.path === "/revoke-other-sessions") &&
						ctx.context.session &&
						!(ctx.context.returned instanceof APIError)
					) {
						await removeDeviceCodes(db, ctx.context.session.user.id);
					}

					// Create default org/project for first-time sessions (email signup or first social sign-in)
					const newSession = ctx.context.newSession;
					if (!newSession?.user) {
						return;
					}
					await requireSignInMethod(ctx, newSession);

					const userId = newSession.user.id;

					const dbUser = await db.query.user.findFirst({
						where: { id: { eq: userId } },
						columns: {
							status: true,
							blockReason: true,
							name: true,
							email: true,
							newsletterRequestedFor: true,
						},
					});

					if (dbUser && !dbUser.name?.trim() && dbUser.email) {
						const inferredName = resolveSignupName(null, dbUser.email);
						if (inferredName) {
							await db
								.update(tables.user)
								.set({ name: inferredName })
								.where(eq(tables.user.id, userId));
							newSession.user.name = inferredName;
						}
					}

					if (dbUser?.status === "deactivated") {
						await db
							.delete(tables.session)
							.where(eq(tables.session.userId, userId));
						return new Response(
							JSON.stringify({
								error: "account_deactivated",
								message: accountBlockMessage(dbUser.blockReason),
							}),
							{
								status: 403,
								headers: { "Content-Type": "application/json" },
							},
						);
					}

					// An account without a password proves itself with this when it
					// corrects its email address (lib/email-change.ts).
					const signInProviderId = await getSignInProviderId(ctx);
					if (
						!newSession.user.emailVerified &&
						signInProviderId &&
						isProviderSignInPath(ctx.path)
					) {
						await rememberProviderSignIn(
							redisClient,
							newSession.session.id,
							signInProviderId,
						);
					}

					// Audit enterprise SSO sign-ins. These arrive on the plugin's
					// `/sso/...` callback paths; resolve the org from the connection that
					// signed the user in, so another linked one cannot stand in for it.
					// Logged before the org auto-creation early-returns below so every
					// SSO login is recorded. The resolved provider is reused below to
					// JIT-join its org and to decide whether the IdP-asserted email can
					// be trusted.
					let ssoProvider: {
						id: string;
						providerId: string;
						organizationId: string | null;
						domain: string;
						domainVerified: boolean;
					} | null = null;
					if (ctx.path.startsWith("/sso/") && signInProviderId) {
						const provider = await db.query.ssoProvider.findFirst({
							where: { providerId: signInProviderId },
							columns: {
								id: true,
								providerId: true,
								organizationId: true,
								domain: true,
								domainVerified: true,
							},
						});
						ssoProvider = provider ?? null;
						if (provider?.organizationId) {
							const organization = await db.query.organization.findFirst({
								where: { id: { eq: provider.organizationId } },
								columns: {
									id: true,
									plan: true,
									status: true,
									enterpriseFeatures: true,
								},
							});
							if (
								!organization ||
								organization.status === "deleted" ||
								!hasOrganizationEnterpriseFeature(organization, "sso")
							) {
								await db
									.delete(tables.session)
									.where(eq(tables.session.id, newSession.session.id));
								return new Response(
									JSON.stringify({
										error: "enterprise_license_required",
										message: "SSO is not included in this enterprise plan",
									}),
									{
										status: 403,
										headers: { "Content-Type": "application/json" },
									},
								);
							}
							await logAuditEvent({
								organizationId: provider.organizationId,
								userId,
								action: "sso.sign_in",
								resourceType: "sso_session",
								resourceId: provider.id,
								metadata: {
									resourceName: provider.providerId,
									targetUserId: userId,
									targetUserEmail: newSession.user.email,
								},
							});
						}
					}

					// An org runs its own IdP, which can assert any email (including
					// one at another company's domain). Only emails on the connection's
					// DNS-verified domains are the org's to vouch for; an off-domain
					// assertion must not verify the email or accept invites sent to
					// it, or a later social sign-in by the real owner would link into
					// this IdP-created account.
					const ssoEmailTrusted = isSsoAssertedEmailTrusted(
						ssoProvider,
						newSession.user.email,
					);
					if (ssoProvider && !ssoEmailTrusted) {
						logger.warn(
							"SSO login asserted an email outside the connection's verified domains",
							{ userId, providerId: ssoProvider.providerId },
						);
					}

					// Neither verify nor sign in to an admin-allowlisted account through
					// a connection whose domains need no DNS proof. Undo the link too.
					if (ssoProvider && !mayOrganizationVouchFor(newSession.user.email)) {
						const { providerId } = ssoProvider;
						await db.transaction(async (tx) => {
							await tx
								.delete(tables.session)
								.where(eq(tables.session.id, newSession.session.id));
							await tx
								.delete(tables.account)
								.where(
									and(
										eq(tables.account.userId, userId),
										eq(tables.account.providerId, providerId),
									),
								);
						});
						logger.warn("Refused SSO sign-in to an admin-allowlisted address", {
							userId,
							providerId,
						});
						return new Response(
							JSON.stringify({
								error: "sso_admin_address",
								message:
									"This account cannot sign in through an organization's SSO connection",
							}),
							{ status: 403, headers: { "Content-Type": "application/json" } },
						);
					}

					// SSO-only enforcement catch-all: reject any session created through
					// a non-SSO flow (password, social, passkey) for an enforced domain.
					// SSO logins arrive on the plugin's `/sso/...` callback paths, which
					// are allowed. Runs before org auto-creation so blocked sign-ins
					// don't leave orphaned orgs.
					if (
						!ctx.path.startsWith("/sso/") &&
						// These routes continue an authenticated session. Device
						// verification can refresh the browser session before approval;
						// token exchange derives from that explicitly approved session.
						![
							"/get-session",
							"/device",
							"/device/approve",
							"/device/deny",
							"/device/token",
						].includes(ctx.path) &&
						(await isSSOEnforcedForEmail(dbUser?.email))
					) {
						// Delete only the session this blocked attempt just created — not
						// every session for the user — so a rejected social/passkey login
						// doesn't also sign them out of valid SSO sessions elsewhere.
						await db
							.delete(tables.session)
							.where(eq(tables.session.id, newSession.session.id));
						return ssoRequiredResponse();
					}

					// Runs before the early returns below so returning users are covered
					// too. Enterprise SSO logins arrive on the plugin's `/sso/...` callback
					// paths. When the asserted email is on the connection's verified
					// domain the org controls that mailbox, so treat it as verified —
					// otherwise they'd be stuck behind the "verify your email" banner
					// despite never using a password. The plugin defaults
					// `emailVerified` to false because Entra/Okta don't send an
					// email-verified claim. Off-domain emails stay unverified: the IdP
					// can assert any address, and a verified email would let the real
					// owner's later social sign-in implicitly link into this account.
					// An SSO path that only refreshed an earlier session confirms nothing.
					if (
						ctx.path.startsWith("/sso/") &&
						ssoProvider &&
						ssoEmailTrusted &&
						!newSession.user.emailVerified &&
						(await startedNewSession(ctx, newSession.session.token))
					) {
						const { providerId } = ssoProvider;
						const { email } = newSession.user;
						const confirmed = await db.transaction(
							async (tx) =>
								await confirmAddress(tx, userId, email, {
									providerId,
									sessionId: newSession.session.id,
								}),
						);
						if (confirmed) {
							newSession.user.emailVerified = true;
							logger.info("Automatically verified email for SSO user", {
								userId,
							});
						}
					}

					// Self-hosted sign-ups, which confirm no address, an address
					// confirmed just above, and what an earlier confirmation could not
					// send. An unconfirmed address of a hosted account gets nothing.
					if (dbUser?.newsletterRequestedFor) {
						sendRequestedNewsletter(userId);
					}

					// Auto-accept pending team invites once the email is trustworthy:
					// verified (email/social flows), asserted by the IdP on one of the
					// connection's verified domains (SSO callback paths), or self-hosted
					// (emails are auto-verified below, except admin-allowlisted ones).
					// Runs before the default-org logic so invited users join their
					// team's org instead of getting a personal default org.
					if (
						isEmailConfirmed(newSession.user) ||
						(ctx.path.startsWith("/sso/") && ssoEmailTrusted)
					) {
						await acceptPendingInvitesForUser({
							id: userId,
							email: newSession.user.email,
						});
					}

					// Check if the user already has any active organizations
					const userOrganizations = await db.query.userOrganization.findMany({
						where: {
							userId,
						},
						with: {
							organization: true,
						},
					});

					const activeOrganizations = userOrganizations.filter(
						(uo) => uo.organization?.status !== "deleted",
					);
					const hadActiveDashboardOrganization = activeOrganizations.some(
						(uo) => uo.organization?.kind === "default",
					);
					const hasActivePersonalOrganization = activeOrganizations.some(
						(uo) => uo.organization?.kind === "devpass",
					);

					// Enterprise SSO JIT join: a user signing in through an org's SSO
					// connection was vouched for by that org's IdP, so add them to the
					// org as a developer instead of stranding them in a fresh personal
					// "Default Organization". This holds for off-domain emails too: the
					// org decides who joins its own org; only trust in the email itself
					// (verification, other orgs' invites) is gated on `ssoEmailTrusted`.
					// Orgs using SCIM already have the membership, making this a no-op.
					// Never fatal to login.
					let autoJoinedOrgId: string | null = null;
					if (ssoProvider?.organizationId && dbUser?.email) {
						try {
							autoJoinedOrgId = await autoJoinSsoProviderOrganization({
								userId,
								email: dbUser.email,
								name: dbUser.name,
								organizationId: ssoProvider.organizationId,
								ssoProviderId: ssoProvider.providerId,
							});
						} catch (error) {
							logger.error("SSO organization auto-join failed", error);
						}
					}

					// Google SSO domain auto-join: if this user signed in with Google and
					// both that login's address and their verified email are on an
					// enterprise org's configured SSO domain, add them to that org as a
					// developer. A successful join gives them an active dashboard org, so
					// the default-org creation below is skipped (no redundant personal
					// "Default Organization"). Existing members are a no-op. Never fatal to
					// login.
					if (
						!autoJoinedOrgId &&
						newSession.user.emailVerified &&
						dbUser?.email &&
						ctx.path === "/callback/:id" &&
						ctx.params?.id === "google"
					) {
						try {
							const loginEmail = await getGoogleSignInEmail(userId);
							if (loginEmail) {
								autoJoinedOrgId = await autoJoinByEmailDomain({
									userId,
									email: dbUser.email,
									name: dbUser.name,
									loginEmail,
								});
							}
						} catch (error) {
							logger.error("SSO auto-join failed", error);
						}
					}

					// DevPass (code app) signups get a personal organization instead of
					// the shared "Default Organization" used by the main LLM Gateway
					// dashboard. For social sign-in the request hits the OAuth callback
					// (no app origin header), so fall back to the redirect target.
					const isCodeAppSignup =
						isCodeAppOrigin(ctx.headers?.get("origin")) ||
						isCodeAppOrigin(ctx.headers?.get("referer")) ||
						isCodeAppOrigin(ctx.context.responseHeaders?.get("location"));

					if (isCodeAppSignup) {
						await skipIfChildSafetyRestricted(
							getOrCreatePersonalOrg({
								id: userId,
								email: newSession.user.email,
							}),
						);
						if (
							hasActivePersonalOrganization ||
							hadActiveDashboardOrganization
						) {
							return;
						}
					} else if (hadActiveDashboardOrganization) {
						return;
					} else {
						// A domain auto-join already gave the user an active dashboard org,
						// so only create the fallback default org when they didn't join one.
						if (!autoJoinedOrgId) {
							const cookieHeader = ctx.request?.headers.get("cookie") ?? "";

							await skipIfChildSafetyRestricted(
								getOrCreateDefaultOrganization(
									{
										id: userId,
										email: newSession.user.email,
									},
									{
										referralOrganizationId: parseReferralCookie(cookieHeader),
										referralIpAddress:
											newSession.session.ipAddress ||
											getClientIpFromHeaders(ctx.headers),
									},
								),
							);
						}

						if (activeOrganizations.length > 0) {
							return;
						}
					}

					// For self-hosted installations, automatically verify the user's email.
					// Never for admin-allowlisted emails: a verified one grants admin, so
					// anyone signing up first with that address would take it over.
					if (!isHosted) {
						if (isAdminAllowlistedEmail(newSession.user.email)) {
							logger.warn(
								"Skipped email auto-verification for admin-allowlisted self-hosted user",
								{ userId },
							);
						} else {
							await db
								.update(tables.user)
								.set({ emailVerified: true })
								.where(eq(tables.user.id, userId));

							logger.info("Automatically verified email for self-hosted user", {
								userId,
							});
						}
					}

					// Only brand-new users reach this point (everyone else returned
					// above), so this is the sign-up moment for both the email and the
					// social flow. Enterprise SSO logins are exempt: those users were
					// authenticated by an IdP their organization controls, and a shared
					// corporate egress IP with a poor reputation must not gate them.
					if (!ctx.path.startsWith("/sso/")) {
						const flagIfAbusive = () =>
							flagUserIfAbusiveIp({
								userId,
								source: "signup",
								headers: ctx.headers,
							});
						// The lookup only records a flag and a taken email never gets
						// here: while sign-up hides existing accounts, keep its time out
						// of the answer.
						if (
							isHosted &&
							ctx.path === "/sign-up/email" &&
							(await signUpHidesExistingAccounts(newSession.user.email))
						) {
							runInBackground("sign-up abuse IP check", flagIfAbusive);
						} else {
							await flagIfAbusive();
						}
					}

					// Check if this is a social login by querying the account table
					// OAuth signups are announced here; email signups on verification.
					if (isHosted) {
						const account = await db.query.account.findFirst({
							where: {
								userId: {
									eq: userId,
								},
							},
						});

						// If provider is not "credential", it's an OAuth signup
						if (account && account.providerId !== "credential") {
							const providerName =
								account.providerId.charAt(0).toUpperCase() +
								account.providerId.slice(1);

							await notifyUserSignup(
								newSession.user.email,
								newSession.user.name,
								providerName,
								getCountryFromHeaders(ctx.headers),
							);
						}
					}

					// eslint-disable-next-line no-useless-return
					return;
				}),
			},
		}),
	);

export interface Variables {
	user: typeof apiAuth.$Infer.Session.user | null;
	session: typeof apiAuth.$Infer.Session.session | null;
}
