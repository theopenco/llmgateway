import { beforeEach, describe, expect, test } from "vitest";

import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

// Opus 4.6+ are adaptive-only: a reasoning budget fails capability validation.
const ADAPTIVE_ONLY_MODEL = "claude-opus-4-8";

describe("x-llmgateway-thinking-type", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "thinking-type-key",
			...hashApiKeyForStorage("thinking-type-token"),
			projectId: "project-id",
			description: "Thinking type header key",
			createdBy: "user-id",
		});
	});

	test("is ignored when an external caller sends it", async () => {
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer thinking-type-token",
				"x-llmgateway-thinking-type": "enabled",
			},
			body: JSON.stringify({
				model: ADAPTIVE_ONLY_MODEL,
				reasoning: { max_tokens: 8000 },
				messages: [{ role: "user", content: "What is 2+2?" }],
			}),
		});

		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("reasoning.max_tokens");
		expect(body.error.message).not.toContain("thinking.type");
	});

	test("still drives the Anthropic rejection on the /v1/messages hop", async () => {
		const res = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer thinking-type-token",
			},
			body: JSON.stringify({
				model: ADAPTIVE_ONLY_MODEL,
				max_tokens: 1024,
				thinking: { type: "enabled", budget_tokens: 8000 },
				messages: [{ role: "user", content: "What is 2+2?" }],
			}),
		});

		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("thinking.type.adaptive");
	});
});
