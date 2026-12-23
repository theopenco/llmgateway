import { afterEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const transcription = {
	provider: "xai",
	path: "/v1/audio/transcriptions",
	body: () => {
		const form = new FormData();
		form.append("model", "grok-stt-2-0");
		form.append(
			"file",
			new File(["sample"], "sample.mp3", { type: "audio/mpeg" }),
		);
		return form;
	},
};
const routes = [
	transcription,
	{
		provider: "openai",
		path: "/v1/embeddings",
		body: () => ({ model: "text-embedding-3-small", input: "Hello" }),
	},
	{
		provider: "deepinfra",
		path: "/v1/rerank",
		body: () => ({
			model: "qwen3-reranker-0.6b",
			query: "Hello",
			documents: ["first", "second"],
		}),
	},
	{
		provider: "perplexity",
		path: "/v1/search",
		body: () => ({ query: "Hello" }),
	},
];

function send(
	route: {
		provider: string;
		path: string;
		body: () => FormData | Record<string, unknown>;
	},
	signal?: AbortSignal,
) {
	const body = route.body();
	return app.request(route.path, {
		method: "POST",
		signal,
		headers: {
			Authorization: "Bearer attempt-token",
			...(body instanceof FormData
				? {}
				: { "Content-Type": "application/json" }),
		},
		body: body instanceof FormData ? body : JSON.stringify(body),
	});
}

describe("buffered provider attempts", () => {
	const harness = createGatewayApiTestHarness();
	afterEach(() => vi.restoreAllMocks());
	async function seed(provider: string, keys = 1) {
		await db.insert(tables.apiKey).values({
			id: "attempt-api-key",
			...hashApiKeyForStorage("attempt-token"),
			projectId: "project-id",
			description: "Attempt test",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values(
			Array.from({ length: keys }, (_, index) => {
				const id = `provider-attempt-${index}`;
				return {
					id,
					...encryptProviderKeyForStorage(
						`mock-${provider}-${index}`,
						id,
						"org-id",
					),
					provider,
					organizationId: "org-id",
					baseUrl: harness.mockServerUrl,
				};
			}),
		);
	}

	for (const route of routes) {
		test.each(['{"incomplete":', "", "null", "[]", "{}"])(
			`${route.path} rejects an unusable 2xx response: %s`,
			async (text) => {
				await seed(route.provider);
				vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
					new Response(text, {
						headers: { "Content-Type": "application/json" },
					}),
				);
				const res = await send(route);
				expect(res.status).toBe(502);
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
					retried: false,
				});
				expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
				expect(Number(entry.cost)).toBe(0);
			},
		);

		test.each([
			{ error: { type: "invalid_request_error", message: "Invalid input" } },
			{ error: { status: 400, message: "Invalid input" } },
			{ status: 400, error: "Invalid input" },
		])(
			`${route.path} preserves client mistakes in 200 error envelopes: %j`,
			async (payload) => {
				await seed(route.provider, 2);
				vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
					Response.json(payload),
				);
				const res = await send(route);
				expect(res.status).toBe(400);
				const logs = await waitForLogs(1);
				expect(logs).toHaveLength(1);
				expect(logs[0]).toMatchObject({
					hasError: true,
					unifiedFinishReason: "client_error",
					retried: false,
					errorDetails: { statusCode: 400 },
				});
				expect(Number(logs[0].cost)).toBe(0);
			},
		);
	}

	test.each(routes)(
		"$path returns an embedded 422 as a client error",
		async (route) => {
			await seed(route.provider);
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					error: { status_code: 422, message: "Invalid input" },
				}),
			);
			const res = await send(route);
			expect(res.status).toBe(422);
			expect(await res.json()).toMatchObject({
				error: { type: "invalid_request_error" },
			});
			const [entry] = await waitForLogs(1);
			expect(entry.unifiedFinishReason).toBe("client_error");
		},
	);

	test.each([
		{ input: ["one", "two"], embedding: [0.5] },
		{ input: ["one"], embedding: "!!!" },
		{ input: ["one"], embedding: "AA==" },
	])(
		"rejects an incomplete or invalid embedding vector: %j",
		async ({ input, embedding }) => {
			await seed("openai");
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					data: [{ index: 0, embedding }],
					usage: { prompt_tokens: 2, total_tokens: 2 },
				}),
			);
			const res = await send({
				provider: "openai",
				path: "/v1/embeddings",
				body: () => ({
					model: "text-embedding-3-small",
					input,
					encoding_format: typeof embedding === "string" ? "base64" : "float",
				}),
			});
			expect(res.status).toBe(502);
			const [entry] = await waitForLogs(1);
			expect(entry.unifiedFinishReason).toBe("upstream_error");
			expect(Number(entry.cost)).toBe(0);
		},
	);

	test.each(routes)("$path does not bill a 200 error object", async (route) => {
		await seed(route.provider);
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				error: { message: "No capacity", code: "server_error" },
			}),
		);
		const res = await send(route);
		expect(res.status).toBe(502);
		const [entry] = await waitForLogs(1);
		expect(entry).toMatchObject({
			hasError: true,
			unifiedFinishReason: "upstream_error",
		});
		expect(Number(entry.cost)).toBe(0);
	});

	test("retries a failed transcription body as its own attempt", async () => {
		await seed(transcription.provider, 2);
		vi.spyOn(globalThis, "fetch").mockImplementationOnce(
			async () =>
				new Response(
					new ReadableStream({
						pull(controller) {
							controller.error(new TypeError("terminated"));
						},
					}),
				),
		);
		const response = await send(transcription);
		expect(response.status).toBe(200);
		await response.text();
		const logs = await waitForLogs(2);
		const failed = logs.find((row) => row.retried)!;
		const success = logs.find((row) => !row.hasError)!;
		expect(failed).toMatchObject({
			hasError: true,
			unifiedFinishReason: "upstream_error",
			retriedByLogId: success.id,
		});
		expect(
			success.routingMetadata?.routing?.map((entry) => entry.succeeded),
		).toEqual([false, true]);
		expect(Number(failed.cost)).toBe(0);
	});

	test.each(routes)(
		"$path times the successful retry independently",
		async (route) => {
			await seed(route.provider, 2);
			vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
				await new Promise((resolve) => setTimeout(resolve, 300));
				return Response.json(
					{ error: { message: "Try again" } },
					{ status: 500 },
				);
			});
			const start = Date.now();
			const res = await send(route);
			expect(res.status).toBe(200);
			await res.text();
			const elapsed = Date.now() - start;
			const logs = await waitForLogs(2);
			expect(logs).toHaveLength(2);
			const failed = logs.find((row) => row.retried)!;
			const success = logs.find((row) => !row.hasError)!;
			expect(failed).toMatchObject({
				unifiedFinishReason: "upstream_error",
				retriedByLogId: success.id,
			});
			expect(failed.duration).toBeGreaterThanOrEqual(290);
			expect(success.duration).toBeLessThanOrEqual(elapsed - failed.duration);
		},
	);

	test.each([
		[new DOMException("timed out", "TimeoutError"), 200, 504, "upstream_error"],
		[new TypeError("terminated"), 200, 502, "upstream_error"],
		[new Error("connection closed"), 200, 502, "upstream_error"],
		[
			new DOMException("upstream aborted", "AbortError"),
			200,
			502,
			"upstream_error",
		],
		[new TypeError("terminated"), 400, 400, "client_error"],
	] as const)(
		"records failed transcription reads: %s after HTTP %i",
		async (error, status, expectedStatus, reason) => {
			await seed(transcription.provider);
			vi.spyOn(globalThis, "fetch").mockImplementationOnce(
				async () =>
					new Response(
						new ReadableStream({
							async pull(controller) {
								await new Promise((resolve) => setTimeout(resolve, 100));
								controller.error(error);
							},
						}),
						{ status },
					),
			);
			const res = await send(transcription);
			expect(res.status).toBe(expectedStatus);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: reason,
				canceled: false,
				retried: false,
			});
			expect(entry.duration).toBeGreaterThanOrEqual(90);
			expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
			expect(Number(entry.cost)).toBe(0);
		},
	);

	test("a transcription disconnect after headers cancels without retry", async () => {
		await seed(transcription.provider, 2);
		const client = new AbortController();
		vi.spyOn(globalThis, "fetch").mockImplementationOnce(
			async () =>
				new Response(
					new ReadableStream({
						pull(controller) {
							client.abort();
							controller.error(new TypeError("terminated"));
						},
					}),
				),
		);
		const res = await send(transcription, client.signal);
		expect(res.status).toBe(400);
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			unifiedFinishReason: "canceled",
			canceled: true,
			hasError: false,
			retried: false,
		});
	});
});
