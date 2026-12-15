import { describe, expect, test } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

function transcriptionForm(): FormData {
	const form = new FormData();
	form.append("model", "grok-stt-1-0");
	form.append(
		"file",
		new File([Buffer.from("MOCK_AUDIO_BYTES")], "audio.mp3", {
			type: "audio/mpeg",
		}),
	);
	return form;
}

describe("provider base URL with trailing slashes", () => {
	const harness = createGatewayApiTestHarness();

	test.each([
		{
			path: "/v1/embeddings",
			provider: "openai",
			body: { model: "text-embedding-3-small", input: "Hello" },
		},
		{
			path: "/v1/audio/speech",
			provider: "openai",
			body: { model: "tts-1", input: "Hello", voice: "alloy" },
		},
		{
			path: "/v1/audio/transcriptions",
			provider: "xai",
			body: transcriptionForm(),
		},
		{
			path: "/v1/ocr",
			provider: "mistral",
			body: {
				model: "mistral-ocr-latest",
				document: {
					type: "image_url",
					image_url: "https://example.com/doc.png",
				},
			},
		},
		{
			path: "/v1/rerank",
			provider: "deepinfra",
			body: {
				model: "qwen3-reranker-0.6b",
				query: "Hello",
				documents: ["first document", "second document"],
			},
		},
		{
			path: "/v1/search",
			provider: "perplexity",
			body: { query: "Hello" },
		},
	])("$path reaches the upstream", async ({ path, provider, body }) => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"provider-token",
				"provider-key-id",
				"org-id",
			),
			provider,
			organizationId: "org-id",
			baseUrl: `${harness.mockServerUrl}//`,
		});

		const res = await app.request(path, {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token",
				...(body instanceof FormData
					? {}
					: { "Content-Type": "application/json" }),
			},
			body: body instanceof FormData ? body : JSON.stringify(body),
		});

		expect(res.status).toBe(200);
		await res.arrayBuffer();
		const [log] = await waitForLogs(1);
		expect(log.hasError).toBe(false);
	});
});
