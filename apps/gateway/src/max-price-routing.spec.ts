import { beforeEach, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

// novita lists $0.14/$0.28 and deepinfra $0.08/$0.18 per million tokens.
const model = "deepseek-v4-flash-0731";
// A distinct prompt per request keeps the response cache out of the way.
let requestCount = 0;

describe("provider.max_price routing", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		await harness.setProjectMode("api-keys");
		await db.insert(tables.apiKey).values({
			id: "token-id-max-price",
			...hashApiKeyForStorage("test-token-max-price"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		for (const provider of ["novita", "deepinfra"] as const) {
			const keyId = `provider-key-max-price-${provider}`;
			await db.insert(tables.providerKey).values({
				id: keyId,
				...encryptProviderKeyForStorage("sk-test-key", keyId, "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: `${harness.mockServerUrl}/v1`,
			});
		}
		// Throughput routing prefers the dearer novita unless a cap removes it.
		await harness.setRoutingMetrics(model, "novita", {
			uptime: 100,
			throughput: 500,
		});
		await harness.setRoutingMetrics(model, "deepinfra", {
			uptime: 100,
			throughput: 10,
		});
	});

	async function request(body: Record<string, unknown>) {
		const response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token-max-price",
			},
			body: JSON.stringify({
				model,
				routing: "throughput",
				messages: [{ role: "user", content: `max price ${++requestCount}` }],
				...body,
			}),
		});
		return { status: response.status, json: await response.json() };
	}

	test("routes unchanged without max_price", async () => {
		const { status, json } = await request({});
		expect(status, JSON.stringify(json)).toBe(200);
		expect(json.metadata.used_provider).toBe("novita");
	});

	test("skips a provider priced above the cap", async () => {
		const { status, json } = await request({
			provider: { max_price: { prompt: 0.1, completion: "0.2" } },
		});
		expect(status, JSON.stringify(json)).toBe(200);
		expect(json.metadata.used_provider).toBe("deepinfra");
	});

	test("fails with 400 when every provider exceeds the cap", async () => {
		const { status, json } = await request({
			provider: { max_price: { completion: 0.1 } },
		});
		expect(status).toBe(400);
		expect(json.error.message).toContain("max_price");
	});

	test("rejects a pinned provider priced above the cap", async () => {
		const { status, json } = await request({
			model: `novita/${model}`,
			routing: undefined,
			provider: { max_price: { prompt: 0.1 } },
		});
		expect(status).toBe(400);
		expect(json.error.message).toContain("max_price");
	});

	test("rejects a negative limit", async () => {
		const { status } = await request({
			provider: { max_price: { prompt: -1 } },
		});
		expect(status).toBe(400);
	});
});
