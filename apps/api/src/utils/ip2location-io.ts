import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import { isPublicIp } from "@llmgateway/shared/client-ip";

import { withTimeout } from "./with-timeout.js";

import type { AbuseIpReport } from "@llmgateway/db";

const IP2LOCATION_IO_URL = "https://api.ip2location.io/";
const LOOKUP_TIMEOUT_MS = 3000;
/** The shared Redis client has no command timeout; a stall must not block sign-up. */
const CACHE_TIMEOUT_MS = 500;
const REPORT_CACHE_TTL_SECONDS = 60 * 60 * 24;
/** Cached in place of a report when IP2Location.io does not flag the address. */
const NO_REPORT = "none";

/**
 * The IP2Location.io check is opt-in. It works without a key (1,000 lookups a
 * day), so it is enabled by IP2LOCATION_IO_ENABLED=true or by setting a key.
 */
export function isProxyCheckConfigured(): boolean {
	return (
		process.env.IP2LOCATION_IO_ENABLED === "true" ||
		Boolean(process.env.IP2LOCATION_IO_API_KEY)
	);
}

export function getProxyIpCacheKey(ip: string): string {
	return `ip2location_io:${ip.trim().toLowerCase()}`;
}

/** Human-readable summary of a report, used in logs and admin notifications. */
export function describeProxyReport(report: AbuseIpReport): string {
	const parts = ["proxy or Tor address"];
	if (report.isp) {
		parts.push(report.isp);
	}
	return `IP2Location.io: ${parts.join(", ")}`;
}

/** Throws on a payload without a boolean `is_proxy`, so it is never cached as "not flagged". */
function parseReport(payload: unknown, ip: string): AbuseIpReport | null {
	const record =
		payload && typeof payload === "object"
			? (payload as Record<string, unknown>)
			: {};
	if (typeof record.is_proxy !== "boolean") {
		throw new Error("IP2Location.io response has no boolean is_proxy");
	}
	if (!record.is_proxy) {
		return null;
	}

	const asString = (value: unknown): string | null =>
		typeof value === "string" && value.trim() ? value.trim() : null;

	return {
		ipAddress: asString(record.ip) ?? ip,
		provider: "ip2location.io",
		countryCode: asString(record.country_code),
		isp: asString(record.as),
	};
}

async function fetchReport(
	ip: string,
	apiKey: string | undefined,
): Promise<AbuseIpReport | null> {
	const url = new URL(IP2LOCATION_IO_URL);
	url.searchParams.set("ip", ip);
	url.searchParams.set("format", "json");

	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}

	const response = await fetch(url, {
		signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
		headers,
	});
	if (!response.ok) {
		throw new Error(
			`IP2Location.io check failed with status ${response.status}`,
		);
	}

	return parseReport(await response.json(), ip);
}

/**
 * Whether IP2Location.io flags a client IP as a proxy or Tor address, cached in
 * Redis for a day. Returns null when the address is not flagged or cannot or
 * should not be checked (check not enabled, private address, lookup failure) so
 * every caller fails open: a lookup service or Redis being down or stalled
 * must never block sign-ups.
 */
export async function checkIpProxy(
	ip: string | null | undefined,
): Promise<AbuseIpReport | null> {
	if (!isProxyCheckConfigured() || !ip || !isPublicIp(ip)) {
		return null;
	}

	const cacheKey = getProxyIpCacheKey(ip);
	try {
		const cached = await withTimeout(
			redisClient.get(cacheKey),
			CACHE_TIMEOUT_MS,
			() => new Error("Proxy IP cache read timed out"),
		);
		if (cached) {
			return cached === NO_REPORT
				? null
				: (JSON.parse(cached) as AbuseIpReport);
		}
	} catch (error) {
		logger.warn("Proxy IP cache read failed", { error });
	}

	let report: AbuseIpReport | null = null;
	try {
		report = await fetchReport(ip, process.env.IP2LOCATION_IO_API_KEY);
	} catch (error) {
		logger.warn("Proxy IP lookup failed", { error });
		return null;
	}

	try {
		await withTimeout(
			redisClient.set(
				cacheKey,
				report ? JSON.stringify(report) : NO_REPORT,
				"EX",
				REPORT_CACHE_TTL_SECONDS,
			),
			CACHE_TIMEOUT_MS,
			() => new Error("Proxy IP cache write timed out"),
		);
	} catch (error) {
		logger.warn("Proxy IP cache write failed", { error });
	}

	return report;
}
