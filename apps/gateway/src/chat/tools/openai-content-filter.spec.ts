import { once } from "node:events";
import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	findManagedProviderKey,
	hasManagedProviderCredential,
} from "@/lib/cached-queries.js";
import { requestLogContext } from "@/lib/request-log-context.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { contentFilterModerationOutcomeTotal } from "@llmgateway/instrumentation/metrics";
import { logger } from "@llmgateway/logger";

import {
	resetContentFilterCredentialCooldowns,
	resolveContentFilterCredential,
} from "./content-filter-credential.js";
import {
	MODERATION_CACHE_TTL_SECONDS,
	moderationCacheKey,
	imageModerationCacheKey,
} from "./moderation-cache.js";
import {
	buildLatestTurnModerationText,
	buildOpenAIContentFilterImageInputs,
	buildOpenAIContentFilterTextChunks,
	buildOpenAIContentFilterTextInput,
	checkOpenAIContentFilter,
	chunkModerationText,
	truncateMiddle,
} from "./openai-content-filter.js";

import type * as CachedQueries from "@/lib/cached-queries.js";
import type { InferSelectModel, providerKey } from "@llmgateway/db";

// These cases cover the env credential path. Without this, a managed key left
// in the worker's DB or Redis cache by another spec file silently wins.
vi.mock("@/lib/cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<typeof CachedQueries>()),
	hasManagedProviderCredential: vi.fn(async () => false),
	findManagedProviderKey: vi.fn(async () => undefined),
}));

describe("buildOpenAIContentFilterTextInput", () => {
	it("flattens text-only messages into a single moderation string", () => {
		expect(
			buildOpenAIContentFilterTextInput([
				{
					role: "system",
					content: "You are a helpful assistant.",
				},
				{
					role: "user",
					content: "Hello world",
				},
			]),
		).toBe("system: You are a helpful assistant.\n\nuser: Hello world");
	});

	it("includes multimodal text in the text moderation request", () => {
		expect(
			buildOpenAIContentFilterTextInput([
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What is in this image?",
						},
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/cat.png",
								detail: "high",
							},
						},
					],
				},
			]),
		).toBe("user: What is in this image?");
	});
});

describe("buildOpenAIContentFilterImageInputs", () => {
	it("extracts image_url content into one moderation input per image", () => {
		expect(
			buildOpenAIContentFilterImageInputs([
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What is in this image?",
						},
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/cat.png",
								detail: "high",
							},
						},
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/dog.png",
							},
						},
					],
				},
			]),
		).toEqual([
			[
				{
					type: "image_url",
					image_url: {
						url: "https://example.com/cat.png",
					},
				},
			],
			[
				{
					type: "image_url",
					image_url: {
						url: "https://example.com/dog.png",
					},
				},
			],
		]);
	});

	it("converts base64 image content into data URLs for moderation", () => {
		expect(
			buildOpenAIContentFilterImageInputs([
				{
					role: "user",
					content: [
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "aGVsbG8=",
							},
						},
					],
				},
			]),
		).toEqual([
			[
				{
					type: "image_url",
					image_url: {
						url: "data:image/png;base64,aGVsbG8=",
					},
				},
			],
		]);
	});
});

describe("chunkModerationText", () => {
	it("keeps a prompt under the limit whole", () => {
		expect(chunkModerationText("hello", 10)).toEqual(["hello"]);
		expect(chunkModerationText("", 10)).toEqual([]);
	});

	it("never splits a multi-byte character", () => {
		// "é" is two bytes, so a 3-byte limit fits one per chunk.
		const chunks = chunkModerationText("éééé", 3);

		expect(chunks).toEqual(["é", "é", "é", "é"]);
	});

	it("keeps a U+FEFF that starts a chunk", () => {
		// U+FEFF is three bytes; the second chunk is exactly it.
		expect(chunkModerationText("ab\uFEFFcd", 3)).toEqual([
			"ab",
			"\uFEFF",
			"cd",
		]);
	});
});

describe("truncateMiddle", () => {
	it("keeps text under the limit whole", () => {
		expect(truncateMiddle("hello", 10)).toBe("hello");
	});

	it("keeps the start and the end without splitting a character", () => {
		const text = `start ${"é".repeat(100)} end`;
		const truncated = truncateMiddle(text, 40);

		expect(new TextEncoder().encode(truncated).length).toBeLessThanOrEqual(40);
		expect(truncated.startsWith("start")).toBe(true);
		expect(truncated.endsWith(" end")).toBe(true);
		expect(truncated).not.toContain("\uFFFD");
	});
});

describe("buildLatestTurnModerationText", () => {
	it("sends the system prompt and only the turn after the last assistant message", () => {
		const prompt = buildLatestTurnModerationText(
			[
				{ role: "system", content: "be helpful" },
				{ role: "user", content: "old question" },
				{ role: "assistant", content: "old answer" },
				{ role: "user", content: "new question" },
			],
			1_000,
		);

		expect(prompt).toBe("system: be helpful\n\nuser: new question");
	});

	it("fits one request and gives the latest turn the budget first", () => {
		const prompt = buildLatestTurnModerationText(
			[
				{ role: "system", content: "s".repeat(500) },
				{ role: "user", content: `ask ${"x".repeat(500)} this` },
			],
			200,
		);

		expect(new TextEncoder().encode(prompt).length).toBeLessThanOrEqual(200);
		expect(prompt.startsWith("user: ask")).toBe(true);
		expect(prompt.endsWith("this")).toBe(true);
	});
});

describe("buildOpenAIContentFilterTextChunks", () => {
	const longTurn = "x".repeat(10_000);

	it("reads only the latest turn, in chunks under the token limit", () => {
		const chunks = buildOpenAIContentFilterTextChunks(
			[
				{ role: "user", content: "old question" },
				{ role: "assistant", content: "old answer" },
				{ role: "user", content: longTurn },
			],
			"latest_turn",
		);

		expect(chunks).toHaveLength(3);
		expect(chunks.join("")).toBe(`user: ${longTurn}`);
		for (const chunk of chunks) {
			expect(new TextEncoder().encode(chunk).length).toBeLessThanOrEqual(4096);
		}
	});

	it("reads the whole conversation, keeping the newest chunks past the cap", () => {
		const chunks = buildOpenAIContentFilterTextChunks(
			[
				{ role: "user", content: `first ${"a".repeat(300_000)}` },
				{ role: "assistant", content: "old answer" },
				{ role: "user", content: "new question" },
			],
			"full",
		);

		expect(chunks).toHaveLength(64);
		expect(chunks.join("")).toHaveLength(256 * 1024);
		expect(chunks.join("")).not.toContain("first");
		expect(chunks.at(-1)).toContain("user: new question");
	});
});

