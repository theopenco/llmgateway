import { readFileSync } from "node:fs";

import { describe, it, expect, vi } from "vitest";

import { anthropicThinkingBlocksFor } from "@llmgateway/actions";

import { parseProviderResponse } from "./parse-provider-response.js";

const { setexMock } = vi.hoisted(() => ({
	setexMock: vi.fn().mockResolvedValue("OK"),
}));

vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {
		setex: setexMock,
	},
}));

vi.mock("@llmgateway/logger", () => ({
	logger: {
		warn: vi.fn(),
		error: vi.fn(),
	},
}));

describe("parseProviderResponse", () => {
	describe("refusals", () => {
		const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

		it("reads a Responses API refusal part apart from content", () => {
			const result = parseProviderResponse("openai", "gpt-5-mini", {
				output: [
					{
						type: "message",
						role: "assistant",
						content: [{ type: "refusal", refusal: "I can't help." }],
					},
				],
				usage,
				status: "completed",
			});
			expect(result.refusal).toBe("I can't help.");
			expect(result.content).toBeNull();
			expect(result.finishReason).toBe("stop");
		});

		it("keeps mixed output text and refusal separate", () => {
			const result = parseProviderResponse("openai", "gpt-5-mini", {
				output: [
					{
						type: "message",
						role: "assistant",
						content: [
							{ type: "output_text", text: "Partial answer." },
							{ type: "refusal", refusal: "I can't continue." },
						],
					},
				],
				usage,
				status: "completed",
			});
			expect(result.content).toBe("Partial answer.");
			expect(result.refusal).toBe("I can't continue.");
		});

		it("captures a chat completions message.refusal", () => {
			const result = parseProviderResponse("openai", "gpt-4o-mini", {
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: null,
							refusal: "I can't help.",
						},
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			});
			expect(result.refusal).toBe("I can't help.");
			expect(result.content).toBeNull();
			expect(result.finishReason).toBe("stop");
		});
	});

	describe("images a provider lists itself", () => {
		const parse = (images: unknown) =>
			parseProviderResponse("custom", "tenant-model", {
				choices: [
					{
						message: { role: "assistant", content: "Here.", images },
						finish_reason: "stop",
					},
				],
			}).images;
		const image = (index: number) => ({
			type: "image_url",
			image_url: { url: `https://cdn.example.com/${index}.png` },
		});

		it("keeps the first 16 to download and all inline ones", () => {
			const listed = Array.from({ length: 100 }, (_, index) => image(index));
			const inline = Array(20).fill({
				type: "image_url",
				image_url: { url: "data:image/png;base64,AAAA" },
			});
			expect(
				parse([null, "https://x.test/a.png", { image_url: "b" }, ...listed]),
			).toEqual(listed.slice(0, 16));
			expect(parse([...inline, ...listed])).toEqual([
				...inline,
				...listed.slice(0, 16),
			]);
		});

		it("types an image, so that image safety finds it", () => {
			const { image_url } = image(0);
			expect(parse([{ image_url }])).toEqual([image(0)]);
		});

		it.each([{ length: 100 }, "https://cdn.example.com/a.png", 7])(
			"takes none from %j",
			(images) => {
				expect(parse(images)).toEqual([]);
			},
		);
	});

	describe("zai web search", () => {
		it("counts requested web search when the response omits result metadata", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: "Current news summary.",
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"zai",
				"glm-5.2",
				json,
				[],
				true,
				false,
				true,
			);

			expect(result.content).toBe("Current news summary.");
			expect(result.webSearchCount).toBe(1);
		});

		it("reads the top-level web_search sources as one search", () => {
			const json = {
				choices: [
					{
						message: { role: "assistant", content: "Answer [ref_1]." },
						finish_reason: "stop",
					},
				],
				web_search: [
					{ title: "A", link: "https://example.com/a", refer: "ref_1" },
					{ title: "B", link: "https://example.com/b", refer: "ref_2" },
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			};

			const result = parseProviderResponse(
				"zai",
				"glm-5.2",
				json,
				[],
				true,
				false,
				true,
			);

			expect(result.webSearchCount).toBe(1);
			expect(result.annotations).toEqual([
				{
					type: "url_citation",
					url_citation: { url: "https://example.com/a", title: "A" },
				},
				{
					type: "url_citation",
					url_citation: { url: "https://example.com/b", title: "B" },
				},
			]);
		});
	});

	describe("tencent hy image generation", () => {
		it("extracts the delivered image and bills TokenHub's token count", () => {
			const result = parseProviderResponse("tencent", "hy-image-v3.5-preview", {
				object: "image.chat.completion.chunk",
				choices: [
					{
						index: 0,
						delta: {
							type: "image",
							image: {
								url: "https://example.cos.ap-guangzhou.myqcloud.com/main.png",
								width: 4096,
								height: 4096,
							},
						},
						finish_reason: null,
					},
				],
				usage: { total_tokens: 20000 },
				tokenhub_usage: { total_tokens: 20000 },
			});

			expect(result.images).toEqual([
				{
					type: "image_url",
					image_url: {
						url: "https://example.cos.ap-guangzhou.myqcloud.com/main.png",
					},
				},
			]);
			expect(result.finishReason).toBe("stop");
			expect(result.completionTokens).toBe(20000);
			expect(result.imageOutputTokens).toBe(20000);
		});

		it("maps a moderation failure to content_filter", () => {
			const result = parseProviderResponse("tencent", "hy-image-v3.5-preview", {
				object: "image.chat.completion.chunk",
				choices: [{ index: 0, delta: {}, finish_reason: "error" }],
				error: {
					type: "invalid_request_error",
					code: "content_filter",
					message: "input moderation rejected",
				},
			});

			expect(result.images).toEqual([]);
			expect(result.finishReason).toBe("content_filter");
		});
	});

	describe("minimax h3 image generation", () => {
		it("keeps successful images and reads the image token split", () => {
			const result = parseProviderResponse("minimax", "minimax-h3-image", {
				created: 1794547450,
				data: [
					{
						url: "https://video-product.cdn.minimax.io/h3_image/a.jpeg",
						size: "1024x1024",
						revised_prompt: "A red apple",
					},
					{
						error: {
							code: "1027",
							message: "output image failed content safety check",
						},
					},
				],
				output_format: "jpeg",
				usage: {
					generated_images: 1,
					total_tokens: 9101,
					input_tokens: 5005,
					output_tokens: 4096,
					input_tokens_details: { text_tokens: 2955, image_tokens: 2050 },
					output_tokens_details: { image_tokens: 4096 },
				},
			});

			expect(result.images).toEqual([
				{
					type: "image_url",
					image_url: {
						url: "https://video-product.cdn.minimax.io/h3_image/a.jpeg",
					},
				},
			]);
			expect(result.finishReason).toBe("stop");
			expect(result.promptTokens).toBe(5005);
			expect(result.completionTokens).toBe(4096);
			expect(result.imageInputTokens).toBe(2050);
			expect(result.imageOutputTokens).toBe(4096);
		});

		it("maps a fully withheld result to content_filter", () => {
			const result = parseProviderResponse("minimax", "minimax-h3-image", {
				data: [
					{
						error: {
							code: "1027",
							message: "output image failed content safety check",
						},
					},
				],
			});

			expect(result.images).toEqual([]);
			expect(result.finishReason).toBe("content_filter");
		});
	});

	describe("meta images api", () => {
		it("extracts every Muse Image 2 image as a data URL with usage", () => {
			// RIFF....WEBP header, the format Muse Image 2 returns by default.
			const webp = Buffer.from("RIFF\0\0\0\0WEBPVP8 ").toString("base64");
			const result = parseProviderResponse("meta", "muse-image-2.0", {
				created: 1797466073,
				data: [{ b64_json: webp }, { b64_json: webp }],
				output_format: "webp",
				background: "opaque",
				usage: { input_tokens: 2982, output_tokens: 3009, total_tokens: 5991 },
				size: "512x512",
			});

			expect(result.images).toEqual([
				{
					type: "image_url",
					image_url: { url: `data:image/webp;base64,${webp}` },
				},
				{
					type: "image_url",
					image_url: { url: `data:image/webp;base64,${webp}` },
				},
			]);
			expect(result.finishReason).toBe("stop");
			expect(result.promptTokens).toBe(2982);
			expect(result.completionTokens).toBe(3009);
		});
	});

	describe("openai responses format reasoning", () => {
		it("extracts Muse images and usage from Responses output", () => {
			const result = parseProviderResponse("meta", "muse-image-1.0", {
				id: "resp_muse",
				status: "completed",
				output: [
					{
						type: "reasoning",
						summary: [{ type: "summary_text", text: "Planning the image" }],
					},
					{
						type: "image_generation_call",
						result: "UklGRmFrZQ==",
					},
				],
				usage: {
					input_tokens: 9520,
					output_tokens: 443,
					total_tokens: 9963,
					input_tokens_details: { cached_tokens: 7936 },
					output_tokens_details: { reasoning_tokens: 160 },
				},
			});

			expect(result.content).toBe("Image generated");
			expect(result.images).toEqual([
				{
					type: "image_url",
					image_url: {
						url: "data:image/webp;base64,UklGRmFrZQ==",
					},
				},
			]);
			expect(result.reasoningContent).toBe("Planning the image");
			expect(result.promptTokens).toBe(9520);
			expect(result.completionTokens).toBe(443);
			expect(result.cachedTokens).toBe(7936);
			expect(result.reasoningTokens).toBe(160);
		});

		it("extracts encrypted reasoning payloads into reasoningDetails", () => {
			const json = {
				id: "resp_123",
				status: "completed",
				output: [
					{
						type: "reasoning",
						id: "rs_upstream",
						summary: [{ type: "summary_text", text: "thinking..." }],
						encrypted_content: "gAAAA-encrypted-blob",
					},
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						content: [{ type: "output_text", text: "The answer is 42" }],
					},
				],
				usage: {
					input_tokens: 10,
					output_tokens: 50,
					total_tokens: 60,
				},
			};

			const result = parseProviderResponse("openai", "gpt-5.5", json);

			expect(result.content).toBe("The answer is 42");
			expect(result.reasoningContent).toBe("thinking...");
			expect(result.reasoningDetails).toEqual([
				{
					type: "reasoning.encrypted",
					data: "gAAAA-encrypted-blob",
					id: "rs_upstream",
					format: "openai-responses-v1",
					index: 0,
				},
			]);
		});

		it("aggregates the summary of every reasoning item, not just the first", () => {
			// Models emit a reasoning item before each tool call, so a single
			// response can carry several. The streaming path concatenates every
			// summary delta; the non-streaming path must agree.
			const json = {
				id: "resp_123",
				status: "completed",
				output: [
					{
						type: "reasoning",
						id: "rs_1",
						summary: [{ type: "summary_text", text: "first thought" }],
						encrypted_content: "blob-1",
					},
					{
						type: "function_call",
						call_id: "call_1",
						name: "lookup",
						arguments: "{}",
					},
					{
						type: "reasoning",
						id: "rs_2",
						summary: [
							{ type: "summary_text", text: "second thought" },
							{ type: "summary_text", text: "third thought" },
						],
						encrypted_content: "blob-2",
					},
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						content: [{ type: "output_text", text: "done" }],
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5.5", json);

			expect(result.reasoningContent).toBe(
				"first thought\n\nsecond thought\n\nthird thought",
			);
			// Encrypted payloads still keep each item's position in json.output.
			expect(result.reasoningDetails).toEqual([
				{
					type: "reasoning.encrypted",
					data: "blob-1",
					id: "rs_1",
					format: "openai-responses-v1",
					index: 0,
				},
				{
					type: "reasoning.encrypted",
					data: "blob-2",
					id: "rs_2",
					format: "openai-responses-v1",
					index: 2,
				},
			]);
		});

		it("reads DeepSeek reasoning_text content and bills server_tool_use", () => {
			const json = {
				id: "resp_ds",
				status: "completed",
				output: [
					{
						type: "reasoning",
						id: "rs_1",
						summary: [],
						content: [{ type: "reasoning_text", text: "search first" }],
						encrypted_content: null,
					},
					{
						type: "web_search_call",
						status: "completed",
						action: { type: "search", queries: ["q"] },
					},
					{
						type: "web_search_call",
						status: "completed",
						action: { type: "open_page", url: "https://example.com" },
					},
					{
						type: "web_search_call",
						status: "completed",
						action: { type: "search", queries: ["empty"] },
					},
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						content: [{ type: "output_text", text: "done" }],
					},
				],
				usage: {
					input_tokens: 5556,
					output_tokens: 119,
					total_tokens: 5675,
					server_tool_use: { tool_search: 1, tool_fetch: 1 },
				},
			};

			const result = parseProviderResponse("openai", "deepseek-v4-pro", json);

			expect(result.reasoningContent).toBe("search first");
			// The empty search is not billed upstream.
			expect(result.webSearchCount).toBe(2);
		});

		it("adds every web_search_call source after the inline citations", () => {
			const json = {
				id: "resp_ws",
				status: "completed",
				output: [
					{
						type: "web_search_call",
						status: "completed",
						action: {
							type: "search",
							query: "q",
							sources: [
								{ type: "url", url: "https://example.com/cited" },
								{ type: "url", url: "https://example.com/read" },
								{ type: "api", name: "oai-sports" },
							],
						},
					},
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						content: [
							{
								type: "output_text",
								text: "answer",
								annotations: [
									{
										type: "url_citation",
										url: "https://example.com/cited",
										title: "Cited",
										start_index: 0,
										end_index: 6,
									},
								],
							},
						],
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5", json);

			expect(result.webSearchCount).toBe(1);
			expect(result.annotations).toEqual([
				{
					type: "url_citation",
					url_citation: {
						url: "https://example.com/cited",
						title: "Cited",
						start_index: 0,
						end_index: 6,
					},
				},
				{
					type: "url_citation",
					url_citation: { url: "https://example.com/read" },
				},
			]);
		});

		it("keeps web_search_call sources on a response without a message", () => {
			const json = {
				id: "resp_ws_tool",
				status: "completed",
				output: [
					{
						type: "web_search_call",
						status: "completed",
						action: {
							type: "search",
							sources: [{ type: "url", url: "https://example.com/read" }],
						},
					},
					{
						type: "function_call",
						call_id: "call_1",
						name: "lookup",
						arguments: "{}",
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5", json);

			expect(result.annotations).toEqual([
				{
					type: "url_citation",
					url_citation: { url: "https://example.com/read" },
				},
			]);
		});

		it("leaves reasoningDetails null when reasoning items carry no encrypted content", () => {
			const json = {
				id: "resp_123",
				status: "completed",
				output: [
					{
						type: "reasoning",
						id: "rs_upstream",
						summary: [{ type: "summary_text", text: "thinking..." }],
					},
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						content: [{ type: "output_text", text: "Hi" }],
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5.5", json);

			expect(result.reasoningDetails).toBeNull();
		});

		it("preserves every phased message item instead of only the first", () => {
			const json = {
				id: "resp_123",
				status: "completed",
				output: [
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						phase: "commentary",
						content: [{ type: "output_text", text: "Checking the weather." }],
					},
					{
						type: "function_call",
						id: "fc_1",
						call_id: "call_1",
						name: "get_weather",
						arguments: "{}",
					},
					{
						type: "message",
						id: "msg_2",
						role: "assistant",
						phase: "final_answer",
						content: [{ type: "output_text", text: "It is sunny." }],
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5.6", json);

			// Chat surface keeps all text; structure lives in messageItems.
			expect(result.content).toBe("Checking the weather.\n\nIt is sunny.");
			expect(result.messageItems).toEqual([
				{
					text: "Checking the weather.",
					phase: "commentary",
					preceding_tool_calls: 0,
				},
				{
					text: "It is sunny.",
					phase: "final_answer",
					preceding_tool_calls: 1,
				},
			]);
			expect(result.messagePhase).toBeNull();
		});

		it("records the exact position of each message among multiple tool calls", () => {
			const json = {
				id: "resp_123",
				status: "completed",
				output: [
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						phase: "commentary",
						content: [{ type: "output_text", text: "Commentary A" }],
					},
					{
						type: "function_call",
						id: "fc_1",
						call_id: "call_1",
						name: "tool_one",
						arguments: "{}",
					},
					{
						type: "message",
						id: "msg_2",
						role: "assistant",
						phase: "commentary",
						content: [{ type: "output_text", text: "Commentary B" }],
					},
					{
						type: "function_call",
						id: "fc_2",
						call_id: "call_2",
						name: "tool_two",
						arguments: "{}",
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5.6", json);

			expect(result.messageItems).toEqual([
				{ text: "Commentary A", phase: "commentary", preceding_tool_calls: 0 },
				{ text: "Commentary B", phase: "commentary", preceding_tool_calls: 1 },
			]);
		});

		it("keeps the position of a single message between two tool calls", () => {
			const json = {
				id: "resp_123",
				status: "completed",
				output: [
					{
						type: "function_call",
						id: "fc_1",
						call_id: "call_1",
						name: "tool_one",
						arguments: "{}",
					},
					{
						type: "message",
						id: "msg_1",
						role: "assistant",
						phase: "commentary",
						content: [{ type: "output_text", text: "Between the calls." }],
					},
					{
						type: "function_call",
						id: "fc_2",
						call_id: "call_2",
						name: "tool_two",
						arguments: "{}",
					},
				],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};

			const result = parseProviderResponse("openai", "gpt-5.6", json);

			expect(result.messageItems).toEqual([
				{
					text: "Between the calls.",
					phase: "commentary",
					preceding_tool_calls: 1,
				},
			]);
		});
	});

	describe("google reasoning output", () => {
		it("treats missing thought text as null when only thought signatures are returned", () => {
			const json = {
				candidates: [
					{
						content: {
							role: "model",
							parts: [
								{
									text: "OK",
									thoughtSignature: "sig-123",
								},
							],
						},
						finishReason: "STOP",
					},
				],
				usageMetadata: {
					promptTokenCount: 5,
					candidatesTokenCount: 1,
					totalTokenCount: 50,
					thoughtsTokenCount: 44,
				},
			};

			const result = parseProviderResponse(
				"google-vertex",
				"gemini-3-flash-preview",
				json,
			);

			expect(result.content).toBe("OK");
			expect(result.reasoningContent).toBeNull();
			expect(result.reasoningTokens).toBe(44);
			expect(result.completionTokens).toBe(45);
			expect(result.finishReason).toBe("STOP");
		});
	});

	describe("google image input usage", () => {
		it("extracts IMAGE modality prompt tokens", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-3.1-flash-image",
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "Red" }] },
							finishReason: "STOP",
						},
					],
					usageMetadata: {
						promptTokenCount: 268,
						candidatesTokenCount: 1,
						totalTokenCount: 269,
						promptTokensDetails: [
							{ modality: "TEXT", tokenCount: 10 },
							{ modality: "IMAGE", tokenCount: 258 },
						],
					},
				},
			);

			expect(result.promptTokens).toBe(268);
			expect(result.imageInputTokens).toBe(258);
		});

		it("adds toolUsePromptTokenCount to the total", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-2.5-flash",
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "Answer" }] },
							finishReason: "STOP",
						},
					],
					usageMetadata: {
						promptTokenCount: 100,
						candidatesTokenCount: 40,
						toolUsePromptTokenCount: 25,
						totalTokenCount: 165,
					},
				},
			);

			expect(result.promptTokens).toBe(100);
			expect(result.completionTokens).toBe(40);
			expect(result.totalTokens).toBe(165);
		});

		it("does not double-count reasoning when toolUse equals thoughts", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-2.5-flash",
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "Answer" }] },
							finishReason: "STOP",
						},
					],
					usageMetadata: {
						promptTokenCount: 100,
						candidatesTokenCount: 40,
						thoughtsTokenCount: 25,
						toolUsePromptTokenCount: 25,
						totalTokenCount: 190,
					},
				},
			);

			expect(result.promptTokens).toBe(100);
			expect(result.completionTokens).toBe(65);
			expect(result.totalTokens).toBe(190);
		});

		it("does not double-count thoughts already included in candidates when tool use is present", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-2.5-flash",
				{
					candidates: [
						{
							content: { role: "model", parts: [{ text: "Answer" }] },
							finishReason: "STOP",
						},
					],
					usageMetadata: {
						promptTokenCount: 100,
						candidatesTokenCount: 150,
						thoughtsTokenCount: 50,
						toolUsePromptTokenCount: 25,
						totalTokenCount: 275,
					},
				},
			);

			expect(result.promptTokens).toBe(100);
			expect(result.reasoningTokens).toBe(50);
			expect(result.completionTokens).toBe(150);
			expect(result.totalTokens).toBe(275);
		});
	});

	describe("google thought images", () => {
		it("drops Vertex interim thought images from the output", () => {
			const result = parseProviderResponse(
				"google-vertex",
				"gemini-3-pro-image-preview",
				{
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{ text: "**Designing**", thought: true },
									{
										inlineData: { mimeType: "image/png", data: "aW50ZXJpbQ==" },
										thought: true,
									},
									{
										inlineData: { mimeType: "image/png", data: "ZmluYWw=" },
										thoughtSignature: "sig",
									},
								],
							},
							finishReason: "STOP",
						},
					],
					usageMetadata: {
						promptTokenCount: 13,
						candidatesTokenCount: 1120,
						totalTokenCount: 1351,
						candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
						thoughtsTokenCount: 218,
					},
				},
			);

			expect(result.images).toEqual([
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,ZmluYWw=" },
				},
			]);
			expect(result.reasoningContent).toBe("**Designing**");
			expect(result.imageOutputTokens).toBe(1120);
		});
	});

	describe("google blocked responses", () => {
		it("retains the original block reason when candidates are missing", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-3-pro-image-preview",
				{ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } },
			);

			expect(result.finishReason).toBe("PROHIBITED_CONTENT");
		});

		it("reports no finish reason when google gives none at all", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-3-pro-image-preview",
				{ candidates: [] },
			);

			expect(result.finishReason).toBeNull();
		});

		it("retains NO_IMAGE rather than reporting it as a content filter", () => {
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-3-pro-image-preview",
				{
					candidates: [
						{ content: { role: "model", parts: [] }, finishReason: "NO_IMAGE" },
					],
				},
			);

			expect(result.finishReason).toBe("NO_IMAGE");
		});
	});

	describe("google multi-candidate (n > 1)", () => {
		it("aggregates content across de-duplicated candidates and keys tool calls to candidate 0", () => {
			// AI Studio quirk: candidate 0's parts also contain a copy of every
			// other candidate's parts. The aggregate must count each candidate
			// exactly once and tool calls must come from candidate 0 only.
			const json = {
				candidates: [
					{
						content: {
							role: "model",
							parts: [
								{ text: "first thought", thought: true },
								{ text: "Variant one." },
								{
									functionCall: {
										name: "get_weather",
										args: { city: "Paris" },
									},
								},
								// duplicated copy of candidate 1's parts
								{ text: "Variant two." },
								{
									functionCall: { name: "get_weather", args: { city: "Rome" } },
								},
							],
						},
						finishReason: "STOP",
						index: 0,
					},
					{
						content: {
							role: "model",
							parts: [
								{ text: "Variant two." },
								{
									functionCall: { name: "get_weather", args: { city: "Rome" } },
								},
							],
						},
						finishReason: "STOP",
						index: 1,
					},
				],
				usageMetadata: {
					promptTokenCount: 10,
					candidatesTokenCount: 20,
					totalTokenCount: 30,
				},
			};

			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-2.5-flash",
				json,
			);

			expect(result.content).toBe("Variant one.Variant two.");
			expect(result.reasoningContent).toBe("first thought");
			// Candidate 0's own tool call only — neither the duplicated copy
			// nor candidate 1's own call belong to the choice-0 tool results.
			expect(result.toolResults).toHaveLength(1);
			expect(result.toolResults?.[0].function.name).toBe("get_weather");
			expect(result.toolResults?.[0].function.arguments).toBe(
				JSON.stringify({ city: "Paris" }),
			);
			expect(result.promptTokens).toBe(10);
			expect(result.completionTokens).toBe(20);
		});

		it("generates a unique id per google tool call", () => {
			// The tool-call id doubles as the `thought_signature:<id>` Redis key.
			// A name+index id collapsed to `get_weather_0_0` for every caller, so
			// concurrent conversations (even across organizations) overwrote each
			// other's signature in one shared slot and Gemini then rejected the
			// replayed turn with "Corrupted thought signature".
			const responseWith = (city: string) => ({
				candidates: [
					{
						content: {
							role: "model",
							parts: [
								{
									functionCall: { name: "get_weather", args: { city } },
									thoughtSignature: `sig-${city}`,
								},
								{
									functionCall: { name: "get_weather", args: { city: "Rome" } },
								},
							],
						},
						finishReason: "STOP",
						index: 0,
					},
				],
				usageMetadata: {
					promptTokenCount: 1,
					candidatesTokenCount: 1,
					totalTokenCount: 2,
				},
			});

			const first = parseProviderResponse(
				"google-ai-studio",
				"gemini-3.5-flash",
				responseWith("Paris"),
			);
			const second = parseProviderResponse(
				"google-ai-studio",
				"gemini-3.5-flash",
				responseWith("Berlin"),
			);

			const ids = [
				...(first.toolResults ?? []),
				...(second.toolResults ?? []),
			].map((t) => t.id);

			expect(ids).toHaveLength(4);
			expect(new Set(ids).size).toBe(4);
			// Still prefixed with the tool name for readability.
			for (const id of ids) {
				expect(id.startsWith("get_weather_")).toBe(true);
			}
		});

		it("keeps thought signatures inline without caching them", () => {
			setexMock.mockClear();
			const result = parseProviderResponse(
				"google-ai-studio",
				"gemini-3.5-flash",
				{
					candidates: [
						{
							content: {
								parts: [
									{
										functionCall: { name: "read_file", args: {} },
										thoughtSignature: "sig-private",
									},
								],
							},
						},
					],
				},
				[],
				true,
				false,
				false,
				false,
				{ cacheThoughtSignatures: false },
			);

			expect(result.toolResults?.[0].extra_content).toEqual({
				google: { thought_signature: "sig-private" },
			});
			expect(setexMock).not.toHaveBeenCalled();
		});
	});

	describe("anthropic thinking replay", () => {
		const thinking = {
			type: "thinking",
			thinking: "Compare the constraints.",
			signature: "upstream-signature",
		};
		const redacted = {
			type: "redacted_thinking",
			data: "upstream-redacted-payload",
		};

		it("returns Anthropic thinking as details only Anthropic replays", () => {
			const result = parseProviderResponse("anthropic", "claude-sonnet-4-6", {
				content: [thinking, redacted, { type: "text", text: "Done." }],
				stop_reason: "end_turn",
			});

			expect(
				anthropicThinkingBlocksFor("anthropic", result.reasoningDetails ?? []),
			).toEqual([thinking, redacted]);
			expect(
				anthropicThinkingBlocksFor(
					"aws-bedrock",
					result.reasoningDetails ?? [],
				),
			).toEqual([]);
		});

		it("returns Bedrock Converse reasoning as details only Bedrock replays", () => {
			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-sonnet-4-6",
				{
					output: {
						message: {
							role: "assistant",
							content: [
								{
									reasoningContent: {
										reasoningText: {
											text: thinking.thinking,
											signature: thinking.signature,
										},
									},
								},
								{ reasoningContent: { redactedContent: redacted.data } },
								{ text: "Done." },
							],
						},
					},
					stopReason: "end_turn",
				},
			);

			expect(
				anthropicThinkingBlocksFor(
					"aws-bedrock",
					result.reasoningDetails ?? [],
				),
			).toEqual([thinking, redacted]);
			expect(
				anthropicThinkingBlocksFor("anthropic", result.reasoningDetails ?? []),
			).toEqual([]);
		});
	});

	describe("aws-bedrock cachedTokens", () => {
		it("parses OpenAI-compatible Bedrock Mantle chat responses", () => {
			const json = {
				choices: [
					{
						message: {
							content: "Hello from Grok",
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 12,
					completion_tokens: 5,
					total_tokens: 17,
					prompt_tokens_details: {
						cached_tokens: 3,
					},
				},
			};

			const result = parseProviderResponse("aws-bedrock", "xai.grok-4.3", json);

			expect(result.content).toBe("Hello from Grok");
			expect(result.finishReason).toBe("stop");
			expect(result.promptTokens).toBe(12);
			expect(result.completionTokens).toBe(5);
			expect(result.totalTokens).toBe(17);
			expect(result.cachedTokens).toBe(3);
		});

		it("returns cachedTokens as 0 when cacheReadInputTokens is 0", () => {
			const json = {
				output: {
					message: {
						content: [{ text: "Hello" }],
						role: "assistant",
					},
				},
				stopReason: "end_turn",
				usage: {
					inputTokens: 100,
					cacheReadInputTokens: 0,
					cacheWriteInputTokens: 50,
					outputTokens: 200,
					totalTokens: 350,
				},
			};

			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-3-sonnet",
				json,
			);

			expect(result.cachedTokens).toBe(0);
			expect(result.promptTokens).toBe(150); // 100 + 0 + 50
		});

		it("extracts cache creation tokens from cacheDetails by TTL", () => {
			const json = {
				output: {
					message: {
						content: [{ text: "Hello" }],
						role: "assistant",
					},
				},
				stopReason: "end_turn",
				usage: {
					inputTokens: 100,
					cacheReadInputTokens: 0,
					cacheWriteInputTokens: 1000,
					cacheDetails: [
						{ ttl: "1h", inputTokens: 700 },
						{ ttl: "5m", inputTokens: 300 },
					],
					outputTokens: 200,
					totalTokens: 1300,
				},
			};

			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				json,
			);

			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(300);
			expect(result.cacheCreation1hTokens).toBe(700);
		});

		it("returns cachedTokens with correct value when cacheReadInputTokens > 0", () => {
			const json = {
				output: {
					message: {
						content: [{ text: "Hello" }],
						role: "assistant",
					},
				},
				stopReason: "end_turn",
				usage: {
					inputTokens: 100,
					cacheReadInputTokens: 500,
					cacheWriteInputTokens: 0,
					outputTokens: 200,
					totalTokens: 800,
				},
			};

			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-3-sonnet",
				json,
			);

			expect(result.cachedTokens).toBe(500);
			expect(result.promptTokens).toBe(600); // 100 + 500 + 0
		});

		it("returns cachedTokens as 0 when cacheReadInputTokens is missing", () => {
			const json = {
				output: {
					message: {
						content: [{ text: "Hello" }],
						role: "assistant",
					},
				},
				stopReason: "end_turn",
				usage: {
					inputTokens: 100,
					outputTokens: 200,
					totalTokens: 300,
				},
			};

			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-3-sonnet",
				json,
			);

			expect(result.cachedTokens).toBe(0);
		});

		it("extracts reasoning content from Bedrock reasoning blocks", () => {
			const json = {
				output: {
					message: {
						content: [
							{
								reasoningContent: {
									reasoningText: {
										text: "First compare the sets. ",
									},
								},
							},
							{
								reasoningContent: {
									reasoningText: {
										text: "Then derive the conclusion.",
									},
								},
							},
							{ text: "Some roses may be red, but it is not guaranteed." },
						],
						role: "assistant",
					},
				},
				stopReason: "end_turn",
				usage: {
					inputTokens: 100,
					outputTokens: 200,
					totalTokens: 300,
				},
			};

			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-sonnet-4-6",
				json,
			);

			expect(result.content).toBe(
				"Some roses may be red, but it is not guaranteed.",
			);
			expect(result.reasoningContent).toBe(
				"First compare the sets. Then derive the conclusion.",
			);
		});
	});

	describe("mistral finish reason mapping", () => {
		it("maps 'model_length' finish reason to 'length'", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "model_length",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"mistral",
				"mistral-large-latest",
				json,
			);

			expect(result.finishReason).toBe("length");
		});
	});

	describe("novita finish reason mapping", () => {
		it("maps 'abort' finish reason to 'upstream_error'", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "abort",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse("novita", "glm-4", json);

			expect(result.finishReason).toBe("upstream_error");
		});

		it("maps 'end_turn' finish reason to 'stop'", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "end_turn",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse("novita", "glm-4", json);

			expect(result.finishReason).toBe("stop");
		});

		it("normalizes 'stop' when the message has tool calls", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: {
										name: "get_weather",
										arguments: '{"city":"Berlin"}',
									},
								},
							],
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse("novita", "qwen3.8-27b", json);

			expect(result.finishReason).toBe("tool_calls");
		});
	});

	describe("mistral json code fence unwrapping", () => {
		const responseWith = (content: string) => ({
			choices: [
				{
					message: { content, role: "assistant" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		});

		it("unwraps a reply that is a single json code block", () => {
			const result = parseProviderResponse(
				"mistral",
				"mistral-large-latest",
				responseWith('```json\n{"a": 1}\n```'),
			);

			expect(result.content).toBe('{"a":1}');
		});

		it("keeps prose around a json code example", () => {
			const content =
				'Here is an example:\n```json\n{"a": 1}\n```\nThen send it.';
			const result = parseProviderResponse(
				"mistral",
				"mistral-large-latest",
				responseWith(content),
			);

			expect(result.content).toBe(content);
		});

		it("keeps a reply with several json code blocks", () => {
			const content = '```json\n{"a": 1}\n```\nor\n```json\n{"b": 2}\n```';
			const result = parseProviderResponse(
				"novita",
				"glm-4",
				responseWith(content),
			);

			expect(result.content).toBe(content);
		});

		it.each(["mistral", "novita"] as const)(
			"unwraps a %s json block surrounded by prose when JSON output was requested",
			(provider) => {
				const result = parseProviderResponse(
					provider,
					"mistral-large-latest",
					responseWith(
						'Here is the result:\n```json\n{"a": 1}\n```\nLet me know if you need more.',
					),
					[],
					true,
					false,
					false,
					false,
					{ jsonOutputRequested: true },
				);

				expect(result.content).toBe('{"a":1}');
			},
		);

		it("keeps prose around an invalid json block when JSON output was requested", () => {
			const content = 'Result:\n```json\n{"a": \n```';
			const result = parseProviderResponse(
				"mistral",
				"mistral-large-latest",
				responseWith(content),
				[],
				true,
				false,
				false,
				false,
				{ jsonOutputRequested: true },
			);

			expect(result.content).toBe(content);
		});
	});

	describe("alibaba image batches", () => {
		// Answers recorded from DashScope, with the signed image URLs replaced.
		const batches: Record<string, any> = JSON.parse(
			readFileSync(
				new URL(
					"../../test-fixtures/dashscope-batch-images.json",
					import.meta.url,
				),
				"utf8",
			),
		);
		const urls = (json: any) =>
			parseProviderResponse("alibaba", "image-model", json).images.map(
				(image) => image.image_url.url,
			);

		it.each([
			["qwen-image-3.5-n2", 2, 1],
			["qwen-image-3.5-n6", 6, 1],
			["qwen-image-3.0-n2", 2, 1],
			["qwen-image-2.1-turbo-n2", 2, 1],
			["wan2.7-image-n2", 2, 2],
		])("returns every image of %s", (name, count, choices) => {
			const json = batches[name];
			expect(json.output.choices).toHaveLength(choices);
			expect(urls(json)).toEqual(
				Array.from(
					{ length: count },
					(_, index) => `https://dashscope.example/${name}-${index + 1}.png`,
				),
			);
		});

		it.each(["qwen-image-3.5-n6", "wan2.7-image-n2"])(
			"returns the rest of %s when its first image fails",
			(name) => {
				const json = structuredClone(batches[name]);
				const all = urls(json);
				const [first] = json.output.choices;
				first.message.content.shift();
				if (first.message.content.length === 0) {
					first.finish_reason = "failed";
				}
				const result = parseProviderResponse("alibaba", "image-model", json);
				expect(result.images.map((image) => image.image_url.url)).toEqual(
					all.slice(1),
				);
				expect(result.finishReason).toBe("stop");
			},
		);
	});

	describe("alibaba finish reason mapping", () => {
		it("normalizes 'stop' to 'tool_calls' when the message has tool calls", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: {
										name: "get_weather",
										arguments: '{"city":"San Francisco"}',
									},
								},
							],
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse("alibaba", "qwen3.8-flash", json);

			expect(result.finishReason).toBe("tool_calls");
			expect(result.toolResults).toHaveLength(1);
		});

		it("leaves 'stop' unchanged when there are no tool calls", () => {
			const json = {
				choices: [
					{
						message: { role: "assistant", content: "Hello" },
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse("alibaba", "qwen3.8-flash", json);

			expect(result.finishReason).toBe("stop");
		});
	});

	describe("openai-format finish reason mapping", () => {
		it("maps 'sensitive' finish reason to 'content_filter' for zai", () => {
			const json = {
				choices: [
					{
						message: { content: "", role: "assistant" },
						finish_reason: "sensitive",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 0,
					total_tokens: 10,
				},
			};

			const result = parseProviderResponse("zai", "glm-5.2", json);

			expect(result.finishReason).toBe("content_filter");
		});

		it("maps 'abort' finish reason to 'upstream_error' for minimax", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "abort",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse("minimax", "MiniMax-M3", json);

			expect(result.finishReason).toBe("upstream_error");
		});

		it("maps 'end_turn' finish reason to 'stop' for groq", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "end_turn",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"groq",
				"llama-3.3-70b-versatile",
				json,
			);

			expect(result.finishReason).toBe("stop");
		});

		it("maps 'tool_use' finish reason to 'tool_calls' for together-ai", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: {
										name: "get_weather",
										arguments: '{"city":"San Francisco"}',
									},
								},
							],
						},
						finish_reason: "tool_use",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"together-ai",
				"deepseek-ai/DeepSeek-V3",
				json,
			);

			expect(result.finishReason).toBe("tool_calls");
			expect(result.toolResults).toHaveLength(1);
		});
	});

	describe("refusal finish reason", () => {
		it("preserves the raw 'refusal' stop reason for aws-bedrock", () => {
			const json = {
				output: {
					message: { content: [], role: "assistant" },
				},
				stopReason: "refusal",
				usage: {
					inputTokens: 100,
					outputTokens: 0,
					totalTokens: 100,
				},
			};

			const result = parseProviderResponse(
				"aws-bedrock",
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				json,
			);

			expect(result.finishReason).toBe("refusal");
		});

		it("surfaces the raw 'refusal' stop_reason for anthropic", () => {
			const json = {
				content: [],
				stop_reason: "refusal",
				usage: {
					input_tokens: 100,
					output_tokens: 0,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-opus-4-8",
				json,
			);

			expect(result.finishReason).toBe("refusal");
		});

		it("does not count errored anthropic web searches", () => {
			const json = {
				content: [
					{
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: [
							{
								type: "web_search_result",
								url: "https://example.com",
								title: "Example",
							},
						],
					},
					{
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_2",
						content: {
							type: "web_search_tool_result_error",
							error_code: "max_uses_exceeded",
						},
					},
					{ type: "text", text: "ok" },
				],
				stop_reason: "end_turn",
				usage: { input_tokens: 100, output_tokens: 5 },
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-sonnet-5",
				json,
			);

			expect(result.webSearchCount).toBe(1);
			expect(result.annotations).toHaveLength(1);
		});

		it("bills DeepSeek's reported tool_search count over its result blocks", () => {
			const result = (n: number) => ({
				type: "web_search_tool_result",
				tool_use_id: `srvtoolu_${n}`,
				content: [{ type: "web_search_result", url: "https://example.com" }],
			});
			const json = {
				content: [result(1), result(2), { type: "text", text: "ok" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 100,
					output_tokens: 5,
					// The second search returned nothing billable upstream.
					server_tool_use: { web_search_requests: 2, tool_search: 1 },
				},
			};

			const parsed = parseProviderResponse(
				"anthropic",
				"deepseek-v4.1-flash-1017",
				json,
			);

			expect(parsed.webSearchCount).toBe(1);
			expect(parsed.annotations).toHaveLength(2);

			// Without the counters, DeepSeek billed nothing.
			const unbilled = parseProviderResponse(
				"anthropic",
				"deepseek-v4.1-flash-1017",
				{ ...json, usage: { input_tokens: 100, output_tokens: 5 } },
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ serverToolUseAlwaysReported: true },
			);
			expect(unbilled.webSearchCount).toBeNull();
		});
	});

	describe("azure-anthropic", () => {
		it("parses a Microsoft Foundry Anthropic Messages response like anthropic", () => {
			const json = {
				content: [
					{ type: "thinking", thinking: "considering" },
					{ type: "text", text: "Hello from Foundry" },
				],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 12,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 4,
					output_tokens: 7,
				},
			};

			const result = parseProviderResponse(
				"azure-anthropic",
				"claude-opus-4-8",
				json,
			);

			expect(result.content).toBe("Hello from Foundry");
			expect(result.reasoningContent).toBe("considering");
			expect(result.finishReason).toBe("end_turn");
			expect(result.promptTokens).toBe(16); // 12 + 0 + 4
			expect(result.completionTokens).toBe(7);
			expect(result.cachedTokens).toBe(4);
		});
	});

	describe("anthropic cachedTokens", () => {
		it("returns cachedTokens as 0 when cache_read_input_tokens is 0", () => {
			const json = {
				content: [{ type: "text", text: "Hello" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 50,
					cache_read_input_tokens: 0,
					output_tokens: 200,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-3-sonnet",
				json,
			);

			expect(result.cachedTokens).toBe(0);
			expect(result.cacheCreationTokens).toBe(50);
			expect(result.promptTokens).toBe(150); // 100 + 50 + 0
		});

		it("returns cachedTokens with correct value when cache_read_input_tokens > 0", () => {
			const json = {
				content: [{ type: "text", text: "Hello" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 800,
					output_tokens: 200,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-3-sonnet",
				json,
			);

			expect(result.cachedTokens).toBe(800);
			expect(result.cacheCreationTokens).toBe(0);
			expect(result.promptTokens).toBe(900); // 100 + 0 + 800
		});

		it("returns cachedTokens as 0 when cache_read_input_tokens is missing", () => {
			const json = {
				content: [{ type: "text", text: "Hello" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 100,
					output_tokens: 200,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-3-sonnet",
				json,
			);

			expect(result.cachedTokens).toBe(0);
		});

		it("extracts 1h cache creation tokens from cache_creation breakdown", () => {
			const json = {
				content: [{ type: "text", text: "Hello" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					cache_creation_input_tokens: 1000,
					cache_creation: {
						ephemeral_5m_input_tokens: 400,
						ephemeral_1h_input_tokens: 600,
					},
					cache_read_input_tokens: 0,
					output_tokens: 50,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-3-sonnet",
				json,
			);

			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(400);
			expect(result.cacheCreation1hTokens).toBe(600);
		});

		it("returns null cacheCreation1hTokens when cache_creation breakdown is absent", () => {
			const json = {
				content: [{ type: "text", text: "Hello" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					cache_creation_input_tokens: 400,
					cache_read_input_tokens: 0,
					output_tokens: 50,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-3-sonnet",
				json,
			);

			expect(result.cacheCreationTokens).toBe(400);
			expect(result.cacheCreation5mTokens).toBeNull();
			expect(result.cacheCreation1hTokens).toBeNull();
		});
	});

	describe("anthropic reasoning tokens", () => {
		it("extracts thinking tokens from output_tokens_details.thinking_tokens", () => {
			// Adaptive thinking (Opus 4.7+) returns an encrypted thinking block with
			// empty text but reports the thinking token count under
			// output_tokens_details.thinking_tokens.
			const json = {
				content: [
					{ type: "thinking", thinking: "", signature: "abc" },
					{ type: "text", text: "answer" },
				],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 60,
					output_tokens: 2928,
					output_tokens_details: { thinking_tokens: 1502 },
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-opus-4-7",
				json,
			);

			expect(result.content).toBe("answer");
			expect(result.reasoningContent).toBe("");
			expect(result.completionTokens).toBe(2928);
			expect(result.reasoningTokens).toBe(1502);
		});

		it("falls back to legacy reasoning_output_tokens field", () => {
			const json = {
				content: [{ type: "text", text: "answer" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					output_tokens: 100,
					reasoning_output_tokens: 31,
				},
			};

			const result = parseProviderResponse(
				"anthropic",
				"claude-opus-4-6",
				json,
			);

			expect(result.reasoningTokens).toBe(31);
		});
	});

	describe("alibaba cache creation tokens", () => {
		it("extracts prompt_tokens_details.cache_creation_input_tokens into 5m cache write fields", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 1500,
					completion_tokens: 200,
					total_tokens: 1700,
					prompt_tokens_details: {
						cache_creation_input_tokens: 1000,
						cached_tokens: 0,
					},
				},
			};

			const result = parseProviderResponse("alibaba", "qwen-plus", json);

			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(1000);
			expect(result.cacheCreation1hTokens).toBeNull();
		});

		it("leaves cache creation fields null when prompt_tokens_details is absent", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
				},
			};

			const result = parseProviderResponse("alibaba", "qwen-plus", json);

			expect(result.cacheCreationTokens).toBeNull();
			expect(result.cacheCreation5mTokens).toBeNull();
		});

		it("ignores a stray top-level cache_creation_input_tokens (wrong shape)", () => {
			const json = {
				choices: [
					{
						message: { content: "Hello", role: "assistant" },
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
					cache_creation_input_tokens: 999,
				},
			};

			const result = parseProviderResponse("alibaba", "qwen-plus", json);

			expect(result.cacheCreationTokens).toBeNull();
			expect(result.cacheCreation5mTokens).toBeNull();
		});
	});

	describe("DashScope web search billing", () => {
		// DashScope returns no search metadata whatsoever, so the count is
		// inferred from the request. Only a forced request actually searches.
		const json = {
			choices: [
				{
					message: { content: "Hello", role: "assistant" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		};

		it.each(["alibaba"] as const)(
			"%s counts one search when forced",
			(provider) => {
				const result = parseProviderResponse(
					provider,
					"qwen3.8-max",
					json,
					[],
					true,
					false,
					true,
					true,
				);

				expect(result.webSearchCount).toBe(1);
			},
		);

		it.each(["alibaba"] as const)(
			"%s bills nothing for an unforced request",
			(provider) => {
				const result = parseProviderResponse(
					provider,
					"qwen3.8-max",
					json,
					[],
					true,
					false,
					true,
					false,
				);

				expect(result.webSearchCount).toBeNull();
			},
		);
	});

	describe("minimax reasoning extraction", () => {
		it("extracts reasoning from reasoning_details", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: "Final answer",
							reasoning_details: [{ text: "step 1" }, { text: " step 2" }],
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"minimax",
				"MiniMax-M2",
				json,
				[],
				true,
				true,
			);

			expect(result.content).toBe("Final answer");
			expect(result.reasoningContent).toBe("step 1 step 2");
		});

		it("falls back to splitting reasoning tags from content", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: "<think>step 1\nstep 2</think>\nFinal answer",
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"minimax",
				"MiniMax-M2",
				json,
				[],
				true,
				true,
			);

			expect(result.content).toBe("Final answer");
			expect(result.reasoningContent).toBe("step 1\nstep 2");
		});

		it("strips reasoning tags from content even when reasoning_details are present", () => {
			const json = {
				choices: [
					{
						message: {
							role: "assistant",
							content: "<think>tagged reasoning</think>\nFinal answer",
							reasoning_details: [{ text: "structured reasoning" }],
						},
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = parseProviderResponse(
				"minimax",
				"MiniMax-M2",
				json,
				[],
				true,
				true,
			);

			expect(result.content).toBe("Final answer");
			expect(result.reasoningContent).toBe("structured reasoning");
		});
	});

	describe("xai reasoning tokens", () => {
		// Real grok-4.6 usage payload: reasoning is reported only in the nested
		// details object and is NOT part of completion_tokens (note total_tokens =
		// 213 + 4 + 310). Parsing normalizes completion to the inclusive count.
		const xaiJson = {
			choices: [
				{
					message: { role: "assistant", content: "Hello there friend." },
					finish_reason: "stop",
				},
			],
			usage: {
				prompt_tokens: 213,
				completion_tokens: 4,
				total_tokens: 527,
				prompt_tokens_details: { cached_tokens: 128 },
				completion_tokens_details: { reasoning_tokens: 310 },
			},
		};

		it.each(["xai", "vertex-openai"] as const)(
			"reads reasoning tokens from completion_tokens_details for %s",
			(provider) => {
				const result = parseProviderResponse(
					provider,
					"grok-4-6",
					xaiJson,
					[],
					true,
				);

				expect(result.promptTokens).toBe(213);
				expect(result.completionTokens).toBe(314);
				expect(result.reasoningTokens).toBe(310);
				expect(result.cachedTokens).toBe(128);
			},
		);

		it("keeps inclusive OpenAI-compatible completion tokens unchanged", () => {
			const inclusiveJson = {
				...xaiJson,
				usage: {
					...xaiJson.usage,
					completion_tokens: 314,
				},
			};
			const result = parseProviderResponse(
				"openai",
				"gpt-5.5",
				inclusiveJson,
				[],
				true,
			);

			expect(result.completionTokens).toBe(314);
			expect(result.reasoningTokens).toBe(310);
		});
	});
	describe("perplexity agent api", () => {
		const agentJson = {
			id: "resp_1",
			object: "response",
			status: "completed",
			model: "perplexity/sonar",
			output: [
				{
					type: "search_results",
					queries: ["artemis news"],
					results: [
						{
							id: 1,
							url: "https://www.nasa.gov/artemis",
							title: "Artemis News",
							snippet: "Artemis II flew around the Moon.",
							date: "2026-09-16",
							last_updated: "2026-09-17",
							source: "web",
						},
						{
							id: 2,
							url: "https://example.org/undated",
							title: "Undated",
						},
					],
				},
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Artemis II flew." }],
				},
			],
			usage: {
				input_tokens: 2428,
				output_tokens: 130,
				total_tokens: 2558,
				input_tokens_details: {
					cached_tokens: 12,
					cache_creation_input_tokens: 1880,
				},
				output_tokens_details: { reasoning_tokens: 0 },
				tool_calls_details: { search_web: { invocation: 2, cost_usd: 0.005 } },
			},
		};

		it("extracts the answer, sources and usage", () => {
			const result = parseProviderResponse(
				"perplexity",
				"sonar",
				agentJson,
				[],
				false,
			);

			expect(result.content).toBe("Artemis II flew.");
			expect(result.finishReason).toBe("stop");
			expect(result.promptTokens).toBe(2428);
			expect(result.completionTokens).toBe(130);
			expect(result.cachedTokens).toBe(12);
			expect(result.cacheCreationTokens).toBe(1880);
			// Billed per invocation, so the provider's own count is authoritative.
			expect(result.webSearchCount).toBe(2);
		});

		it("keeps per-source dates and leaves missing ones out", () => {
			const result = parseProviderResponse(
				"perplexity",
				"sonar",
				agentJson,
				[],
				false,
			);

			expect(result.searchResults).toEqual([
				{
					url: "https://www.nasa.gov/artemis",
					title: "Artemis News",
					snippet: "Artemis II flew around the Moon.",
					date: "2026-09-16",
					last_updated: "2026-09-17",
					source: "web",
				},
				{ url: "https://example.org/undated", title: "Undated" },
			]);
			expect(result.annotations).toEqual([
				{
					type: "url_citation",
					url_citation: {
						url: "https://www.nasa.gov/artemis",
						title: "Artemis News",
						date: "2026-09-16",
						last_updated: "2026-09-17",
					},
				},
				{
					type: "url_citation",
					url_citation: {
						url: "https://example.org/undated",
						title: "Undated",
						date: undefined,
						last_updated: undefined,
					},
				},
			]);
		});

		it("still parses Sonar chat/completions until it retires", () => {
			const result = parseProviderResponse(
				"perplexity",
				"sonar-pro",
				{
					id: "chatcmpl-1",
					object: "chat.completion",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "Artemis II flew." },
							finish_reason: "stop",
						},
					],
					search_results: [
						{ url: "https://www.nasa.gov/artemis", date: "2026-09-16" },
					],
					usage: { prompt_tokens: 15, completion_tokens: 59, total_tokens: 74 },
				},
				[],
				false,
			);

			expect(result.content).toBe("Artemis II flew.");
			expect(result.promptTokens).toBe(15);
			expect(result.completionTokens).toBe(59);
			// Sources ride along as a top-level passthrough field on this path.
			expect(result.searchResults).toBeNull();
		});

		it("maps a truncated response to finish_reason length", () => {
			const result = parseProviderResponse(
				"perplexity",
				"sonar",
				{
					...agentJson,
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
				},
				[],
				false,
			);

			expect(result.finishReason).toBe("length");
		});
	});
});

it("joins all text parts of a single Responses message", () => {
	const result = parseProviderResponse("openai", "gpt-5", {
		status: "completed",
		output: [
			{
				type: "message",
				role: "assistant",
				phase: "final_answer",
				content: [
					{ type: "output_text", text: "Hello" },
					{ type: "output_text", text: " world" },
				],
			},
		],
	});
	expect(result.content).toBe("Hello world");
	expect(result.messagePhase).toBe("final_answer");
});
