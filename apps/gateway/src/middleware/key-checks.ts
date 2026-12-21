import { randomUUID } from "node:crypto";

import {
	isDetachedInternalRequest,
	isInternalApiOrigin,
} from "@/lib/api-origin.js";
import { findApiKeyByToken } from "@/lib/cached-queries.js";
import { renderGatewayError } from "@/lib/error-response.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";
import { getInferenceApiOrigin } from "@/middleware/rejection-log.js";

import { logger, toError } from "@llmgateway/logger";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import {
	getClientIpFromContext,
	getIpRateLimitBucket,
} from "@llmgateway/shared/client-ip";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

const WINDOW_SECONDS = 60;

/** Endpoints that only report whether a key works and what it may spend. */
export function isKeyStatusPath(path: string): boolean {
	return path === "/v1/key" || /^\/v[1-4](?:\/ai)?\/credits$/.test(path);
}

/**
 * Requests that tell a working key from a broken one without writing a log
 * row: the status endpoints and every `/v1` request but inference (models,
 * batches, files and the rest).
 */
export function isKeyCheckingRequest(path: string, method: string): boolean {
	return (
		isKeyStatusPath(path) ||
		(path.startsWith("/v1/") && !getInferenceApiOrigin(path, method))
	);
}

/** Paths whose per-key limit applies; batch and file work can burst legitimately. */
function hasPerKeyLimit(path: string): boolean {
	return isKeyStatusPath(path) || path === "/v1/models";
}

const KEY_CHECK_LIMIT_MODES = ["off", "monitor", "enforce"] as const;
export type KeyCheckLimitMode = (typeof KEY_CHECK_LIMIT_MODES)[number];

/** `GATEWAY_KEY_CHECK_LIMITS`: `off` (default), `monitor` only logs, `enforce` refuses. */
export function getKeyCheckLimitMode(): KeyCheckLimitMode {
	const value = process.env.GATEWAY_KEY_CHECK_LIMITS?.trim().toLowerCase();
	return (KEY_CHECK_LIMIT_MODES as readonly string[]).includes(value ?? "")
		? (value as KeyCheckLimitMode)
		: "off";
}

function readLimit(name: string, fallback: number): number {
	const value = process.env[name]?.trim();
	if (!value) {
		return fallback;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/**
 * Per minute: requests per API key on the status endpoints and `/v1/models`,
 * and keys that do not resolve to an active key per client IP, per /64 for
 * IPv6, on every key-checking request. `0` disables a limit.
 */
export function getKeyCheckLimits(): { perKey: number; failedPerIp: number } {
	return {
		perKey: readLimit("GATEWAY_KEY_STATUS_RPM_PER_KEY", 300),
		failedPerIp: readLimit("GATEWAY_KEY_STATUS_FAILED_PER_IP", 30),
	};
}

/** Short keyed fingerprint: correlates one token across log lines, reveals nothing. */
function tokenFingerprint(token: string): string {
	return getApiKeyFingerprint(token).slice(0, 16);
}

const REDIS_TIMEOUT_MS = 250;
const KEY_LOOKUP_TIMEOUT_MS = 1000;

/** Rejects when Redis or the key lookup does not answer in time, so the caller fails open. */
async function bounded<T>(
	promise: Promise<T>,
	ms = REDIS_TIMEOUT_MS,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`No answer in ${ms}ms`)), ms);
		timer.unref();
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

async function isActiveKey(token: string): Promise<boolean> {
	try {
		const key = await bounded(findApiKeyByToken(token), KEY_LOOKUP_TIMEOUT_MS);
		return key?.status === "active";
	} catch (error) {
		logger.error("Key check lookup failed", toError(error));
		// Fail open: a lookup outage must not refuse valid keys.
		return true;
	}
}

/**
 * Bounds key checking. Each key that does not resolve to an active key takes a
 * slot in its address's window, atomically, so parallel requests cannot pass
 * the limit together; past it, the address is refused further invalid keys. A
 * valid key never takes a slot and always passes, so users behind one office
 * address never count against each other. One key polled from many IPs hits
 * the per-key limit. `monitor` logs what `enforce` would refuse. Fails open
 * on Redis errors and timeouts.
 */