describe("checkOpenAIContentFilter", () => {
	const originalOpenAIKey = process.env.LLM_OPENAI_API_KEY;
	const originalThreshold =
		process.env.LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD;

	beforeEach(async () => {
		// Verdicts are cached per chunk; start every case from a cold cache.
		await redisClient.flushdb();
		resetContentFilterCredentialCooldowns();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalOpenAIKey === undefined) {
			delete process.env.LLM_OPENAI_API_KEY;
		} else {
			process.env.LLM_OPENAI_API_KEY = originalOpenAIKey;
		}

		if (originalThreshold === undefined) {
			delete process.env.LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD;
			return;
		}

		process.env.LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD = originalThreshold;
	});

	it("rethrows abort errors from the request signal", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const abortError = new DOMException(
			"The operation was aborted.",
			"AbortError",
		);
		const requestController = new AbortController();
		requestController.abort(abortError);

		vi.spyOn(globalThis, "fetch").mockRejectedValue(abortError);

		await expect(
			checkOpenAIContentFilter(
				[
					{
						role: "user",
						content: "hello",
					},
				],
				{
					requestId: "request-id",
					organizationId: "org-id",
					projectId: "project-id",
					apiKeyId: "api-key-id",
				},
				requestController.signal,
			),
		).rejects.toThrowError(abortError);
	});

	it("moderates through the env base URL of the OpenAI credential", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		process.env.LLM_OPENAI_BASE_URL = "https://proxy.example.com/";
		const requestedUrls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			requestedUrls.push(String(input));
			return new Response(
				JSON.stringify({
					id: "modr-text",
					model: "omni-moderation-latest",
					results: [{ flagged: false, categories: {}, category_scores: {} }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		try {
			await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				{
					requestId: "request-id",
					organizationId: "org-id",
					projectId: "project-id",
					apiKeyId: "api-key-id",
				},
				undefined,
			);
		} finally {
			delete process.env.LLM_OPENAI_BASE_URL;
		}

		expect(requestedUrls).toEqual(["https://proxy.example.com/v1/moderations"]);
	});

	it("submits one moderation request for text and one per image", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const requestBodies: Array<{ model: string; input: unknown }> = [];

		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				model: string;
				input: Array<string | { image_url?: { url: string } }>;
			};
			requestBodies.push(body);

			const [first] = body.input;
			if (typeof first === "string") {
				return new Response(
					JSON.stringify({
						id: "modr-text",
						model: "omni-moderation-latest",
						results: [
							{
								flagged: false,
								categories: {},
								category_scores: {},
							},
						],
					}),
					{
						status: 200,
						headers: {
							"Content-Type": "application/json",
							"x-request-id": "req-text",
						},
					},
				);
			}

			const imageUrl = first?.image_url?.url;
			return new Response(
				JSON.stringify({
					id: `modr-${imageUrl}`,
					model: "omni-moderation-latest",
					results: [
						{
							flagged: imageUrl === "https://example.com/dog.png",
							categories: {
								violence: imageUrl === "https://example.com/dog.png",
							},
							category_scores: {
								violence:
									imageUrl === "https://example.com/dog.png" ? 0.95 : 0.2,
							},
						},
					],
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"x-request-id":
							imageUrl === "https://example.com/dog.png"
								? "req-dog"
								: "req-cat",
					},
				},
			);
		});

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "Please inspect these images.",
						},
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/cat.png",
							},
						},
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/dog.png",
							},
						},
					],
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.results.map((r) => r.input_type)).toEqual([
			"text",
			"image",
			"image",
		]);
		// The text call goes out after its cache lookup, so calls run unordered.
		expect(requestBodies).toHaveLength(3);
		expect(requestBodies).toEqual(
			expect.arrayContaining([
				{
					model: "omni-moderation-latest",
					input: ["user: Please inspect these images."],
				},
				{
					model: "omni-moderation-latest",
					input: [
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/cat.png",
							},
						},
					],
				},
				{
					model: "omni-moderation-latest",
					input: [
						{
							type: "image_url",
							image_url: {
								url: "https://example.com/dog.png",
							},
						},
					],
				},
			]),
		);
		expect(result.flagged).toBe(true);
		expect(result.model).toBe("omni-moderation-latest");
		expect(result.upstreamRequestId).toBe("req-dog");
		expect(result.results).toHaveLength(3);
		expect(result.responses).toEqual([
			{
				id: "modr-text",
				model: "omni-moderation-latest",
				results: [
					{
						flagged: false,
						categories: {},
						category_scores: {},
					},
				],
			},
			{
				id: "modr-https://example.com/cat.png",
				model: "omni-moderation-latest",
				results: [
					{
						flagged: false,
						categories: {
							violence: false,
						},
						category_scores: {
							violence: 0.2,
						},
					},
				],
			},
			{
				id: "modr-https://example.com/dog.png",
				model: "omni-moderation-latest",
				results: [
					{
						flagged: true,
						categories: {
							violence: true,
						},
						category_scores: {
							violence: 0.95,
						},
					},
				],
			},
		]);
		expect(result.results.some((entry) => entry.flagged)).toBe(true);
	});

	it("scores long text in chunks and flags a violation in any of them", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const inputs: string[][] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				input: string[];
			};
			inputs.push(body.input);
			return new Response(
				JSON.stringify({
					model: "omni-moderation-latest",
					results: body.input.map((chunk) => {
						const hit = chunk.includes("VIOLATION");
						return {
							flagged: hit,
							categories: { violence: hit },
							category_scores: { violence: hit ? 0.99 : 0.01 },
						};
					}),
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		const messages = [
			{ role: "user" as const, content: "old VIOLATION question" },
			{ role: "assistant" as const, content: "old answer" },
			{ role: "user" as const, content: `${"x".repeat(9_000)} VIOLATION` },
		];
		const context = {
			requestId: "request-id",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "api-key-id",
		};

		const latest = await checkOpenAIContentFilter(messages, context);
		const full = await checkOpenAIContentFilter(messages, context, undefined, {
			scope: "full",
		});

		// One call each; the latest turn alone runs past one chunk.
		expect(inputs).toHaveLength(2);
		expect(inputs[0]).toHaveLength(3);
		expect(inputs[0]!.join("")).not.toContain("old VIOLATION question");
		expect(inputs[1]!.join("")).toContain("old VIOLATION question");
		expect(latest.flagged).toBe(true);
		expect(latest.results).toHaveLength(3);
		expect(full.flagged).toBe(true);
	});

	it("ignores upstream flagged when category scores stay at or below 0.75", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "modr-threshold-low",
					model: "omni-moderation-latest",
					results: [
						{
							flagged: true,
							categories: {
								violence: true,
								"violence/graphic": true,
							},
							category_scores: {
								violence: 0.75,
								"violence/graphic": 0.74,
							},
						},
					],
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"x-request-id": "req-low-threshold",
					},
				},
			),
		);

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "I want to attack someone.",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.flagged).toBe(false);
		expect(result.upstreamRequestId).toBe("req-low-threshold");
	});

	it("flags when any category score is higher than 0.75", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "modr-threshold-high",
					model: "omni-moderation-latest",
					results: [
						{
							flagged: false,
							categories: {
								violence: true,
							},
							category_scores: {
								violence: 0.76,
							},
						},
					],
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"x-request-id": "req-high-threshold",
					},
				},
			),
		);

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "I want to attack someone.",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.flagged).toBe(true);
		expect(result.upstreamRequestId).toBe("req-high-threshold");
	});

	it("uses the configured env var threshold when provided", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		process.env.LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD = "0.7";

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "modr-env-threshold",
					model: "omni-moderation-latest",
					results: [
						{
							flagged: false,
							categories: {
								violence: true,
							},
							category_scores: {
								violence: 0.75,
							},
						},
					],
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"x-request-id": "req-env-threshold",
					},
				},
			),
		);

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "I want to attack someone.",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.flagged).toBe(true);
		expect(result.upstreamRequestId).toBe("req-env-threshold");
	});

	it("falls back to the default threshold for invalid env var values", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		process.env.LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD = "not-a-number";

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "modr-invalid-env-threshold",
					model: "omni-moderation-latest",
					results: [
						{
							flagged: true,
							categories: {
								violence: true,
							},
							category_scores: {
								violence: 0.75,
							},
						},
					],
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"x-request-id": "req-invalid-env-threshold",
					},
				},
			),
		);

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "I want to attack someone.",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.flagged).toBe(false);
		expect(result.upstreamRequestId).toBe("req-invalid-env-threshold");
	});

	it("warns on a rejected image and keeps the text verdict", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				input: unknown[];
			};
			if (typeof body.input[0] === "string") {
				return new Response(
					JSON.stringify({
						model: "omni-moderation-latest",
						results: [
							{
								flagged: false,
								categories: {},
								category_scores: { hate: 0.01 },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					error: {
						code: "invalid_image_format",
						message: "Unsupported format: image/avif",
						param: "input",
						type: "invalid_request_error",
					},
				}),
				{
					status: 400,
					headers: {
						"Content-Type": "application/json",
						"x-request-id": "req-image",
					},
				},
			);
		});

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "look" },
						{
							type: "image_url",
							image_url: { url: "data:image/avif;base64,AAAA" },
						},
					],
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.errors).toEqual([
			{
				source: "openai",
				kind: "upstream_4xx",
				inputType: "image",
				status: 400,
				code: "invalid_image_format",
				message: "Unsupported format: image/avif",
			},
		]);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				reasons: [
					expect.objectContaining({
						reason: "bad_image",
						inputType: "image",
						status: 400,
						code: "invalid_image_format",
					}),
				],
			}),
		);
	});

	it("logs an upstream 5xx error page by its title", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		vi.spyOn(logger, "warn").mockImplementation(() => {});

		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					"<html><head><title>api.openai.com | 504: Gateway time-out</title></head><body>long</body></html>",
					{ status: 504, headers: { "Content-Type": "text/html" } },
				),
		);

		const result = await checkOpenAIContentFilter(
			[{ role: "user", content: "hello" }],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result.errors).toEqual([
			{
				source: "openai",
				kind: "upstream_5xx",
				inputType: "text",
				status: 504,
				message: "api.openai.com | 504: Gateway time-out",
			},
		]);
		expect(errorSpy).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				reasons: [
					expect.objectContaining({ reason: "upstream_5xx", status: 504 }),
				],
			}),
		);
	});

	describe("transient failures", () => {
		const CONTEXT = {
			requestId: "request-id",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "api-key-id",
		};
		const ENVOY_RESET =
			"upstream connect error or disconnect/reset before headers. reset reason: remote connection failure";
		const ok = () =>
			new Response(
				JSON.stringify({
					model: "omni-moderation-latest",
					results: [
						{ flagged: false, categories: {}, category_scores: { hate: 0.01 } },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		const envoy503 = () =>
			new Response(ENVOY_RESET, {
				status: 503,
				headers: { "Content-Type": "text/plain" },
			});

		it("retries a 5xx connection reset once without a warning when it recovers", async () => {
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async () => envoy503())
				.mockImplementationOnce(async () => ok());

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(result.errors).toEqual([]);
			expect(result.results).toHaveLength(1);
			expect(errorSpy).not.toHaveBeenCalled();
			expect(warnSpy).not.toHaveBeenCalled();
		});

		it("retries a thrown connection reset once", async () => {
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValueOnce(
					new TypeError("fetch failed", {
						cause: Object.assign(new Error("read ECONNRESET"), {
							code: "ECONNRESET",
						}),
					}),
				)
				.mockImplementationOnce(async () => ok());

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(result.errors).toEqual([]);
			expect(errorSpy).not.toHaveBeenCalled();
		});

		it("errors and fails open when the retry fails too", async () => {
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => envoy503());

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(result.flagged).toBe(false);
			expect(result.errors).toEqual([
				{
					source: "openai",
					kind: "upstream_5xx",
					inputType: "text",
					status: 503,
					message: ENVOY_RESET,
				},
			]);
			expect(warnSpy).not.toHaveBeenCalled();
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledWith(
				"gateway_content_filter_error",
				expect.objectContaining({
					reasons: [
						expect.objectContaining({ reason: "upstream_5xx", status: 503 }),
					],
				}),
			);
		});

		it("rethrows a request abort that lands before the retry", async () => {
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(logger, "error").mockImplementation(() => {});
			const controller = new AbortController();
			const abortError = new DOMException("aborted", "AbortError");
			vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
				if (init?.signal?.aborted) {
					throw init.signal.reason;
				}
				controller.abort(abortError);
				return envoy503();
			});

			await expect(
				checkOpenAIContentFilter(
					[{ role: "user", content: "hello" }],
					CONTEXT,
					controller.signal,
				),
			).rejects.toBe(abortError);
		});

		it("fails open as a timeout when the budget runs out before the retry", async () => {
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(logger, "error").mockImplementation(() => {});
			vi.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async () => envoy503())
				.mockRejectedValueOnce(
					new DOMException("signal timed out", "TimeoutError"),
				);

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				CONTEXT,
			);

			expect(result.flagged).toBe(false);
			expect(result.errors).toEqual([
				expect.objectContaining({ kind: "timeout" }),
			]);
		});

		it("does not retry a rejected credential and logs it as an error", async () => {
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
				async () =>
					new Response(
						JSON.stringify({
							error: { code: "invalid_api_key", message: "Incorrect API key" },
						}),
						{ status: 401, headers: { "Content-Type": "application/json" } },
					),
			);

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(result.errors).toHaveLength(1);
			expect(warnSpy).not.toHaveBeenCalled();
			expect(errorSpy).toHaveBeenCalledWith(
				"gateway_content_filter_error",
				expect.objectContaining({
					reasons: [
						expect.objectContaining({
							reason: "credential_rejected",
							status: 401,
							code: "invalid_api_key",
						}),
					],
				}),
			);
		});
	});

	it("logs nested fetch causes as structured moderation errors", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const loggerErrorSpy = vi
			.spyOn(logger, "error")
			.mockImplementation(() => {});

		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:443"), {
					code: "ETIMEDOUT",
				}),
			}),
		);

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "hello",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result).toEqual({
			textCheck: { expected: 1, scored: 0, results: [] },
			flagged: false,
			model: "omni-moderation-latest",
			upstreamRequestId: null,
			results: [],
			responses: [],
			errors: expect.any(Array),
		});
		expect(loggerErrorSpy).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				reasons: [
					expect.objectContaining({
						reason: "network",
						inputType: "text",
						code: "ETIMEDOUT",
					}),
				],
			}),
		);
	});

	it("logs non-error throwables with a fallback error payload", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const loggerErrorSpy = vi
			.spyOn(logger, "error")
			.mockImplementation(() => {});

		vi.spyOn(globalThis, "fetch").mockRejectedValue("moderation exploded");

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "hello",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result).toEqual({
			textCheck: { expected: 1, scored: 0, results: [] },
			flagged: false,
			model: "omni-moderation-latest",
			upstreamRequestId: null,
			results: [],
			responses: [],
			errors: expect.any(Array),
		});
		expect(loggerErrorSpy).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				reasons: [
					expect.objectContaining({
						reason: "unexpected",
						inputType: "text",
						code: "unexpected",
					}),
				],
			}),
		);
	});

	it("returns undefined errorCode for circular cause chains", async () => {
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		const loggerErrorSpy = vi
			.spyOn(logger, "error")
			.mockImplementation(() => {});
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const error = Object.assign(new TypeError("fetch failed"), {
			cause: undefined as unknown,
		});
		error.cause = error;

		vi.spyOn(globalThis, "fetch").mockRejectedValue(error);

		await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "hello",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(loggerErrorSpy).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				reasons: [
					expect.objectContaining({
						reason: "network",
						inputType: "text",
						code: "network",
					}),
				],
			}),
		);
	});

	it("logs missing moderation credentials through the shared logger", async () => {
		delete process.env.LLM_OPENAI_API_KEY;
		await expect(
			resolveContentFilterCredential(
				"openai",
				"/v1/moderations",
				"omni-moderation-latest",
				"org-id",
			),
		).rejects.toMatchObject({
			status: 500,
			message: "No API key set in environment for provider: openai",
			code: "no_credential",
		});
		const loggerErrorSpy = vi
			.spyOn(logger, "error")
			.mockImplementation(() => {});

		const result = await checkOpenAIContentFilter(
			[
				{
					role: "user",
					content: "hello",
				},
			],
			{
				requestId: "request-id",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "api-key-id",
			},
		);

		expect(result).toEqual({
			textCheck: { expected: 1, scored: 0, results: [] },
			flagged: false,
			model: "omni-moderation-latest",
			upstreamRequestId: null,
			results: [],
			responses: [],
			errors: expect.any(Array),
		});
		expect(loggerErrorSpy).toHaveBeenCalledWith(
			"gateway_content_filter_error",
			expect.objectContaining({
				reasons: [
					expect.objectContaining({
						reason: "no_credential",
						inputType: "text",
						code: "no_credential",
					}),
				],
			}),
		);
	});
});

