import { beforeEach, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

// Mistral takes low, high and max on this model, so `none` goes out as `low`.
const MODEL = "mistral/mistral-5-nano";
const TOKEN = "real-token-applied-effort";

describe("applied reasoning effort", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-applied-effort",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values(
			(["mistral", "openai"] as const).map((provider) => {
				const id = `provider-key-applied-effort-${provider}`;
				return {
					id,
					...encryptProviderKeyForStorage(`sk-${provider}-test`, id, "org-id"),
					provider,
					organizationId: "org-id",
					baseUrl: harness.mockServerUrl,
				};
			}),
		);
	});

	async function send(path: string, body: Record<string, unknown>) {
		return await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify(body),
		});
	}

	const messages = [{ role: "user", content: "Hello!" }];
	const reported = {
		requested_reasoning_effort: "none",
		used_reasoning_effort: "low",
	};

	test("chat reports the effort that was sent", async () => {
		const res = await send("/v1/chat/completions", {
			model: MODEL,
			messages,
			reasoning_effort: "none",
		});
		expect(res.status).toBe(200);
		expect((await res.json()).metadata).toMatchObject(reported);
	});

	test("chat leaves the fields out when no effort was requested", async () => {
		const res = await send("/v1/chat/completions", { model: MODEL, messages });
		expect(res.status).toBe(200);
		expect((await res.json()).metadata).not.toHaveProperty(
			"used_reasoning_effort",
		);
	});

	test("messages reports the effort that was sent", async () => {
		const res = await send("/v1/messages", {
			model: MODEL,
			messages,
			max_tokens: 64,
			thinking: { type: "disabled" },
		});
		expect(res.status).toBe(200);
		expect((await res.json()).metadata).toMatchObject(reported);
	});

	test("responses reports the effort that was sent", async () => {
		const res = await send("/v1/responses", {
			model: MODEL,
			input: "Hello!",
			reasoning: { effort: "none" },
		});
		expect(res.status).toBe(200);
		expect((await res.json()).reasoning.effort).toBe("low");
	});

	test("streamed responses report the effort that was sent", async () => {
		const res = await send("/v1/responses", {
			model: MODEL,
			input: "Hello!",
			reasoning: { effort: "none" },
			stream: true,
		});
		expect(res.status).toBe(200);
		const completed = (await res.text())
			.split("\n")
			.filter((line) => line.startsWith("data: {"))
			.map((line) => JSON.parse(line.slice(6)))
			.find((event) => event.type === "response.completed");
		expect(completed.response.reasoning.effort).toBe("low");
	});

	test("refuses none on a model whose lowest effort is medium", async () => {
		const res = await send("/v1/chat/completions", {
			model: "openai/gpt-5.2-pro",
			messages,
			reasoning_effort: "none",
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain(
			"Supported values are: medium, high, xhigh.",
		);
	});
});
