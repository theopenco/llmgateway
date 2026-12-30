import { afterEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { models } from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { ProviderKeyOptions } from "@llmgateway/db";
import type { ProviderModelMapping } from "@llmgateway/models";

const query = "which city?";
const documents = ["first", "second"];
const settings = { top_n: 1, return_documents: true, max_chunks_per_doc: 3 };
const customBaseUrl = "https://rerank.example.com/base";

const cohereStyle = (externalId: string) => ({
	path: "/v1/rerank",
	body: { model: externalId, query, documents },
	bodyWithSettings: { model: externalId, query, documents, ...settings },
	answer: { results: [{ index: 1, relevance_score: 0.9 }] },
});

const deepInfra = (externalId: string) => ({
	path: `/v1/inference/${externalId}`,
	body: { queries: [query], documents },
	bodyWithSettings: {
		queries: [query],
		documents,
		return_documents: true,
		max_chunks_per_doc: 3,
	},
	answer: { scores: [0.1, 0.9] },
});

/** What each rerank mapping is sent, written out rather than derived. */
const mappings = [
	{
		model: "aws-bedrock/rerank-v1",
		origin: "https://bedrock-runtime.us-west-2.amazonaws.com",
		path: "/model/amazon.rerank-v1:0/invoke",
		body: { query, documents },
		bodyWithSettings: { query, documents, top_n: 1 },
		answer: { results: [{ index: 1, relevance_score: 0.9 }] },
	},
	{
		model: "cohere/rerank-v5.0-pro",
		origin: "https://api.cohere.com",
		...cohereStyle("rerank-v5.0-pro"),
	},
	{
		model: "cohere/rerank-v5.0-fast",
		origin: "https://api.cohere.com",
		...cohereStyle("rerank-v5.0-fast"),
	},
	{
		model: "deepinfra/qwen3-reranker-8b",
		origin: "https://api.deepinfra.com",
		...deepInfra("Qwen/Qwen3-Reranker-8B"),
	},
	{
		model: "deepinfra/qwen3-reranker-4b",
		origin: "https://api.deepinfra.com",
		...deepInfra("Qwen/Qwen3-Reranker-4B"),
	},
	{
		model: "deepinfra/qwen3-reranker-0.6b",
		origin: "https://api.deepinfra.com",
		...deepInfra("Qwen/Qwen3-Reranker-0.6B"),
	},
	{
		model: "deepinfra/nemotron-3.5-rerank-8b",
		origin: "https://api.deepinfra.com",
		...deepInfra("nvidia/Nemotron-3.5-Rerank-8B-BF16"),
	},
	{
		model: "prime-intellect/qwen3-reranker-8b",
		origin: "https://api.pinference.ai/api",
		...cohereStyle("qwen/qwen3-reranker-8b"),
	},
	{
		model: "prime-intellect/qwen3-reranker-0.6b",
		origin: "https://api.pinference.ai/api",
		...cohereStyle("qwen/qwen3-reranker-0.6b"),
	},
];

describe("rerank upstream request", () => {
	createGatewayApiTestHarness();

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function rerank(
		model: string,
		answer: unknown,
		request: Record<string, unknown> = {},
		key: { baseUrl?: string; options?: ProviderKeyOptions } = {},
	) {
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
			provider: model.split("/")[0],
			organizationId: "org-id",
			...key,
		});
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => Response.json(answer));
		const res = await app.request("/v1/rerank", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": "request-id",
			},
			body: JSON.stringify({ model, query, documents, ...request }),
		});
		const json = await res.json();
		return { res, json, calls: fetchMock.mock.calls };
	}

	test("lists every rerank mapping in the catalogue", () => {
		const catalogue = models.flatMap((model) =>
			(model.providers as readonly ProviderModelMapping[])
				.filter((mapping) => mapping.rerank)
				.map((mapping) => `${mapping.providerId}/${model.id}`),
		);
		expect(mappings.map(({ model }) => model).sort()).toEqual(catalogue.sort());
	});

	// Raw body strings, so that a reordered or added key fails too.
	test.each(
		mappings.flatMap((mapping) => [
			{ ...mapping, name: "default request", request: {}, key: {} },
			{
				...mapping,
				name: "optional settings",
				request: settings,
				key: {},
				body: mapping.bodyWithSettings,
			},
			{
				...mapping,
				name: "custom base URL",
				request: {},
				key: { baseUrl: `${customBaseUrl}//` },
				origin: customBaseUrl,
			},
		]),
	)(
		"$model: $name",
		async ({ model, origin, path, body, answer, request, key }) => {
			const { res, calls } = await rerank(model, answer, request, key);

			expect(res.status).toBe(200);
			expect(calls).toHaveLength(1);
			const [url, init] = calls[0];
			expect(url).toBe(`${origin}${path}`);
			expect(init?.method).toBe("POST");
			expect(init?.body).toBe(JSON.stringify(body));
			expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
				"content-type": "application/json",
				authorization: "Bearer provider-token",
				"x-request-id": "request-id",
			});
		},
	);

	test("drops a custom DeepInfra base URL's OpenAI suffix", async () => {
		const { calls } = await rerank(
			"deepinfra/qwen3-reranker-8b",
			{ scores: [0.1, 0.9] },
			{},
			{ baseUrl: `${customBaseUrl}/v1/openai/` },
		);

		expect(calls[0][0]).toBe(
			`${customBaseUrl}/v1/inference/Qwen/Qwen3-Reranker-8B`,
		);
	});

	test.each(["aws-bedrock/rerank-v1", "aws-bedrock/rerank-v1:us-west-2"])(
		"%s goes to the model's region for a key in another one",
		async (model) => {
			const { calls } = await rerank(
				model,
				{ results: [{ index: 0, relevance_score: 0.9 }] },
				{},
				{ options: { aws_bedrock_region: "us-east-1" } },
			);

			expect(calls[0][0]).toBe(
				"https://bedrock-runtime.us-west-2.amazonaws.com/model/amazon.rerank-v1:0/invoke",
			);
		},
	);

	describe.each([
		"aws-bedrock/rerank-v1",
		"cohere/rerank-v5.0-pro",
		"prime-intellect/qwen3-reranker-8b",
	])("answers of %s", (model) => {
		test.each([
			["a missing document", [{ index: 1, relevance_score: 0.9 }]],
			[
				"a repeated document",
				[
					{ index: 1, relevance_score: 0.9 },
					{ index: 1, relevance_score: 0.9 },
				],
			],
			["an unknown document", [{ index: 7, relevance_score: 0.9 }]],
		])("%s is still passed on", async (_name, results) => {
			const { res, json } = await rerank(model, { results });

			expect(res.status).toBe(200);
			expect(json.results).toEqual(results);
		});

		test.each([
			["no results", {}],
			["empty results", { results: [] }],
			["a missing score", { results: [{ index: 0 }] }],
		])("%s is an upstream failure", async (_name, answer) => {
			const { res } = await rerank(model, answer);

			expect(res.status).toBe(502);
		});
	});

	test.each([
		["no scores", {}],
		["too few scores", { scores: [0.5] }],
		["a score that is no number", { scores: [0.5, null] }],
	])("a DeepInfra answer with %s is a failure", async (_name, answer) => {
		const { res } = await rerank("deepinfra/qwen3-reranker-8b", answer);

		expect(res.status).toBe(502);
	});
});