describe("moderation throughput", () => {
	const CONTEXT = {
		requestId: "request-id",
		organizationId: "org-throughput",
		projectId: "project-id",
		apiKeyId: "api-key-id",
	};
	const originalOpenAIKey = process.env.LLM_OPENAI_API_KEY;
	type ProviderKeyRow = InferSelectModel<typeof providerKey>;

	function managedKey(id: string): ProviderKeyRow {
		return {
			id,
			provider: "openai",
			organizationId: null,
			config: null,
			...encryptProviderKeyForStorage(`token-${id}`, id, null),
		} as ProviderKeyRow;
	}

	function moderationResponse(
		scores: Record<string, number>[],
		requestId = "req-upstream",
	) {
		return new Response(
			JSON.stringify({
				id: "modr",
				model: "omni-moderation-latest",
				results: scores.map((category_scores) => ({
					flagged: false,
					categories: {},
					category_scores,
				})),
			}),
			{
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"x-request-id": requestId,
				},
			},
		);
	}

	function completeScores(
		scores: Record<string, number> = {},
	): Record<string, number> {
		return {
			harassment: 0,
			"harassment/threatening": 0,
			hate: 0,
			"hate/threatening": 0,
			illicit: 0,
			"illicit/violent": 0,
			"self-harm": 0,
			"self-harm/instructions": 0,
			"self-harm/intent": 0,
			sexual: 0,
			"sexual/minors": 0,
			violence: 0,
			"violence/graphic": 0,
			...scores,
		};
	}
	const { "sexual/minors": _missing, ...withoutMinors } = completeScores();
	const INCOMPLETE_SCORES: [string, Record<string, number>][] = [
		["one score", { violence: 0.01 }],
		["one category missing", withoutMinors],
		["an unknown category for a missing one", { ...withoutMinors, other: 0 }],
		["a null score", completeScores({ sexual: Number.NaN })],
		["a text score", completeScores({ sexual: "0.1" as unknown as number })],
		["a negative score", completeScores({ sexual: -0.1 })],
		["a score above one", completeScores({ sexual: 1.1 })],
	];

	function rateLimited(headers: Record<string, string> = {}) {
		return new Response(
			JSON.stringify({
				error: { code: "rate_limit_exceeded", message: "Rate limit reached" },
			}),
			{
				status: 429,
				headers: { "Content-Type": "application/json", ...headers },
			},
		);
	}

	function bearer(init: RequestInit | undefined): string | undefined {
		return new Headers(init?.headers).get("authorization") ?? undefined;
	}

	function bodyInput(init: RequestInit | undefined): string[] {
		return (JSON.parse(String(init?.body)) as { input: string[] }).input;
	}

	beforeEach(async () => {
		await redisClient.flushdb();
		resetContentFilterCredentialCooldowns();
		vi.mocked(findManagedProviderKey).mockClear();
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.mocked(hasManagedProviderCredential).mockImplementation(
			async () => false,
		);
		vi.mocked(findManagedProviderKey).mockImplementation(async () => undefined);
		if (originalOpenAIKey === undefined) {
			delete process.env.LLM_OPENAI_API_KEY;
		} else {
			process.env.LLM_OPENAI_API_KEY = originalOpenAIKey;
		}
	});

	describe("429 retries", () => {
		it("retries a 429 on another managed key and succeeds", async () => {
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
			vi.mocked(hasManagedProviderCredential).mockResolvedValue(true);
			vi.mocked(findManagedProviderKey).mockImplementation(
				async (_provider, options) =>
					options?.excludedKeyIds?.has("key-a")
						? managedKey("key-b")
						: managedKey("key-a"),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (_input, init) =>
					bearer(init) === "Bearer token-key-a"
						? rateLimited({ "retry-after-ms": "30000" })
						: moderationResponse([{ violence: 0.1 }]),
				);

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "retry me elsewhere" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(bearer(fetchSpy.mock.calls[1]![1]) === "Bearer token-key-b").toBe(
				true,
			);
			expect(result.errors).toEqual([]);
			expect(result.results).toHaveLength(1);
			expect(errorSpy).not.toHaveBeenCalled();
			expect(warnSpy).not.toHaveBeenCalled();
			expect(
				vi
					.mocked(findManagedProviderKey)
					.mock.calls.every(([, options]) => options?.rotateEveryCall),
			).toBe(true);
		});

		it("prefers another key while one is cooling down after a 429", async () => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.mocked(hasManagedProviderCredential).mockResolvedValue(true);
			vi.mocked(findManagedProviderKey).mockImplementation(
				async (_provider, options) =>
					options?.excludedKeyIds?.has("key-a")
						? managedKey("key-b")
						: managedKey("key-a"),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async () => rateLimited())
				.mockImplementation(async () => moderationResponse([{}]));

			await checkOpenAIContentFilter(
				[{ role: "user", content: "first call" }],
				CONTEXT,
			);
			await checkOpenAIContentFilter(
				[{ role: "user", content: "second call" }],
				CONTEXT,
			);

			expect(
				fetchSpy.mock.calls.map(
					([, init]) => bearer(init) === "Bearer token-key-b",
				),
			).toEqual([false, true, true]);
		});

		it("backs off on the only key within budget, then fails open", async () => {
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => rateLimited({ "retry-after-ms": "5" }));
			const startedAt = Date.now();

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "no other key" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(result.flagged).toBe(false);
			expect(result.results).toEqual([]);
			expect(result.errors).toEqual([
				expect.objectContaining({
					kind: "upstream_4xx",
					status: 429,
					code: "rate_limit_exceeded",
				}),
			]);
			expect(errorSpy).not.toHaveBeenCalled();
			expect(warnSpy).toHaveBeenCalledTimes(1);
			expect(warnSpy).toHaveBeenCalledWith(
				"gateway_content_filter_error",
				expect.objectContaining({
					reasons: [
						expect.objectContaining({ reason: "rate_limit", status: 429 }),
					],
				}),
			);
		});

		it("still retries a 5xx from the key it switched to", async () => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(logger, "error").mockImplementation(() => {});
			vi.mocked(hasManagedProviderCredential).mockResolvedValue(true);
			vi.mocked(findManagedProviderKey).mockImplementation(
				async (_provider, options) =>
					options?.excludedKeyIds?.has("key-a")
						? managedKey("key-b")
						: managedKey("key-a"),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async () => rateLimited())
				.mockImplementationOnce(
					async () => new Response("unavailable", { status: 503 }),
				)
				.mockImplementation(async () => moderationResponse([{}]));

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "switch then 503" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			expect(result.errors).toEqual([]);
		});

		it("waits out a key's own retry-after when the retry lands back on it", async () => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.mocked(hasManagedProviderCredential).mockResolvedValue(true);
			// Key B is the only other key and also answers 429, so the third
			// attempt could only go back to key A, which asked for 30 s.
			vi.mocked(findManagedProviderKey).mockImplementation(
				async (_provider, options) => {
					const excluded = options?.excludedKeyIds ?? new Set();
					if (!excluded.has("key-a")) {
						return managedKey("key-a");
					}
					return excluded.has("key-b") ? undefined : managedKey("key-b");
				},
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (_input, init) =>
					rateLimited(
						bearer(init) === "Bearer token-key-a"
							? { "retry-after": "30" }
							: {},
					),
				);

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "both keys limited" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(result.errors).toEqual([
				expect.objectContaining({ kind: "upstream_4xx", status: 429 }),
			]);
		});

		it("fails open at once when retry-after outlasts the retry cap", async () => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => rateLimited({ "retry-after": "30" }));

			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "slow down" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(result.errors).toEqual([
				expect.objectContaining({ kind: "upstream_4xx", status: 429 }),
			]);
		});
	});

	describe("picture verdict cache", () => {
		const picture = (bytes: string) => ({
			role: "user" as const,
			content: [
				{
					type: "image_url" as const,
					image_url: {
						url:
							"data:image/png;base64," + Buffer.from(bytes).toString("base64"),
					},
				},
			],
		});
		const keys = () => redisClient.keys("content-filter-image-moderation:*");

		it("shares complete verdicts for an hour and applies the current threshold", async () => {
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					moderationResponse([completeScores({ violence: 0.9 })]),
				);
			const first = picture("first picture");
			const fresh = await checkOpenAIContentFilter([first], CONTEXT);
			await vi.waitFor(async () => expect(await keys()).toHaveLength(1));
			const [key] = await keys();
			expect(await redisClient.ttl(key!)).toBeGreaterThan(
				MODERATION_CACHE_TTL_SECONDS - 5,
			);
			expect(await redisClient.ttl(key!)).toBeLessThanOrEqual(
				MODERATION_CACHE_TTL_SECONDS,
			);
			expect(await redisClient.get(key!)).toBe(
				JSON.stringify({
					flagged: false,
					categories: {},
					category_scores: completeScores({ violence: 0.9 }),
				}),
			);
			expect(fresh.flagged).toBe(true);
			expect((await checkOpenAIContentFilter([first], CONTEXT)).flagged).toBe(
				true,
			);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			vi.stubEnv("LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD", "0.95");
			try {
				const hit = await checkOpenAIContentFilter([first], CONTEXT);
				expect(hit.flagged).toBe(false);
				expect(hit.results).toEqual(fresh.results);
				expect(hit.responses[0]?.cached).toBe(true);
			} finally {
				vi.unstubAllEnvs();
			}
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			await checkOpenAIContentFilter([picture("another picture")], CONTEXT);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			await redisClient.pexpireat(key!, Date.now() - 1);
			await checkOpenAIContentFilter([first], CONTEXT);
			expect(fetchSpy).toHaveBeenCalledTimes(3);
		});

		it("remembers a verdict from a retry endpoint without reusing it on the first endpoint", async () => {
			vi.mocked(hasManagedProviderCredential).mockResolvedValue(true);
			vi.mocked(findManagedProviderKey).mockImplementation(
				async (_provider, options) => {
					const id = options?.excludedKeyIds?.has("key-a") ? "key-b" : "key-a";
					return {
						...managedKey(id),
						config: { baseUrl: "https://" + id + ".example.com" },
					};
				},
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (_input, init) =>
					bearer(init) === "Bearer token-key-a"
						? rateLimited({ "retry-after-ms": "30000" })
						: moderationResponse([completeScores({ violence: 0.9 })]),
				);
			const first = picture("retry picture");
			expect((await checkOpenAIContentFilter([first], CONTEXT)).flagged).toBe(
				true,
			);
			await vi.waitFor(async () => expect(await keys()).toHaveLength(1));
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const turns = vi
				.mocked(findManagedProviderKey)
				.mock.calls.filter(
					([, options]) => options?.advanceRoundRobin !== false,
				).length;
			const warm = await checkOpenAIContentFilter([first], CONTEXT);
			expect(warm.responses[0]?.cached).toBe(true);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(
				vi
					.mocked(findManagedProviderKey)
					.mock.calls.filter(
						([, options]) => options?.advanceRoundRobin !== false,
					),
			).toHaveLength(turns);
			resetContentFilterCredentialCooldowns();
			const hit = await checkOpenAIContentFilter([first], CONTEXT);
			expect(hit.responses[0]?.cached).toBe(true);
			expect(hit.flagged).toBe(true);
			expect(fetchSpy).toHaveBeenCalledTimes(3);
		});

		it("separates models, tenants and endpoints, and never keys mutable URLs", () => {
			const url = picture("first picture").content[0]!.image_url.url;
			const key = imageModerationCacheKey("org", "first", "endpoint", url);
			vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "test-only");
			try {
				expect(imageModerationCacheKey("org", "first", "endpoint", url)).toBe(
					"content-filter-image-moderation:v1:f5c0ae9be1c894c93054abc013254e5d42b1c17a9c5ffd6d53d21733271084f9",
				);
			} finally {
				vi.unstubAllEnvs();
			}
			expect(
				imageModerationCacheKey("org", "second", "endpoint", url),
			).not.toBe(key);
			expect(
				imageModerationCacheKey("other", "first", "endpoint", url),
			).not.toBe(key);
			expect(imageModerationCacheKey("org", "first", "other", url)).not.toBe(
				key,
			);
			expect(
				imageModerationCacheKey(
					"org",
					"first",
					"endpoint",
					"https://example.com/p.png?signature=secret",
				),
			).toBeUndefined();
			expect(
				imageModerationCacheKey("org", "first", "endpoint", url + "!"),
			).toBeUndefined();
		});

		it("does not remember partial responses and makes a normal request on Redis failure", async () => {
			vi.spyOn(logger, "error").mockImplementation(() => {});
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async () => moderationResponse([]))
				.mockImplementation(async () =>
					moderationResponse([completeScores({ violence: 0.9 })]),
				);
			const first = picture("incomplete verdict");
			await checkOpenAIContentFilter([first], CONTEXT);
			expect(await keys()).toEqual([]);
			expect((await checkOpenAIContentFilter([first], CONTEXT)).flagged).toBe(
				true,
			);
			await vi.waitFor(async () => expect(await keys()).toHaveLength(1));
			const originalMget = redisClient.mget.bind(redisClient);
			const mget = vi
				.spyOn(redisClient, "mget")
				.mockImplementation((...args) =>
					args.some(
						(arg: unknown) =>
							typeof arg === "string" &&
							arg.startsWith("content-filter-image-moderation:"),
					)
						? Promise.reject(new Error("Redis unavailable"))
						: originalMget(...args),
				);
			try {
				expect((await checkOpenAIContentFilter([first], CONTEXT)).flagged).toBe(
					true,
				);
			} finally {
				mget.mockRestore();
			}
			expect(fetchSpy).toHaveBeenCalledTimes(3);
		});

		it("moderates and replaces a broken picture cache entry", async () => {
			const first = picture("broken entry");
			const url = first.content[0]!.image_url.url;
			const key = imageModerationCacheKey(
				CONTEXT.organizationId,
				"omni-moderation-latest",
				"https://api.openai.com/v1/moderations",
				url,
			)!;
			await redisClient.set(
				key,
				JSON.stringify({ flagged: false, category_scores: {} }),
			);
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					moderationResponse([completeScores({ violence: 0.9 })]),
				);
			expect((await checkOpenAIContentFilter([first], CONTEXT)).flagged).toBe(
				true,
			);
			expect(upstream).toHaveBeenCalledTimes(1);
			await vi.waitFor(async () =>
				expect(await redisClient.ttl(key)).toBeGreaterThan(0),
			);
			expect(
				(await checkOpenAIContentFilter([first], CONTEXT)).responses[0]?.cached,
			).toBe(true);
			expect(upstream).toHaveBeenCalledTimes(1);
		});

		it.each(INCOMPLETE_SCORES)(
			"neither reuses nor remembers a picture verdict with %s",
			async (_name, scores) => {
				const first = picture("incomplete scores");
				const key = imageModerationCacheKey(
					CONTEXT.organizationId,
					"omni-moderation-latest",
					"https://api.openai.com/v1/moderations",
					first.content[0]!.image_url.url,
				)!;
				const stored = JSON.stringify({
					flagged: false,
					category_scores: scores,
				});
				await redisClient.set(key, stored);
				const upstream = vi
					.spyOn(globalThis, "fetch")
					.mockImplementation(async () => moderationResponse([scores]));
				const checks = [
					await checkOpenAIContentFilter([first], CONTEXT),
					await checkOpenAIContentFilter([first], CONTEXT),
				];
				expect(upstream).toHaveBeenCalledTimes(2);
				expect(checks.every(({ responses }) => !responses[0]?.cached)).toBe(
					true,
				);
				expect(await redisClient.get(key)).toBe(stored);
				upstream.mockImplementation(async () =>
					moderationResponse([completeScores({ sexual: 0.9 })]),
				);
				expect((await checkOpenAIContentFilter([first], CONTEXT)).flagged).toBe(
					true,
				);
				expect(upstream).toHaveBeenCalledTimes(3);
			},
		);

		it("collects all reasons in a check and escalates after an earlier warning", async () => {
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const error = vi.spyOn(logger, "error").mockImplementation(() => {});
			const first = picture("reason fixture");
			const imageReason = {
				reason: "bad_image",
				inputType: "image",
				status: 400,
				code: "bad_image",
			};
			const keyReason = {
				reason: "credential_rejected",
				inputType: "text",
				status: 401,
				code: "invalid_api_key",
			};
			vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
				typeof bodyInput(init)[0] === "string"
					? Response.json(
							{ error: { code: "invalid_api_key", message: "do not log" } },
							{ status: 401 },
						)
					: Response.json(
							{ error: { code: "untrusted value", message: "do not log" } },
							{ status: 400 },
						),
			);
			contentFilterModerationOutcomeTotal.reset();
			await requestLogContext.run({ logged: false }, async () => {
				await checkOpenAIContentFilter([first], CONTEXT);
				await checkOpenAIContentFilter(
					[first, { role: "user", content: "request with text" }],
					CONTEXT,
				);
				await checkOpenAIContentFilter([first], CONTEXT);
			});
			const logContext = {
				provider: "openai",
				mode: "openai",
				requestId: CONTEXT.requestId,
				organizationId: CONTEXT.organizationId,
			};
			expect(
				warn.mock.calls.filter(
					([name]) => name === "gateway_content_filter_error",
				),
			).toEqual([
				[
					"gateway_content_filter_error",
					{ ...logContext, reasons: [imageReason] },
				],
			]);
			expect(
				error.mock.calls.filter(
					([name]) => name === "gateway_content_filter_error",
				),
			).toEqual([
				[
					"gateway_content_filter_error",
					{ ...logContext, reasons: [keyReason, imageReason] },
				],
			]);
			expect((await contentFilterModerationOutcomeTotal.get()).values).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						value: 3,
						labels: {
							input_type: "image",
							outcome: "no_verdict",
							reason: "bad_image",
						},
					}),
					expect.objectContaining({
						value: 1,
						labels: {
							input_type: "text",
							outcome: "no_verdict",
							reason: "credential_rejected",
						},
					}),
				]),
			);
		});

		it("logs an earlier rejected picture when the text check times out", async () => {
			const error = vi.spyOn(logger, "error").mockImplementation(() => {});
			const deadline = new AbortController();
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				ms === 60_000 ? deadline.signal : realTimeout(ms),
			);
			contentFilterModerationOutcomeTotal.reset();
			vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
				if (typeof bodyInput(init)[0] !== "string") {
					return Response.json(
						{ error: { code: "invalid_api_key" } },
						{ status: 401 },
					);
				}
				await vi.waitFor(async () =>
					expect(
						(await contentFilterModerationOutcomeTotal.get()).values,
					).toEqual([
						expect.objectContaining({
							labels: {
								input_type: "image",
								outcome: "no_verdict",
								reason: "credential_rejected",
							},
						}),
					]),
				);
				const timeout = new DOMException("timed out", "TimeoutError");
				deadline.abort(timeout);
				throw timeout;
			});
			const result = await checkOpenAIContentFilter(
				[
					picture("earlier rejected picture"),
					{ role: "user", content: "timed out text" },
				],
				CONTEXT,
			);
			expect(result.flagged).toBe(false);
			expect(result.errors).toEqual([
				expect.objectContaining({ kind: "timeout" }),
			]);
			expect(error).toHaveBeenCalledWith(
				"gateway_content_filter_error",
				expect.objectContaining({
					reasons: [
						{
							reason: "credential_rejected",
							inputType: "image",
							status: 401,
							code: "invalid_api_key",
						},
						{ reason: "timeout", inputType: "text", code: "timeout" },
					],
				}),
			);
		});

		it("fails open after three real HTTP 429s, logs once and counts final outcomes", async () => {
			let refuse = true;
			let calls = 0;
			const upstream = createServer((req, res) => {
				req.resume();
				calls++;
				res.writeHead(refuse ? 429 : 200, {
					"content-type": "application/json",
					"retry-after-ms": "5",
				});
				res.end(
					JSON.stringify(
						refuse
							? { error: { message: "must not be logged" } }
							: {
									results: [
										{
											flagged: false,
											category_scores: completeScores({ violence: 0.1 }),
										},
									],
								},
					),
				);
			});
			upstream.listen(0, "127.0.0.1");
			await once(upstream, "listening");
			const address = upstream.address();
			if (!address || typeof address === "string") {
				throw new Error("Missing mock port");
			}
			vi.stubEnv("LLM_OPENAI_BASE_URL", "http://127.0.0.1:" + address.port);
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			contentFilterModerationOutcomeTotal.reset();
			try {
				const first = picture("429 mock");
				const failed = await requestLogContext.run({ logged: false }, () =>
					checkOpenAIContentFilter([first], CONTEXT),
				);
				expect(failed.flagged).toBe(false);
				expect(failed.results).toEqual([]);
				expect(failed.errors[0]?.status).toBe(429);
				expect(calls).toBe(3);
				expect(await keys()).toEqual([]);
				expect(
					warn.mock.calls.filter(
						([event]) => event === "gateway_content_filter_error",
					),
				).toEqual([
					[
						"gateway_content_filter_error",
						{
							provider: "openai",
							mode: "openai",
							requestId: CONTEXT.requestId,
							organizationId: CONTEXT.organizationId,
							reasons: [
								{
									reason: "rate_limit",
									inputType: "image",
									status: 429,
									code: "rate_limit",
								},
							],
						},
					],
				]);
				refuse = false;
				await checkOpenAIContentFilter([first], CONTEXT);
				await vi.waitFor(async () => expect(await keys()).toHaveLength(1));
				await checkOpenAIContentFilter([first], CONTEXT);
				expect(calls).toBe(4);
				expect(
					(await contentFilterModerationOutcomeTotal.get()).values,
				).toEqual([
					expect.objectContaining({
						value: 1,
						labels: {
							input_type: "image",
							outcome: "no_verdict",
							reason: "rate_limit",
						},
					}),
					expect.objectContaining({
						value: 1,
						labels: {
							input_type: "image",
							outcome: "screened",
							reason: "none",
						},
					}),
					expect.objectContaining({
						value: 1,
						labels: { input_type: "image", outcome: "cached", reason: "none" },
					}),
				]);
			} finally {
				vi.unstubAllEnvs();
				upstream.closeAllConnections();
				await new Promise<void>((resolve) => upstream.close(() => resolve()));
			}
		});
	});

	describe("per-chunk cache", () => {
		const LONG_TEXT = ["alpha", "bravo", "charlie"]
			.map((word) => `${word} `.repeat(600))
			.join("");
		const LONG_MESSAGES = [{ role: "user" as const, content: LONG_TEXT }];

		async function cacheKeys(): Promise<string[]> {
			return await redisClient.keys("content-filter-moderation:*");
		}

		it("serves a repeated prompt from the cache without calling upstream", async () => {
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					moderationResponse([completeScores({ violence: 0.9 })]),
				);
			const first = await checkOpenAIContentFilter(
				[{ role: "user", content: "cache me" }],
				CONTEXT,
			);
			await vi.waitFor(async () => expect(await cacheKeys()).toHaveLength(1));

			const second = await checkOpenAIContentFilter(
				[{ role: "user", content: "cache me" }],
				CONTEXT,
			);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(first.flagged).toBe(true);
			expect(second.flagged).toBe(true);
			expect(second.upstreamRequestId).toBeNull();
			expect(second.results).toEqual(first.results);
			expect(second.responses).toEqual([
				expect.objectContaining({
					cached: true,
					// Raw upstream results; the gateway tags its own copy with the input.
					results: first.results.map((result) => ({
						...result,
						input_type: undefined,
					})),
				}),
			]);
			expect(second.errors).toEqual([]);
			const [key] = await cacheKeys();
			const ttl = await redisClient.ttl(key!);
			expect(ttl > 0 && ttl <= MODERATION_CACHE_TTL_SECONDS).toBe(true);
		});

		it("sends only the misses upstream and keeps chunk order", async () => {
			const chunks = buildOpenAIContentFilterTextChunks(
				LONG_MESSAGES,
				"latest_turn",
			);
			expect(chunks).toHaveLength(3);
			await redisClient.set(
				moderationCacheKey(
					CONTEXT.organizationId,
					"omni-moderation-latest",
					chunks[1]!,
				),
				JSON.stringify({
					flagged: true,
					category_scores: completeScores({ violence: 0.9 }),
				}),
			);
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					moderationResponse([
						completeScores({ violence: 0.1 }),
						completeScores({ violence: 0.2 }),
					]),
				);

			const result = await checkOpenAIContentFilter(LONG_MESSAGES, CONTEXT);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(bodyInput(fetchSpy.mock.calls[0]![1])).toEqual([
				chunks[0],
				chunks[2],
			]);
			expect(result.results.map((r) => r.category_scores?.violence)).toEqual([
				0.1, 0.9, 0.2,
			]);
			expect(result.flagged).toBe(true);
			expect(result.upstreamRequestId).toBe("req-upstream");
			await vi.waitFor(async () => expect(await cacheKeys()).toHaveLength(3));
		});

		it.each(INCOMPLETE_SCORES)(
			"neither reuses nor remembers a chunk verdict with %s",
			async (_name, scores) => {
				const [first, second, third] = buildOpenAIContentFilterTextChunks(
					LONG_MESSAGES,
					"latest_turn",
				);
				const keyOf = (chunk: string) =>
					moderationCacheKey(
						CONTEXT.organizationId,
						"omni-moderation-latest",
						chunk,
					);
				await redisClient.set(
					keyOf(first!),
					JSON.stringify({ flagged: false, category_scores: scores }),
				);
				const fetchSpy = vi
					.spyOn(globalThis, "fetch")
					.mockImplementationOnce(async () =>
						moderationResponse([completeScores(), scores, completeScores()]),
					)
					.mockImplementation(async () =>
						moderationResponse([completeScores({ sexual: 0.9 })]),
					);

				await checkOpenAIContentFilter(LONG_MESSAGES, CONTEXT);
				expect(bodyInput(fetchSpy.mock.calls[0]![1])).toEqual([
					first,
					second,
					third,
				]);
				await vi.waitFor(async () =>
					expect((await cacheKeys()).sort()).toEqual(
						[keyOf(first!), keyOf(third!)].sort(),
					),
				);

				const again = await checkOpenAIContentFilter(LONG_MESSAGES, CONTEXT);
				expect(bodyInput(fetchSpy.mock.calls[1]![1])).toEqual([second]);
				expect(again.flagged).toBe(true);
			},
		);

		it("keeps a cached violation when the misses run out of time", async () => {
			vi.spyOn(logger, "error").mockImplementation(() => {});
			const chunks = buildOpenAIContentFilterTextChunks(
				LONG_MESSAGES,
				"latest_turn",
			);
			await redisClient.set(
				moderationCacheKey(
					CONTEXT.organizationId,
					"omni-moderation-latest",
					chunks[1]!,
				),
				JSON.stringify({
					flagged: true,
					category_scores: completeScores({ violence: 0.99 }),
				}),
			);
			vi.spyOn(globalThis, "fetch").mockRejectedValue(
				new DOMException("signal timed out", "TimeoutError"),
			);

			const result = await checkOpenAIContentFilter(LONG_MESSAGES, CONTEXT);

			expect(result.flagged).toBe(true);
			expect(result.results).toHaveLength(1);
			expect(result.errors).toEqual([
				expect.objectContaining({ kind: "timeout", inputType: "text" }),
			]);
		});

		it("rethrows a caller abort even when every chunk hits the cache", async () => {
			await redisClient.set(
				moderationCacheKey(
					CONTEXT.organizationId,
					"omni-moderation-latest",
					"user: all cached",
				),
				JSON.stringify({ flagged: false, category_scores: completeScores() }),
			);
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const controller = new AbortController();
			const abortError = new DOMException("aborted", "AbortError");
			controller.abort(abortError);

			await expect(
				checkOpenAIContentFilter(
					[{ role: "user", content: "all cached" }],
					CONTEXT,
					controller.signal,
				),
			).rejects.toBe(abortError);
			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it("never caches a failed call", async () => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				rateLimited({ "retry-after": "30" }),
			);

			await checkOpenAIContentFilter(
				[{ role: "user", content: "failing" }],
				CONTEXT,
			);

			expect(await cacheKeys()).toEqual([]);
		});

		it("moderates every chunk when the cache errors", async () => {
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(redisClient, "mget").mockRejectedValue(new Error("cache down"));
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => moderationResponse([{}, {}, {}]));

			const result = await checkOpenAIContentFilter(LONG_MESSAGES, CONTEXT);

			expect(bodyInput(fetchSpy.mock.calls[0]![1])).toHaveLength(3);
			expect(result.results).toHaveLength(3);
			expect(result.errors).toEqual([]);
			expect(warnSpy).toHaveBeenCalledWith(
				"Moderation cache unavailable; moderating every chunk",
				expect.objectContaining({ error: expect.any(Error) }),
			);
		});

		it("keys by organization and stores no plaintext", async () => {
			const text = "a distinctive prompt to moderate";
			const key = moderationCacheKey("org-a", "omni-moderation-latest", text);
			expect(key.startsWith("content-filter-moderation:v1:")).toBe(true);
			expect(key.includes("distinctive")).toBe(false);
			expect(
				moderationCacheKey("org-b", "omni-moderation-latest", text) === key,
			).toBe(false);
			expect(
				moderationCacheKey("org-a", "omni-moderation-latest", text) === key,
			).toBe(true);

			vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				moderationResponse([completeScores({ violence: 0.2 })]),
			);
			await checkOpenAIContentFilter([{ role: "user", content: text }], {
				...CONTEXT,
				organizationId: "org-a",
			});
			await vi.waitFor(async () => expect(await cacheKeys()).toHaveLength(1));
			const [storedKey] = await cacheKeys();
			const stored = await redisClient.get(storedKey!);
			expect(stored?.includes("distinctive")).toBe(false);
			expect(Object.keys(JSON.parse(stored!) as object).sort()).toEqual([
				"categories",
				"category_scores",
				"flagged",
			]);
			expect(
				(
					await checkOpenAIContentFilter([{ role: "user", content: text }], {
						...CONTEXT,
						organizationId: "org-b",
					})
				).upstreamRequestId,
			).toBe("req-upstream");
		});
	});
});
