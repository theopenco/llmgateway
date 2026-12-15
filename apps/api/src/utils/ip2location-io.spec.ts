import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";

import {
	checkIpProxy,
	describeProxyReport,
	getProxyIpCacheKey,
	isProxyCheckConfigured,
} from "./ip2location-io.js";

const publicIp = "5.6.7.8";

const originalEnabled = process.env.IP2LOCATION_IO_ENABLED;
const originalApiKey = process.env.IP2LOCATION_IO_API_KEY;

function ip2locationResponse(data: Record<string, unknown>): Response {
	return new Response(JSON.stringify(data), { status: 200 });
}

beforeEach(async () => {
	process.env.IP2LOCATION_IO_ENABLED = "true";
	delete process.env.IP2LOCATION_IO_API_KEY;
	await redisClient.del(getProxyIpCacheKey(publicIp));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await redisClient.del(getProxyIpCacheKey(publicIp));
	if (originalEnabled === undefined) {
		delete process.env.IP2LOCATION_IO_ENABLED;
	} else {
		process.env.IP2LOCATION_IO_ENABLED = originalEnabled;
	}
	if (originalApiKey === undefined) {
		delete process.env.IP2LOCATION_IO_API_KEY;
	} else {
		process.env.IP2LOCATION_IO_API_KEY = originalApiKey;
	}
});

describe("configuration", () => {
	test("is off unless enabled or given a key", () => {
		delete process.env.IP2LOCATION_IO_ENABLED;
		expect(isProxyCheckConfigured()).toBe(false);

		process.env.IP2LOCATION_IO_ENABLED = "true";
		expect(isProxyCheckConfigured()).toBe(true);

		delete process.env.IP2LOCATION_IO_ENABLED;
		process.env.IP2LOCATION_IO_API_KEY = "test-ip2location-key";
		expect(isProxyCheckConfigured()).toBe(true);
	});
});

describe("checkIpProxy", () => {
	test("skips the lookup when disabled or for private and missing IPs", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(await checkIpProxy(null)).toBe(null);
		expect(await checkIpProxy("unknown")).toBe(null);
		expect(await checkIpProxy("192.168.1.10")).toBe(null);
		expect(await checkIpProxy("127.0.0.1")).toBe(null);
		expect(await checkIpProxy("::1")).toBe(null);

		delete process.env.IP2LOCATION_IO_ENABLED;
		expect(await checkIpProxy(publicIp)).toBe(null);

		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("returns a report for a proxy and serves repeats from cache", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			ip2locationResponse({
				ip: publicIp,
				country_code: "NL",
				asn: "64496",
				as: "Example Hosting",
				is_proxy: true,
			}),
		);

		const report = await checkIpProxy(publicIp);
		expect(report).toMatchObject({
			ipAddress: publicIp,
			provider: "ip2location.io",
			countryCode: "NL",
			isp: "Example Hosting",
		});

		const url = fetchSpy.mock.calls[0]?.[0] as URL;
		expect(url.origin + url.pathname).toBe("https://api.ip2location.io/");
		expect(url.searchParams.get("ip")).toBe(publicIp);
		expect(url.searchParams.get("format")).toBe("json");
		expect(url.searchParams.has("key")).toBe(false);

		expect(await checkIpProxy(publicIp)).toMatchObject({
			provider: "ip2location.io",
		});
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	test("sends the key as a bearer token, never in the URL", async () => {
		process.env.IP2LOCATION_IO_API_KEY = "test-ip2location-key";
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(ip2locationResponse({ ip: publicIp, is_proxy: true }));

		await checkIpProxy(publicIp);

		const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
		expect(url.toString()).not.toContain("test-ip2location-key");
		expect(new Headers(init.headers).get("authorization")).toBe(
			"Bearer test-ip2location-key",
		);
	});

	test("returns null and caches the result when the IP is not a proxy", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				ip2locationResponse({ ip: publicIp, is_proxy: false }),
			);

		expect(await checkIpProxy(publicIp)).toBe(null);
		expect(await checkIpProxy(publicIp)).toBe(null);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	test("fails open on lookup errors and malformed responses", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new Error("timeout"));
		expect(await checkIpProxy(publicIp)).toBe(null);

		fetchSpy.mockResolvedValueOnce(
			new Response("rate limited", { status: 429 }),
		);
		expect(await checkIpProxy(publicIp)).toBe(null);

		fetchSpy.mockResolvedValueOnce(new Response("not json", { status: 200 }));
		expect(await checkIpProxy(publicIp)).toBe(null);

		fetchSpy.mockResolvedValueOnce(ip2locationResponse({ ip: publicIp }));
		expect(await checkIpProxy(publicIp)).toBe(null);

		fetchSpy.mockResolvedValueOnce(
			ip2locationResponse({ ip: publicIp, is_proxy: true }),
		);
		expect(await checkIpProxy(publicIp)).toMatchObject({
			provider: "ip2location.io",
		});
		expect(fetchSpy).toHaveBeenCalledTimes(5);
	});
});

describe("checkIpProxy with a stalled Redis", () => {
	test("bounds the cache read and write and still returns the lookup", async () => {
		const stalled = () => new Promise<never>(() => {});
		vi.spyOn(redisClient, "get").mockImplementation(stalled);
		vi.spyOn(redisClient, "set").mockImplementation(stalled);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			ip2locationResponse({ ip: publicIp, is_proxy: true }),
		);

		const started = Date.now();
		expect(await checkIpProxy(publicIp)).toMatchObject({
			provider: "ip2location.io",
		});
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe("describeProxyReport", () => {
	test("summarizes the fields an admin needs", () => {
		expect(
			describeProxyReport({
				ipAddress: publicIp,
				provider: "ip2location.io",
				isp: "Example Hosting",
			}),
		).toBe("IP2Location.io: proxy or Tor address, Example Hosting");
	});
});
