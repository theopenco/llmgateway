import { describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { countRerankSearchUnits } from "@/rerank/rerank.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("rerank", () => {
	const harness = createGatewayApiTestHarness();

	async function seedKeys(token: string, apiKeyId: string) {
		await db.insert(tables.apiKey).values({
			id: apiKeyId,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: `provider-key-deepinfra-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				"deepinfra-test-key",
				`provider-key-deepinfra-${apiKeyId}`,
				"org-id",
			),
			provider: "deepinfra",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	function rerankRequest(token: string) {
		return app.request("/v1/rerank", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({
				model: "qwen3-reranker-0.6b",
				query: "secret rerank query",
				documents: ["first document", "second document"],
			}),
		});
	}

	test("/v1/rerank persists the payload for a retaining org", async () => {
		await seedKeys("real-token-rerank", "token-id-rerank");

		const res = await rerankRequest("real-token-rerank");

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.results).toHaveLength(2);
		expect(json.model).toBe("deepinfra/qwen3-reranker-0.6b");

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "deepinfra/qwen3-reranker-0.6b",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		// The org retains payloads, so the response content survives insertLog.
		expect(log?.content).toBeTruthy();
	});

	test("/v1/rerank maps logit scores to 0-1 and bills reported tokens", async () => {
		await seedKeys("real-token-rerank-logit", "token-id-rerank-logit");
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				Response.json({ scores: [-3, -1, 2], input_tokens: 57 }),
			);
		try {
			const res = await app.request("/v1/rerank", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${"real-token-rerank-logit"}`,
				},
				body: JSON.stringify({
					model: "nemotron-3.5-rerank-8b",
					query: "query",
					documents: ["a", "b", "c"],
					top_n: 2,
				}),
			});

			expect(res.status).toBe(200);
			const { results } = await res.json();
			expect(results.map((r: { index: number }) => r.index)).toEqual([2, 1]);
			expect(results[0].relevance_score).toBeCloseTo(0.880797, 6);
			expect(results[1].relevance_score).toBeCloseTo(0.268941, 6);

			const [log] = await waitForLogs(1);
			expect(Number(log.cost)).toBeCloseTo(57 * 0.05e-6, 14);
		} finally {
			spy.mockRestore();
		}
	});

	test("/v1/rerank does not persist payload when retention is disabled", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));

		await seedKeys("real-token-rerank-none", "token-id-rerank-none");

		const res = await rerankRequest("real-token-rerank-none");

		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "deepinfra/qwen3-reranker-0.6b",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.content).toBeNull();
		expect(log?.messages).toBeNull();
	});

	test("/v1/rerank bills Cohere-compatible billed input tokens", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-rerank-cohere",
			...hashApiKeyForStorage("real-token-rerank-cohere"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-cohere-rerank",
			...encryptProviderKeyForStorage(
				"cohere-test-key",
				"provider-key-cohere-rerank",
				"org-id",
			),
			provider: "cohere",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const query = "secret rerank query";
		const documents = ["first document", "second document"];
		const res = await app.request("/v1/rerank", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-rerank-cohere",
			},
			body: JSON.stringify({
				model: "cohere/rerank-v5.0-fast",
				query,
				documents,
				return_documents: true,
			}),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.results).toHaveLength(2);
		expect(json.model).toBe("cohere/rerank-v5.0-fast");
		expect(json.results[0].document).toBe("first document");

		const billedTokens = [query, ...documents].join(" ").length;
		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "cohere/rerank-v5.0-fast");
		expect(log?.hasError).toBe(false);
		expect(Number(log?.promptTokens)).toBe(billedTokens);
		expect(Number(log?.cost)).toBeCloseTo(billedTokens * 0.02e-6, 12);
	});

	test("/v1/rerank bills Prime Intellect usage total tokens", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-rerank-prime",
			...hashApiKeyForStorage("real-token-rerank-prime"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-prime-rerank",
			...encryptProviderKeyForStorage(
				"prime-test-key",
				"provider-key-prime-rerank",
				"org-id",
			),
			provider: "prime-intellect",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const query = "secret rerank query";
		const documents = ["first document", "second document"];
		const res = await app.request("/v1/rerank", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-rerank-prime",
			},
			body: JSON.stringify({
				model: "prime-intellect/qwen3-reranker-8b",
				query,
				documents,
			}),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.results).toHaveLength(2);
		expect(json.model).toBe("prime-intellect/qwen3-reranker-8b");
		// The Prime-shaped mock reply carries no meta.billed_units.
		expect(json.id).toBe("mock-prime-rerank");

		const billedTokens = [query, ...documents].join(" ").length;
		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "prime-intellect/qwen3-reranker-8b",
		);
		expect(log?.hasError).toBe(false);
		expect(log?.estimatedCost).toBe(false);
		expect(Number(log?.promptTokens)).toBe(billedTokens);
		expect(Number(log?.cost)).toBeCloseTo(billedTokens * 0.2e-6, 12);
	});

	test("/v1/rerank returns 402 when the dev-plan allowance is exhausted and PAYG overflow is off", async () => {
		await seedKeys(
			"real-token-rerank-devplan-exhausted",
			"token-id-rerank-devplan-exhausted",
		);
		await harness.setProjectMode("credits");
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

		const res = await rerankRequest("real-token-rerank-devplan-exhausted");

		expect(res.status).toBe(402);
		expect(JSON.stringify(await res.json())).toContain(
			"Dev Plan credit limit reached",
		);
	});

	test("/v1/rerank bills Bedrock per search unit and attaches documents", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-rerank-bedrock",
			...hashApiKeyForStorage("real-token-rerank-bedrock"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-bedrock-rerank",
			...encryptProviderKeyForStorage(
				"bedrock-test-key",
				"provider-key-bedrock-rerank",
				"org-id",
			),
			provider: "aws-bedrock",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		// 150 short documents: two search units of up to 100 chunks.
		const documents = Array.from({ length: 150 }, (_, i) => `document ${i}`);
		const res = await app.request("/v1/rerank", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-rerank-bedrock",
			},
			body: JSON.stringify({
				model: "aws-bedrock/rerank-v1",
				query: "which document comes first?",
				documents,
				top_n: 3,
				return_documents: true,
				max_chunks_per_doc: 2,
			}),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.results).toHaveLength(3);
		expect(json.results[0]).toMatchObject({
			index: 0,
			document: "document 0",
		});
		expect(json.usage).toMatchObject({ search_units: 2 });

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "aws-bedrock/rerank-v1");
		expect(log?.hasError).toBe(false);
		expect(log?.upstreamRequest).toEqual({
			query: "which document comes first?",
			documents,
			top_n: 3,
		});
		expect(Number(log?.requestCost)).toBeCloseTo(0.002, 12);
		expect(Number(log?.cost)).toBeCloseTo(0.002, 12);
		expect(log?.estimatedCost).toBe(false);

		const regional = (model: string) =>
			app.request("/v1/rerank", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-rerank-bedrock",
				},
				body: JSON.stringify({ model, query: "q", documents: ["a", "b"] }),
			});
		expect((await regional("aws-bedrock/rerank-v1:us-west-2")).status).toBe(
			200,
		);
		expect((await regional("aws-bedrock/rerank-v1:us-east-1")).status).toBe(
			400,
		);
	});
});

describe("countRerankSearchUnits", () => {
	test("counts one unit per 100 document chunks", () => {
		const short = (n: number) => Array.from({ length: n }, () => "doc");
		expect(countRerankSearchUnits("q", short(1))).toBe(1);
		expect(countRerankSearchUnits("q", short(100))).toBe(1);
		expect(countRerankSearchUnits("q", short(101))).toBe(2);
		expect(countRerankSearchUnits("q", short(350))).toBe(4);
	});

	test("splits documents longer than 512 tokens into several chunks", () => {
		// ~1,000 tokens with the query: two chunks, so 99 + 2 = 101 chunks.
		const long = "x".repeat(4000);
		const docs = [long, ...Array.from({ length: 99 }, () => "doc")];
		expect(countRerankSearchUnits("q", docs)).toBe(2);
	});
});
