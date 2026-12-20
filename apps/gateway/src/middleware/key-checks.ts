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

import { redisClient } from "@llmgateway/cache";
import { logger, toError } from "@llmgateway/logger";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import {
	getClientIpFromContext,
	getIpRateLimitBucket,
} from "@llmgateway/shared/client-ip";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

const WINDOW_SECONDS = 60;
const WINDOW_MS = WINDOW_SECONDS * 1000;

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

/** `GATEWAY_KEY_CHECK_LIMITS`: `monitor` (default) only logs, `enforce` refuses. */
export function getKeyCheckLimitMode(): KeyCheckLimitMode {
	const value = process.env.GATEWAY_KEY_CHECK_LIMITS?.trim().toLowerCase();
	return (KEY_CHECK_LIMIT_MODES as readonly string[]).includes(value ?? "")
		? (value as KeyCheckLimitMode)
		: "monitor";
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
 * and rejected keys (401/403) per client IP, per /64 for IPv6, on every
 * key-checking request. `0` disables a limit.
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

async function isActiveKey(token: string | null): Promise<boolean> {
	if (!token) {
		return false;
	}
	try {
		return (await findApiKeyByToken(token))?.status === "active";
	} catch (error) {
		logger.error("Key check lookup failed", toError(error));
		// Fail open: a lookup outage must not refuse valid keys.
		return true;
	}
}

/**
 * Bounds key checking. An address that had too many keys rejected is refused
 * further invalid keys; a valid key always passes, so users behind one office
 * address never count against each other. One key polled from many IPs hits
 * the per-key limit. `monitor` logs what `enforce` would refuse. Fails open
 * on Redis errors.
 */
export const keyStatusRateLimitMiddleware: MiddlewareHandler<
	ServerTypes
> = async (c, next) => {
	const mode = getKeyCheckLimitMode();
	if (mode === "off" || !isKeyCheckingRequest(c.req.path, c.req.method)) {
		return await next();
	}
	const { perKey, failedPerIp } = getKeyCheckLimits();
	const token = parseApiToken(c);
	const ip = getClientIpFromContext(c);
	const failedKey =
		ip && failedPerIp > 0
			? `rate_limit:key_status:failed_ip:${getIpRateLimitBucket(ip)}`
			: null;
	// Returns a 429 in `enforce`, or null after logging in `monitor`.
	const refuse = (scope: "ip" | "key", retryAfter: number) => {
		logger.warn("Key check limit exceeded", {
			scope,
			mode,
			method: c.req.method,
			path: c.req.path,
			clientIp: ip,
			...(token && { keyFingerprint: tokenFingerprint(token) }),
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
	const windowStart = now - WINDOW_MS;
	if (failedKey) {
		try {
			const failures = await redisClient.zcount(failedKey, windowStart, "+inf");
			if (failures >= failedPerIp && !(await isActiveKey(token))) {
				const refused = refuse("ip", WINDOW_SECONDS);
				if (refused) {
					return refused;
				}
			}
		} catch (error) {
			logger.error("Key check IP limit failed", toError(error));
		}
	}
	if (token && perKey > 0 && hasPerKeyLimit(c.req.path)) {
		try {
			const result = await checkAndAddSlidingWindow(
				`rate_limit:key_status:key:${getApiKeyFingerprint(token)}`,
				WINDOW_SECONDS,
				perKey,
				now,
				`${now}:${randomUUID()}`,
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

	await next();

	if (failedKey && (c.res.status === 401 || c.res.status === 403)) {
		try {
			await redisClient
				.pipeline()
				.zremrangebyscore(failedKey, 0, windowStart)
				.zadd(failedKey, now, `${now}:${randomUUID()}`)
				.expire(failedKey, WINDOW_SECONDS * 2)
				.exec();
		} catch (error) {
			logger.error("Failed to record a rejected key", toError(error));
		}
	}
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
	try {
		const token = parseApiToken(c);
		const key = token ? await findApiKeyByToken(token) : undefined;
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
