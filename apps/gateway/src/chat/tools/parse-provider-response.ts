import { failedChoiceReason } from "@/lib/upstream-finish-reason.js";

import {
	billedServerToolUseCount,
	fromConverseReasoningContent,
	imageFormatFromBase64,
	imageMimeType,
	pairedServerToolBlocks,
	sealAnthropicThinkingBlock,
	toAnthropicReasoningDetail,
	type AnthropicThinkingBlock,
	type SvgAuthorUsage,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { extractBedrockSafeguardResults } from "./anthropic-safeguards.js";
import { estimateTokens } from "./estimate-tokens.js";
import {
	isGoogleOutputImagePart,
	readResponseImages,
} from "./extract-images.js";
import { extractSvgImages } from "./extract-svg-images.js";
import {
	adjustGoogleCandidateTokens,
	extractBedrockCacheCreationDetails,
	getGoogleImageOutputTokens,
	normalizeCompletionTokens,
} from "./extract-token-usage.js";
import { dedupeGoogleCandidateParts } from "./google-candidates.js";
import { normalizeMistralContent } from "./mistral-content.js";
import {
	buildEncryptedReasoningDetail,
	extractReasoningDetailsText,
	splitReasoningFromTaggedContent,
} from "./reasoning-details.js";

import type {
	Annotation,
	ImageObject,
	SearchResult,
	ToolCall,
} from "./types.js";
import type {
	AnthropicNativeBlock,
	Provider,
	ReasoningDetail,
} from "@llmgateway/models";

// Joins the chat-completions `message.refusal` strings of every choice.
function aggregateChoiceRefusal(choices: unknown): string | null {
	if (!Array.isArray(choices)) {
		return null;
	}
	let refusal = "";
	for (const choice of choices) {
		const value = (choice as { message?: { refusal?: unknown } } | null)
			?.message?.refusal;
		if (typeof value === "string") {
			refusal += value;
		}
	}
	return refusal.length > 0 ? refusal : null;
}

// `content` holds the turn's thinking at its content positions, null elsewhere.
function sealedThinkingDetails(
	provider: string,
	content: Array<AnthropicThinkingBlock | null>,
): ReasoningDetail[] | null {
	const details = content.flatMap((block, index) =>
		block
			? [
					toAnthropicReasoningDetail(
						sealAnthropicThinkingBlock(provider, block),
						index,
					),
				]
			: [],
	);
	return details.length > 0 ? details : null;
}

// OpenAI reports the tokens of the model that authors an SVG separately from
// the image model's `usage`; they are billed at the authoring model's rates.
function parseSvgAuthorUsage(svgUsage: unknown): SvgAuthorUsage | null {
	if (!svgUsage || typeof svgUsage !== "object") {
		return null;
	}
	const usage = svgUsage as Record<string, unknown>;
	const count = (value: unknown) =>
		typeof value === "number" && Number.isFinite(value) && value > 0
			? value
			: 0;
	const inputTokens = count(usage.input_tokens);
	const outputTokens = count(usage.output_tokens);
	if (inputTokens === 0 && outputTokens === 0) {
		return null;
	}
	return {
		model: typeof usage.model === "string" ? usage.model : null,
		inputTokens,
		outputTokens,
		reasoningTokens: count(usage.reasoning_tokens),
	};
}

/**
 * Parses response content and metadata from different providers
 */
export function parseProviderResponse(
	usedProvider: Provider,
	usedModel: string,
	json: any,
	messages: any[] = [],
	supportsReasoning = true,
	splitTaggedReasoning = false,
	webSearchRequested = false,
	/**
	 * Whether the caller forced the search. DashScope reports no search metadata
	 * at all, so its count is inferred from the request — but only a forced
	 * request actually searches, so an unforced one must count zero.
	 */
	webSearchForced = false,
	options?: {
		cacheThoughtSignatures?: boolean;
		serverToolUseAlwaysReported?: boolean;
		/**
		 * Provider whose replay the thinking signatures are sealed for, when it
		 * differs from the response format (Claude on AWS Bedrock).
		 */
		thinkingProvider?: Provider;
		/** The request set `response_format` to `json_object` or `json_schema`. */
		jsonOutputRequested?: boolean;
	},
) {
	const thinkingProvider = options?.thinkingProvider ?? usedProvider;
	let content = null;
	// A model refusal (`message.refusal`), kept apart from `content`.
	let refusal: string | null = null;
	// The first refusal part came before the first text part.
	let refusalBeforeContent = false;
	let reasoningContent = null;
	let reasoningDetails: ReasoningDetail[] | null = null;
	let messagePhase: string | null = null;
	let messageBeforeToolCalls: boolean | null = null;
	let messageItems: Array<{
		text: string;
		phase?: string;
		preceding_tool_calls: number;
	}> | null = null;
	let reasoningContext: string | null = null;
	let finishReason = null;
	const failedChoice =
		json.object === "image.chat.completion.chunk"
			? null
			: failedChoiceReason(json.choices);
	const rawFinishReason: unknown =
		failedChoice ?? json.choices?.[0]?.finish_reason;
	let promptTokens = null;
	let completionTokens = null;
	let totalTokens = null;
	let toolUsePromptTokens = 0;
	let reasoningTokens = null;
	let cachedTokens = null;
	let cacheCreationTokens = null;
	let cacheCreation5mTokens: number | null = null;
	let cacheCreation1hTokens: number | null = null;
	let imageInputTokens: number | null = null;
	let imageOutputTokens: number | null = null;
	let audioInputTokens: number | null = null;
	let cachedAudioInputTokens: number | null = null;
	let svgAuthorUsage: SvgAuthorUsage | null = null;
	let toolResults = null;
	let anthropicNativeBlocks: AnthropicNativeBlock[] | null = null;
	let anthropicContent: AnthropicNativeBlock[] | null = null;
	let anthropicSafeguardResults: unknown = null;
	let images: ImageObject[] = [];
	const annotations: Annotation[] = [];
	const searchResults: SearchResult[] = [];
	let webSearchCount = 0;

	const hasInputImages = messages.some((m: any) => {
		if (Array.isArray(m.content)) {
			return m.content.some((p: any) => p.type === "image_url");
		}
		return false;
	});
	const imageLabel = hasInputImages ? "Image edited" : "Image generated";

	// Perplexity serves two upstream shapes until Sonar's chat/completions
	// retires on 2026-09-27: the Agent API's `output` items, and the
	// OpenAI-shaped Sonar body. Only the former needs its own case; the latter
	// is parsed like any other OpenAI-compatible provider.
	const responseShape: Provider | "perplexity-agent" =
		usedProvider === "perplexity" && Array.isArray(json.output)
			? "perplexity-agent"
			: usedProvider;

	switch (responseShape) {
		case "aws-bedrock": {
			if (Array.isArray(json.choices)) {
				const allChoices = json.choices;
				toolResults = allChoices[0]?.message?.tool_calls ?? null;

				let aggregatedContent = "";
				let aggregatedReasoning = "";
				let hasContent = false;
				let hasReasoning = false;
				for (const choice of allChoices) {
					const cContent = choice?.message?.content;
					if (typeof cContent === "string") {
						aggregatedContent += cContent;
						hasContent = true;
					}
					const cReasoning =
						choice?.message?.reasoning ??
						choice?.message?.reasoning_content ??
						extractReasoningDetailsText(choice?.message?.reasoning_details) ??
						null;
					if (typeof cReasoning === "string" && cReasoning.length > 0) {
						aggregatedReasoning += cReasoning;
						hasReasoning = true;
					}
				}

				content = hasContent ? aggregatedContent : null;
				refusal = aggregateChoiceRefusal(allChoices);
				reasoningContent = hasReasoning ? aggregatedReasoning : null;
				finishReason = allChoices[0]?.finish_reason ?? null;
				promptTokens = json.usage?.prompt_tokens ?? null;
				completionTokens = json.usage?.completion_tokens ?? null;
				reasoningTokens =
					json.usage?.reasoning_tokens ??
					json.usage?.completion_tokens_details?.reasoning_tokens ??
					null;
				cachedTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? null;
				totalTokens =
					json.usage?.total_tokens ??
					(promptTokens !== null && completionTokens !== null
						? promptTokens + completionTokens
						: null);
				break;
			}

			// AWS Bedrock Converse API format
			// Response format: { output: { message: { content: [{text: "..."}], role: "assistant" }}, stopReason: "end_turn", usage: {...} }
			const message = json.output?.message;
			const contentBlocks = message?.content ?? [];

			// Extract text content from content blocks
			content =
				contentBlocks
					.filter((block: any) => block.text)
					.map((block: any) => block.text)
					.join("") ?? null;

			// Bedrock reasoning-capable Anthropic models return reasoning in
			// content blocks as reasoningContent.reasoningText.text.
			reasoningContent =
				contentBlocks
					.map((block: any) => {
						const reasoning = block.reasoningContent;
						if (!reasoning) {
							return null;
						}
						if (typeof reasoning === "string") {
							return reasoning;
						}
						if (typeof reasoning.reasoningText?.text === "string") {
							return reasoning.reasoningText.text;
						}
						if (typeof reasoning.text === "string") {
							return reasoning.text;
						}
						return null;
					})
					.filter((value: string | null): value is string => value !== null)
					.join("") ?? null;
			reasoningDetails = sealedThinkingDetails(
				usedProvider,
				contentBlocks.map((block: any) =>
					fromConverseReasoningContent(block.reasoningContent),
				),
			);

			// Map Bedrock stop reasons to OpenAI finish reasons
			const stopReason = json.stopReason;
			if (stopReason === "end_turn") {
				finishReason = "stop";
			} else if (
				stopReason === "max_tokens" ||
				stopReason === "model_context_window_exceeded"
			) {
				finishReason = "length";
			} else if (stopReason === "tool_use") {
				finishReason = "tool_calls";
			} else if (stopReason === "content_filtered") {
				finishReason = "content_filter";
			} else if (stopReason === "refusal") {
				// Anthropic-on-Bedrock safety-classifier refusal. Preserve the raw
				// reason so downstream billing can skip charging an unbilled refusal
				// (getUnifiedFinishReason maps it to content_filter for the log).
				finishReason = "refusal";
			} else {
				finishReason = stopReason ? "stop" : null;
			}

			// Extract usage tokens (including cached tokens for prompt caching)
			if (json.usage) {
				const inputTokens = json.usage.inputTokens ?? 0;
				const cacheReadTokens = json.usage.cacheReadInputTokens ?? 0;
				const cacheWriteTokens = json.usage.cacheWriteInputTokens ?? 0;
				const cacheDetails = extractBedrockCacheCreationDetails(json.usage);

				// Total prompt tokens = regular input + cache read + cache write
				promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
				completionTokens = json.usage.outputTokens ?? null;
				// The Bedrock Converse API does not break out reasoning tokens; they
				// are bundled into outputTokens (unlike the direct Anthropic API,
				// which reports output_tokens_details.thinking_tokens). Reasoning
				// *content* is still surfaced via the reasoningContent blocks above.
				totalTokens = json.usage.totalTokens ?? null;
				// Cached tokens are the tokens read from cache (discount applies to these)
				cachedTokens = cacheReadTokens;
				cacheCreationTokens = cacheWriteTokens;
				cacheCreation5mTokens = cacheDetails.cacheCreation5mTokens;
				cacheCreation1hTokens = cacheDetails.cacheCreation1hTokens;
			}

			// Safeguard verdicts, requested via additionalModelResponseFieldPaths
			// when the request carried `safeguards` (Claude Code auto mode).
			anthropicSafeguardResults =
				extractBedrockSafeguardResults(json.additionalModelResponseFields) ??
				null;

			// Extract tool calls if present
			const toolUseBlocks = contentBlocks.filter((block: any) => block.toolUse);
			if (toolUseBlocks.length > 0) {
				toolResults = toolUseBlocks.map((block: any) => ({
					id: block.toolUse.toolUseId,
					type: "function",
					function: {
						name: block.toolUse.name,
						arguments: JSON.stringify(block.toolUse.input),
					},
				}));
			}

			break;
		}
		case "anthropic":
		case "vertex-anthropic":
		case "azure-anthropic": {
			// Extract content and reasoning content from Anthropic response
			const contentBlocks = json.content ?? [];
			const textBlocks = contentBlocks.filter(
				(block: any) => block.type === "text",
			);
			const thinkingBlocks = contentBlocks.filter(
				(block: any) => block.type === "thinking",
			);

			content = textBlocks.map((block: any) => block.text).join("") ?? null;
			reasoningContent =
				thinkingBlocks.map((block: any) => block.thinking).join("") ?? null;
			reasoningDetails = sealedThinkingDetails(
				thinkingProvider,
				contentBlocks.map((block: any): AnthropicThinkingBlock | null =>
					block.type === "thinking" && typeof block.signature === "string"
						? {
								type: "thinking",
								thinking: block.thinking ?? "",
								signature: block.signature,
							}
						: block.type === "redacted_thinking" &&
							  typeof block.data === "string"
							? { type: "redacted_thinking", data: block.data }
							: null,
				),
			);

			finishReason = json.stop_reason ?? null;

			// Extract web search citations from Anthropic response
			// Anthropic returns web_search_tool_result blocks with content that includes source info
			// Errored searches carry an object instead of an array and are not billed
			const webSearchBlocks = contentBlocks.filter(
				(block: any) =>
					block.type === "web_search_tool_result" &&
					Array.isArray(block.content),
			);
			// DeepSeek reports the billed searches and fetches, which can be
			// fewer than its result blocks.
			const billedServerToolUse = billedServerToolUseCount(
				json.usage,
				options?.serverToolUseAlwaysReported,
			);
			if (billedServerToolUse !== undefined) {
				webSearchCount = billedServerToolUse;
			}
			if (webSearchBlocks.length > 0) {
				webSearchCount = billedServerToolUse ?? webSearchBlocks.length;
				// Extract citations from each web search result
				for (const block of webSearchBlocks) {
					for (const item of block.content) {
						if (item.type === "web_search_result") {
							annotations.push({
								type: "url_citation",
								url_citation: {
									url: item.url ?? "",
									title: item.title,
								},
							});
						}
					}
				}
			}

			// Also check for citations in text blocks (inline citations)
			for (const block of textBlocks) {
				if (block.citations && Array.isArray(block.citations)) {
					for (const citation of block.citations) {
						annotations.push({
							type: "url_citation",
							url_citation: {
								url: citation.url ?? "",
								title: citation.title,
								start_index: citation.start_char_index,
								end_index: citation.end_char_index,
							},
						});
					}
				}
			}

			// For Anthropic: input_tokens are the non-cached tokens
			// We need to add cache_creation_input_tokens to get total input tokens
			if (json.usage) {
				const inputTokens = json.usage.input_tokens ?? 0;
				// Anthropic supports two cache TTLs (5m at 1.25x, 1h at 2x).
				// `cache_creation_input_tokens` is the sum; the per-TTL breakdown is in
				// `usage.cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`.
				const cacheCreation = json.usage.cache_creation_input_tokens ?? 0;
				const cacheCreation5m =
					json.usage.cache_creation?.ephemeral_5m_input_tokens ?? 0;
				const cacheCreation1h =
					json.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
				const cacheReadTokens = json.usage.cache_read_input_tokens ?? 0;

				// Total prompt tokens = non-cached + cache creation + cache read
				promptTokens = inputTokens + cacheCreation + cacheReadTokens;
				completionTokens = json.usage.output_tokens ?? null;
				// Anthropic reports thinking tokens under
				// `output_tokens_details.thinking_tokens` (adaptive thinking returns
				// an encrypted thinking block with no text, so this is the only
				// signal that reasoning happened). Keep the legacy field as a fallback.
				reasoningTokens =
					json.usage.output_tokens_details?.thinking_tokens ??
					json.usage.reasoning_output_tokens ??
					null;
				// Cached tokens are the tokens read from cache (discount applies to these)
				cachedTokens = cacheReadTokens;
				cacheCreationTokens = cacheCreation;
				cacheCreation5mTokens = cacheCreation5m > 0 ? cacheCreation5m : null;
				cacheCreation1hTokens = cacheCreation1h > 0 ? cacheCreation1h : null;
				totalTokens =
					promptTokens && completionTokens
						? promptTokens + completionTokens
						: null;
			}
			// Server tools (tool search, web search, web fetch) leave
			// server_tool_use + result pairs in the content. None has an
			// OpenAI-format equivalent, so surface them verbatim for replay: the
			// tool_reference and encrypted_content they carry are what the model
			// sees of the result on a later turn.
			const serverToolBlocks =
				pairedServerToolBlocks<AnthropicNativeBlock>(contentBlocks);
			if (serverToolBlocks.length > 0) {
				anthropicNativeBlocks = serverToolBlocks;
			}
			// The /v1/messages layer returns such a turn as Anthropic sent it:
			// lowering it loses the block order and the text citations.
			if (
				serverToolBlocks.length > 0 ||
				textBlocks.some((block: any) => Array.isArray(block.citations))
			) {
				anthropicContent = contentBlocks.map((block: any) =>
					(block.type === "thinking" && typeof block.signature === "string") ||
					(block.type === "redacted_thinking" && typeof block.data === "string")
						? sealAnthropicThinkingBlock(thinkingProvider, block)
						: block,
				);
			}
			// Server-side safeguard verdicts, present when the request carried
			// `safeguards` (Claude Code auto mode). Opaque to the gateway.
			if (
				Array.isArray(json.safeguard_results) &&
				json.safeguard_results.length > 0
			) {
				anthropicSafeguardResults = json.safeguard_results;
			}

			// Extract tool calls from Anthropic format
			toolResults =
				json.content
					?.filter((block: any) => block.type === "tool_use")
					?.map((block: any) => ({
						id: block.id,
						type: "function",
						function: {
							name: block.name,
							arguments: JSON.stringify(block.input),
						},
					})) ?? null;
			if (toolResults && toolResults.length === 0) {
				toolResults = null;
			}
			break;
		}
		case "google-ai-studio":
		case "google-vertex":
		case "quartz": {
			// A response with no candidates used to be assigned "content_filter"
			// here, which won over the `promptFeedback.blockReason` assignment
			// below, so every such response was logged as the generic
			// "content_filter" and the actual Google reason was lost. When Google
			// reports no reason at all the finish reason is left unset (logged as
			// "unknown") rather than guessing at a block — the warning below
			// carries the full response for diagnosis.
			const missingCandidates =
				!json.candidates || json.candidates.length === 0;
			if (missingCandidates && !json.promptFeedback?.blockReason) {
				logger.warn(
					"[parse-provider-response] Google response missing candidates",
					{
						usedProvider,
						usedModel,
						fullResponse: json,
					},
				);
			}

			// AI Studio duplicates the other candidates' parts into candidate 0
			// when candidateCount > 1 — strip that before any extraction. Gated on
			// the provider so clean responses (e.g. Vertex) are never touched.
			const candidates = dedupeGoogleCandidateParts(
				json.candidates ?? [],
				usedProvider,
			);

			// Extract content and reasoning content from Google response parts.
			// The log row only stores a single content/reasoning string, so for
			// n > 1 we aggregate every candidate into the buffer — otherwise
			// indices > 0 disappear from logs. Tool calls / images stay keyed
			// to candidate 0, mirroring the OpenAI multi-choice behavior.
			const parts = candidates[0]?.content?.parts ?? [];
			const allParts = candidates.flatMap(
				(candidate: any) => candidate?.content?.parts ?? [],
			);
			const contentParts = allParts.filter((part: any) => !part.thought);
			const reasoningParts = allParts.filter((part: any) => part.thought);

			const textContent = contentParts.map((part: any) => part.text).join("");
			const thoughtContent = reasoningParts
				.map((part: any) => part.text)
				.join("");

			content = textContent.length > 0 ? textContent : null;
			reasoningContent = thoughtContent.length > 0 ? thoughtContent : null;

			// Extract images from Google response parts
			const imageParts = parts.filter(isGoogleOutputImagePart);
			images = imageParts.map((part: any): ImageObject => ({
				type: "image_url",
				image_url: {
					url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
				},
			}));

			// Set content label for image generation when no text content is present
			if (!content && images.length > 0) {
				content = imageLabel;
			}

			// Debug logging to identify parsing issues
			if (!content && !reasoningContent && parts.length > 0 && !images.length) {
				logger.warn(
					"[parse-provider-response] Google response has parts but no text extracted",
					{
						json,
					},
				);
			}

			// Extract tool calls from Google format - reuse the same parts array
			// Include thoughtSignature if present (required for Gemini 3 multi-turn conversations)
			toolResults =
				parts
					.filter((part: any) => part.functionCall)
					.map((part: any) => {
						const toolCall: any = {
							// Google doesn't provide an id, so generate one. It MUST be
							// globally unique: the id is the `thought_signature:<id>` Redis
							// key, and Gemini rejects a replayed call whose signature came
							// from a different call ("Corrupted thought signature"). A
							// name+index id collapsed to e.g. `read_file_0_0` for every
							// caller, so concurrent conversations — across organizations —
							// overwrote each other's signature in one shared slot.
							id: `${part.functionCall.name}_${shortid(24)}`,
							type: "function",
							function: {
								name: part.functionCall.name,
								arguments: JSON.stringify(part.functionCall.args ?? {}),
							},
						};
						// Cache thoughtSignature for multi-turn conversations
						// This allows us to retrieve it when the client sends back the conversation history
						if (part.thoughtSignature) {
							toolCall.extra_content = {
								google: {
									thought_signature: part.thoughtSignature,
								},
							};
							// Store in Redis for server-side retrieval since OpenAI SDKs don't preserve extra_content
							if (options?.cacheThoughtSignatures !== false) {
								redisClient
									.setex(
										`thought_signature:${toolCall.id}`,
										86400, // 1 day expiration
										part.thoughtSignature,
									)
									.catch((err) => {
										logger.error("Failed to cache thought_signature", { err });
									});
							}
						}
						return toolCall;
					}) ?? null;
			if (toolResults && toolResults.length === 0) {
				toolResults = null;
			}

			// Also check if text parts have thought signatures and add them to content
			// This allows clients to pass them back in multi-turn conversations
			const textPartsWithSignatures = contentParts.filter(
				(part: any) => part.thoughtSignature,
			);
			if (textPartsWithSignatures.length > 0 && content) {
				// Store the thought signature in a way the client can return it
				// We'll need to enhance the response format to include this
			}

			// Check for prompt feedback block reason (when content is blocked before generation)
			const promptBlockReason = json.promptFeedback?.blockReason;
			const googleFinishReason = json.candidates?.[0]?.finishReason;

			// Preserve the original Google finish reason for logging
			// Use promptBlockReason if present, otherwise use googleFinishReason
			if (!finishReason) {
				if (promptBlockReason) {
					finishReason = promptBlockReason;
				} else if (googleFinishReason) {
					finishReason = googleFinishReason;
				}
			}

			// Extract web search citations from Google grounding metadata
			const groundingMetadata = json.candidates?.[0]?.groundingMetadata;
			if (groundingMetadata) {
				webSearchCount = 1; // Google doesn't report individual search counts
				// Extract from groundingChunks (sources)
				if (
					groundingMetadata.groundingChunks &&
					Array.isArray(groundingMetadata.groundingChunks)
				) {
					for (const chunk of groundingMetadata.groundingChunks) {
						if (chunk.web) {
							annotations.push({
								type: "url_citation",
								url_citation: {
									url: chunk.web.uri ?? "",
									title: chunk.web.title,
								},
							});
						}
					}
				}
				// Also extract from webSearchQueries if available for reference
				if (
					groundingMetadata.webSearchQueries &&
					groundingMetadata.webSearchQueries.length > 0
				) {
					webSearchCount = groundingMetadata.webSearchQueries.length;
				}
			}

			promptTokens = json.usageMetadata?.promptTokenCount ?? null;
			let rawCandidates = json.usageMetadata?.candidatesTokenCount ?? null;
			reasoningTokens = json.usageMetadata?.thoughtsTokenCount ?? null;
			// Extract cached tokens from Google's implicit caching
			cachedTokens = json.usageMetadata?.cachedContentTokenCount ?? null;
			if (Array.isArray(json.usageMetadata?.promptTokensDetails)) {
				for (const detail of json.usageMetadata.promptTokensDetails) {
					if (detail?.modality === "AUDIO" && detail.tokenCount) {
						audioInputTokens = (audioInputTokens ?? 0) + detail.tokenCount;
					} else if (detail?.modality === "IMAGE" && detail.tokenCount) {
						imageInputTokens = (imageInputTokens ?? 0) + detail.tokenCount;
					}
				}
			}
			imageOutputTokens = getGoogleImageOutputTokens(json.usageMetadata);
			if (Array.isArray(json.usageMetadata?.cacheTokensDetails)) {
				for (const detail of json.usageMetadata.cacheTokensDetails) {
					if (detail?.modality === "AUDIO" && detail.tokenCount) {
						cachedAudioInputTokens =
							(cachedAudioInputTokens ?? 0) + detail.tokenCount;
					}
				}
			}

			// Tokens the model read from tool results (e.g. Google Search
			// grounding) sit in totalTokenCount, not in candidatesTokenCount.
			toolUsePromptTokens = json.usageMetadata?.toolUsePromptTokenCount ?? 0;

			// Adjust for inconsistent Google API behavior where
			// candidatesTokenCount may already include thoughtsTokenCount
			if (rawCandidates !== null) {
				rawCandidates = adjustGoogleCandidateTokens(
					rawCandidates,
					reasoningTokens,
					promptTokens,
					json.usageMetadata?.totalTokenCount,
					toolUsePromptTokens,
				);
			}

			// If candidatesTokenCount is missing, estimate it from the content or set to 0
			if (rawCandidates === null) {
				if (content && images.length === 0) {
					const estimation = estimateTokens(
						usedProvider,
						[],
						content,
						null,
						null,
					);
					rawCandidates = estimation.calculatedCompletionTokens ?? 0;
				} else {
					// No real text content (image-only or empty) means 0 completion tokens
					rawCandidates = 0;
				}
			}

			// completionTokens includes reasoning for correct totals
			completionTokens = rawCandidates + (reasoningTokens ?? 0);

			// Tool-use prompt tokens (e.g. Google Search grounding) count on top
			if (promptTokens !== null) {
				totalTokens =
					promptTokens + (completionTokens ?? 0) + toolUsePromptTokens;
			}
			break;
		}
		case "mistral":
		case "novita": {
			const mistralChunks = normalizeMistralContent(
				json.choices?.[0]?.message?.content,
			);
			content = mistralChunks.content;
			// Extract reasoning content - check both reasoning and reasoning_content fields
			reasoningContent =
				json.choices?.[0]?.message?.reasoning ??
				json.choices?.[0]?.message?.reasoning_content ??
				extractReasoningDetailsText(
					json.choices?.[0]?.message?.reasoning_details,
				) ??
				mistralChunks.reasoning ??
				null;
			finishReason = json.choices?.[0]?.finish_reason ?? null;
			promptTokens = json.usage?.prompt_tokens ?? null;
			completionTokens = json.usage?.completion_tokens ?? null;
			reasoningTokens =
				json.usage?.reasoning_tokens ??
				json.usage?.completion_tokens_details?.reasoning_tokens ??
				null;
			cachedTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? null;
			totalTokens = json.usage?.total_tokens ?? null;

			// Handle Mistral/Novita JSON output mode which wraps the whole reply in
			// a single markdown code block. When the request asked for JSON output,
			// a fenced block surrounded by prose is unwrapped too, as long as it
			// parses.
			if (
				content &&
				typeof content === "string" &&
				content.includes("```json")
			) {
				const jsonMatch = content.trim().match(/^```json\s*([\s\S]*?)\s*```$/);
				if (jsonMatch?.[1] && !jsonMatch[1].includes("```")) {
					// Extract and clean the JSON content
					content = jsonMatch[1].trim();
					// Ensure it's valid JSON by parsing and re-stringifying to normalize formatting
					try {
						const parsed = JSON.parse(content);
						content = JSON.stringify(parsed);
					} catch {}
				} else if (options?.jsonOutputRequested) {
					const embedded = content.match(/```json\s*([\s\S]*?)\s*```/)?.[1];
					if (embedded) {
						try {
							content = JSON.stringify(JSON.parse(embedded));
						} catch {}
					}
				}
			}

			// Map non-standard finish reasons to OpenAI-compatible values
			if (finishReason === "end_turn") {
				finishReason = "stop";
			} else if (finishReason === "abort") {
				logger.warn("Upstream sent abort finish_reason", {
					provider: usedProvider,
					model: usedModel,
					responseModel: json.model,
					responseId: json.id,
					finishReason: json.choices?.[0]?.finish_reason,
					nativeFinishReason: json.choices?.[0]?.native_finish_reason,
					usage: json.usage,
				});
				// "abort" is an upstream-initiated interruption, not a client
				// cancellation, so it counts as an upstream error.
				finishReason = "upstream_error";
			} else if (finishReason === "tool_use") {
				finishReason = "tool_calls";
			} else if (finishReason === "model_length") {
				finishReason = "length";
			} else if (finishReason === "sensitive") {
				finishReason = "content_filter";
			}

			// Extract tool calls from Mistral/Novita format (same as OpenAI)
			toolResults = json.choices?.[0]?.message?.tool_calls ?? null;
			if (
				usedProvider === "novita" &&
				finishReason === "stop" &&
				Array.isArray(toolResults) &&
				toolResults.length > 0
			) {
				finishReason = "tool_calls";
			}
			break;
		}
		case "alibaba": {
			// Check if this is a DashScope multimodal generation response (image generation)
			// Format: { output: { choices: [{ message: { content: [{ image: "url" }] } }] }, usage: {...} }
			const alibabaChoices = json.output?.choices;
			if (alibabaChoices && Array.isArray(alibabaChoices)) {
				const messageContent = alibabaChoices[0]?.message?.content;
				// With n > 1 the Qwen models put every image into one choice, Wan
				// answers with one choice per image. A failed one carries no image.
				const imageItemsOf = (choice: any): any[] =>
					Array.isArray(choice?.message?.content)
						? choice.message.content.filter((item: any) => item?.image)
						: [];
				const imageItems = alibabaChoices.flatMap(imageItemsOf);
				// Billing counts the images the answer holds, not the reported ones.
				const reportedImages =
					json.usage?.output_image_count ?? json.usage?.image_count;
				if (
					typeof reportedImages === "number" &&
					reportedImages !== imageItems.length
				) {
					logger.warn("Delivered images differ from the reported count", {
						usedProvider,
						usedModel,
						reportedImages,
						deliveredImages: imageItems.length,
					});
				}
				if (imageItems.length > 0 || Array.isArray(messageContent)) {
					if (imageItems.length > 0) {
						images = imageItems.map((item: any): ImageObject => ({
							type: "image_url",
							image_url: {
								url: item.image,
							},
						}));
						content = imageLabel;
						finishReason =
							alibabaChoices.find((choice) => imageItemsOf(choice).length > 0)
								?.finish_reason ?? "stop";
						// DashScope image generation uses different usage format
						promptTokens = 0;
						completionTokens = 0;
						totalTokens = 0;
					} else {
						// Text content in DashScope format
						content =
							messageContent
								.filter((item: any) => item.text)
								.map((item: any) => item.text)
								.join("") || null;
						finishReason = alibabaChoices[0]?.finish_reason ?? null;
					}
				}
			} else if (json.choices) {
				// Alibaba chat completions use OpenAI format
				toolResults = json.choices?.[0]?.message?.tool_calls ?? null;
				content = json.choices?.[0]?.message?.content ?? null;
				reasoningContent =
					json.choices?.[0]?.message?.reasoning ??
					json.choices?.[0]?.message?.reasoning_content ??
					extractReasoningDetailsText(
						json.choices?.[0]?.message?.reasoning_details,
					) ??
					null;
				finishReason = json.choices?.[0]?.finish_reason ?? null;
				// DashScope returns finish_reason "stop" when the caller forced a
				// named function via tool_choice, even though the message carries the
				// tool call; normalize to "tool_calls" so downstream consumers see the
				// OpenAI-standard value.
				if (
					finishReason === "stop" &&
					Array.isArray(toolResults) &&
					toolResults.length > 0
				) {
					finishReason = "tool_calls";
				}
				promptTokens = json.usage?.prompt_tokens ?? null;
				completionTokens = json.usage?.completion_tokens ?? null;
				reasoningTokens =
					json.usage?.reasoning_tokens ??
					json.usage?.completion_tokens_details?.reasoning_tokens ??
					null;
				cachedTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? null;
				totalTokens =
					json.usage?.total_tokens ??
					(promptTokens !== null && completionTokens !== null
						? promptTokens + completionTokens
						: null);
				// Alibaba uses Anthropic-style `cache_control: {type: "ephemeral"}` on
				// the request, but reports usage in OpenAI shape with
				// `cache_creation_input_tokens` nested under `prompt_tokens_details`.
				// `prompt_tokens` already includes cache write/read tokens. Only a 5m
				// TTL exists; write tokens bill at 1.25x.
				const alibabaCacheCreation =
					json.usage?.prompt_tokens_details?.cache_creation_input_tokens ?? 0;
				if (alibabaCacheCreation > 0) {
					cacheCreationTokens = alibabaCacheCreation;
					cacheCreation5mTokens = alibabaCacheCreation;
				}
				if (json.choices?.[0]?.message?.images) {
					images = json.choices[0].message.images;
				}
			}
			// DashScope's OpenAI-compatible protocol never returns `search_info`,
			// so there is no per-response signal that a search ran. Forcing is the
			// only mode that searches, and it always searches, so a forced request
			// is exactly one search and an unforced one is none.
			if (webSearchRequested && webSearchForced) {
				webSearchCount = 1;
			}
			break;
		}
		case "perplexity-agent": {
			// Responses-shaped: one `output` item per step the model took, with
			// `message` carrying the answer and `search_results` the sources.
			const outputItems = Array.isArray(json.output) ? json.output : [];
			const textParts: string[] = [];
			const calls: ToolCall[] = [];
			for (const item of outputItems) {
				switch (item?.type) {
					case "message": {
						for (const part of item.content ?? []) {
							if (typeof part?.text === "string") {
								textParts.push(part.text);
							}
						}
						break;
					}
					case "search_results": {
						for (const result of item.results ?? []) {
							if (typeof result?.url !== "string") {
								continue;
							}
							// Dates are reported per result and are often absent; a
							// missing one stays missing rather than being inferred.
							const searchResult: SearchResult = { url: result.url };
							if (result.title) {
								searchResult.title = result.title;
							}
							if (result.snippet) {
								searchResult.snippet = result.snippet;
							}
							if (result.date) {
								searchResult.date = result.date;
							}
							if (result.last_updated) {
								searchResult.last_updated = result.last_updated;
							}
							if (result.source) {
								searchResult.source = result.source;
							}
							searchResults.push(searchResult);
							annotations.push({
								type: "url_citation",
								url_citation: {
									url: searchResult.url,
									title: searchResult.title,
									date: searchResult.date,
									last_updated: searchResult.last_updated,
								},
							});
						}
						break;
					}
					case "function_call": {
						calls.push({
							id: item.call_id ?? item.id ?? "",
							type: "function",
							index: calls.length,
							function: {
								name: item.name ?? "",
								arguments: item.arguments ?? "",
							},
						});
						break;
					}
				}
			}

			content = textParts.length > 0 ? textParts.join("") : null;
			toolResults = calls.length > 0 ? calls : null;

			if (calls.length > 0) {
				finishReason = "tool_calls";
			} else if (json.status === "incomplete") {
				finishReason =
					json.incomplete_details?.reason === "max_output_tokens"
						? "length"
						: "stop";
			} else {
				finishReason = "stop";
			}

			const agentUsage = json.usage;
			if (agentUsage) {
				promptTokens = agentUsage.input_tokens ?? null;
				completionTokens = agentUsage.output_tokens ?? null;
				totalTokens = agentUsage.total_tokens ?? null;
				reasoningTokens =
					agentUsage.output_tokens_details?.reasoning_tokens ?? null;
				cachedTokens = agentUsage.input_tokens_details?.cached_tokens ?? null;
				const agentCacheCreation =
					agentUsage.input_tokens_details?.cache_creation_input_tokens ?? 0;
				if (agentCacheCreation > 0) {
					cacheCreationTokens = agentCacheCreation;
					cacheCreation5mTokens = agentCacheCreation;
				}
				// Billed per invocation, and a run can search more than once, so take
				// the count the provider reports rather than assuming one per request.
				webSearchCount =
					agentUsage.tool_calls_details?.search_web?.invocation ?? 0;
			}
			break;
		}
		default: // OpenAI format
			// MiniMax H3 Image: OpenAI-style { data, usage } where items that failed
			// (e.g. the content safety check) carry only `error`. Usage counts
			// successful images only; input_tokens includes the image tokens.
			if (
				usedProvider === "minimax" &&
				Array.isArray(json.data) &&
				!json.choices
			) {
				images = json.data
					.filter(
						(item: { url?: unknown }) =>
							typeof item?.url === "string" && item.url.length > 0,
					)
					.map((item: { url: string }): ImageObject => ({
						type: "image_url",
						image_url: { url: item.url },
					}));
				content = images.length > 0 ? imageLabel : null;
				finishReason =
					images.length > 0
						? "stop"
						: json.data.some((item: { error?: { code?: unknown } }) =>
									["1026", "1027"].includes(String(item?.error?.code)),
							  )
							? "content_filter"
							: "upstream_error";
				promptTokens = json.usage?.input_tokens ?? 0;
				completionTokens = json.usage?.output_tokens ?? 0;
				imageInputTokens =
					json.usage?.input_tokens_details?.image_tokens ?? null;
				imageOutputTokens =
					json.usage?.output_tokens_details?.image_tokens ?? null;
				totalTokens =
					json.usage?.total_tokens ??
					(promptTokens ?? 0) + (completionTokens ?? 0);
				break;
			}
			// Check if this is an OpenAI / Azure / Meta Images API response (e.g. gpt-image-2)
			// Format: { created: number, data: [{ b64_json?: string, url?: string, revised_prompt?: string }], usage?: {...} }
			if (
				(usedProvider === "openai" ||
					usedProvider === "azure" ||
					usedProvider === "meta") &&
				json.data &&
				Array.isArray(json.data) &&
				json.data.length > 0 &&
				(json.data[0]?.b64_json || json.data[0]?.url)
			) {
				const imageData = json.data;
				images = imageData.map((item: any): ImageObject => {
					let url: string;
					if (item.b64_json) {
						url = `data:${imageMimeType(imageFormatFromBase64(item.b64_json) ?? "png")};base64,${item.b64_json}`;
					} else {
						url = item.url;
					}
					return {
						type: "image_url",
						image_url: { url },
					};
				});
				content = imageLabel;
				finishReason = "stop";
				// OpenAI gpt-image models return usage with input/output tokens
				promptTokens = json.usage?.input_tokens ?? 0;
				completionTokens = json.usage?.output_tokens ?? 0;
				cachedTokens = json.usage?.input_tokens_details?.cached_tokens ?? null;
				imageInputTokens =
					json.usage?.input_tokens_details?.image_tokens ?? null;
				imageOutputTokens =
					json.usage?.output_tokens_details?.image_tokens ?? null;
				totalTokens =
					json.usage?.total_tokens ??
					(promptTokens ?? 0) + (completionTokens ?? 0);
				svgAuthorUsage = parseSvgAuthorUsage(json.svg_usage);
				break;
			}
			// fal text-to-image: { images: [{ url }], has_nsfw_concepts?: boolean[] }.
			// The safety checker replaces flagged images with black frames, so drop them.
			if (usedProvider === "fal-ai" && Array.isArray(json.images)) {
				const nsfw: unknown[] = Array.isArray(json.has_nsfw_concepts)
					? json.has_nsfw_concepts
					: [];
				images = json.images
					.filter(
						(item: { url?: unknown }, index: number) =>
							typeof item?.url === "string" && nsfw[index] !== true,
					)
					.map((item: { url: string }): ImageObject => ({
						type: "image_url",
						image_url: { url: item.url },
					}));
				content = images.length > 0 ? imageLabel : null;
				finishReason =
					images.length > 0
						? "stop"
						: nsfw.includes(true)
							? "content_filter"
							: "upstream_error";
				promptTokens = 0;
				completionTokens = 0;
				totalTokens = 0;
				break;
			}
			// Check if this is an xAI Grok Imagine image generation response
			// Format: { data: [{ url: "..." }] }
			if (usedProvider === "xai" && json.data && Array.isArray(json.data)) {
				const imageData = json.data;
				if (imageData.length > 0) {
					images = imageData.map((item: any): ImageObject => ({
						type: "image_url",
						image_url: {
							url: item.url,
						},
					}));
					content = imageLabel;
					finishReason = "stop";
					// Grok Imagine image generation doesn't return token usage
					promptTokens = 0;
					completionTokens = 0;
					totalTokens = 0;
				}
				break;
			}
			// Check if this is a Z.AI CogView image generation response
			// Format: { created: number, data: [{ url: "..." }] }
			if (usedProvider === "zai" && json.data && Array.isArray(json.data)) {
				const imageData = json.data;
				if (imageData.length > 0) {
					images = imageData.map((item: any): ImageObject => ({
						type: "image_url",
						image_url: {
							url: item.url,
						},
					}));
					content = imageLabel;
					finishReason = "stop";
					// CogView image generation doesn't return token usage
					promptTokens = 0;
					completionTokens = 0;
					totalTokens = 0;
				}
				break;
			}
			// Check if this is a ByteDance Seedream image generation response
			// Format: { data: [{ url: "..." }] }
			if (
				usedProvider === "bytedance" &&
				json.data &&
				Array.isArray(json.data)
			) {
				const imageData = json.data;
				if (imageData.length > 0) {
					images = imageData.map((item: any): ImageObject => ({
						type: "image_url",
						image_url: {
							url: item.url,
						},
					}));
					content = imageLabel;
					finishReason = "stop";
					// Seedream image generation doesn't return token usage
					promptTokens = 0;
					completionTokens = 0;
					totalTokens = 0;
				}
				break;
			}
			// Check if this is a Tencent Hy Image generation response
			// Format: { object: "image.chat.completion.chunk", choices: [{ delta: { image: { url } }, finish_reason }], tokenhub_usage: { total_tokens }, error? }
			if (
				usedProvider === "tencent" &&
				json.object === "image.chat.completion.chunk"
			) {
				const imageUrl = json.choices?.[0]?.delta?.image?.url;
				if (typeof imageUrl === "string" && imageUrl) {
					images = [{ type: "image_url", image_url: { url: imageUrl } }];
					content = imageLabel;
					finishReason = "stop";
				} else {
					// Failures arrive as a 200 with finish_reason "error" and an
					// OpenAI-style error object, e.g. code "content_filter".
					finishReason =
						json.error?.code === "content_filter"
							? "content_filter"
							: "upstream_error";
				}
				// v3.5 reports only a total; TokenHub bills it as image output.
				const billedTokens =
					json.tokenhub_usage?.total_tokens ?? json.usage?.total_tokens ?? 0;
				promptTokens = 0;
				completionTokens = billedTokens;
				imageOutputTokens = billedTokens > 0 ? billedTokens : null;
				totalTokens = billedTokens;
				break;
			}
			// Check if this is an OpenAI responses format (has output array instead of choices)
			if (json.output && Array.isArray(json.output)) {
				// OpenAI responses endpoint format
				const messageOutput = json.output.find(
					(item: any) => item.type === "message",
				);
				const imageOutputs = json.output.filter(
					(
						item: Record<string, unknown>,
					): item is Record<string, unknown> & { result: string } =>
						item.type === "image_generation_call" &&
						typeof item.result === "string" &&
						item.result.length > 0,
				);
				if (imageOutputs.length > 0) {
					images = imageOutputs.map(
						(
							item: Record<string, unknown> & { result: string },
						): ImageObject => ({
							type: "image_url",
							image_url: {
								url: `data:image/webp;base64,${item.result}`,
							},
						}),
					);
					content = imageLabel;
				}
				// A response can carry several reasoning items (e.g. one before
				// each tool call), so collect them all once — both the summary text
				// and the encrypted payloads below are derived from every item.
				// Each entry keeps its position in json.output as its index.
				const reasoningOutputs = json.output.flatMap(
					(item: any, index: number) =>
						item.type === "reasoning" ? [{ item, index }] : [],
				);
				const firstFunctionCallIdx = json.output.findIndex(
					(item: any) => item.type === "function_call",
				);

				// Collect ALL message items (models may emit separate phased
				// assistant messages, e.g. commentary and final_answer) with
				// their phase and exact position among the function_call items
				// (how many calls precede each message), so the original
				// interleaving can be reconstructed item-for-item.
				const refusalParts: string[] = [];
				let textSeen = false;
				let refusalFirst = false;
				for (const item of json.output) {
					if (item?.type === "message" && Array.isArray(item.content)) {
						for (const part of item.content) {
							if (
								part?.type === "refusal" &&
								typeof part.refusal === "string"
							) {
								refusalFirst ||= !textSeen && part.refusal !== "";
								refusalParts.push(part.refusal);
							} else if (typeof part?.text === "string" && part.text !== "") {
								textSeen = true;
							}
						}
					}
				}
				if (refusalParts.join("").length > 0) {
					refusal = refusalParts.join("");
					refusalBeforeContent = refusalFirst && textSeen;
				}

				let functionCallsSeen = 0;
				const allMessageOutputs: Array<{
					text: string;
					phase?: string;
					preceding_tool_calls: number;
				}> = [];
				for (const item of json.output) {
					if (item.type === "function_call") {
						functionCallsSeen++;
					} else if (item.type === "message") {
						allMessageOutputs.push({
							text: Array.isArray(item.content)
								? item.content
										.map((part: any) =>
											typeof part?.text === "string" ? part.text : "",
										)
										.join("")
								: "",
							...(typeof item.phase === "string" && {
								phase: item.phase,
							}),
							preceding_tool_calls: functionCallsSeen,
						});
					}
				}

				content =
					allMessageOutputs
						.map((message) => message.text)
						.filter(Boolean)
						.join("\n\n") || content;

				// Preserve the per-item structure whenever position matters —
				// multiple messages, or any message alongside function calls
				// (a single message may sit BETWEEN two calls, which the flat
				// chat shape cannot express otherwise). Empty-text messages are
				// dropped, matching the converter's empty-message guard.
				const positionedMessages = allMessageOutputs.filter(
					(m) => m.text.trim() !== "",
				);
				if (
					positionedMessages.length > 0 &&
					(allMessageOutputs.length > 1 || functionCallsSeen > 0)
				) {
					messageItems = positionedMessages;
				}

				// Preserve the assistant-message phase (e.g. "final_answer") so
				// clients can replay it in stateless Responses history. With
				// multiple messages the per-item phases live in messageItems.
				if (
					allMessageOutputs.length <= 1 &&
					typeof messageOutput?.phase === "string"
				) {
					messagePhase = messageOutput.phase;
				}

				// Capture the effective reasoning context the provider applied
				// (current_turn/all_turns) so the Responses layer can report it.
				if (
					json.reasoning?.context === "current_turn" ||
					json.reasoning?.context === "all_turns"
				) {
					reasoningContext = json.reasoning.context;
				}

				// Record whether the message item preceded the first function_call
				// (pre-tool commentary) so the Responses converter can rebuild the
				// output array in the provider's original item order. With
				// multiple messages the per-item flags live in messageItems.
				if (allMessageOutputs.length <= 1) {
					const messageIdx = json.output.findIndex(
						(item: any) => item.type === "message",
					);
					if (messageIdx !== -1 && firstFunctionCallIdx !== -1) {
						messageBeforeToolCalls = messageIdx < firstFunctionCallIdx;
					}
				}

				// Extract reasoning content from every item's summary (each may hold
				// multiple parts). Taking only the first item would silently drop the
				// reasoning that preceded later tool calls, and would disagree with
				// the streaming path, which aggregates every summary delta.
				const summaryText = reasoningOutputs
					.flatMap(({ item }: any) =>
						Array.isArray(item.summary)
							? item.summary.map((part: any) => part?.text ?? "")
							: [],
					)
					.filter(Boolean)
					.join("\n\n");
				// DeepSeek returns raw reasoning in `content` and no summary.
				const reasoningText = reasoningOutputs
					.flatMap(({ item }: any) =>
						Array.isArray(item.content)
							? item.content
									.filter((part: any) => part?.type === "reasoning_text")
									.map((part: any) => part.text ?? "")
							: [],
					)
					.filter(Boolean)
					.join("\n\n");
				if (summaryText || reasoningText) {
					reasoningContent = summaryText || reasoningText;
				}

				// Collect encrypted reasoning payloads (returned when the upstream
				// request sets store:false + include:["reasoning.encrypted_content"])
				// so clients can replay them on later turns to preserve reasoning
				// without stored responses.
				const encryptedReasoningDetails = reasoningOutputs.flatMap(
					({ item, index }: any) =>
						typeof item.encrypted_content === "string" &&
						item.encrypted_content.length > 0
							? [buildEncryptedReasoningDetail(item, index)]
							: [],
				);
				if (encryptedReasoningDetails.length > 0) {
					reasoningDetails = encryptedReasoningDetails;
				}

				// Extract tool calls (if any) from the output array and transform to OpenAI format
				const functionCalls = json.output.filter(
					(item: any) => item.type === "function_call",
				);
				if (functionCalls.length > 0) {
					toolResults = functionCalls.map((functionCall: any) => ({
						id: functionCall.call_id ?? functionCall.id,
						type: "function",
						function: {
							name: functionCall.name,
							arguments: functionCall.arguments,
						},
					}));
				} else {
					toolResults = null;
				}

				// Status mapping with tool call detection for responses API
				if (json.status === "completed") {
					// Check if there are tool calls in the response
					if (toolResults && toolResults.length > 0) {
						finishReason = "tool_calls";
					} else {
						finishReason = "stop";
					}
				} else if (json.status === "incomplete") {
					// Mirror the streaming path: surface content-filter truncation
					// distinctly; everything else (max_output_tokens) is "incomplete".
					finishReason =
						json.incomplete_details?.reason === "content_filter"
							? "content_filter"
							: "incomplete";
				} else {
					finishReason = json.status;
				}

				// Usage token extraction
				promptTokens = json.usage?.input_tokens ?? null;
				completionTokens = json.usage?.output_tokens ?? null;
				reasoningTokens =
					json.usage?.output_tokens_details?.reasoning_tokens ?? null;
				cachedTokens = json.usage?.input_tokens_details?.cached_tokens ?? null;
				totalTokens = json.usage?.total_tokens ?? null;
				// GPT-5.6+ bills prompt-cache writes at 1.25x and reports them in
				// `cache_write_tokens` (a subset of input_tokens, like cached_tokens).
				const responsesCacheWrite =
					json.usage?.input_tokens_details?.cache_write_tokens ?? 0;
				if (responsesCacheWrite > 0) {
					cacheCreationTokens = responsesCacheWrite;
				}

				// Sakana Fugu bills the orchestration tokens consumed by its underlying
				// agent pool on top of the user-visible input/output tokens. They are
				// reported in the *_tokens_details and are real billable usage, so fold
				// them into the prompt/completion (and cached) counts used for costing.
				if (usedProvider === "sakana" && json.usage) {
					const inDetails = json.usage.input_tokens_details ?? {};
					const outDetails = json.usage.output_tokens_details ?? {};
					promptTokens =
						(promptTokens ?? 0) + (inDetails.orchestration_input_tokens ?? 0);
					completionTokens =
						(completionTokens ?? 0) +
						(outDetails.orchestration_output_tokens ?? 0);
					cachedTokens =
						(cachedTokens ?? 0) +
						(inDetails.orchestration_input_cached_tokens ?? 0);
				}

				// Count web_search_call items for pricing (each call is billed, not each citation)
				const webSearchCalls = json.output.filter(
					(item: any) => item.type === "web_search_call",
				);
				const serverToolUse = billedServerToolUseCount(
					json.usage,
					options?.serverToolUseAlwaysReported,
				);
				if (serverToolUse !== undefined) {
					webSearchCount = serverToolUse;
				} else if (webSearchCalls.length > 0) {
					webSearchCount = webSearchCalls.length;
				}

				// Extract web search citations from OpenAI Responses API format
				// Citations come as annotations in the message content (for display, not pricing)
				if (messageOutput?.content) {
					for (const contentItem of messageOutput.content) {
						if (
							contentItem.annotations &&
							Array.isArray(contentItem.annotations)
						) {
							for (const annotation of contentItem.annotations) {
								if (annotation.type === "url_citation") {
									annotations.push({
										type: "url_citation",
										url_citation: {
											url: annotation.url ?? "",
											title: annotation.title,
											start_index: annotation.start_index,
											end_index: annotation.end_index,
										},
									});
								}
							}
						}
					}
				}
				// Every page the search read (include:["web_search_call.action.sources"]),
				// beyond the ones cited inline.
				const citedUrls = new Set(
					annotations.map((annotation) => annotation.url_citation.url),
				);
				for (const call of webSearchCalls) {
					for (const source of call.action?.sources ?? []) {
						if (
							source?.type !== "url" ||
							typeof source.url !== "string" ||
							citedUrls.has(source.url)
						) {
							continue;
						}
						citedUrls.add(source.url);
						annotations.push({
							type: "url_citation",
							url_citation: { url: source.url },
						});
					}
				}
			} else {
				// Standard OpenAI chat completions format. The log row only
				// stores a single content/reasoning string, so for n > 1 we
				// aggregate every choice into the buffer — otherwise indices
				// > 0 disappear from logs. Tool calls / images stay keyed to
				// choice 0; tools combined with n > 1 streaming is rejected
				// upstream and n > 1 with non-streaming tools is a niche.
				const allChoices = Array.isArray(json.choices) ? json.choices : [];
				toolResults = allChoices[0]?.message?.tool_calls ?? null;

				let aggregatedContent = "";
				let aggregatedReasoning = "";
				let hasContent = false;
				let hasReasoning = false;
				for (const choice of allChoices) {
					const cContent = choice?.message?.content;
					if (typeof cContent === "string") {
						aggregatedContent += cContent;
						hasContent = true;
					}
					const cReasoning =
						choice?.message?.reasoning ??
						choice?.message?.reasoning_content ??
						extractReasoningDetailsText(choice?.message?.reasoning_details) ??
						null;
					if (typeof cReasoning === "string" && cReasoning.length > 0) {
						aggregatedReasoning += cReasoning;
						hasReasoning = true;
					}
				}
				content = hasContent ? aggregatedContent : null;
				reasoningContent = hasReasoning ? aggregatedReasoning : null;
				refusal = aggregateChoiceRefusal(allChoices);
				finishReason = allChoices[0]?.finish_reason ?? null;

				// Map non-standard finish reasons to OpenAI-compatible values
				if (finishReason === "end_turn") {
					finishReason = "stop";
				} else if (finishReason === "abort") {
					logger.warn("Upstream sent abort finish_reason", {
						provider: usedProvider,
						model: usedModel,
						responseModel: json.model,
						responseId: json.id,
						finishReason: json.choices?.[0]?.finish_reason,
						nativeFinishReason: json.choices?.[0]?.native_finish_reason,
						usage: json.usage,
					});
					// "abort" is an upstream-initiated interruption, not a client
					// cancellation, so it counts as an upstream error.
					finishReason = "upstream_error";
				} else if (finishReason === "tool_use") {
					finishReason = "tool_calls";
				} else if (finishReason === "model_length") {
					finishReason = "length";
				} else if (finishReason === "sensitive") {
					finishReason = "content_filter";
				}

				// ZAI-specific fix for incorrect finish_reason in tool response scenarios
				// Only for models that were failing tests: glm-4.5-airx and glm-4.5-flash
				if (
					usedProvider === "zai" &&
					finishReason === "tool_calls" &&
					messages.length > 0
				) {
					const lastMessage = messages[messages.length - 1];
					const externalId = json.model;

					// Only apply to specific failing models and only when last message was a tool result
					if (
						(externalId === "glm-4.5-airx" || externalId === "glm-4.5-flash") &&
						lastMessage?.role === "tool"
					) {
						// Check if the response actually contains new tool calls that should be prevented
						const hasNewToolCalls =
							json.choices?.[0]?.message?.tool_calls?.length > 0;
						if (hasNewToolCalls) {
							finishReason = "stop";
							// Also update JSON to match
							if (json.choices?.[0]) {
								json.choices[0].finish_reason = "stop";
								delete json.choices[0].message.tool_calls;
							}
						}
					}
				}

				// Standard OpenAI-style token parsing
				promptTokens = json.usage?.prompt_tokens ?? null;
				completionTokens = json.usage?.completion_tokens ?? null;
				reasoningTokens =
					json.usage?.reasoning_tokens ??
					json.usage?.completion_tokens_details?.reasoning_tokens ??
					null;
				cachedTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? null;
				totalTokens =
					json.usage?.total_tokens ??
					(promptTokens !== null && completionTokens !== null
						? promptTokens + completionTokens
						: null);
				// GPT-5.6+ bills prompt-cache writes at 1.25x and reports them in
				// `cache_write_tokens` (a subset of prompt_tokens, like cached_tokens).
				const chatCacheWrite =
					json.usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
				if (chatCacheWrite > 0) {
					cacheCreationTokens = chatCacheWrite;
				}

				// Extract images from OpenAI-format response (including Gemini via gateway)
				if (json.choices?.[0]?.message?.images) {
					images = json.choices[0].message.images;
				}

				// Extract web search citations from OpenAI Chat Completions format
				// For search models, citations come in message.annotations
				// Count as 1 search per request if any citations are present (billed per request, not per citation)
				const messageAnnotations =
					json.choices?.[0]?.message?.annotations ?? [];
				let hasSearchCitations = false;
				for (const annotation of messageAnnotations) {
					if (annotation.type === "url_citation") {
						hasSearchCitations = true;
						annotations.push({
							type: "url_citation",
							url_citation: {
								url: annotation.url_citation?.url ?? annotation.url ?? "",
								title: annotation.url_citation?.title ?? annotation.title,
								start_index:
									annotation.url_citation?.start_index ??
									annotation.start_index,
								end_index:
									annotation.url_citation?.end_index ?? annotation.end_index,
							},
						});
					}
				}
				if (hasSearchCitations) {
					webSearchCount = 1; // Search models bill per request, not per citation
				}

				// ZAI returns the sources (requested with search_result) in a
				// top-level `web_search` array. A request runs one billed search,
				// however many sources it returns.
				if (usedProvider === "zai") {
					const webSearchResults =
						json.web_search ?? json.choices?.[0]?.message?.web_search ?? null;
					if (webSearchResults && Array.isArray(webSearchResults)) {
						webSearchCount = 1;
						for (const result of webSearchResults) {
							annotations.push({
								type: "url_citation",
								url_citation: {
									url: result.link ?? result.url ?? "",
									title: result.title,
								},
							});
						}
					} else if (webSearchRequested) {
						webSearchCount = 1;
					}
				}
			}
			break;
	}

	if (splitTaggedReasoning && typeof content === "string") {
		const splitContent = splitReasoningFromTaggedContent(content);
		if (splitContent.reasoningContent) {
			content = splitContent.content;
			reasoningContent ??= splitContent.reasoningContent;
		}
	}

	// For non-reasoning models that return their answer in reasoning_content,
	// move reasoning to content so the response is visible.
	if (!supportsReasoning && !content && reasoningContent) {
		content = reasoningContent;
		reasoningContent = null;
	}

	// Arrow draws in text; its answer also carries the drawing as an image.
	if (usedProvider === "quiver") {
		images = extractSvgImages(content);
	}

	// Tool-use prompt tokens sit outside prompt + completion + reasoning, so keep
	// them out of the reasoning-consistency check (otherwise toolUse == reasoning
	// would double-count reasoning into completionTokens)
	completionTokens = normalizeCompletionTokens(
		promptTokens,
		completionTokens,
		reasoningTokens,
		totalTokens === null ? null : totalTokens - toolUsePromptTokens,
	);

	return {
		content,
		refusal,
		refusalBeforeContent,
		reasoningContent,
		reasoningDetails,
		messagePhase,
		messageBeforeToolCalls,
		messageItems,
		reasoningContext,
		finishReason: failedChoice ? "upstream_error" : finishReason,
		firstChoiceFinishReason: finishReason,
		rawFinishReason:
			typeof rawFinishReason === "string" ? rawFinishReason : finishReason,
		promptTokens,
		completionTokens,
		totalTokens,
		reasoningTokens,
		cachedTokens,
		cacheCreationTokens,
		cacheCreation5mTokens,
		cacheCreation1hTokens,
		imageInputTokens,
		imageOutputTokens,
		audioInputTokens,
		cachedAudioInputTokens,
		svgAuthorUsage,
		toolResults,
		anthropicNativeBlocks,
		anthropicContent,
		anthropicSafeguardResults,
		images: readResponseImages(images),
		annotations: annotations.length > 0 ? annotations : null,
		searchResults: searchResults.length > 0 ? searchResults : null,
		webSearchCount: webSearchCount > 0 ? webSearchCount : null,
	};
}
