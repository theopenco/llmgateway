import { describe, expect, test } from "vitest";

import { app } from "@/app.js";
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
});
