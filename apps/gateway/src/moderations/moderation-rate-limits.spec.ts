import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { checkOpenAIContentFilter } from "@/chat/tools/openai-content-filter.js";
import { resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const TOKEN = "real-token-moderation-limits";
const MODERATION_MODEL = "openai-moderation";
const NAMED_MODEL = `openai/${MODERATION_MODEL}`;
const LIMIT_HEADERS = [
	"Retry-After",
	"RateLimit-Reset",
	"X-RateLimit-Reset",
	"RateLimit-Remaining",
] as const;

function counterKey(owner: string, model: string, window = "rpm") {
	return `rate_limit:provider_cap:${window}:${owner}:openai:${model}`;
}

describe("admin rate limits on /v1/moderations", () => {
	const harness = createGatewayApiTestHarness();
	/** Authorization header of every upstream moderation call. */
	let upstreamKeys: (string | null)[] = [];
	/** Upstream credentials that answer 401. */
	let rejectedKeys: string[] = [];

	beforeEach(async () => {
		upstreamKeys = [];
		rejectedKeys = [];
		resetKeyHealth();
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-first,sk-second");
		vi.stubEnv("LLM_OPENAI_BASE_URL", harness.mockServerUrl);
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await harness.setProjectMode("credits");
		await db.insert(tables.apiKey).values({
			id: "moderation-limits-key",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.endsWith("/v1/moderations")) {
				const key = new Headers(init?.headers).get("authorization");
				upstreamKeys.push(key);
				if (rejectedKeys.some((rejected) => key === `Bearer ${rejected}`)) {
					return Response.json(
						{ error: { message: "Incorrect API key provided" } },
						{ status: 401 },
					);
				}
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetKeyHealth();
	});

	async function moderate(model?: string) {
		return await app.request("/v1/moderations", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify({ input: "A harmless sentence.", model }),
		});
	}

	async function chat() {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
				"X-No-Fallback": "true",
			},
			body: JSON.stringify({
				model: "openai/gpt-4o-mini",
				messages: [{ role: "user", content: "Hello" }],
			}),
		});
	}

	async function addLimit(
		values: Partial<typeof tables.rateLimit.$inferInsert> = {},
	) {
		await db.insert(tables.rateLimit).values({
			organizationId: "org-id",
			provider: "openai",
			model: MODERATION_MODEL,
			maxRpm: 1,
			...values,
		});
	}

	test("answers 429 like chat and makes no upstream call", async () => {
		await addLimit();
		await addLimit({ model: "gpt-4o-mini" });

		expect((await moderate()).status).toBe(200);
		expect(upstreamKeys).toHaveLength(1);

		const limited = await moderate();
		expect(limited.status).toBe(429);
		expect(upstreamKeys).toHaveLength(1);

		expect((await chat()).status).toBe(200);
		const chatLimited = await chat();
		expect(chatLimited.status).toBe(429);

		expect(await limited.json()).toEqual(await chatLimited.json());
		for (const header of LIMIT_HEADERS) {
			expect(limited.headers.get(header), header).toMatch(/^\d+$/);
			expect(chatLimited.headers.get(header), header).toMatch(/^\d+$/);
		}
		expect(limited.headers.get("RateLimit-Remaining")).toBe("0");
		expect(Number(limited.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
		expect(limited.headers.get("RateLimit-Reset")).toBe(
			limited.headers.get("Retry-After"),
		);

		const logs = await waitForLogs(4);
		const rejection = logs.filter(
			(log) => log.apiOrigin === "moderations" && log.hasError,
		);
		expect(rejection).toHaveLength(1);
		expect(rejection[0]).toMatchObject({
			finishReason: "client_error",
			cost: 0,
			errorDetails: { statusCode: 429 },
		});
	});

	test("changes nothing without an admin limit", async () => {
		for (let i = 0; i < 3; i++) {
			expect((await moderate()).status).toBe(200);
		}
		expect(upstreamKeys).toHaveLength(3);
		expect(await redisClient.keys("rate_limit:provider_cap:*")).toEqual([]);
	});

	test("counts a request that rotates keys once", async () => {
		await addLimit({ maxRpm: 2 });
		rejectedKeys = ["sk-first"];

		expect((await moderate()).status).toBe(200);
		expect(upstreamKeys).toEqual(["Bearer sk-first", "Bearer sk-second"]);
		expect(
			await redisClient.zcard(counterKey("org-id", MODERATION_MODEL)),
		).toBe(1);

		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(429);
	});

	test("ignores a limit of another organization", async () => {
		await db.insert(tables.organization).values({
			id: "other-org",
			name: "Test Organization",
			billingEmail: "user",
		});
		await addLimit({ organizationId: "other-org" });

		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(200);
	});

	test("limits an enterprise organization that the path limit exempts", async () => {
		vi.stubEnv("GATEWAY_RATE_LIMITS_ENABLED", "true");
		vi.stubEnv("GATEWAY_RATE_LIMIT_MODERATIONS_RPM", "1");
		await harness.setTrustTierOverride(0);

		expect((await moderate()).status).toBe(200);
		const pathLimited = await moderate();
		expect(pathLimited.status).toBe(429);
		expect((await pathLimited.json()).error.message).toContain(
			"Rate limit exceeded for /v1/moderations",
		);

		await harness.setOrganizationPlan("enterprise");
		await redisClient.flushdb();
		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(200);

		await addLimit();
		await redisClient.flushdb();
		expect((await moderate()).status).toBe(200);
		const adminLimited = await moderate();
		expect(adminLimited.status).toBe(429);
		expect((await adminLimited.json()).error.message).toContain(
			"maximum 1 requests per minute for this provider/model",
		);
	});

	test.each([
		["strict", 429],
		["soft", 429],
		["lax", 200],
	] as const)(
		"a %s limit answers %s once full when the request names the provider",
		async (mode, status) => {
			await addLimit({ mode });

			expect((await moderate(NAMED_MODEL)).status).toBe(200);
			expect((await moderate(NAMED_MODEL)).status).toBe(status);
			// Exempt requests still count; rejected ones do not.
			expect(
				await redisClient.zcard(counterKey("org-id", MODERATION_MODEL)),
			).toBe(status === 200 ? 2 : 1);
			expect((await moderate()).status).toBe(429);
		},
	);

	test("a limit of 0 answers 429, or 503 when the request names the provider", async () => {
		await addLimit({ maxRpm: 0 });

		expect((await moderate()).status).toBe(429);
		const named = await moderate(NAMED_MODEL);
		expect(named.status).toBe(503);
		expect(named.headers.get("Retry-After")).toBeNull();
		expect((await named.json()).error.message).toContain(
			`Provider openai is currently unavailable for ${MODERATION_MODEL}`,
		);
		expect(upstreamKeys).toEqual([]);

		const logs = await waitForLogs(2);
		expect(
			logs.find((log) => log.errorDetails?.statusCode === 503),
		).toMatchObject({
			apiOrigin: "moderations",
			usedProvider: "llmgateway",
			providerKeyId: null,
			finishReason: "gateway_error",
			hasError: true,
			cost: 0,
		});
	});

	test("a lax limit of 0 still serves requests that name the provider", async () => {
		await addLimit({ maxRpm: 0, mode: "lax" });

		expect((await moderate()).status).toBe(429);
		expect(upstreamKeys).toEqual([]);
		expect((await moderate(NAMED_MODEL)).status).toBe(200);
		expect(upstreamKeys).toHaveLength(1);
	});

	test.each(["credits", "hybrid"] as const)(
		"a rejected request takes no round-robin turn in %s mode",
		async (mode) => {
			await harness.setProjectMode(mode);
			for (const [sortOrder, id] of ["pool-a", "pool-b"].entries()) {
				await db.insert(tables.providerKey).values({
					id,
					provider: "openai",
					managed: true,
					organizationId: null,
					sortOrder,
					selectionStrategy: "round_robin",
					config: { baseUrl: harness.mockServerUrl },
					...encryptProviderKeyForStorage(`sk-${id}`, id, null),
				});
			}
			await addLimit();

			expect((await moderate()).status).toBe(200);
			expect((await moderate()).status).toBe(429);
			await redisClient.del(counterKey("org-id", MODERATION_MODEL));
			expect((await moderate()).status).toBe(200);
			expect(upstreamKeys).toEqual(["Bearer sk-pool-a", "Bearer sk-pool-b"]);
		},
	);

	test("a failed log write does not hide the 503", async () => {
		await addLimit({ maxRpm: 0 });
		vi.spyOn(redisClient, "lpush").mockRejectedValue(
			new Error("Queue unavailable"),
		);
		expect((await moderate(NAMED_MODEL)).status).toBe(503);
	});

	test("a provider-wide shared limit counts moderations with chat", async () => {
		await addLimit({
			organizationId: null,
			model: null,
			enforcement: "global",
			maxRpm: 2,
		});

		expect((await chat()).status).toBe(200);
		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(429);
		expect((await chat()).status).toBe(429);
	});

	test("a shared token limit used up by chat blocks moderations", async () => {
		await addLimit({
			organizationId: null,
			model: null,
			enforcement: "global",
			maxRpm: null,
			maxTpm: 1,
		});

		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(200);
		expect((await chat()).status).toBe(200);
		await waitForLogs(3);
		const limited = await moderate();
		expect(limited.status).toBe(429);
		expect((await limited.json()).error.message).toContain(
			"maximum 1 tokens per minute",
		);
	});

	test("a provider-wide limit per organization counts moderations on their own", async () => {
		await addLimit({ model: null });

		expect((await chat()).status).toBe(200);
		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(429);
	});

	test("applies to requests served with the organization's own key", async () => {
		await harness.setProjectMode("api-keys");
		await db.insert(tables.providerKey).values({
			id: "own-openai-key",
			...encryptProviderKeyForStorage("sk-own", "own-openai-key", "org-id"),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
		await addLimit();

		expect((await moderate()).status).toBe(200);
		expect((await moderate()).status).toBe(429);
		expect(upstreamKeys).toEqual(["Bearer sk-own"]);
	});

	test("a request refused for missing credits uses no slot", async () => {
		await addLimit();
		await harness.setOrganizationCredits("0");
		expect((await moderate()).status).toBe(402);
		expect(
			await redisClient.exists(counterKey("org-id", MODERATION_MODEL)),
		).toBe(0);
	});

	test("the gateway's own content filter calls do not count", async () => {
		await addLimit();
		await checkOpenAIContentFilter(
			[{ role: "user", content: "A sentence for the content filter" }],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "moderation-limits-key",
			},
		);
		expect(upstreamKeys).toHaveLength(1);
		expect(
			await redisClient.exists(counterKey("org-id", MODERATION_MODEL)),
		).toBe(0);
		expect((await moderate()).status).toBe(200);
	});
});