export const keyStatusRateLimitMiddleware: MiddlewareHandler<
	ServerTypes
> = async (c, next) => {
	const mode = getKeyCheckLimitMode();
	const token = parseApiToken(c);
	if (
		mode === "off" ||
		!token ||
		!isKeyCheckingRequest(c.req.path, c.req.method)
	) {
		return await next();
	}
	const { perKey, failedPerIp } = getKeyCheckLimits();
	const ip = getClientIpFromContext(c);
	// Returns a 429 in `enforce`, or null after logging in `monitor`.
	const refuse = (scope: "ip" | "key", retryAfter: number) => {
		logger.warn("Key check limit exceeded", {
			scope,
			mode,
			method: c.req.method,
			path: c.req.path,
			clientIp: ip,
			keyFingerprint: tokenFingerprint(token),
		});
		if (mode !== "enforce") {
			return null;
		}
		c.header("Retry-After", String(retryAfter));
		return renderGatewayError(
			c,
			429,
			"Too many requests with rejected API keys. Please retry later.",
			"rate_limit_exceeded",
		);
	};

	const now = Date.now();
	if (ip && failedPerIp > 0 && !(await isActiveKey(token))) {
		try {
			const result = await bounded(
				checkAndAddSlidingWindow(
					`rate_limit:key_status:failed_ip:${getIpRateLimitBucket(ip)}`,
					WINDOW_SECONDS,
					failedPerIp,
					now,
					`${now}:${randomUUID()}`,
				),
			);
			if (!result.allowed) {
				const refused = refuse("ip", result.retryAfter ?? WINDOW_SECONDS);
				if (refused) {
					return refused;
				}
			}
		} catch (error) {
			logger.error("Key check IP limit failed", toError(error));
		}
	}
	if (perKey > 0 && hasPerKeyLimit(c.req.path)) {
		try {
			const result = await bounded(
				checkAndAddSlidingWindow(
					`rate_limit:key_status:key:${getApiKeyFingerprint(token)}`,
					WINDOW_SECONDS,
					perKey,
					now,
					`${now}:${randomUUID()}`,
				),
			);
			if (!result.allowed) {
				const refused = refuse("key", result.retryAfter ?? WINDOW_SECONDS);
				if (refused) {
					return refused;
				}
			}
		} catch (error) {
			logger.error("Key check per-key limit failed", toError(error));
		}
	}

	return await next();
};

/**
 * One log line per `/v1` request rejected for its API key (401/403), and per
 * key status request, which write no log row. Carries the API key id, or a
 * keyed fingerprint of an unknown token, so key checking can be traced.
 * `GATEWAY_API_ACCESS_LOG=false` turns it off.
 */
export const apiAccessLogMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const path = c.req.path;
	if (
		!(path.startsWith("/v1/") || isKeyStatusPath(path)) ||
		process.env.GATEWAY_API_ACCESS_LOG === "false" ||
		(isInternalApiOrigin(c) && !isDetachedInternalRequest(c))
	) {
		return await next();
	}
	const startedAt = Date.now();
	await next();
	const status = c.res.status;
	if (!isKeyStatusPath(path) && status !== 401 && status !== 403) {
		return;
	}
	const token = parseApiToken(c);
	let key: Awaited<ReturnType<typeof findApiKeyByToken>>;
	try {
		key = token
			? await bounded(findApiKeyByToken(token), KEY_LOOKUP_TIMEOUT_MS)
			: undefined;
	} catch (error) {
		logger.warn("Access log key lookup failed", { err: toError(error) });
	}
	try {
		logger.info("Gateway API request", {
			method: c.req.method,
			path,
			status,
			durationMs: Date.now() - startedAt,
			apiKeyId: key?.id ?? null,
			projectId: key?.projectId ?? null,
			...(token && !key && { keyFingerprint: tokenFingerprint(token) }),
			clientIp: getClientIpFromContext(c),
			userAgent: c.req.header("user-agent")?.slice(0, 200) ?? null,
		});
	} catch (error) {
		logger.warn("Failed to write gateway access log", { err: toError(error) });
	}
};
