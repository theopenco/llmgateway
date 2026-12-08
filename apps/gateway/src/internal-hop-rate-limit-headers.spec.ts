import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { spendDailyKey } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

const endpoints = [
	{
		path: "/v1/chat/completions",
		body: {
			model: "openai/gpt-4o-mini",
			messages: [{ role: "user", content: "Hello" }],
		},
	},
	{
		path: "/v1/messages",
		body: {
			model: "openai/gpt-4o-mini",
			max_tokens: 16,
			messages: [{ role: "user", content: "Hello" }],
		},
	},
	{
		path: "/v1/responses",
		body: { model: "openai/gpt-4o-mini", input: "Hello", store: false },
	},
	{
		path: "/v1/responses/compact",
		body: { model: "openai/gpt-4o-mini", input: "Hello" },
	},
	{
		path: "/v1/images/generations",
		body: { model: "gemini-2.5-flash-image", prompt: "A tree" },
	},
	{
		path: "/v4/ai/language-model",
		body: {
			prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
		},
	},
];

describe("rate-limit headers across internal gateway requests", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		vi.stubEnv("LLM_OPENAI_API_KEY", ["sk", "hop", "test"].join("-"));
		vi.stubEnv("LLM_GOOGLE_AI_STUDIO_API_KEY", ["hop", "test"].join("-"));
		await harness.setProjectMode("credits");
		await db.insert(tables.apiKey).values({
			id: "hop-rate-limit-key",
			description: "Internal hop rate limit key",
			...hashApiKeyForStorage("hop-rate-limit-token"),
			projectId: "project-id",
			createdBy: "user-id",
		});
		// Well above every tier's daily cap: the inner chat gate rejects with 429.
		await redisClient.set(spendDailyKey("org-id", Date.now()), "1000000");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await redisClient.del(spendDailyKey("org-id", Date.now()));
	});

	test.each(endpoints)(
		"$path returns the spend cap's Retry-After and quota headers",
		async ({ path, body }) => {
			const response = await app.request(path, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer hop-rate-limit-token",
					"ai-language-model-specification-version": "4",
					"ai-language-model-id": "openai/gpt-4o-mini",
					"ai-language-model-streaming": "false",
				},
				body: JSON.stringify(body),
			});

			expect(response.status, await response.text()).toBe(429);
			const retryAfter = Number(response.headers.get("Retry-After"));
			expect(retryAfter).toBeGreaterThan(0);
			expect(response.headers.get("RateLimit-Reset")).toBe(String(retryAfter));
			expect(response.headers.get("RateLimit-Remaining")).toBe("0");
			expect(response.headers.get("X-RateLimit-Remaining")).toBe("0");
			expect(Number(response.headers.get("RateLimit-Limit"))).toBeGreaterThan(
				0,
			);
			expect(Number(response.headers.get("X-RateLimit-Reset"))).toBeGreaterThan(
				Date.now() / 1000,
			);
		},
	);
});
