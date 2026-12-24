import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/app.js";
import { getTrackedKeyMetrics, resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const KEYS = ["moderation-key-0", "moderation-key-1"];
/** Recognizable limits, so that a leak shows up in a text search. */
const LIMIT_VALUES = ["71993", "71994", "71995"];

type Reply = (init: RequestInit | undefined) => Response | Promise<Response>;

function rateLimited(resetTokens: string): Reply {
	return () =>
		Response.json(
			{ error: { message: "Slow down", code: "rate_limit_exceeded" } },
			{
				status: 429,
				headers: {
					"retry-after": "17",
					"x-request-id": `req-${resetTokens}`,
					"x-ratelimit-limit-requests": LIMIT_VALUES[0],
					"x-ratelimit-remaining-requests": LIMIT_VALUES[1],
					"x-ratelimit-reset-requests": "1s",
					"x-ratelimit-limit-tokens": LIMIT_VALUES[2],
					"x-ratelimit-remaining-tokens": "0",
					"x-ratelimit-reset-tokens": resetTokens,
					"openai-organization": "not-logged",
				},
			},
		);
}

const verdict: Reply = () =>
	Response.json({
		id: "modr-1",
		model: "omni-moderation-latest",
		results: [{ flagged: false }],
	});

describe("/v1/moderations attempts", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		resetKeyHealth();
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("LLM_")) {
				vi.stubEnv(name, "");
			}
		}
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await db.insert(tables.apiKey).values({
			id: "attempts-api-key",
			...hashApiKeyForStorage("attempts-token"),
			projectId: "project-id",
			description: "Moderation attempts test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetKeyHealth();
	});

	async function seedPlatformKeys() {
		await harness.setProjectMode("credits");
		await harness.setOrganizationCredits("100");
		for (const [sortOrder, id] of KEYS.entries()) {
			await db.insert(tables.providerKey).values({
				id,
				provider: "openai",
				managed: true,
				organizationId: null,
				sortOrder,
				selectionStrategy: "ordered",
				maxRpm: 100,
				...encryptProviderKeyForStorage(`token-${id}`, id, null),
			});
		}
	}

	/** Sends one request; upstream call `n` gets `replies[n]`. */
	async function moderate(replies: Reply[], signal?: AbortSignal) {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async (_input, init) => await replies[calls++]!(init),
		);
		const res = await app.request("/v1/moderations", {
			method: "POST",
			headers: {
				Authorization: "Bearer attempts-token",
				"Content-Type": "application/json",
				"x-request-id": "attempts-request",
			},
			body: JSON.stringify({ input: "hello" }),
			signal,
		});
		const text = await res.text();
		expect(calls).toBe(replies.length);
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0].retried).toBe(false);
		expect(logs[0].retriedByLogId).toBeNull();
		return {
			res,
			text,
			log: logs[0],
			lines: warn.mock.calls
				.filter(([event]) => event === "gateway_moderations_error")
				.map(([, payload]) => payload as Record<string, unknown>),
		};
	}

	const requestsCounted = async () =>
		await Promise.all(
			KEYS.map(
				async (id) =>
					await redisClient.zcard(`rate_limit:provider_key:rpm:${id}`),
			),
		);

	it("keeps both failed attempts in one row and our limits in one line", async () => {
		await seedPlatformKeys();
		const { res, text, log, lines } = await moderate([
			rateLimited("6ms"),
			rateLimited("7ms"),
		]);

		expect(res.status).toBe(502);
		expect(log.hasError).toBe(true);
		expect(log.errorDetails?.statusCode).toBe(429);
		expect(log.providerKeyId).toBe(KEYS[1]);
		expect(Number(log.cost)).toBe(0);
		const { routing } = log.routingMetadata!;
		expect(routing).toEqual([
			{
				provider: "openai",
				model: "openai-moderation",
				status_code: 429,
				error_type: expect.any(String),
				succeeded: false,
				apiKeyHash: expect.any(String),
				credentialSource: "platform",
			},
			expect.objectContaining({ status_code: 429, succeeded: false }),
		]);
		// How the worker books the first attempt on its key; the row is the second.
		expect(log.apiOrigin).toBe("moderations");
		expect(log.usedProvider).toBe("openai");
		expect(log.internalErrorDetails).toEqual({
			failedKeyAttempts: [
				{ providerKeyId: KEYS[0], finishReason: "upstream_error" },
			],
		});

		expect(lines).toHaveLength(1);
		const rateLimit = {
			limitRequests: LIMIT_VALUES[0],
			remainingRequests: LIMIT_VALUES[1],
			resetRequests: "1s",
			limitTokens: LIMIT_VALUES[2],
			remainingTokens: "0",
		};
		expect(lines[0]).toEqual({
			requestId: "attempts-request",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "attempts-api-key",
			outcome: "failed",
			attempts: ["6ms", "7ms"].map((resetTokens, index) => ({
				keyId: KEYS[index],
				status: 429,
				errorType: expect.any(String),
				upstreamClientRequestId: expect.any(String),
				upstreamRequestId: `req-${resetTokens}`,
				rateLimit: { ...rateLimit, resetTokens },
			})),
		});

		// Our limits stay out of everything the customer can read.
		const visible = [
			text,
			JSON.stringify([...res.headers]),
			JSON.stringify(log),
		];
		// The id of our own key is not for the customer either.
		expect(JSON.stringify(log.routingMetadata)).not.toContain(KEYS[0]);
		for (const value of LIMIT_VALUES) {
			expect(visible.some((part) => part.includes(value))).toBe(false);
		}
		expect(res.headers.has("x-ratelimit-limit-requests")).toBe(false);

		// Key health and the keys' own request caps still see both attempts.
		for (const id of KEYS) {
			expect(getTrackedKeyMetrics(id).consecutiveErrors).toBe(1);
		}
		expect(await requestsCounted()).toEqual([1, 1]);
	});

	it("shows the failed attempt in the row of a request that recovered", async () => {
		await seedPlatformKeys();
		const { res, log, lines } = await moderate([rateLimited("6ms"), verdict]);

		expect(res.status).toBe(200);
		expect(log.hasError).toBe(false);
		expect(log.finishReason).toBe("stop");
		expect(log.providerKeyId).toBe(KEYS[1]);
		expect(Number(log.cost)).toBeCloseTo(0.00001, 8);
		expect(log.routingMetadata?.routing).toMatchObject([
			{ status_code: 429, succeeded: false },
			{ status_code: 200, error_type: "none", succeeded: true },
		]);
		expect(lines).toEqual([expect.objectContaining({ outcome: "recovered" })]);
		expect(getTrackedKeyMetrics(KEYS[0]).consecutiveErrors).toBe(1);
		expect(getTrackedKeyMetrics(KEYS[1]).consecutiveErrors).toBe(0);
		expect(await requestsCounted()).toEqual([1, 1]);
	});

	it.each([
		["a refused credential", 401, "Incorrect API key", "gateway_error"],
		[
			"a model the account does not have",
			400,
			"The model `omni-moderation-latest` does not exist",
			"upstream_error",
		],
	] as const)(
		"keeps the finish reason of %s for the key's numbers",
		async (_name, status, message, finishReason) => {
			await seedPlatformKeys();
			const { res, log } = await moderate([
				() => Response.json({ error: { message } }, { status }),
				verdict,
			]);

			expect(res.status).toBe(200);
			expect(log.internalErrorDetails).toEqual({
				failedKeyAttempts: [{ providerKeyId: KEYS[0], finishReason }],
			});
		},
	);

	it.each([
		["network_error", () => new TypeError("fetch failed"), 502],
		[
			"upstream_timeout",
			() => new DOMException("signal timed out", "TimeoutError"),
			504,
		],
	] as const)(
		"keeps a %s on every key in one row",
		async (type, error, status) => {
			await seedPlatformKeys();
			const fail: Reply = () => {
				throw error();
			};
			const { res, log } = await moderate([fail, fail]);

			expect(res.status).toBe(status);
			expect(log.finishReason).toBe("upstream_error");
			expect(Number(log.cost)).toBe(0);
			expect(log.routingMetadata?.routing).toMatchObject([
				{ status_code: 0, error_type: type, succeeded: false },
				{ status_code: 0, error_type: type, succeeded: false },
			]);
		},
	);

	it("keeps the failed attempt when the client cancels the next one", async () => {
		await seedPlatformKeys();
		const controller = new AbortController();
		const { log, lines } = await moderate(
			[
				rateLimited("6ms"),
				() => {
					const error = new DOMException("aborted", "AbortError");
					controller.abort(error);
					throw error;
				},
			],
			controller.signal,
		);

		expect(log.canceled).toBe(true);
		expect(log.hasError).toBe(false);
		expect(log.routingMetadata?.routing).toMatchObject([{ status_code: 429 }]);
		expect(log.internalErrorDetails).toEqual({
			failedKeyAttempts: [
				{ providerKeyId: KEYS[0], finishReason: "upstream_error" },
			],
		});
		expect(lines).toEqual([expect.objectContaining({ outcome: "canceled" })]);
	});

	it("names the customer's own key on its attempt", async () => {
		await harness.setProjectMode("api-keys");
		await db.insert(tables.providerKey).values({
			id: "byok-key",
			provider: "openai",
			organizationId: "org-id",
			...encryptProviderKeyForStorage("token-byok", "byok-key", "org-id"),
		});
		const { log, lines } = await moderate([
			() => Response.json({ error: { message: "Bad key" } }, { status: 401 }),
		]);

		expect(log.usedMode).toBe("api-keys");
		expect(log.providerKeyId).toBe("byok-key");
		expect(log.routingMetadata?.routing).toEqual([
			expect.objectContaining({
				status_code: 401,
				credentialSource: "byok",
				providerKeyId: "byok-key",
			}),
		]);
		expect(lines).toEqual([]);
	});

	it("leaves the row of a first try that works as it was", async () => {
		await seedPlatformKeys();
		const { log, lines } = await moderate([verdict]);

		expect(log.routingMetadata).toBeNull();
		expect(log.internalErrorDetails).toBeNull();
		expect(log.providerKeyId).toBe(KEYS[0]);
		expect(lines).toEqual([]);
		expect(await requestsCounted()).toEqual([1, 0]);
	});
});
