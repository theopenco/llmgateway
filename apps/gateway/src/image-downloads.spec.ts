import { afterEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { readFixtureImageDataUrl } from "@/test-utils/image-fixture.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const urls = ["https://images.example/first", "https://images.example/second"];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64");
const minimax = {
	data: urls.map((url) => ({ url })),
	usage: {
		input_tokens: 10,
		output_tokens: 8200,
		output_tokens_details: { image_tokens: 8192, text_tokens: 8 },
	},
};
const alibaba = {
	output: {
		choices: [
			{
				message: { content: urls.map((image) => ({ image })) },
				finish_reason: "stop",
			},
		],
	},
	usage: { output_image_count: 2, output_image_type: "qima_output_1k" },
};

describe("Images API download billing", () => {
	const harness = createGatewayApiTestHarness();

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function generate(model: string, reply: unknown, delivered: number) {
		const [provider] = model.split("/");
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "key-one",
			...encryptProviderKeyForStorage("provider-token", "key-one", "org-id"),
			provider,
			...(provider === "openai" && { maxTpm: 10_000 }),
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
		const original = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.startsWith(harness.mockServerUrl)) {
				return Response.json(reply);
			}
			const index = urls.indexOf(url);
			if (index < 0) {
				return await original(input, init);
			}
			return index < delivered
				? new Response(new Uint8Array(png), {
						headers: { "content-type": "image/png" },
					})
				: new Response(null, { status: 403 });
		});
		const edit = provider === "alibaba";
		const res = await app.request(
			edit ? "/v1/images/edits" : "/v1/images/generations",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model,
					prompt: "a kite",
					n: 2,
					...(edit && {
						size: "1024x1024",
						images: [{ image_url: readFixtureImageDataUrl() }],
					}),
				}),
			},
		);
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(delivered ? 200 : 500);
		const [log] = await waitForLogs(1);
		if (delivered) {
			expect(json.data).toEqual(
				Array.from({ length: delivered }, () => ({
					b64_json: png.toString("base64"),
					revised_prompt: "a kite",
				})),
			);
			expect(json.usage.cost).toBeCloseTo(Number(log.cost), 10);
		} else {
			expect(Number(log.cost)).toBe(0);
			expect(Number(log.dataStorageCost)).toBe(0);
		}
		return { usage: json.usage, log };
	}

	test.each([2, 1, 0])(
		"per image: %i of two downloads succeed",
		async (count) => {
			const { log } = await generate("alibaba/qwen-image-3.5", alibaba, count);
			const output = count * 0.012;
			expect(Number(log.cost)).toBeCloseTo(count ? 0.008 + output : 0, 10);
		},
	);

	test.each([2, 1, 0])(
		"per token: %i of two downloads succeed",
		async (count) => {
			const { usage, log } = await generate(
				"minimax/minimax-h3-image",
				minimax,
				count,
			);
			if (!count) {
				return;
			}
			const tokens = 4096 * count;
			expect(usage.output_tokens_details).toEqual({
				image_tokens: tokens,
				text_tokens: 8,
			});
			expect(Number(log.completionTokens)).toBe(tokens + 8);
			expect(Number(log.imageOutputCost)).toBeCloseTo(tokens * 3.8e-6, 10);
		},
	);

	test("keeps reasoning outside the failed image's share when no image count is reported", async () => {
		const { usage, log } = await generate(
			"openai/gpt-image-2.6-flare",
			{
				id: "chat",
				object: "chat.completion",
				choices: [
					{
						index: 0,
						finish_reason: "stop",
						message: {
							role: "assistant",
							content: null,
							images: urls.map((url) => ({
								type: "image_url",
								image_url: { url },
							})),
						},
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 9216,
					total_tokens: 9226,
					completion_tokens_details: { reasoning_tokens: 1024 },
				},
			},
			1,
		);
		expect(usage.output_tokens_details.image_tokens).toBe(4096);
		expect(usage.output_tokens).toBe(5120);
		expect(Number(log.reasoningTokens)).toBe(1024);
		expect(Number(log.imageOutputTokens)).toBe(4096);
		expect(Number(log.completionTokens)).toBe(5120);
		expect(Number(log.imageOutputCost)).toBeCloseTo(4096 * 30e-6, 10);
		expect(Number(log.totalTokens)).toBe(5130);
		expect(
			await redisClient.hvals("rate_limit:provider_key:tpm:key-one"),
		).toEqual(["9226"]);
	});
});
