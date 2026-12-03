import { describe, it, expect } from "vitest";

import {
	adjustGoogleCandidateTokens,
	extractTokenUsage,
} from "./extract-token-usage.js";

describe("extractTokenUsage", () => {
	describe("google image output tokens", () => {
		it("reads IMAGE tokens from candidatesTokensDetails", () => {
			const usage = extractTokenUsage(
				{
					usageMetadata: {
						promptTokenCount: 13,
						candidatesTokenCount: 1130,
						thoughtsTokenCount: 218,
						totalTokenCount: 1361,
						candidatesTokensDetails: [
							{ modality: "TEXT", tokenCount: 10 },
							{ modality: "IMAGE", tokenCount: 1120 },
						],
					},
				},
				"google-vertex",
			);
			expect(usage.imageOutputTokens).toBe(1120);
		});

		it("returns null without an IMAGE entry", () => {
			const usage = extractTokenUsage(
				{
					usageMetadata: {
						promptTokenCount: 5,
						candidatesTokenCount: 10,
						candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 10 }],
					},
				},
				"google-ai-studio",
			);
			expect(usage.imageOutputTokens).toBeNull();
		});
	});

	describe("aws-bedrock", () => {
		it("returns cachedTokens as 0 when cacheReadInputTokens is 0", () => {
			const data = {
				usage: {
					inputTokens: 100,
					cacheReadInputTokens: 0,
					cacheWriteInputTokens: 50,
					outputTokens: 200,
					totalTokens: 350,
				},
			};

			const result = extractTokenUsage(data, "aws-bedrock");

			expect(result.cachedTokens).toBe(0);
			expect(result.promptTokens).toBe(150); // 100 + 0 + 50
			expect(result.completionTokens).toBe(200);
			expect(result.totalTokens).toBe(350);
		});

		it("extracts cache creation tokens from cacheDetails by TTL", () => {
			const data = {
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

			const result = extractTokenUsage(data, "aws-bedrock");

			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(300);
			expect(result.cacheCreation1hTokens).toBe(700);
		});

		it("returns cachedTokens with correct value when cacheReadInputTokens > 0", () => {
			const data = {
				usage: {
					inputTokens: 100,
					cacheReadInputTokens: 500,
					cacheWriteInputTokens: 0,
					outputTokens: 200,
					totalTokens: 800,
				},
			};

			const result = extractTokenUsage(data, "aws-bedrock");

			expect(result.cachedTokens).toBe(500);
			expect(result.promptTokens).toBe(600); // 100 + 500 + 0
		});

		it("returns cachedTokens as 0 when cacheReadInputTokens is missing", () => {
			const data = {
				usage: {
					inputTokens: 100,
					outputTokens: 200,
					totalTokens: 300,
				},
			};

			const result = extractTokenUsage(data, "aws-bedrock");

			// cacheReadInputTokens is undefined, ?? 0 gives 0
			expect(result.cachedTokens).toBe(0);
			expect(result.promptTokens).toBe(100);
		});

		it("returns null for all fields when usage is missing", () => {
			const data = {};

			const result = extractTokenUsage(data, "aws-bedrock");

			expect(result.cachedTokens).toBeNull();
			expect(result.promptTokens).toBeNull();
			expect(result.completionTokens).toBeNull();
		});
	});

	describe("anthropic", () => {
		it("returns cachedTokens as 0 when cache_read_input_tokens is 0", () => {
			const data = {
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 50,
					cache_read_input_tokens: 0,
					output_tokens: 200,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.cachedTokens).toBe(0);
			expect(result.cacheCreationTokens).toBe(50);
			expect(result.promptTokens).toBe(150); // 100 + 50 + 0
			expect(result.completionTokens).toBe(200);
		});

		it("returns cachedTokens with correct value when cache_read_input_tokens > 0", () => {
			const data = {
				usage: {
					input_tokens: 100,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 800,
					output_tokens: 200,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.cachedTokens).toBe(800);
			expect(result.cacheCreationTokens).toBe(0);
			expect(result.promptTokens).toBe(900); // 100 + 0 + 800
		});

		it("returns cachedTokens as 0 when cache_read_input_tokens is missing", () => {
			const data = {
				usage: {
					input_tokens: 100,
					output_tokens: 200,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			// cache_read_input_tokens is undefined, ?? 0 gives 0
			expect(result.cachedTokens).toBe(0);
			expect(result.promptTokens).toBe(100);
		});

		it("returns null for all fields when usage is missing", () => {
			const data = {};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.cachedTokens).toBeNull();
			expect(result.promptTokens).toBeNull();
			expect(result.completionTokens).toBeNull();
		});

		it("does not double-count reasoning tokens in totalTokens (output_tokens already includes reasoning)", () => {
			// Anthropic's output_tokens already includes reasoning_output_tokens,
			// so totalTokens should NOT add reasoning again.
			// Real example: 51 input, 136 output (which includes 31 reasoning) = 187 total
			const data = {
				usage: {
					input_tokens: 51,
					output_tokens: 136,
					reasoning_output_tokens: 31,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.promptTokens).toBe(51);
			expect(result.completionTokens).toBe(136);
			expect(result.reasoningTokens).toBe(31);
			expect(result.totalTokens).toBe(187); // 51 + 136, NOT 51 + 136 + 31
		});

		it("calculates totalTokens correctly when reasoning_output_tokens is absent", () => {
			const data = {
				usage: {
					input_tokens: 100,
					output_tokens: 50,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.reasoningTokens).toBeNull();
			expect(result.totalTokens).toBe(150);
		});

		it("handles cache tokens with reasoning tokens", () => {
			const data = {
				usage: {
					input_tokens: 50,
					cache_creation_input_tokens: 30,
					cache_read_input_tokens: 20,
					output_tokens: 140,
					reasoning_output_tokens: 100,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.promptTokens).toBe(100); // 50 + 30 + 20
			expect(result.completionTokens).toBe(140);
			expect(result.reasoningTokens).toBe(100);
			expect(result.cachedTokens).toBe(20);
			expect(result.totalTokens).toBe(240); // 100 + 140
		});

		it("handles zero reasoning tokens", () => {
			const data = {
				usage: {
					input_tokens: 100,
					output_tokens: 50,
					reasoning_output_tokens: 0,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.reasoningTokens).toBe(0);
			expect(result.totalTokens).toBe(150);
		});

		it("extracts thinking tokens from output_tokens_details.thinking_tokens", () => {
			// Current Anthropic API shape: thinking tokens live under
			// output_tokens_details.thinking_tokens (adaptive thinking returns an
			// encrypted thinking block with no text, so this count is the only
			// signal reasoning happened).
			const data = {
				usage: {
					input_tokens: 60,
					output_tokens: 2928,
					output_tokens_details: { thinking_tokens: 1502 },
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.completionTokens).toBe(2928);
			expect(result.reasoningTokens).toBe(1502);
			expect(result.totalTokens).toBe(2988); // 60 + 2928, not double-counted
		});

		it("prefers output_tokens_details.thinking_tokens over legacy field", () => {
			const data = {
				usage: {
					input_tokens: 10,
					output_tokens: 100,
					output_tokens_details: { thinking_tokens: 40 },
					reasoning_output_tokens: 31,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.reasoningTokens).toBe(40);
		});

		it("extracts 1h cache creation tokens from cache_creation breakdown", () => {
			const data = {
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

			const result = extractTokenUsage(data, "anthropic");

			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(400);
			expect(result.cacheCreation1hTokens).toBe(600);
		});

		it("extracts cache creation tokens from Anthropic streaming message_start", () => {
			const data = {
				type: "message_start",
				message: {
					usage: {
						input_tokens: 10,
						cache_creation_input_tokens: 1000,
						cache_creation: {
							ephemeral_5m_input_tokens: 400,
							ephemeral_1h_input_tokens: 600,
						},
						cache_read_input_tokens: 0,
						output_tokens: 1,
					},
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.promptTokens).toBe(1010);
			expect(result.completionTokens).toBe(1);
			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(400);
			expect(result.cacheCreation1hTokens).toBe(600);
		});

		it("does not clear prompt cache usage from output-only Anthropic deltas", () => {
			const data = {
				type: "message_delta",
				usage: {
					output_tokens: 50,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.promptTokens).toBeNull();
			expect(result.cachedTokens).toBeNull();
			expect(result.cacheCreationTokens).toBeNull();
			expect(result.cacheCreation5mTokens).toBeNull();
			expect(result.cacheCreation1hTokens).toBeNull();
			expect(result.completionTokens).toBe(50);
			expect(result.totalTokens).toBeNull();
		});

		it("returns null cacheCreation1hTokens when only 5m writes are present", () => {
			const data = {
				usage: {
					input_tokens: 10,
					cache_creation_input_tokens: 400,
					cache_creation: {
						ephemeral_5m_input_tokens: 400,
						ephemeral_1h_input_tokens: 0,
					},
					cache_read_input_tokens: 0,
					output_tokens: 50,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.cacheCreationTokens).toBe(400);
			expect(result.cacheCreation5mTokens).toBe(400);
			expect(result.cacheCreation1hTokens).toBeNull();
		});

		it("returns null cacheCreation1hTokens when cache_creation breakdown is missing", () => {
			const data = {
				usage: {
					input_tokens: 10,
					cache_creation_input_tokens: 400,
					cache_read_input_tokens: 0,
					output_tokens: 50,
				},
			};

			const result = extractTokenUsage(data, "anthropic");

			expect(result.cacheCreationTokens).toBe(400);
			expect(result.cacheCreation1hTokens).toBeNull();
		});
	});

	describe("vertex-anthropic", () => {
		// Vertex Anthropic streams the same Anthropic Messages wire format, so it
		// must extract usage identically to the direct anthropic provider rather
		// than falling through to the OpenAI-shaped default branch.
		it("extracts cache and reasoning tokens from a streaming message_start", () => {
			const data = {
				type: "message_start",
				message: {
					usage: {
						input_tokens: 100,
						cache_creation_input_tokens: 50,
						cache_read_input_tokens: 800,
						output_tokens: 2928,
						output_tokens_details: { thinking_tokens: 1502 },
					},
				},
			};

			const result = extractTokenUsage(data, "vertex-anthropic");

			expect(result.promptTokens).toBe(950); // 100 + 50 + 800
			expect(result.cachedTokens).toBe(800);
			expect(result.cacheCreationTokens).toBe(50);
			expect(result.completionTokens).toBe(2928);
			expect(result.reasoningTokens).toBe(1502);
			expect(result.totalTokens).toBe(3878); // 950 + 2928, reasoning not double-counted
		});

		it("matches the direct anthropic provider for the same chunk", () => {
			const data = {
				usage: {
					input_tokens: 51,
					cache_read_input_tokens: 20,
					output_tokens: 136,
					reasoning_output_tokens: 31,
				},
			};

			expect(extractTokenUsage(data, "vertex-anthropic")).toEqual(
				extractTokenUsage(data, "anthropic"),
			);
		});
	});

	describe("azure-anthropic", () => {
		// Claude on Microsoft Foundry streams the Anthropic Messages wire format
		// too, so it must extract usage identically to the direct provider.
		it("matches the direct anthropic provider for the same chunk", () => {
			const data = {
				type: "message_start",
				message: {
					usage: {
						input_tokens: 100,
						cache_creation_input_tokens: 50,
						cache_read_input_tokens: 800,
						output_tokens: 2928,
						output_tokens_details: { thinking_tokens: 1502 },
					},
				},
			};

			expect(extractTokenUsage(data, "azure-anthropic")).toEqual(
				extractTokenUsage(data, "anthropic"),
			);
		});
	});

	describe("alibaba", () => {
		it("extracts prompt_tokens_details.cache_creation_input_tokens into 5m cache write fields", () => {
			const data = {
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

			const result = extractTokenUsage(data, "alibaba");

			expect(result.promptTokens).toBe(1500);
			expect(result.completionTokens).toBe(200);
			expect(result.totalTokens).toBe(1700);
			expect(result.cacheCreationTokens).toBe(1000);
			expect(result.cacheCreation5mTokens).toBe(1000);
			// Alibaba's explicit cache is fixed at 5 minutes — no 1h variant exists.
			expect(result.cacheCreation1hTokens).toBeNull();
		});

		it("extracts cached_tokens from prompt_tokens_details alongside cache creation", () => {
			const data = {
				usage: {
					prompt_tokens: 2000,
					completion_tokens: 100,
					total_tokens: 2100,
					prompt_tokens_details: {
						cache_creation_input_tokens: 500,
						cached_tokens: 800,
					},
				},
			};

			const result = extractTokenUsage(data, "alibaba");

			expect(result.cachedTokens).toBe(800);
			expect(result.cacheCreationTokens).toBe(500);
			expect(result.cacheCreation5mTokens).toBe(500);
		});

		it("leaves cache creation fields null when cache_creation_input_tokens is 0", () => {
			const data = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
					prompt_tokens_details: {
						cache_creation_input_tokens: 0,
					},
				},
			};

			const result = extractTokenUsage(data, "alibaba");

			expect(result.cacheCreationTokens).toBeNull();
			expect(result.cacheCreation5mTokens).toBeNull();
			expect(result.cacheCreation1hTokens).toBeNull();
		});

		it("leaves cache creation fields null when prompt_tokens_details is absent", () => {
			const data = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
				},
			};

			const result = extractTokenUsage(data, "alibaba");

			expect(result.cacheCreationTokens).toBeNull();
			expect(result.cacheCreation5mTokens).toBeNull();
		});

		it("ignores a stray top-level cache_creation_input_tokens (wrong shape)", () => {
			const data = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 50,
					total_tokens: 150,
					cache_creation_input_tokens: 999,
				},
			};

			const result = extractTokenUsage(data, "alibaba");

			expect(result.cacheCreationTokens).toBeNull();
			expect(result.cacheCreation5mTokens).toBeNull();
		});

		it("returns null for all fields when usage is missing", () => {
			const data = {};

			const result = extractTokenUsage(data, "alibaba");

			expect(result.promptTokens).toBeNull();
			expect(result.completionTokens).toBeNull();
			expect(result.cacheCreationTokens).toBeNull();
		});
	});

	describe("openai (default)", () => {
		it("returns cachedTokens from prompt_tokens_details.cached_tokens", () => {
			const data = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 200,
					total_tokens: 300,
					prompt_tokens_details: {
						cached_tokens: 50,
					},
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.cachedTokens).toBe(50);
		});

		it("returns null cachedTokens when prompt_tokens_details is missing", () => {
			const data = {
				usage: {
					prompt_tokens: 100,
					completion_tokens: 200,
					total_tokens: 300,
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.cachedTokens).toBeNull();
		});

		it("extracts GPT-5.6 cache_write_tokens from prompt_tokens_details", () => {
			const data = {
				usage: {
					prompt_tokens: 2006,
					completion_tokens: 300,
					total_tokens: 2306,
					prompt_tokens_details: {
						cached_tokens: 1920,
						cache_write_tokens: 40,
					},
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.promptTokens).toBe(2006);
			expect(result.cachedTokens).toBe(1920);
			expect(result.cacheCreationTokens).toBe(40);
			// OpenAI has a single 30m TTL — no 5m/1h breakdown exists.
			expect(result.cacheCreation5mTokens).toBeNull();
			expect(result.cacheCreation1hTokens).toBeNull();
		});

		it("leaves cache creation null when cache_write_tokens is 0", () => {
			const data = {
				usage: {
					prompt_tokens: 2006,
					completion_tokens: 300,
					total_tokens: 2306,
					prompt_tokens_details: {
						cached_tokens: 1920,
						cache_write_tokens: 0,
					},
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.cacheCreationTokens).toBeNull();
		});
	});

	describe("openai responses api format", () => {
		it("extracts usage from response.completed event", () => {
			const data = {
				type: "response.completed",
				response: {
					usage: {
						input_tokens: 150,
						output_tokens: 80,
						total_tokens: 230,
						input_tokens_details: {
							cached_tokens: 120,
						},
						output_tokens_details: {
							reasoning_tokens: 30,
						},
					},
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.promptTokens).toBe(150);
			expect(result.completionTokens).toBe(80);
			expect(result.totalTokens).toBe(230);
			expect(result.cachedTokens).toBe(120);
			expect(result.reasoningTokens).toBe(30);
		});

		it("extracts usage without cached tokens", () => {
			const data = {
				type: "response.completed",
				response: {
					usage: {
						input_tokens: 100,
						output_tokens: 50,
						total_tokens: 150,
					},
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.promptTokens).toBe(100);
			expect(result.completionTokens).toBe(50);
			expect(result.totalTokens).toBe(150);
			expect(result.cachedTokens).toBeNull();
			expect(result.reasoningTokens).toBeNull();
		});

		it("extracts GPT-5.6 cache_write_tokens from input_tokens_details", () => {
			const data = {
				type: "response.completed",
				response: {
					usage: {
						input_tokens: 2006,
						output_tokens: 300,
						total_tokens: 2306,
						input_tokens_details: {
							cached_tokens: 1920,
							cache_write_tokens: 40,
						},
					},
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.promptTokens).toBe(2006);
			expect(result.cachedTokens).toBe(1920);
			expect(result.cacheCreationTokens).toBe(40);
		});

		it("prefers response.usage over data.usage when both present", () => {
			const data = {
				response: {
					usage: {
						input_tokens: 200,
						output_tokens: 100,
						total_tokens: 300,
						input_tokens_details: {
							cached_tokens: 150,
						},
					},
				},
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				},
			};

			const result = extractTokenUsage(data, "openai");

			expect(result.promptTokens).toBe(200);
			expect(result.completionTokens).toBe(100);
			expect(result.cachedTokens).toBe(150);
		});
	});

	describe("xai-style reasoning usage", () => {
		it.each(["xai", "vertex-openai"] as const)(
			"normalizes separately reported reasoning for %s",
			(provider) => {
				// Real grok-4.6 usage payload. xAI reports reasoning only in the nested
				// details object and leaves it OUT of completion_tokens — note
				// total_tokens = 213 + 4 + 310. Extraction makes the output count
				// inclusive before it reaches billing.
				const data = {
					usage: {
						prompt_tokens: 213,
						completion_tokens: 4,
						total_tokens: 527,
						prompt_tokens_details: { cached_tokens: 128 },
						completion_tokens_details: { reasoning_tokens: 310 },
					},
				};

				const result = extractTokenUsage(data, provider);

				expect(result.promptTokens).toBe(213);
				expect(result.completionTokens).toBe(314);
				expect(result.reasoningTokens).toBe(310);
				expect(result.totalTokens).toBe(527);
				expect(result.cachedTokens).toBe(128);
			},
		);

		it("keeps an inclusive completion count unchanged", () => {
			const result = extractTokenUsage(
				{
					usage: {
						prompt_tokens: 213,
						completion_tokens: 314,
						total_tokens: 527,
						completion_tokens_details: { reasoning_tokens: 310 },
					},
				},
				"openai",
			);

			expect(result.completionTokens).toBe(314);
			expect(result.reasoningTokens).toBe(310);
		});

		it("returns null reasoning tokens for a non-reasoning response", () => {
			const data = {
				usage: {
					prompt_tokens: 20,
					completion_tokens: 8,
					total_tokens: 28,
				},
			};

			const result = extractTokenUsage(data, "xai");

			expect(result.reasoningTokens).toBeNull();
			expect(result.cachedTokens).toBeNull();
		});
	});

	describe("google", () => {
		it("extracts IMAGE modality prompt tokens", () => {
			const result = extractTokenUsage(
				{
					usageMetadata: {
						promptTokenCount: 526,
						candidatesTokenCount: 1,
						totalTokenCount: 527,
						promptTokensDetails: [
							{ modality: "TEXT", tokenCount: 10 },
							{ modality: "IMAGE", tokenCount: 516 },
						],
					},
				},
				"google-ai-studio",
			);

			expect(result.promptTokens).toBe(526);
			expect(result.imageInputTokens).toBe(516);
		});

		it("adds toolUsePromptTokenCount to the total", () => {
			const result = extractTokenUsage(
				{
					usageMetadata: {
						promptTokenCount: 100,
						candidatesTokenCount: 40,
						toolUsePromptTokenCount: 25,
						totalTokenCount: 165,
					},
				},
				"google-ai-studio",
			);

			expect(result.promptTokens).toBe(100);
			expect(result.completionTokens).toBe(40);
			expect(result.totalTokens).toBe(165);
		});

		it("does not double-count reasoning when toolUse equals thoughts", () => {
			const result = extractTokenUsage(
				{
					usageMetadata: {
						promptTokenCount: 100,
						candidatesTokenCount: 40,
						thoughtsTokenCount: 25,
						toolUsePromptTokenCount: 25,
						totalTokenCount: 190,
					},
				},
				"google-ai-studio",
			);

			expect(result.promptTokens).toBe(100);
			expect(result.completionTokens).toBe(65);
			expect(result.reasoningTokens).toBe(25);
			expect(result.totalTokens).toBe(190);
		});

		it("does not double-count thoughts already included in candidates when tool use is present", () => {
			// candidatesTokenCount already includes thoughtsTokenCount, and
			// totalTokenCount also includes toolUsePromptTokenCount:
			// 100 + 150 + 25 = 275. Thinking must not be added a second time.
			const result = extractTokenUsage(
				{
					usageMetadata: {
						promptTokenCount: 100,
						candidatesTokenCount: 150,
						thoughtsTokenCount: 50,
						toolUsePromptTokenCount: 25,
						totalTokenCount: 275,
					},
				},
				"google-ai-studio",
			);

			expect(result.promptTokens).toBe(100);
			expect(result.reasoningTokens).toBe(50);
			expect(result.completionTokens).toBe(150);
			expect(result.totalTokens).toBe(275);
		});
	});
});

describe("adjustGoogleCandidateTokens", () => {
	it("subtracts thoughts when candidates include them", () => {
		// promptTokenCount + candidatesTokenCount == totalTokenCount
		// means thoughts are already included in candidatesTokenCount
		const result = adjustGoogleCandidateTokens(150, 50, 100, 250);
		expect(result).toBe(100); // 150 - 50
	});

	it("returns candidates unchanged when thoughts are separate", () => {
		// promptTokenCount + candidatesTokenCount != totalTokenCount
		const result = adjustGoogleCandidateTokens(100, 50, 100, 250);
		expect(result).toBe(100);
	});

	it("returns candidates unchanged when thoughtsTokenCount is null", () => {
		const result = adjustGoogleCandidateTokens(100, null, 100, 200);
		expect(result).toBe(100);
	});

	it("subtracts thoughts when candidates include them and the total has tool-use tokens", () => {
		// 100 + 150 + 25 == 275: thoughts are inside candidatesTokenCount
		const result = adjustGoogleCandidateTokens(150, 50, 100, 275, 25);
		expect(result).toBe(100);
	});

	it("leaves candidates unchanged when thoughts are separate and the total has tool-use tokens", () => {
		// 100 + 100 + 50 + 25 == 275: thoughts are not inside candidatesTokenCount
		const result = adjustGoogleCandidateTokens(100, 50, 100, 275, 25);
		expect(result).toBe(100);
	});
});
