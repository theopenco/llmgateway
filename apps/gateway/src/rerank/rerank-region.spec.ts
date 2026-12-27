import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { ProviderKeyOptions } from "@llmgateway/db";

const amazon = (region: string) =>
	`https://bedrock-runtime.${region}.amazonaws.com`;
const invokeUrl = (baseUrl: string) =>
	`${baseUrl}/model/amazon.rerank-v1:0/invoke`;
const MODEL_REGION_URL = invokeUrl(amazon("us-west-2"));

interface KeySeed {
	id: string;
	provider?: string;
	/** The organization's own key; otherwise a platform-managed credential. */
	own?: boolean;
	baseUrl?: string;
	region?: string;
	options?: ProviderKeyOptions;
	maxRpm?: number;
	/** Dedicated to the test organization, with the shared fleet as fallback. */
	dedicated?: boolean;
	sortOrder?: number;
}

/** `rerank-v1` exists in us-west-2 only. */
describe("rerank on a model that is tied to a region", () => {
	const harness = createGatewayApiTestHarness();
	let calls: { url: string; token: string }[];
	/** Tokens the fake provider refuses, as for a key bound to another region. */
	let refusedTokens: Set<string>;

	beforeEach(async () => {
		resetKeyHealth();
		calls = [];
		refusedTokens = new Set();
		vi.stubEnv("LLM_AWS_BEDROCK_API_KEY", "");
		vi.stubEnv("LLM_AWS_BEDROCK_BASE_URL", "");
		vi.stubEnv("LLM_AWS_BEDROCK_REGION", "");
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : input.toString();
			const token = (new Headers(init?.headers).get("authorization") ?? "")
				.split(" ")
				.pop()!;
			calls.push({ url, token });
			if (refusedTokens.has(token)) {
				return Response.json(
					{ message: "The security token included in the request is invalid." },
					{ status: 403 },
				);
			}
			const amazonRegion = /^bedrock-runtime\.(.+)\.amazonaws\.com$/.exec(
				new URL(url).hostname,
			)?.[1];
			if (amazonRegion && amazonRegion !== "us-west-2") {
				return Response.json(
					{ message: "The provided model identifier is invalid." },
					{ status: 400 },
				);
			}
			return Response.json({
				results: [
					{ index: 1, relevance_score: 0.9 },
					{ index: 0, relevance_score: 0.1 },
				],
			});
		});
		await cdb.insert(tables.apiKey).values({
			id: "rerank-region-api-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Rerank region test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function seedKey(seed: KeySeed) {
		const organizationId = seed.own ? "org-id" : null;
		await cdb.insert(tables.providerKey).values({
			id: seed.id,
			...encryptProviderKeyForStorage(
				`${seed.id}-token`,
				seed.id,
				organizationId,
			),
			provider: seed.provider ?? "aws-bedrock",
			organizationId,
			managed: !seed.own,
			sortOrder: seed.sortOrder,
			region: seed.region,
			options: seed.options,
			maxRpm: seed.maxRpm,
			...(seed.dedicated && {
				dedicatedOrganizationIds: ["org-id"],
				dedicatedFallback: true,
			}),
			...(seed.own
				? { baseUrl: seed.baseUrl }
				: { config: seed.baseUrl ? { baseUrl: seed.baseUrl } : {} }),
		});
	}

	function request(model = "aws-bedrock/rerank-v1") {
		return app.request("/v1/rerank", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({ model, query: "q", documents: ["a", "b"] }),
		});
	}

	describe("managed credential", () => {
		beforeEach(async () => {
			await harness.setProjectMode("credits");
		});

		test.each(["rerank-v1", "aws-bedrock/rerank-v1:us-west-2"])(
			"with Amazon's address of another region serves %s in the model's region",
			async (model) => {
				await seedKey({ id: "managed", baseUrl: amazon("us-east-1") });

				const res = await request(model);

				expect(calls).toEqual([
					{ url: MODEL_REGION_URL, token: "managed-token" },
				]);
				expect(res.status).toBe(200);
			},
		);

		test("prefers the credential pinned to the model's region", async () => {
			await seedKey({ id: "unpinned", sortOrder: 1 });
			await seedKey({ id: "pinned", region: "us-west-2", sortOrder: 2 });

			expect((await request()).status).toBe(200);
			expect(calls.map(({ token }) => token)).toEqual(["pinned-token"]);
		});

		test("keeps a proxy address", async () => {
			await seedKey({
				id: "managed",
				baseUrl: "https://proxy.example.com/aws",
			});

			expect((await request()).status).toBe(200);
			expect(calls.map(({ url }) => url)).toEqual([
				invokeUrl("https://proxy.example.com/aws"),
			]);
		});

		test("tries the next credential when one is refused in the region", async () => {
			await seedKey({
				id: "first",
				baseUrl: amazon("us-east-1"),
				sortOrder: 1,
			});
			await seedKey({ id: "second", sortOrder: 2 });
			refusedTokens.add("first-token");

			expect((await request()).status).toBe(200);
			expect(calls).toEqual([
				{ url: MODEL_REGION_URL, token: "first-token" },
				{ url: MODEL_REGION_URL, token: "second-token" },
			]);
		});

		test("tries an unpinned credential after the pinned one is refused", async () => {
			await seedKey({ id: "unpinned", sortOrder: 1 });
			await seedKey({ id: "pinned", region: "us-west-2", sortOrder: 2 });
			refusedTokens.add("pinned-token");

			expect((await request()).status).toBe(200);
			expect(calls.map(({ token }) => token)).toEqual([
				"pinned-token",
				"unpinned-token",
			]);
		});

		test("tries an unpinned credential when the pinned one is at its limit", async () => {
			await seedKey({ id: "unpinned", sortOrder: 1 });
			await seedKey({
				id: "pinned",
				region: "us-west-2",
				maxRpm: 1,
				sortOrder: 2,
			});

			expect((await request()).status).toBe(200);
			expect((await request()).status).toBe(200);
			expect(calls.map(({ token }) => token)).toEqual([
				"pinned-token",
				"unpinned-token",
			]);
		});

		test("uses every dedicated credential before the shared ones", async () => {
			await seedKey({ id: "shared", region: "us-west-2", sortOrder: 1 });
			await seedKey({ id: "unpinned", dedicated: true, sortOrder: 2 });
			await seedKey({
				id: "pinned",
				dedicated: true,
				region: "us-west-2",
				maxRpm: 1,
				sortOrder: 3,
			});

			expect((await request()).status).toBe(200);
			expect((await request()).status).toBe(200);
			expect(calls.map(({ token }) => token)).toEqual([
				"pinned-token",
				"unpinned-token",
			]);
		});

		test("answers 502 without provider details when every credential is refused", async () => {
			await seedKey({ id: "only", baseUrl: amazon("us-east-1") });
			refusedTokens.add("only-token");

			const res = await request();

			expect(res.status).toBe(502);
			const text = await res.text();
			expect(text).not.toContain("security token");
			expect(text).not.toContain("us-east-1");
			expect(calls).toHaveLength(1);
		});

		test("skips a credential with an EU address for one that may serve the region", async () => {
			await seedKey({
				id: "eu",
				baseUrl: amazon("eu-central-1"),
				sortOrder: 1,
			});
			await seedKey({ id: "other", sortOrder: 2 });

			expect((await request()).status).toBe(200);
			expect(calls).toEqual([{ url: MODEL_REGION_URL, token: "other-token" }]);
		});

		test("sends nothing when only an EU address is configured", async () => {
			await seedKey({ id: "eu", baseUrl: amazon("eu-central-1") });

			const res = await request();

			expect(calls).toEqual([]);
			expect(res.status).toBe(500);
			expect(await res.text()).toContain("currently not available");
		});
	});

	describe("environment credential", () => {
		beforeEach(async () => {
			await harness.setProjectMode("credits");
			vi.stubEnv("LLM_AWS_BEDROCK_API_KEY", "env-token");
		});

		test("with Amazon's address of another region uses the model's region", async () => {
			vi.stubEnv("LLM_AWS_BEDROCK_BASE_URL", amazon("us-east-1"));

			expect((await request()).status).toBe(200);
			expect(calls).toEqual([{ url: MODEL_REGION_URL, token: "env-token" }]);
		});

		test.each(["LLM_AWS_BEDROCK_BASE_URL", "LLM_AWS_BEDROCK_REGION"])(
			"sends nothing when %s is European",
			async (name) => {
				vi.stubEnv(
					name,
					name.endsWith("_REGION") ? "eu." : amazon("eu-central-1"),
				);

				const res = await request();

				expect(calls).toEqual([]);
				expect(res.status).toBe(500);
				expect(await res.text()).toContain("currently not available");
			},
		);

		test("skips EU addresses among several, also on a retry", async () => {
			vi.stubEnv("LLM_AWS_BEDROCK_API_KEY", "eu-1,us-1,eu-2,us-2");
			vi.stubEnv(
				"LLM_AWS_BEDROCK_BASE_URL",
				["eu-central-1", "us-east-1", "eu-west-1", "us-east-1"]
					.map(amazon)
					.join(","),
			);
			refusedTokens.add("us-1");

			expect((await request()).status).toBe(200);
			expect(calls).toEqual([
				{ url: MODEL_REGION_URL, token: "us-1" },
				{ url: MODEL_REGION_URL, token: "us-2" },
			]);
		});
	});

	describe("own key", () => {
		beforeEach(async () => {
			await harness.setProjectMode("api-keys");
		});

		test("with Amazon's address of another region uses the model's region", async () => {
			await seedKey({ id: "own", own: true, baseUrl: amazon("us-east-1") });

			expect((await request()).status).toBe(200);
			expect(calls).toEqual([{ url: MODEL_REGION_URL, token: "own-token" }]);
		});

		test.each([
			"https://bedrock.proxy.example.com/v2",
			"https://vpce-0a1b2c.bedrock-runtime.us-east-1.vpce.amazonaws.com",
		])("keeps the private address %s", async (baseUrl) => {
			await seedKey({ id: "own", own: true, baseUrl });

			expect((await request()).status).toBe(200);
			expect(calls.map(({ url }) => url)).toEqual([invokeUrl(baseUrl)]);
		});

		test("a refused key says so after the next one was tried", async () => {
			await seedKey({
				id: "first",
				own: true,
				baseUrl: amazon("us-east-1"),
				sortOrder: 1,
			});
			await seedKey({ id: "second", own: true, sortOrder: 2 });
			refusedTokens.add("first-token").add("second-token");

			const res = await request();

			expect(calls).toEqual([
				{ url: MODEL_REGION_URL, token: "first-token" },
				{ url: MODEL_REGION_URL, token: "second-token" },
			]);
			expect(res.status).toBe(502);
			expect(await res.text()).toContain("security token");
			expect(await waitForLogs(2)).toHaveLength(2);
		});

		const euKeys: [string, Partial<KeySeed>][] = [
			["address", { baseUrl: amazon("eu-central-1") }],
			["region", { options: { aws_bedrock_region: "eu-central-1" } }],
			["profile region", { options: { aws_bedrock_region: "eu" } }],
			["profile prefix", { options: { aws_bedrock_region_prefix: "eu." } }],
		];

		test.each(euKeys)(
			"with an EU %s is refused, and hybrid mode does not fall back to credits",
			async (_, seed) => {
				await seedKey({ id: "own", own: true, ...seed });
				await seedKey({ id: "managed" });

				for (const mode of ["api-keys", "hybrid"] as const) {
					await harness.setProjectMode(mode);
					const res = await request();
					expect(res.status).toBe(400);
					const { error } = await res.json();
					expect(error.code).toBe("model_not_available_in_region");
					expect(error.message).toContain("us-west-2");
				}
				expect(calls).toEqual([]);
			},
		);

		test("with an EU address is skipped for one that may serve the region", async () => {
			await seedKey({
				id: "eu",
				own: true,
				baseUrl: amazon("eu-central-1"),
				sortOrder: 1,
			});
			await seedKey({ id: "other", own: true, sortOrder: 2 });

			expect((await request()).status).toBe(200);
			expect(calls).toEqual([{ url: MODEL_REGION_URL, token: "other-token" }]);
		});

		test("an EU key at its rate limit does not fall back to credits", async () => {
			await harness.setProjectMode("hybrid");
			const baseUrl =
				"https://vpce-0a1b2c.bedrock-runtime.eu-central-1.vpce.amazonaws.com";
			await seedKey({ id: "own", own: true, baseUrl, maxRpm: 1 });
			await seedKey({ id: "managed" });

			expect((await request()).status).toBe(200);
			expect((await request()).status).toBe(400);
			expect(calls).toEqual([{ url: invokeUrl(baseUrl), token: "own-token" }]);
		});

		test.each(["api-keys", "hybrid"] as const)(
			"an EU address that may no longer be used is refused in %s mode",
			async (mode) => {
				vi.stubEnv("ALLOW_PROVIDER_BASE_URL_OVERRIDE", "false");
				await harness.setProjectMode(mode);
				await seedKey({
					id: "own",
					own: true,
					baseUrl: amazon("eu-central-1"),
				});
				await seedKey({ id: "managed" });

				const res = await request();

				expect(res.status).toBe(400);
				expect((await res.json()).error.code).toBe(
					"model_not_available_in_region",
				);
				expect(calls).toEqual([]);
			},
		);

		test("a failing EU private endpoint does not fall back to credits", async () => {
			await harness.setProjectMode("hybrid");
			const baseUrl =
				"https://vpce-0a1b2c.bedrock-runtime.eu-central-1.vpce.amazonaws.com";
			await seedKey({ id: "own", own: true, baseUrl });
			await seedKey({ id: "managed" });
			refusedTokens.add("own-token");

			expect((await request()).status).toBe(502);
			expect(calls).toEqual([{ url: invokeUrl(baseUrl), token: "own-token" }]);
		});

		test("the EU endpoint refuses the model", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await seedKey({ id: "own", own: true, baseUrl: amazon("us-east-1") });

			const res = await request();

			expect(res.status).toBe(400);
			expect((await res.json()).error.code).toBe(
				"model_not_available_in_region",
			);
			expect(calls).toEqual([]);
		});

		test("a model without a region keeps the key's address", async () => {
			await seedKey({
				id: "own",
				own: true,
				provider: "cohere",
				baseUrl: amazon("us-east-1"),
			});

			await request("cohere/rerank-v5.0-fast");

			expect(calls.map(({ url }) => url)).toEqual([
				`${amazon("us-east-1")}/v1/rerank`,
			]);
		});
	});
});
