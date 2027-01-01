import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PathRateLimitConfig } from "@/lib/org-rate-limit.js";
import type { Context, Next } from "hono";
import type { AddressInfo } from "node:net";

vi.mock("@/lib/extract-api-token.js", () => ({
	parseApiToken: vi.fn(),
}));

vi.mock("@/lib/cached-queries.js", () => ({
	findOrganizationCachedById: vi.fn(),
}));

vi.mock("@/lib/org-rate-limit.js", () => ({
	isOrgRateLimitEnabled: vi.fn(),
	resolvePathRateLimit: vi.fn(),
	resolveOrganizationIdForToken: vi.fn(),
	getPlanClass: vi.fn(),
	getWindowSeconds: vi.fn(() => 60),
	getOrganizationLifetimeSpend: vi.fn(),
	getOrgSpendTier: vi.fn(),
	checkOrgRateLimit: vi.fn(),
	checkEndCustomerRateLimit: vi.fn(),
	findEndCustomerIdForToken: vi.fn(async () => undefined),
	isClientIpDeniedForToken: vi.fn(async () => false),
	IP_RESTRICTION_DENIED: "Access denied by an IP restriction",
	acquireOrgInflightSlot: vi.fn(),
	getOrgInflightLimit: vi.fn(),
	getOrgMediaInflightLimit: vi.fn(),
	getMediaInflightClass: vi.fn(),
	getTierMediaInflightLimit: vi.fn(
		(
			tier: { imageInflightLimit: number; videoInflightLimit: number },
			mediaClass: string,
		) =>
			mediaClass === "images"
				? tier.imageInflightLimit
				: tier.videoInflightLimit,
	),
	INFLIGHT_LIMITED_KEYS: new Set([
		"chat_completions",
		"responses",
		"images",
		"videos",
	]),
}));

vi.mock("@/lib/active-video-jobs.js", () => ({
	countActiveVideoJobs: vi.fn(),
}));

const { orgRateLimitMiddleware } = await import("./org-rate-limit.js");
const { parseApiToken } = await import("@/lib/extract-api-token.js");
const { findOrganizationCachedById } = await import("@/lib/cached-queries.js");
const { API_ORIGIN_HEADER, internalApiOriginHeaders } =
	await import("@/lib/api-origin.js");
const lib = await import("@/lib/org-rate-limit.js");
const { countActiveVideoJobs } = await import("@/lib/active-video-jobs.js");
const { acquireCurrentMediaSlot } = await import("@/lib/inflight-scope.js");

const chatConfig: PathRateLimitConfig = {
	key: "chat_completions",
	prefix: "/v1/chat/completions",
	defaultRpm: 600,
	devDefaultRpm: 120,
	chatDefaultRpm: 60,
};

function makeContext(
	path = "/v1/chat/completions",
	headers: Record<string, string> = {},
	method = "POST",
) {
	return {
		req: { path, method, header: (name: string) => headers[name] },
		json: vi.fn(),
		header: vi.fn(),
		env: {},
	} as unknown as Context;
}

function orgWith(plan: string, extra: Record<string, unknown> = {}) {
	return {
		id: "org-1",
		plan,
		devPlan: "none",
		chatPlan: "none",
		...extra,
	} as never;
}

