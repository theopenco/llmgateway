import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { readAll } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { transformStreamingToOpenai } from "./tools/transform-streaming-to-openai.js";

import type * as TransformStreaming from "./tools/transform-streaming-to-openai.js";

// Which providers have no case of their own changes, so the test picks none by
// its model: the real transform runs on the arguments `chat.ts` passes, only
// under the name of a provider without streaming models.
vi.mock("./tools/transform-streaming-to-openai.js", async (importOriginal) => {
	const original = await importOriginal<typeof TransformStreaming>();
	return {
		...original,
		transformStreamingToOpenai: vi.fn(
			(
				...[, ...args]: Parameters<typeof original.transformStreamingToOpenai>
			) => original.transformStreamingToOpenai("cohere", ...args),
		),
	};
});

describe("streaming notices", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		const id = "provider-key-mistral";
		await db.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage("test-token", id, "org-id"),
			provider: "mistral",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("passes one notices object per stream and a new one for the next", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const stream = async () => {
			vi.mocked(transformStreamingToOpenai).mockClear();
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "mistral/mistral-small-2506",
					messages: [{ role: "user", content: "Hello!" }],
					stream: true,
				}),
			});
			expect(res.status).toBe(200);
			const { chunks } = await readAll(res.body);
			expect(chunks.length).toBeGreaterThan(2);
			// Several chunks could have logged it.
			expect(
				vi.mocked(transformStreamingToOpenai).mock.calls.length,
			).toBeGreaterThan(1);
		};
		const notices = () =>
			warn.mock.calls.filter(
				([message]) =>
					message === "[streaming] Unknown provider using OpenAI fallback",
			).length;

		await stream();
		expect(notices()).toBe(1);
		await stream();
		expect(notices()).toBe(2);
	});
});
