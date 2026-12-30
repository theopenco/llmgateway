import { describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { getApiKeyFingerprint } from "@/lib/api-key-fingerprint.js";
import { resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { resetFailOnceCounter } from "@/test-utils/mock-openai-server.js";
import {
	getOrganizationSafetyIdentifier,
	waitForLogs,
} from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("embeddings", () => {
	const harness = createGatewayApiTestHarness();

	test("/v1/embeddings rejects dev-plan personal orgs with 403", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await harness.setDevPlan({ devPlan: "pro" });

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "The food was delicious",
			}),
		});

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain(
			"Embeddings are not available for coding plans",
		);
	});

	test("/v1/embeddings returns 402 when the dev-plan allowance is exhausted and PAYG overflow is off", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-devplan-exhausted",
			...hashApiKeyForStorage("real-token-embeddings-devplan-exhausted"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-embeddings-devplan-exhausted",
			provider: "openai",
			...encryptProviderKeyForStorage(
				"openai-token",
				"managed-embeddings-devplan-exhausted",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
		});
		await harness.setDevPlan({
			devPlan: "pro",
			creditsLimit: "100",
			creditsUsed: "100",
			paygEnabled: false,
		});
		await db
			.update(tables.organization)
			.set({ kind: "default", credits: "50" })
			.where(eq(tables.organization.id, "org-id"));

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-devplan-exhausted",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "The food was delicious",
			}),
		});

		expect(res.status).toBe(402);
		expect(JSON.stringify(await res.json())).toContain(
			"Dev Plan credit limit reached",
		);
	});

	test("/v1/embeddings serves Azure deployments on the v1 API", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-azure",
			...hashApiKeyForStorage("real-token-embeddings-azure"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-azure-embeddings",
			...encryptProviderKeyForStorage(
				"azure-embeddings-token",
				"provider-key-azure-embeddings",
				"org-id",
			),
			provider: "azure",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-azure",
			},
			body: JSON.stringify({
				model: "azure/text-embedding-3-small",
				input: "The food was delicious",
			}),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json).toHaveProperty("model", "azure/text-embedding-3-small");
		expect(json.data[0].embedding).toHaveLength(1536);
	});

	test("/v1/embeddings retries with another BYOK key after upstream 500", async () => {
		resetFailOnceCounter();

		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-retry",
			...hashApiKeyForStorage("real-token-embeddings-retry"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values([
			{
				id: "provider-key-openai-primary",
				...encryptProviderKeyForStorage(
					"openai-primary-token",
					"provider-key-openai-primary",
					"org-id",
				),
				provider: "openai",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			},
			{
				id: "provider-key-openai-secondary",
				...encryptProviderKeyForStorage(
					"openai-secondary-token",
					"provider-key-openai-secondary",
					"org-id",
				),
				provider: "openai",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			},
		]);

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-retry",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "TRIGGER_FAIL_ONCE first call should fail",
			}),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json).toHaveProperty("object", "list");
		expect(json).toHaveProperty("model", "openai/text-embedding-3-small");
		expect(Array.isArray(json.data)).toBe(true);

		const logs = await waitForLogs(2);
		const embeddingLogs = logs.filter(
			(l) => l.usedModel === "openai/text-embedding-3-small",
		);
		expect(embeddingLogs).toHaveLength(2);

		const failedLog = embeddingLogs.find((l) => l.hasError);
		const successLog = embeddingLogs.find((l) => !l.hasError);
		expect(failedLog).toBeDefined();
		expect(successLog).toBeDefined();
		expect(failedLog?.finishReason).toBe("upstream_error");
		expect(failedLog?.retried).toBe(true);
		expect(failedLog?.retriedByLogId).toBe(successLog?.id);
		expect(successLog?.finishReason).toBe("stop");
		expect(successLog?.retried).toBe(false);

		// Routing metadata mirrors the chat path: the final log captures the full
		// per-key attempt chain with cross-links to each attempt's log.
		const routingMetadata = successLog?.routingMetadata;
		expect(routingMetadata?.selectedProvider).toBe("openai");
		expect(routingMetadata?.selectionReason).toBe("single-provider-available");
		expect(routingMetadata?.availableProviders).toEqual(["openai"]);
		expect(routingMetadata?.usedApiKeyHash).toBeTruthy();

		const routing = routingMetadata?.routing;
		expect(routing).toHaveLength(2);
		expect(routing?.[0]).toMatchObject({
			provider: "openai",
			model: "text-embedding-3-small",
			succeeded: false,
			logId: failedLog?.id,
		});
		expect(routing?.[1]).toMatchObject({
			provider: "openai",
			model: "text-embedding-3-small",
			succeeded: true,
			logId: successLog?.id,
		});
		// The two attempts rotated across distinct BYOK keys.
		expect(routing?.[0].apiKeyHash).toBeTruthy();
		expect(routing?.[1].apiKeyHash).toBeTruthy();
		expect(routing?.[0].apiKeyHash).not.toBe(routing?.[1].apiKeyHash);
	});

	test("/v1/embeddings does not persist payload when retention is disabled", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));

		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-retention-none",
			...hashApiKeyForStorage("real-token-embeddings-retention-none"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-embeddings-retention-none",
			...encryptProviderKeyForStorage(
				"openai-token",
				"provider-key-embeddings-retention-none",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-retention-none",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "secret retention payload",
			}),
		});

		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const embeddingLog = logs.find(
			(l) => l.usedModel === "openai/text-embedding-3-small",
		);
		expect(embeddingLog).toBeDefined();
		expect(embeddingLog?.hasError).toBe(false);
		expect(embeddingLog?.finishReason).toBe("stop");
		// Payload never reaches the database for a non-retaining org.
		expect(embeddingLog?.messages).toBeNull();
		expect(embeddingLog?.content).toBeNull();
		expect(embeddingLog?.reasoningContent).toBeNull();
	});

	test("/v1/embeddings omits safety identifiers on BYOK", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-safety",
			...hashApiKeyForStorage("real-token-embeddings-safety"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-embeddings-safety",
			...encryptProviderKeyForStorage(
				"openai-token",
				"provider-key-embeddings-safety",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-safety",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "safety attribution input",
				user: "client-controlled-user",
			}),
		});

		expect(res.status).toBe(200);
		const logs = await waitForLogs(1);
		const embeddingLog = logs.find(
			(log) => log.usedModel === "openai/text-embedding-3-small",
		);
		expect(embeddingLog?.upstreamRequest).not.toHaveProperty("user");
		expect(embeddingLog?.params).toMatchObject({
			safety_identifier: "client-controlled-user",
		});
	});

	test("/v1/embeddings forwards the organization identifier as user on credits", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-safety-on",
			...hashApiKeyForStorage("real-token-embeddings-safety-on"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-embeddings-safety-on",
			provider: "openai",
			...encryptProviderKeyForStorage(
				"openai-token",
				"managed-embeddings-safety-on",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
		});

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-safety-on",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "safety attribution on input",
				user: "client-controlled-user",
			}),
		});

		expect(res.status).toBe(200);
		const logs = await waitForLogs(1);
		const embeddingLog = logs.find(
			(log) => log.usedModel === "openai/text-embedding-3-small",
		);
		expect(embeddingLog?.upstreamRequest).toMatchObject({
			user: await getOrganizationSafetyIdentifier("org-id"),
		});
	});

	test("/v1/embeddings omits user when the managed credential turns forwarding off", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-safety-off",
			...hashApiKeyForStorage("real-token-embeddings-safety-off"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-embeddings-safety-off",
			provider: "openai",
			...encryptProviderKeyForStorage(
				"openai-token",
				"managed-embeddings-safety-off",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
			forwardSafetyIdentifier: false,
		});

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-safety-off",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "safety attribution off input",
				user: "client-controlled-user",
			}),
		});

		expect(res.status).toBe(200);
		const logs = await waitForLogs(1);
		const embeddingLog = logs.find(
			(log) => log.usedModel === "openai/text-embedding-3-small",
		);
		expect(embeddingLog?.upstreamRequest).toBeDefined();
		expect(embeddingLog?.upstreamRequest).not.toHaveProperty("user");
	});

	test("/v1/embeddings reports a blocked safety identifier without trying another key", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-blocked",
			...hashApiKeyForStorage("real-token-embeddings-blocked"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values(
			[0, 1].map((index) => ({
				id: `managed-embeddings-blocked-${index}`,
				provider: "openai",
				...encryptProviderKeyForStorage(
					`openai-token-${index}`,
					`managed-embeddings-blocked-${index}`,
					null,
				),
				managed: true,
				organizationId: null,
				sortOrder: index,
				config: { baseUrl: `https://openai-${index}.example.com` },
			})),
		);
		const attempts: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			attempts.push(
				new URL(input instanceof Request ? input.url : input.toString())
					.hostname,
			);
			return new Response(
				JSON.stringify({
					error: { message: "Identifier blocked", code: "identifier_blocked" },
				}),
				{ status: 403, headers: { "Content-Type": "application/json" } },
			);
		});
		const warn = vi.spyOn(logger, "warn");

		try {
			const res = await app.request("/v1/embeddings", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-embeddings-blocked",
				},
				body: JSON.stringify({
					model: "text-embedding-3-small",
					input: "blocked identifier input",
				}),
			});

			expect(res.status).toBe(403);
			expect(attempts).toHaveLength(1);
			expect(warn).toHaveBeenCalledWith(
				"Upstream provider blocked the organization safety identifier",
				expect.objectContaining({
					organizationId: "org-id",
					usedProvider: "openai",
				}),
			);
		} finally {
			vi.restoreAllMocks();
		}
	});

	test("/v1/embeddings returns upstream error when no alternate key is available", async () => {
		resetFailOnceCounter();

		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-no-retry",
			...hashApiKeyForStorage("real-token-embeddings-no-retry"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-openai-only",
			...encryptProviderKeyForStorage(
				"openai-only-token",
				"provider-key-openai-only",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const res = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-embeddings-no-retry",
			},
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "TRIGGER_FAIL_ONCE no alternate key configured",
			}),
		});

		expect(res.status).toBe(500);
		const logs = await waitForLogs(1);
		const embeddingLog = logs.find(
			(l) => l.usedModel === "openai/text-embedding-3-small",
		);
		expect(embeddingLog).toBeDefined();
		expect(embeddingLog?.hasError).toBe(true);
		expect(embeddingLog?.retried).toBe(false);
		expect(embeddingLog?.retriedByLogId).toBeNull();
	});

	test("/v1/embeddings routes away from an unhealthy key on the next request", async () => {
		resetKeyHealth();
		resetFailOnceCounter();

		await db.insert(tables.apiKey).values({
			id: "token-id-embeddings-health",
			...hashApiKeyForStorage("real-token-embeddings-health"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		// The unhealthy key sorts first (id "...-a-...") so it is the primary
		// candidate; its token contains EMBED_FAIL_KEY, so the mock fails every
		// call made with it.
		const unhealthyToken = "EMBED_FAIL_KEY-openai-unhealthy";
		const healthyToken = "openai-healthy-secondary";
		await db.insert(tables.providerKey).values([
			{
				id: "provider-key-openai-health-a-unhealthy",
				...encryptProviderKeyForStorage(
					unhealthyToken,
					"provider-key-openai-health-a-unhealthy",
					"org-id",
				),
				provider: "openai",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			},
			{
				id: "provider-key-openai-health-b-healthy",
				...encryptProviderKeyForStorage(
					healthyToken,
					"provider-key-openai-health-b-healthy",
					"org-id",
				),
				provider: "openai",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			},
		]);

		const makeRequest = (requestId: string) =>
			app.request("/v1/embeddings", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-embeddings-health",
					"x-request-id": requestId,
				},
				body: JSON.stringify({
					model: "text-embedding-3-small",
					input: "health-aware routing input",
				}),
			});

		// Request 1 selects the (unhealthy) primary key first, fails, and retries
		// onto the healthy key — recording the failure against the primary key's
		// scoped health.
		const res1 = await makeRequest("embed-health-req-1");
		expect(res1.status).toBe(200);

		// Request 2 must skip the now-unhealthy primary key on the FIRST attempt
		// and go straight to the healthy key — a single log with no error.
		const res2 = await makeRequest("embed-health-req-2");
		expect(res2.status).toBe(200);

		const logs = await waitForLogs(3);

		const req1Logs = logs.filter((l) => l.requestId === "embed-health-req-1");
		expect(req1Logs).toHaveLength(2);

		const req2Logs = logs.filter((l) => l.requestId === "embed-health-req-2");
		expect(req2Logs).toHaveLength(1);
		expect(req2Logs[0].hasError).toBe(false);
		expect(req2Logs[0].finishReason).toBe("stop");
		expect(req2Logs[0].routingMetadata?.usedApiKeyHash).toBe(
			getApiKeyFingerprint(healthyToken),
		);
	});

	describe("perplexity", () => {
		const setupPerplexity = async () => {
			await db.insert(tables.apiKey).values({
				id: "token-id-embeddings-perplexity",
				...hashApiKeyForStorage("real-token-embeddings-perplexity"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-perplexity-embeddings",
				...encryptProviderKeyForStorage(
					"perplexity-token",
					"provider-key-perplexity-embeddings",
					"org-id",
				),
				provider: "perplexity",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			});
		};

		const embed = (body: Record<string, unknown>) =>
			app.request("/v1/embeddings", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-embeddings-perplexity",
				},
				body: JSON.stringify(body),
			});

		test("decodes int8 vectors and defaults input_type to document", async () => {
			await setupPerplexity();

			const res = await embed({
				model: "perplexity/pplx-embed-v2-context-0.6b",
				input: ["first document", "second document"],
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.model).toBe("perplexity/pplx-embed-v2-context-0.6b");
			expect(json.data).toHaveLength(2);
			expect(json.data[0].embedding).toHaveLength(1024);
			expect(json.data[0].embedding.slice(0, 2)).toEqual([100, -50]);
			expect(json.data[1].embedding.slice(0, 2)).toEqual([99, -50]);

			const logs = await waitForLogs(1);
			const log = logs.find(
				(l) => l.usedModel === "perplexity/pplx-embed-v2-context-0.6b",
			);
			expect(log?.upstreamRequest).toMatchObject({
				model: "pplx-embed-v2-context-0.6b",
				input_type: "document",
				encoding_format: "base64_int8",
			});
			const promptTokens = json.usage.prompt_tokens;
			expect(promptTokens).toBeGreaterThan(0);
			expect(Number(log?.cost)).toBeCloseTo(promptTokens * 0.02e-6, 12);
		});

		test("forwards input_type and returns float32 base64 on request", async () => {
			await setupPerplexity();

			const res = await embed({
				model: "perplexity/pplx-embed-v2-context-9b",
				input: "what is a contextual embedding?",
				input_type: "query",
				encoding_format: "base64",
				dimensions: 1024,
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			const bytes = Buffer.from(json.data[0].embedding, "base64");
			expect(bytes.length).toBe(1024 * 4);
			expect(bytes.readFloatLE(0)).toBe(100);
			expect(bytes.readFloatLE(4)).toBe(-50);

			const logs = await waitForLogs(1);
			expect(logs[0]?.upstreamRequest).toMatchObject({
				input_type: "query",
				encoding_format: "base64_int8",
				dimensions: 1024,
			});
		});

		test("rejects token-ID input", async () => {
			await setupPerplexity();

			const res = await embed({
				model: "perplexity/pplx-embed-v2-context-0.6b",
				input: [1, 2, 3],
			});

			expect(res.status).toBe(400);
			expect((await res.json()).error.code).toBe("unsupported_input");
		});
	});

	describe("bedrock titan", () => {
		const embed = async (body: Record<string, unknown>) => {
			await db.insert(tables.apiKey).values({
				id: "token-id-embeddings-bedrock",
				...hashApiKeyForStorage("real-token-embeddings-bedrock"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-bedrock-embeddings",
				...encryptProviderKeyForStorage(
					"bedrock-token",
					"provider-key-bedrock-embeddings",
					"org-id",
				),
				provider: "aws-bedrock",
				organizationId: "org-id",
			});
			return await app.request("/v1/embeddings", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-embeddings-bedrock",
				},
				body: JSON.stringify({ model: "titan-embed-text-v2", ...body }),
			});
		};

		test.each([
			{ input: "hello world", encoding_format: "float" },
			{ input: ["hello world"], encoding_format: "base64" },
		])("invokes Titan and bills reported tokens for %o", async (params) => {
			const vector = Array.from({ length: 256 }, (_, i) => i / 256);
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(
					Response.json({ embedding: vector, inputTextTokenCount: 3 }),
				);
			try {
				const res = await embed({ ...params, dimensions: 256 });

				expect(res.status).toBe(200);
				const json = await res.json();
				expect(json.model).toBe("aws-bedrock/titan-embed-text-v2:us-east-1");
				expect(json.usage).toMatchObject({ prompt_tokens: 3, total_tokens: 3 });
				const { embedding } = json.data[0];
				if (params.encoding_format === "base64") {
					const bytes = Buffer.from(embedding, "base64");
					expect(bytes.length).toBe(256 * 4);
					expect(bytes.readFloatLE(4)).toBe(vector[1]);
				} else {
					expect(embedding).toEqual(vector);
				}

				const [url, init] = spy.mock.calls[0]!;
				expect(String(url)).toBe(
					"https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-embed-text-v2:0/invoke",
				);
				expect(JSON.parse(String(init?.body))).toEqual({
					inputText: "hello world",
					dimensions: 256,
				});

				const [log] = await waitForLogs(1);
				expect(log.usedModel).toBe("aws-bedrock/titan-embed-text-v2");
				expect(log.estimatedCost).toBe(false);
				expect(Number(log.cost)).toBeCloseTo(3 * 0.02e-6, 14);
			} finally {
				spy.mockRestore();
			}
		});

		test("answers 502 when Bedrock throttles", async () => {
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					Response.json({ message: "Too many requests" }, { status: 429 }),
				);
			try {
				const res = await embed({ input: "hello" });

				expect(res.status).toBe(502);
				expect((await res.json()).error.type).toBe("upstream_error");
			} finally {
				spy.mockRestore();
			}
		});

		test.each([
			[{ input: ["one", "two"] }, "batch_not_supported"],
			[{ input: "one", dimensions: 100 }, "unsupported_dimensions"],
			[{ input: [1, 2, 3] }, "unsupported_input"],
		])("rejects %o", async (params, code) => {
			const res = await embed(params);

			expect(res.status).toBe(400);
			expect((await res.json()).error.code).toBe(code);
		});
	});
});