describe("orgRateLimitMiddleware", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(lib.isOrgRateLimitEnabled).mockReturnValue(true);
		vi.mocked(lib.resolvePathRateLimit).mockReturnValue(chatConfig);
		vi.mocked(parseApiToken).mockReturnValue("tok");
		vi.mocked(lib.resolveOrganizationIdForToken).mockResolvedValue("org-1");
		vi.mocked(lib.getPlanClass).mockReturnValue("regular");
		vi.mocked(lib.getOrganizationLifetimeSpend).mockResolvedValue(0);
		vi.mocked(lib.getOrgSpendTier).mockReturnValue({
			tier: 0,
			rpmMultiplier: 1,
			inflightLimit: 5,
			imageInflightLimit: 1,
			videoInflightLimit: 1,
			dailyCapUsd: 25,
			monthlyCapUsd: 250,
			topUpDailyCapUsd: 100,
		});
		vi.mocked(lib.checkOrgRateLimit).mockResolvedValue({
			allowed: true,
			remaining: 5,
			limit: 600,
		});
		vi.mocked(lib.getOrgInflightLimit).mockReturnValue(500);
		vi.mocked(lib.getOrgMediaInflightLimit).mockReturnValue(1);
		vi.mocked(lib.getMediaInflightClass).mockImplementation((key) =>
			key === "images" || key === "videos" ? key : null,
		);
		vi.mocked(countActiveVideoJobs).mockResolvedValue(0);
		vi.mocked(lib.acquireOrgInflightSlot).mockResolvedValue({
			allowed: true,
			limit: 500,
		});
	});

	it("exempts enterprise orgs from RPM but still applies the elevated concurrency check", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(
			orgWith("enterprise"),
		);
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).not.toHaveBeenCalled();
		expect(lib.getOrgInflightLimit).toHaveBeenCalledWith("regular", true);
		expect(lib.acquireOrgInflightSlot).toHaveBeenCalledOnce();
		expect(next).toHaveBeenCalledOnce();
	});

	it("exempts enterprise orgs from RPM even when they also hold a dev/chat plan", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(
			orgWith("enterprise", { devPlan: "max", chatPlan: "pro" }),
		);
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});

	it("rate limits non-enterprise (pro) orgs", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).toHaveBeenCalledOnce();
		expect(next).toHaveBeenCalledOnce();
	});

	it("surfaces the remaining budget on allowed responses", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(c.header).toHaveBeenCalledWith("RateLimit-Limit", "600");
		expect(c.header).toHaveBeenCalledWith("RateLimit-Remaining", "5");
		expect(c.header).toHaveBeenCalledWith(
			"RateLimit-Policy",
			'"requests";q=600;w=60',
		);
		expect(c.header).toHaveBeenCalledWith("RateLimit", '"requests";r=5;t=60');
		expect(c.header).toHaveBeenCalledWith("RateLimit-Reset", "60");
	});

	it("sets no budget headers when the limiter is bypassed (limit 0)", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		vi.mocked(lib.checkOrgRateLimit).mockResolvedValue({
			allowed: true,
			remaining: 0,
			limit: 0,
		});
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(c.header).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});

	it("blocks with 429 when a non-enterprise org is over the limit", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("free"));
		vi.mocked(lib.checkOrgRateLimit).mockResolvedValue({
			allowed: false,
			retryAfter: 12,
			remaining: 0,
			limit: 600,
		});
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(next).not.toHaveBeenCalled();
		expect(c.json).toHaveBeenCalledOnce();
		const [, status, headers] = vi.mocked(c.json).mock.calls[0] as unknown as [
			unknown,
			number,
			Record<string, string>,
		];
		expect(status).toBe(429);
		expect(headers).toMatchObject({
			"Retry-After": "12",
			"RateLimit-Policy": '"requests";q=600;w=60',
			RateLimit: '"requests";r=0;t=12',
			"RateLimit-Limit": "600",
			"RateLimit-Remaining": "0",
			"RateLimit-Reset": "12",
			"X-RateLimit-Limit": "600",
			"X-RateLimit-Remaining": "0",
		});
	});

	it("passes through when rate limiting is disabled", async () => {
		vi.mocked(lib.isOrgRateLimitEnabled).mockReturnValue(false);
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(findOrganizationCachedById).not.toHaveBeenCalled();
		expect(lib.checkOrgRateLimit).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});

	it("skips trusted internal forwards so they don't double-count", async () => {
		const c = makeContext(
			"/v1/chat/completions",
			internalApiOriginHeaders("images"),
		);
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).not.toHaveBeenCalled();
		expect(findOrganizationCachedById).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});

	it("takes a concurrency slot, but no RPM, for a detached internal forward", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const c = makeContext(
			"/v1/chat/completions",
			internalApiOriginHeaders("responses", { detached: true }),
		);
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).not.toHaveBeenCalled();
		expect(lib.acquireOrgInflightSlot).toHaveBeenCalledOnce();
		expect(next).toHaveBeenCalledOnce();
	});

	it("ignores a detached marker without the internal token", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const c = makeContext("/v1/chat/completions", {
			"x-internal-detached": "true",
		});
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).toHaveBeenCalledOnce();
	});

	it("does not let a spoofed internal-forward header bypass the limiter", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const c = makeContext("/v1/chat/completions", {
			[API_ORIGIN_HEADER]: "not-the-real-token:images",
		});
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.checkOrgRateLimit).toHaveBeenCalledOnce();
	});

	it("blocks with a retryable 429 when the org is at its concurrency limit", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		vi.mocked(lib.acquireOrgInflightSlot).mockResolvedValue({
			allowed: false,
			limit: 500,
		});
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(next).not.toHaveBeenCalled();
		expect(c.json).toHaveBeenCalledOnce();
		const [, status, headers] = vi.mocked(c.json).mock.calls[0] as unknown as [
			unknown,
			number,
			Record<string, string>,
		];
		expect(status).toBe(429);
		expect(headers).toMatchObject({
			"Retry-After": "1",
			"RateLimit-Policy": '"concurrency";q=500;qu="concurrent-requests"',
			RateLimit: '"concurrency";r=0;t=1',
			"RateLimit-Limit": "500",
			"RateLimit-Remaining": "0",
			"RateLimit-Reset": "1",
			"X-RateLimit-Limit": "500",
			"X-RateLimit-Remaining": "0",
		});
	});

	it("releases the held slot once the response settles", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const release = vi.fn();
		vi.mocked(lib.acquireOrgInflightSlot).mockResolvedValue({
			allowed: true,
			limit: 500,
			release,
		});
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(next).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledOnce();
	});

	it("regular orgs get a lazy tier resolver for the concurrency ceiling", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		vi.mocked(lib.getOrgInflightLimit).mockReturnValue(100);
		vi.mocked(lib.getOrgSpendTier).mockReturnValue({
			tier: 2,
			rpmMultiplier: 4,
			inflightLimit: 400,
			imageInflightLimit: 5,
			videoInflightLimit: 2,
			dailyCapUsd: 500,
			monthlyCapUsd: 5000,
			topUpDailyCapUsd: 2500,
		});
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		const [, baseLimit, getMaxLimit] = vi.mocked(lib.acquireOrgInflightSlot)
			.mock.calls[0];
		expect(baseLimit).toBe(100);
		// The resolver is only invoked by the acquire once the base is reached;
		// invoking it here must resolve the spend tier's ceiling.
		await expect(getMaxLimit()).resolves.toBe(400);
		expect(lib.getOrganizationLifetimeSpend).toHaveBeenCalledOnce();
	});

	it("enterprise orgs' resolver returns the elevated base without a tier lookup", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(
			orgWith("enterprise"),
		);
		vi.mocked(lib.getOrgInflightLimit).mockReturnValue(2000);
		const c = makeContext();
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		const [, baseLimit, getMaxLimit] = vi.mocked(lib.acquireOrgInflightSlot)
			.mock.calls[0];
		expect(baseLimit).toBe(2000);
		await expect(getMaxLimit()).resolves.toBe(2000);
		expect(lib.getOrganizationLifetimeSpend).not.toHaveBeenCalled();
	});

	it("skips the concurrency check for non-inference paths", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		vi.mocked(lib.resolvePathRateLimit).mockReturnValue({
			key: "models",
			prefix: "/v1/models",
			defaultRpm: 1200,
			devDefaultRpm: 120,
			chatDefaultRpm: 120,
		});
		const c = makeContext("/v1/models", {}, "GET");
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.acquireOrgInflightSlot).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});

	it("lets an org at its concurrency limit read and cancel stored responses", async () => {
		const shared = await vi.importActual<{
			resolvePathRateLimit: typeof lib.resolvePathRateLimit;
		}>("@llmgateway/shared");
		vi.mocked(lib.resolvePathRateLimit).mockImplementation(
			shared.resolvePathRateLimit,
		);
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		vi.mocked(lib.acquireOrgInflightSlot).mockResolvedValue({
			allowed: false,
			limit: 500,
		});

		for (const [path, method] of [
			["/v1/responses/resp_1/cancel", "POST"],
			["/v1/responses/resp_1", "GET"],
			["/v1/responses/resp_1/input_items", "GET"],
		]) {
			const next = vi.fn(async () => undefined) as unknown as Next;
			await orgRateLimitMiddleware(makeContext(path, {}, method), next);
			expect(next).toHaveBeenCalledOnce();
		}
		expect(lib.acquireOrgInflightSlot).not.toHaveBeenCalled();
		// Their requests count in their own bucket, not the inference one.
		expect(
			vi
				.mocked(lib.checkOrgRateLimit)
				.mock.calls.map(([, config]) => config.key),
		).toEqual(["responses_stored", "responses_stored", "responses_stored"]);

		// Creating a response is still held to the limit.
		const c = makeContext("/v1/responses");
		const next = vi.fn(async () => undefined) as unknown as Next;
		await orgRateLimitMiddleware(c, next);
		expect(next).not.toHaveBeenCalled();
		expect(lib.acquireOrgInflightSlot).toHaveBeenCalledOnce();
		expect(c.json).toHaveBeenCalledWith(
			expect.anything(),
			429,
			expect.anything(),
		);
	});

	it("skips the concurrency check for non-POST requests on inference prefixes", async () => {
		vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
		const c = makeContext("/v1/chat/completions", {}, "GET");
		const next = vi.fn(async () => undefined) as unknown as Next;

		await orgRateLimitMiddleware(c, next);

		expect(lib.acquireOrgInflightSlot).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});
	describe("media concurrency", () => {
		const imagesConfig: PathRateLimitConfig = {
			key: "images",
			prefix: "/v1/images",
			defaultRpm: 300,
			devDefaultRpm: 120,
			chatDefaultRpm: 30,
		};
		const videosConfig: PathRateLimitConfig = {
			key: "videos",
			prefix: "/v1/videos",
			defaultRpm: 120,
			devDefaultRpm: 120,
			chatDefaultRpm: 12,
		};

		it("takes a general and an image slot for image generation", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			vi.mocked(lib.resolvePathRateLimit).mockReturnValue(imagesConfig);
			const generalRelease = vi.fn();
			const imageRelease = vi.fn();
			vi.mocked(lib.acquireOrgInflightSlot)
				.mockResolvedValueOnce({
					allowed: true,
					limit: 5,
					release: generalRelease,
				})
				.mockResolvedValueOnce({
					allowed: true,
					limit: 1,
					release: imageRelease,
				});
			const next = vi.fn(async () => undefined) as unknown as Next;

			await orgRateLimitMiddleware(makeContext("/v1/images/generations"), next);

			expect(next).toHaveBeenCalledOnce();
			const calls = vi.mocked(lib.acquireOrgInflightSlot).mock.calls;
			expect(calls).toHaveLength(2);
			expect(calls[1][1]).toBe(1);
			expect(calls[1][4]).toEqual({
				mediaClass: "images",
				getOccupied: undefined,
			});
			// Regular orgs resolve the tier's image ceiling lazily.
			await expect(calls[1][2]()).resolves.toBe(1);
			expect(generalRelease).toHaveBeenCalledOnce();
			expect(imageRelease).toHaveBeenCalledOnce();
			expect(countActiveVideoJobs).not.toHaveBeenCalled();
		});

		it("rejects with a 429 and frees the general slot when the image budget is full", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			vi.mocked(lib.resolvePathRateLimit).mockReturnValue(imagesConfig);
			const generalRelease = vi.fn();
			vi.mocked(lib.acquireOrgInflightSlot)
				.mockResolvedValueOnce({
					allowed: true,
					limit: 5,
					release: generalRelease,
				})
				.mockResolvedValueOnce({ allowed: false, limit: 1 });
			const c = makeContext("/v1/images/generations");
			const next = vi.fn(async () => undefined) as unknown as Next;

			await orgRateLimitMiddleware(c, next);

			expect(next).not.toHaveBeenCalled();
			expect(generalRelease).toHaveBeenCalledOnce();
			const [body, status] = vi.mocked(c.json).mock.calls[0] as unknown as [
				{ error: { message: string } },
				number,
			];
			expect(status).toBe(429);
			expect(body.error.message).toContain(
				"Too many concurrent image generations",
			);
		});

		it("counts running video jobs against the video budget", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			vi.mocked(lib.resolvePathRateLimit).mockReturnValue(videosConfig);
			vi.mocked(countActiveVideoJobs).mockResolvedValue(3);
			const next = vi.fn(async () => undefined) as unknown as Next;

			await orgRateLimitMiddleware(makeContext("/v1/videos"), next);

			const options = vi.mocked(lib.acquireOrgInflightSlot).mock.calls[1][4];
			expect(options?.mediaClass).toBe("videos");
			// The limiter reads the count itself, after it holds the slot.
			expect(countActiveVideoJobs).not.toHaveBeenCalled();
			await expect(options?.getOccupied?.()).resolves.toBe(3);
			expect(countActiveVideoJobs).toHaveBeenCalledWith("org-1");
		});

		it("raises the image ceiling to the tier during the request, and to the base once released", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			vi.mocked(lib.resolvePathRateLimit).mockReturnValue(imagesConfig);
			vi.mocked(lib.getOrgSpendTier).mockReturnValue({
				tier: 2,
				rpmMultiplier: 4,
				inflightLimit: 100,
				imageInflightLimit: 5,
				videoInflightLimit: 2,
				dailyCapUsd: 500,
				monthlyCapUsd: 5000,
				topUpDailyCapUsd: 2500,
			});
			const mediaMaxLimit = () =>
				vi.mocked(lib.acquireOrgInflightSlot).mock.calls[1][2]();
			let duringRequest: number | undefined;
			const next = vi.fn(async () => {
				duringRequest = await mediaMaxLimit();
			}) as unknown as Next;

			await orgRateLimitMiddleware(makeContext("/v1/images"), next);

			expect(duringRequest).toBe(5);
			expect(lib.getOrganizationLifetimeSpend).toHaveBeenCalledOnce();
			// Released scopes drop their tier resolver and use the base ceiling.
			await expect(mediaMaxLimit()).resolves.toBe(1);
			expect(lib.getOrganizationLifetimeSpend).toHaveBeenCalledOnce();
		});

		it("lets the chat handler take an image slot inside the request scope, once", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			const imageRelease = vi.fn();
			vi.mocked(lib.acquireOrgInflightSlot)
				.mockResolvedValueOnce({ allowed: true, limit: 5 })
				.mockResolvedValueOnce({
					allowed: true,
					limit: 1,
					release: imageRelease,
				});
			const results: boolean[] = [];
			const next = vi.fn(async () => {
				results.push((await acquireCurrentMediaSlot("images")).allowed);
				// A second image call in the same request reuses the slot.
				results.push((await acquireCurrentMediaSlot("images")).allowed);
				expect(imageRelease).not.toHaveBeenCalled();
			}) as unknown as Next;

			await orgRateLimitMiddleware(makeContext(), next);

			expect(results).toEqual([true, true]);
			expect(lib.acquireOrgInflightSlot).toHaveBeenCalledTimes(2);
			expect(imageRelease).toHaveBeenCalledOnce();
		});

		it("allows image slots outside any limiter scope", async () => {
			await expect(acquireCurrentMediaSlot("images")).resolves.toEqual({
				allowed: true,
				limit: 0,
			});
			expect(lib.acquireOrgInflightSlot).not.toHaveBeenCalled();
		});
	});

	describe("request retention", () => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		const REQUESTS = 20;

		// Sends REQUESTS concurrent requests, each holding a payload that only its
		// `next` reaches (as Hono's `next` reaches the context), and each opening
		// a keep-alive upstream socket. Returns how many payloads are still alive
		// after GC while those sockets stay open.
		async function retainedPayloads(
			handle: (c: Context, next: Next) => Promise<unknown>,
			{ holdResponseOpen = false } = {},
		): Promise<number> {
			const server = createServer((req, res) => {
				req.resume();
				req.on("end", () => setTimeout(() => res.end("ok"), 20));
			});
			server.keepAliveTimeout = 60_000;
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
			const payloads: Array<WeakRef<{ body: string }>> = [];
			try {
				await Promise.all(
					Array.from({ length: REQUESTS }, async (_, i) => {
						const payload = { body: `${i}`.padEnd(256 * 1024, "x") };
						payloads.push(new WeakRef(payload));
						const next = (async () => {
							const response = await fetch(url, { method: "POST", body: "x" });
							await response.text();
							return payload.body.length;
						}) as unknown as Next;
						const c = makeContext();
						if (holdResponseOpen) {
							// No "close" ever fires, so the scope is never released.
							Object.assign(c, { env: { outgoing: new EventEmitter() } });
						}
						await handle(c, next);
					}),
				);
				// Mock call records hold the middleware's closures.
				vi.clearAllMocks();
				await new Promise((resolve) => setImmediate(resolve));
				gc();
				await new Promise((resolve) => setImmediate(resolve));
				gc();
				const openSockets = await new Promise<number>((resolve, reject) =>
					server.getConnections((error, count) =>
						error ? reject(error) : resolve(count),
					),
				);
				expect(openSockets).toBeGreaterThan(0);
				return payloads.filter((ref) => ref.deref() !== undefined).length;
			} finally {
				server.closeAllConnections();
				await new Promise((resolve) => server.close(resolve));
			}
		}

		it("lets finished requests be collected while their upstream sockets stay open", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			vi.mocked(lib.acquireOrgInflightSlot).mockResolvedValue({
				allowed: true,
				limit: 500,
				release: vi.fn(),
			});

			const baseline = await retainedPayloads(async (_c, next) => await next());
			const scoped = await retainedPayloads(orgRateLimitMiddleware);

			expect(baseline).toBe(0);
			expect(scoped).toBe(baseline);
		});

		it("keeps an unreleased scope from reaching its request", async () => {
			vi.mocked(findOrganizationCachedById).mockResolvedValue(orgWith("pro"));
			vi.mocked(lib.acquireOrgInflightSlot).mockResolvedValue({
				allowed: true,
				limit: 500,
				release: vi.fn(),
			});

			await expect(
				retainedPayloads(orgRateLimitMiddleware, { holdResponseOpen: true }),
			).resolves.toBe(0);
		});
	});
});
