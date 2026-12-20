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

function readLimit(name: string, fallback: number): number {
	const value = process.env[name]?.trim();
	if (!value) {
		return fallback;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/**
 * Per minute on the key status endpoints: requests per API key, and rejected
 * keys (401/403) per client IP, per /64 for IPv6. `0` disables a limit.
 */
export function getKeyStatusLimits(): { perKey: number; failedPerIp: number } {
	return {
		perKey: readLimit("GATEWAY_KEY_STATUS_RPM_PER_KEY", 300),
		failedPerIp: readLimit("GATEWAY_KEY_STATUS_FAILED_PER_IP", 30),
	};
}

/** Short keyed fingerprint: correlates one token across log lines, reveals nothing. */
function tokenFingerprint(token: string): string {
	return getApiKeyFingerprint(token).slice(0, 16);
}

/**
 * Bounds key checking on `/v1/key` and `/v1/credits`. One IP trying many keys
 * is refused once too many of them were rejected, so valid keys from a shared
 * office address never count against each other; one key polled from many IPs
 * hits the per-key limit. Fails open on Redis errors.
 */
export const keyStatusRateLimitMiddleware: MiddlewareHandler<
	ServerTypes
> = async (c, next) => {
	if (!isKeyStatusPath(c.req.path)) {
		return await next();
	}
	const { perKey, failedPerIp } = getKeyStatusLimits();
	const token = parseApiToken(c);
	const ip = getClientIpFromContext(c);
	const failedKey =
		ip && failedPerIp > 0
			? `rate_limit:key_status:failed_ip:${getIpRateLimitBucket(ip)}`
			: null;
	const refuse = (scope: "ip" | "key", retryAfter: number) => {
		logger.warn("Key status rate limit exceeded", {
			scope,
			path: c.req.path,
			clientIp: ip,
			...(token && { keyFingerprint: tokenFingerprint(token) }),
		});
		c.header("Retry-After", String(retryAfter));
		return renderGatewayError(
			c,
			429,
			"Too many key status requests. Please retry later.",
			"rate_limit_exceeded",
		);
	};

	const now = Date.now();
	const windowStart = now - WINDOW_MS;
	if (failedKey) {
		try {
			const failures = await redisClient.zcount(failedKey, windowStart, "+inf");
			if (failures >= failedPerIp) {
				return refuse("ip", WINDOW_SECONDS);
			}
		} catch (error) {
			logger.error("Key status IP limit check failed", toError(error));
		}
	}
	if (token && perKey > 0) {
		try {
			const result = await checkAndAddSlidingWindow(
				`rate_limit:key_status:key:${getApiKeyFingerprint(token)}`,
				WINDOW_SECONDS,
				perKey,
				now,
				`${now}:${randomUUID()}`,
			);
			if (!result.allowed) {
				return refuse("key", result.retryAfter ?? WINDOW_SECONDS);
			}
		} catch (error) {
			logger.error("Key status key limit check failed", toError(error));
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
			logger.error(
				"Failed to record a rejected key status request",
				toError(error),
			);
		}
	}
};

/**
 * One log line per `/v1` request that writes no log row: everything but
 * inference, plus inference rejected for its credentials. Carries the API key
 * id, or a keyed fingerprint of an unknown token, so key checking can be
 * traced. `GATEWAY_API_ACCESS_LOG=false` turns it off.
 */
export const apiAccessLogMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	if (
		!c.req.path.startsWith("/v1/") ||
		process.env.GATEWAY_API_ACCESS_LOG === "false" ||
		(isInternalApiOrigin(c) && !isDetachedInternalRequest(c))
	) {
		return await next();
	}
	const startedAt = Date.now();
	await next();
	const status = c.res.status;
	if (
		getInferenceApiOrigin(c.req.path, c.req.method) &&
		status !== 401 &&
		status !== 403
	) {
		return;
	}
	try {
		const token = parseApiToken(c);
		const key = token ? await findApiKeyByToken(token) : undefined;
		logger.info("Gateway API request", {
			method: c.req.method,
			path: c.req.path,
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
