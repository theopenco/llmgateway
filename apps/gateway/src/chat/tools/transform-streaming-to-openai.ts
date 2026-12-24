import {
	buildGoogleReasoningDetails,
	type AnthropicThinkingBlock,
	type GoogleThoughtSignatureState,
	isAnthropicServerToolBlock,
	isForwardedServerToolName,
	sealAnthropicThinkingBlock,
	toAnthropicReasoningDetail,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getProviderDefinition } from "@llmgateway/models";

import { extractBedrockSafeguardResults } from "./anthropic-safeguards.js";
import { calculatePromptTokensFromMessages } from "./calculate-prompt-tokens.js";
import { extractImages, isGoogleOutputImagePart } from "./extract-images.js";
import { extractSvgImages } from "./extract-svg-images.js";
import {
	adjustGoogleCandidateTokens,
	extractBedrockCacheCreationDetails,
} from "./extract-token-usage.js";
import { mapFinishReasonToOpenai } from "./map-finish-reason-to-openai.js";
import { normalizeMistralContent } from "./mistral-content.js";
import { toOpenAiAnnotations } from "./openai-annotations.js";
import { buildEncryptedReasoningDetail } from "./reasoning-details.js";
import { transformOpenaiStreaming } from "./transform-openai-streaming.js";

import type { Annotation, SearchResult, StreamingDelta } from "./types.js";
import type { AnthropicNativeBlock, Provider } from "@llmgateway/models";

function normalizeAnthropicUsage(usage: any): any {
	if (!usage || typeof usage !== "object") {
		return null;
	}
	const hasInputUsage =
		usage.input_tokens !== undefined ||
		usage.cache_creation_input_tokens !== undefined ||
		usage.cache_read_input_tokens !== undefined;
	const outputTokens = usage.output_tokens;
	if (!hasInputUsage && outputTokens === undefined) {
		return null;
	}

	const inputTokens = hasInputUsage ? (usage.input_tokens ?? 0) : null;
	const cacheCreation = hasInputUsage
		? (usage.cache_creation_input_tokens ?? 0)
		: null;
	const cacheRead = hasInputUsage ? (usage.cache_read_input_tokens ?? 0) : null;
	const promptTokens = hasInputUsage
		? (inputTokens ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0)
		: null;
	const normalizedUsage: Record<string, any> = {
		...(promptTokens !== null && { prompt_tokens: promptTokens }),
		...(outputTokens !== undefined && { completion_tokens: outputTokens }),
		...(promptTokens !== null &&
			outputTokens !== undefined && {
				total_tokens: promptTokens + outputTokens,
			}),
		...(cacheRead !== null &&
			cacheCreation !== null &&
			(cacheRead > 0 || cacheCreation > 0) && {
				prompt_tokens_details: {
					cached_tokens: cacheRead,
					...(cacheCreation > 0 && {
						cache_write_tokens: cacheCreation,
						cache_creation_tokens: cacheCreation,
					}),
				},
			}),
	};
	return normalizedUsage;
}

/**
 * Per-stream accumulator for Anthropic's server tool calls, keyed by content
 * block index. The call input arrives as `input_json_delta` chunks, so the
 * `server_tool_use` block is emitted at its `content_block_stop`; its result
 * block is forwarded only when the call was.
 */
export type AnthropicToolSearchState = Map<
	number,
	{ block: AnthropicNativeBlock; input: string; emitted: boolean }
>;

type PendingServerToolCall =
	AnthropicToolSearchState extends Map<number, infer V> ? V : never;

/** The call block with its streamed input, marked as forwarded. */
function completeServerToolCall(
	call: PendingServerToolCall,
): AnthropicNativeBlock {
	call.emitted = true;
	let input: unknown = call.block.input ?? {};
	if (call.input) {
		try {
			input = JSON.parse(call.input);
		} catch {
			// A truncated input is not worth failing the stream over.
		}
	}
	return { ...call.block, input };
}

/**
 * Per-stream thinking text keyed by content block index. The signature that
 * completes a block arrives after its text, and the emitted detail must carry
 * both for a client to replay it.
 */
export type AnthropicThinkingTextState = Map<number, string>;

function signedThinkingChunk(
	provider: Provider,
	model: string,
	block: AnthropicThinkingBlock,
	blockIndex: number,
) {
	return {
		id: `chatcmpl-${Date.now()}`,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [
			{
				index: 0,
				delta: {
					reasoning_details: [
						toAnthropicReasoningDetail(
							sealAnthropicThinkingBlock(provider, block),
							blockIndex,
						),
					],
					role: "assistant",
				},
				finish_reason: null,
			},
		],
	};
}

function takeThinkingText(
	state: AnthropicThinkingTextState | undefined,
	index: number,
): string {
	const text = state?.get(index) ?? "";
	state?.delete(index);
	return text;
}

export interface StreamNoticeState {
	/** The unknown-provider fallback was logged for this stream. */
	unknownProvider?: boolean;
}

export function transformStreamingToOpenai(
	usedProvider: Provider,
	usedModel: string,
	data: any,
	messages: any[],
	serverToolUseIndices?: Set<number>,
	supportsReasoning = true,
	toolSearchState?: AnthropicToolSearchState,
	toolCallChoiceIndices?: Set<number>,
	options?: {
		cacheThoughtSignatures?: boolean;
		googleThoughtSignatureState?: Map<number, GoogleThoughtSignatureState>;
		googleToolCallIndices?: Map<number, number>;
		anthropicThinkingText?: AnthropicThinkingTextState;
		/**
		 * Provider whose replay the thinking signatures are sealed for, when it
		 * differs from the response format (Claude on AWS Bedrock).
		 */
		thinkingProvider?: Provider;
		/** One object per stream: keeps its notices to one log line each. */
		streamNotices?: StreamNoticeState;
	},
): any {
	const thinkingText = options?.anthropicThinkingText;
	const thinkingProvider = options?.thinkingProvider ?? usedProvider;
	let transformedData = data;

	const isKnownNonRenderableAwsBedrockDelta = (delta: any): boolean => {
		if (!delta || typeof delta !== "object") {
			return false;
		}

		if (delta.toolResult || delta.citation || delta.image) {
			return true;
		}

		if (delta.reasoningContent) {
			const reasoningContent = delta.reasoningContent;
			return (
				typeof reasoningContent === "object" &&
				reasoningContent !== null &&
				!reasoningContent.text
			);
		}

		return false;
	};

	// Airside carriers are DB-only, OpenAI-compatible providers.
	switch (getProviderDefinition(usedProvider) ? usedProvider : "custom") {
		case "anthropic":
		case "vertex-anthropic":
		case "azure-anthropic": {
			const usage = data.message?.usage ?? data.usage;
			if (data.type === "message_start") {
				transformedData = {
					id: data.message?.id ?? data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (data.type === "content_block_delta" && data.delta?.text) {
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								content: data.delta.text,
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_delta" &&
				data.delta?.type === "thinking_delta" &&
				data.delta?.thinking
			) {
				thinkingText?.set(
					data.index,
					(thinkingText.get(data.index) ?? "") + data.delta.thinking,
				);
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								reasoning: data.delta.thinking,
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_delta" &&
				data.delta?.type === "signature_delta" &&
				typeof data.delta.signature === "string"
			) {
				transformedData = signedThinkingChunk(
					thinkingProvider,
					usedModel,
					{
						type: "thinking",
						thinking: takeThinkingText(thinkingText, data.index),
						signature: data.delta.signature,
					},
					data.index,
				);
			} else if (
				data.type === "content_block_start" &&
				data.content_block?.type === "redacted_thinking" &&
				typeof data.content_block.data === "string"
			) {
				transformedData = signedThinkingChunk(
					thinkingProvider,
					usedModel,
					{ type: "redacted_thinking", data: data.content_block.data },
					data.index,
				);
			} else if (
				data.type === "content_block_start" &&
				data.content_block?.type === "server_tool_use"
			) {
				// Track server_tool_use blocks (e.g. web search) so their
				// partial_json deltas are suppressed — these are internal to
				// Anthropic and should not be forwarded as tool_calls.
				if (serverToolUseIndices && data.index !== undefined) {
					serverToolUseIndices.add(data.index);
				}
				// Calls to a forwarded server tool are replayable. Their input
				// streams in, so the block is emitted at its content_block_stop.
				if (
					toolSearchState &&
					data.index !== undefined &&
					isForwardedServerToolName(data.content_block.name)
				) {
					toolSearchState.set(data.index, {
						block: { ...data.content_block },
						input: "",
						emitted: false,
					});
				}
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_start" &&
				data.content_block?.type === "tool_use"
			) {
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: data.index ?? 0,
										id: data.content_block.id,
										type: "function",
										function: {
											name: data.content_block.name,
											arguments: "",
										},
									},
								],
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_delta" &&
				(data.delta?.type === "input_json_delta" ||
					data.delta?.partial_json !== undefined)
			) {
				// input_json_delta carries the tool-call arguments. The first delta
				// of a tool_use block often has an empty partial_json (""), so match
				// on the delta type rather than the truthiness of partial_json.
				const partialJson = data.delta.partial_json ?? "";
				// Skip partial_json deltas for server_tool_use blocks (e.g. web search)
				if (
					serverToolUseIndices &&
					data.index !== undefined &&
					serverToolUseIndices.has(data.index)
				) {
					const pendingSearch = toolSearchState?.get(data.index);
					if (pendingSearch) {
						pendingSearch.input += partialJson;
					}
					transformedData = {
						id: data.id ?? `chatcmpl-${Date.now()}`,
						object: "chat.completion.chunk",
						created: data.created ?? Math.floor(Date.now() / 1000),
						model: usedModel,
						choices: [
							{
								index: 0,
								delta: {
									role: "assistant",
								},
								finish_reason: null,
							},
						],
						usage: normalizeAnthropicUsage(usage),
					};
				} else {
					transformedData = {
						id: data.id ?? `chatcmpl-${Date.now()}`,
						object: "chat.completion.chunk",
						created: data.created ?? Math.floor(Date.now() / 1000),
						model: usedModel,
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [
										{
											index: data.index ?? 0,
											function: {
												arguments: partialJson,
											},
										},
									],
									role: "assistant",
								},
								finish_reason: null,
							},
						],
						usage: normalizeAnthropicUsage(usage),
					};
				}
			} else if (
				data.type === "content_block_start" &&
				data.content_block?.type !== "server_tool_use" &&
				isAnthropicServerToolBlock(data.content_block)
			) {
				// A server tool result (tool search, web search, web fetch) has no
				// OpenAI representation, so forward it verbatim for the
				// /v1/messages layer to re-emit, after its call if that has not
				// gone out yet. A result whose call was not forwarded is dropped.
				const resultBlock = data.content_block;
				const call = toolSearchState
					? [...toolSearchState.values()].find(
							(pending) => pending.block.id === resultBlock.tool_use_id,
						)
					: undefined;
				const nativeBlocks: AnthropicNativeBlock[] = [];
				if (call && !call.emitted) {
					nativeBlocks.push(completeServerToolCall(call));
				}
				if (call) {
					nativeBlocks.push({ ...resultBlock });
				}
				// Web search results double as url_citation annotations for chat
				// completions clients. A failed search carries an error object
				// instead of a result array.
				const annotations: Annotation[] = [];
				if (
					resultBlock.type === "web_search_tool_result" &&
					Array.isArray(resultBlock.content)
				) {
					for (const result of resultBlock.content) {
						if (result.type === "web_search_result") {
							annotations.push({
								type: "url_citation",
								url_citation: {
									url: result.url ?? "",
									title: result.title,
								},
							});
						}
					}
				}
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								...(annotations.length > 0 && { annotations }),
								...(nativeBlocks.length > 0 && {
									anthropic_native_blocks: nativeBlocks,
								}),
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_start" &&
				data.content_block?.type === "text" &&
				serverToolUseIndices !== undefined &&
				serverToolUseIndices.size > 0
			) {
				// After a server tool call Anthropic answers in several text blocks,
				// each with its own citations. Mark where one starts so the
				// /v1/messages layer keeps them apart.
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								anthropic_text_block_start: true,
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_delta" &&
				data.delta?.type === "citations_delta" &&
				data.delta.citation
			) {
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								anthropic_citation: data.delta.citation,
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (
				data.type === "content_block_stop" &&
				toolSearchState?.get(data.index)?.emitted === false
			) {
				// The call's input is complete: forward it now, so it survives a
				// turn that ends before its result (a parallel client tool call,
				// pause_turn, max_tokens).
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								anthropic_native_blocks: [
									completeServerToolCall(toolSearchState.get(data.index)!),
								],
							},
							finish_reason: null,
						},
					],
				};
			} else if (
				data.type === "content_block_start" ||
				data.type === "content_block_stop"
			) {
				// Text/thinking/redacted_thinking blocks open with a
				// content_block_start and close with a content_block_stop. Neither
				// carries renderable content or usage (that arrives in the
				// content_block_delta and message_delta chunks), so drop them
				// instead of forwarding an empty assistant delta.
				return null;
			} else if (
				data.type === "message_delta" &&
				(data.delta?.stop_reason ||
					(Array.isArray(data.delta?.safeguard_results) &&
						data.delta.safeguard_results.length > 0))
			) {
				const stopReason = data.delta.stop_reason;
				// Server-side safeguard verdicts (Claude Code auto mode) ride on the
				// final message_delta; carry them for the /v1/messages layer.
				const safeguardResults = data.delta.safeguard_results;
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								...(Array.isArray(safeguardResults) &&
									safeguardResults.length > 0 && {
										anthropic_safeguard_results: safeguardResults,
									}),
							},
							finish_reason: stopReason
								? mapFinishReasonToOpenai(stopReason, usedProvider)
								: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (data.type === "message_stop" || data.stop_reason) {
				// message_stop carries no stop_reason; the terminal reason was
				// already emitted from the preceding message_delta. Mapping it to
				// "stop" sent a second finish_reason that overrode "tool_calls" for
				// clients that take the last one. When no message_delta carried a
				// reason, chat.ts synthesizes the finish chunk at stream end.
				const stopReason = data.stop_reason;
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
							},
							finish_reason: stopReason
								? mapFinishReasonToOpenai(stopReason, usedProvider)
								: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (data.delta?.text) {
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								content: data.delta.text,
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			} else if (data.type === "ping") {
				return null;
			} else {
				logger.warn("[streaming] Unrecognized Anthropic chunk", {
					provider: usedProvider,
					model: usedModel,
					type: data.type,
					deltaType: data.delta?.type,
					dataKeys: Object.keys(data),
				});
				transformedData = {
					id: data.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: data.created ?? Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
							},
							finish_reason: null,
						},
					],
					usage: normalizeAnthropicUsage(usage),
				};
			}
			break;
		}

		case "google-ai-studio":
		case "google-vertex":
		case "quartz": {
			const buildUsage = (
				usageMetadata: any | undefined,
				messagesForFallback: any[],
			) => {
				if (!usageMetadata) {
					return null;
				}

				const promptTokenCount =
					typeof usageMetadata.promptTokenCount === "number" &&
					usageMetadata.promptTokenCount > 0
						? usageMetadata.promptTokenCount
						: calculatePromptTokensFromMessages(messagesForFallback);

				const rawCandidates = usageMetadata.candidatesTokenCount ?? 0;

				const reasoningTokenCount = usageMetadata.thoughtsTokenCount ?? 0;

				// Tool-use prompt tokens sit in totalTokenCount, not in candidates.
				const toolUsePromptTokenCount =
					usageMetadata.toolUsePromptTokenCount ?? 0;

				// Adjust for inconsistent Google API behavior where
				// candidatesTokenCount may already include thoughtsTokenCount
				const adjustedCandidates = adjustGoogleCandidateTokens(
					rawCandidates,
					reasoningTokenCount,
					promptTokenCount,
					usageMetadata.totalTokenCount,
					toolUsePromptTokenCount,
				);

				// completionTokenCount includes reasoning for correct totals
				const completionTokenCount = adjustedCandidates + reasoningTokenCount;

				// Extract cached tokens from Google's implicit caching
				const cachedContentTokenCount =
					usageMetadata.cachedContentTokenCount ?? 0;

				const totalTokenCount =
					promptTokenCount + completionTokenCount + toolUsePromptTokenCount;

				const usage: any = {
					prompt_tokens: promptTokenCount,
					completion_tokens: completionTokenCount,
					total_tokens: totalTokenCount,
				};

				if (reasoningTokenCount) {
					usage.reasoning_tokens = reasoningTokenCount;
				}

				// Include cached tokens in OpenAI-compatible format
				if (cachedContentTokenCount > 0) {
					usage.prompt_tokens_details = {
						cached_tokens: cachedContentTokenCount,
					};
				}

				// I am exposing this google-specific metric under a provider-specific namespace
				// please remove it if you don't need it :)
				usage._provider_google = {
					tool_use_prompt_tokens: toolUsePromptTokenCount,
				};

				return usage;
			};

			const hasCandidatesArray = Array.isArray(data.candidates);
			const firstCandidate = hasCandidatesArray
				? data.candidates[0]
				: undefined;

			// Google streams may end with a usage-only chunk (usageMetadata +
			// modelVersion/responseId, no candidates) — that's expected, not an error.
			const isUsageOnlyChunk =
				(!data.candidates || data.candidates.length === 0) &&
				!!data.usageMetadata;

			if (
				(!data.candidates || data.candidates.length === 0) &&
				!data.promptFeedback?.blockReason &&
				!isUsageOnlyChunk
			) {
				logger.error(
					"[transform-streaming-to-openai] Google streaming chunk missing candidates",
					{
						hasCandidates: !!data.candidates,
						candidatesLength: data.candidates?.length ?? 0,
						hasPromptFeedback: !!data.promptFeedback,
						promptBlockReason: data.promptFeedback?.blockReason,
						dataKeys: Object.keys(data),
					},
				);
			}

			const candidates: any[] = hasCandidatesArray ? data.candidates : [];

			let anyHasContent = false;

			const choices: any[] = candidates.map((candidate, candidateIdx) => {
				const parts: any[] = candidate?.content?.parts ?? [];

				const textParts = parts.filter(
					(part) => typeof part.text === "string" && !part.thought,
				);
				const thoughtParts = parts.filter(
					(part) => part.thought && typeof part.text === "string",
				);
				const hasImages = parts.some(isGoogleOutputImagePart);
				const hasFunctionCalls = parts.some((part) => part.functionCall);

				const hasThoughtSignature = parts.some(
					(part) => part.thoughtSignature ?? part.thought_signature,
				);

				const hasAnyContent =
					textParts.length ||
					thoughtParts.length ||
					hasImages ||
					hasFunctionCalls ||
					hasThoughtSignature;

				if (hasAnyContent) {
					anyHasContent = true;
				}

				const delta: StreamingDelta & { provider_extra?: any } = {
					role: "assistant",
				};

				const candidateIndex = candidate.index ?? candidateIdx;
				const signatureState = options?.googleThoughtSignatureState?.get(
					candidateIndex,
				) ?? { textOffset: 0, index: 0 };
				options?.googleThoughtSignatureState?.set(
					candidateIndex,
					signatureState,
				);
				const details = buildGoogleReasoningDetails(parts, signatureState);
				if (details.length > 0) {
					delta.reasoning_details = details;
				}

				if (textParts.length) {
					delta.content = textParts.map((p) => p.text as string).join("");
				}

				if (thoughtParts.length) {
					delta.reasoning = thoughtParts.map((p) => p.text as string).join("");
				}

				if (hasImages) {
					delta.images = extractImages(data, "google-ai-studio");
				}

				const toolCalls: any[] = [];
				let toolCallIndex =
					options?.googleToolCallIndices?.get(candidateIndex) ?? 0;
				const thoughtSignatures: string[] = [];

				parts.forEach((part, partIndex) => {
					const sig: string | undefined =
						part.thoughtSignature ?? part.thought_signature;

					// Check for unrecognized part types
					const isKnownPartType =
						(typeof part.text === "string" || part.functionCall) ??
						part.inlineData ??
						part.thoughtSignature ??
						part.thought_signature;

					if (!isKnownPartType) {
						logger.warn("[streaming] Unrecognized Google part type", {
							provider: usedProvider,
							model: usedModel,
							partIndex,
							partKeys: Object.keys(part),
						});
					}

					if (part.functionCall) {
						// The id doubles as the `thought_signature:<id>` Redis key, so it
						// MUST be globally unique — a name+timestamp id collides whenever
						// two callers invoke the same tool in the same millisecond, and
						// replaying a call with another call's signature makes Gemini
						// reject the turn ("Corrupted thought signature").
						const toolCallId = `${part.functionCall.name}_${shortid(24)}`;
						toolCalls.push({
							id: toolCallId,
							type: "function",
							index: toolCallIndex++,
							function: {
								name: part.functionCall.name,
								arguments: JSON.stringify(part.functionCall.args ?? {}),
							},
							// provider-specific metadata we re-inject the signature later
							// this is following the latest Google tool call schema
							// as long as we need a response, sending back the signature is required
							// it represents the thought process that led to the tool call
							extra_content: sig
								? { google: { thought_signature: sig } }
								: undefined,
							provider_extra: sig
								? {
										google: {
											thought_signature: sig,
										},
									}
								: undefined,
						});

						// Cache thoughtSignature in Redis for server-side retrieval in multi-turn conversations
						// This is especially important when OpenAI SDKs don't preserve extra_content/provider_extra
						if (sig && options?.cacheThoughtSignatures !== false) {
							redisClient
								.setex(
									`thought_signature:${toolCallId}`,
									86400, // 1 day expiration
									sig,
								)
								.catch((err) => {
									logger.error(
										"Failed to cache thought_signature in streaming transform",
										{ err },
									);
								});
						}
					}

					if (sig) {
						thoughtSignatures.push(sig);
					}
				});

				// Google sends complete calls in separate chunks; part indices restart
				// in each chunk, but OpenAI clients accumulate calls by stream index.
				options?.googleToolCallIndices?.set(candidateIndex, toolCallIndex);
				if (toolCalls.length > 0) {
					(delta as any).tool_calls = toolCalls;
				}

				if (thoughtSignatures.length > 0) {
					delta.provider_extra = {
						...(delta.provider_extra ?? {}),
						google: {
							...(delta.provider_extra?.google ?? {}),
							thought_signatures: thoughtSignatures,
						},
					};
				}

				// Extract grounding metadata citations for web search
				const groundingMetadata = candidate.groundingMetadata;
				if (groundingMetadata?.groundingChunks) {
					const annotationsList: Annotation[] = [];
					for (const chunk of groundingMetadata.groundingChunks) {
						if (chunk.web) {
							annotationsList.push({
								type: "url_citation",
								url_citation: {
									url: chunk.web.uri ?? "",
									title: chunk.web.title,
								},
							});
						}
					}
					if (annotationsList.length > 0) {
						delta.annotations = annotationsList;
					}
				}

				return {
					index:
						typeof candidate.index === "number"
							? candidate.index
							: candidateIdx,
					delta,
					finish_reason:
						candidate.finishReason === undefined
							? null
							: mapFinishReasonToOpenai(
									candidate.finishReason,
									usedProvider,
									toolCalls.length > 0,
									data.promptFeedback?.blockReason,
								),
				};
			});

			if (anyHasContent) {
				transformedData = {
					id: data.responseId ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices,
					usage: buildUsage(data.usageMetadata, messages),
				};
			} else if (
				data.promptFeedback?.blockReason ||
				firstCandidate?.finishReason
			) {
				const promptBlockReason: string | undefined =
					data.promptFeedback?.blockReason;

				const finishChoices = candidates.length
					? candidates.map((candidate, candidateIdx) => {
							const candidateParts: any[] = candidate?.content?.parts ?? [];
							const candidateHasFunctionCalls = candidateParts.some(
								(part) => part.functionCall,
							);
							const finishReason = candidate.finishReason as string | undefined;

							return {
								index:
									typeof candidate.index === "number"
										? candidate.index
										: candidateIdx,
								delta: { role: "assistant" },
								finish_reason: mapFinishReasonToOpenai(
									finishReason,
									usedProvider,
									candidateHasFunctionCalls,
									promptBlockReason,
								),
							};
						})
					: [
							{
								index: 0,
								delta: { role: "assistant" },
								finish_reason: mapFinishReasonToOpenai(
									firstCandidate?.finishReason,
									usedProvider,
									false,
									promptBlockReason,
								),
							},
						];

				transformedData = {
					id: data.responseId ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: finishChoices,
					usage: buildUsage(data.usageMetadata, messages),
				};
			} else {
				if (!isUsageOnlyChunk) {
					logger.warn("[streaming] Google chunk with no content", {
						provider: usedProvider,
						model: usedModel,
						hasCandidates: hasCandidatesArray,
						candidatesCount: candidates.length,
						firstCandidateKeys: firstCandidate
							? Object.keys(firstCandidate)
							: [],
						hasContentParts: !!(firstCandidate?.content?.parts?.length > 0),
						partsCount: firstCandidate?.content?.parts?.length ?? 0,
						hasUsageMetadata: !!data.usageMetadata,
						dataKeys: Object.keys(data),
					});
				}
				transformedData = {
					id: data.responseId ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: firstCandidate?.index ?? 0,
							delta: { role: "assistant" },
							finish_reason: null,
						},
					],
					usage: buildUsage(data.usageMetadata, messages),
				};
			}

			break;
		}

		case "azure":
		case "sakana":
		case "meta":
		case "meta-contributor":
		case "aws-mantle":
		case "quiver":
		case "perplexity":
		case "openai": {
			// Perplexity's Agent API streams the same `response.*` events, so it
			// shares this case. Mappings still on Sonar's chat/completions send
			// untyped chunks and fall through to the OpenAI-compatible path at the
			// end of it.
			//
			// Azure precedes every stream with a prompt-filter-only chunk that has
			// empty id/object/model and no choices. The default OpenAI fallback
			// path passes the empty values through and breaks downstream
			// hasOpenAIFormat checks. Drop it — if any prompt filter actually
			// fires, Azure surfaces it via a content_filter error/finish_reason.
			// Responses API events also lack top-level id/object/choices/usage
			// but always carry a `type` field, so guard against dropping them.
			if (
				usedProvider === "azure" &&
				!data.type &&
				!data.id &&
				!data.object &&
				(!data.choices || data.choices.length === 0) &&
				!data.usage
			) {
				transformedData = null;
				break;
			}
			if (data.type) {
				switch (data.type) {
					// The two `response.reasoning.search_*` events are Perplexity's
					// search progress; the sources themselves arrive in full on the
					// matching response.output_item.done below.
					case "keepalive":
					case "response.reasoning.search_queries":
					case "response.reasoning.search_results":
						transformedData = null;
						break;

					case "response.created":
					case "response.in_progress":
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: { role: "assistant" },
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;

					case "response.output_item.added": {
						// Check if this is a function_call item
						const item = data.item;
						if (item?.type === "function_call") {
							// First chunk for function call - emit id, type, name
							transformedData = {
								id: data.response?.id ?? `chatcmpl-${Date.now()}`,
								object: "chat.completion.chunk",
								created:
									data.response?.created_at ?? Math.floor(Date.now() / 1000),
								model: usedModel,
								choices: [
									{
										index: 0,
										delta: {
											tool_calls: [
												{
													index: data.output_index ?? 0,
													id: item.call_id ?? `call_${Date.now()}`,
													type: "function",
													function: {
														name: item.name ?? "",
														arguments: "",
													},
												},
											],
											role: "assistant",
										},
										finish_reason: null,
									},
								],
								usage: null,
							};
						} else {
							transformedData = {
								id: data.response?.id ?? `chatcmpl-${Date.now()}`,
								object: "chat.completion.chunk",
								created:
									data.response?.created_at ?? Math.floor(Date.now() / 1000),
								model: usedModel,
								choices: [
									{
										index: 0,
										delta: {
											role: "assistant",
											// Mark the start of each upstream message output item so
											// the Responses translator can preserve exact item
											// boundaries (e.g. two commentary messages split by a
											// tool call), along with the item's phase.
											...(item?.type === "message" && {
												message_start: true,
											}),
											...(item?.type === "message" &&
												typeof item.phase === "string" && {
													phase: item.phase,
												}),
										},
										finish_reason: null,
									},
								],
								usage: null,
							};
						}
						break;
					}
					case "response.output_item.done":
					case "response.content_part.done":
					case "response.output_text.done":
					case "response.refusal.done":
					case "response.reasoning_summary_text.done":
					case "response.reasoning_summary_part.done":
					case "response.reasoning_text.done":
					case "response.web_search_call.in_progress":
					case "response.web_search_call.searching":
					case "response.web_search_call.completed": {
						// A completed reasoning item may carry encrypted reasoning
						// (store:false + include:["reasoning.encrypted_content"]).
						// Surface it as a reasoning_details delta so clients can replay
						// it on later turns to preserve reasoning across calls.
						const doneItem = data.item;
						// Perplexity delivers every source at once in a
						// `search_results` item. Emit them both as annotations and as
						// a top-level `search_results` chunk field, which is where
						// Sonar put them and where callers read the dates from.
						const doneSearchResults: SearchResult[] =
							data.type === "response.output_item.done" &&
							doneItem?.type === "search_results" &&
							Array.isArray(doneItem.results)
								? doneItem.results
										.filter(
											(result: { url?: unknown }) =>
												typeof result?.url === "string",
										)
										.map((result: SearchResult) => ({
											url: result.url,
											...(result.title && { title: result.title }),
											...(result.snippet && { snippet: result.snippet }),
											...(result.date && { date: result.date }),
											...(result.last_updated && {
												last_updated: result.last_updated,
											}),
											...(result.source && { source: result.source }),
										}))
								: [];
						const searchAnnotations: Annotation[] = doneSearchResults.map(
							(result) => ({
								type: "url_citation",
								url_citation: {
									url: result.url,
									title: result.title,
									date: result.date,
									last_updated: result.last_updated,
								},
							}),
						);
						// OpenAI lists every page a search read on the finished call
						// (include:["web_search_call.action.sources"]).
						if (
							data.type === "response.output_item.done" &&
							doneItem?.type === "web_search_call" &&
							Array.isArray(doneItem.action?.sources)
						) {
							for (const source of doneItem.action.sources) {
								if (source?.type === "url" && typeof source.url === "string") {
									searchAnnotations.push({
										type: "url_citation",
										url_citation: { url: source.url },
									});
								}
							}
						}
						const svgImages =
							usedProvider === "quiver" &&
							data.type === "response.output_item.done" &&
							doneItem?.type === "message"
								? extractSvgImages(
										doneItem.content
											?.map((part: { text?: string }) => part?.text ?? "")
											.join(""),
									)
								: [];
						const encryptedReasoning =
							data.type === "response.output_item.done" &&
							doneItem?.type === "reasoning" &&
							typeof doneItem.encrypted_content === "string" &&
							doneItem.encrypted_content.length > 0
								? [
										buildEncryptedReasoningDetail(
											doneItem,
											data.output_index ?? 0,
										),
									]
								: null;
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {
										role: "assistant",
										...(searchAnnotations.length > 0 && {
											annotations: searchAnnotations,
										}),
										...(encryptedReasoning && {
											reasoning_details: encryptedReasoning,
										}),
										// Arrow streams a commentary message, then the answer as a
										// fenced SVG block, which must open on its own line.
										...(usedProvider === "quiver" &&
											data.type === "response.output_item.done" &&
											doneItem?.type === "message" &&
											doneItem.phase === "commentary" && {
												content: "\n\n",
											}),
										...(svgImages.length > 0 && { images: svgImages }),
										...(data.type === "response.output_item.done" &&
											doneItem?.type === "message" &&
											typeof doneItem.phase === "string" && {
												phase: doneItem.phase,
											}),
									},
									finish_reason: null,
								},
							],
							...(doneSearchResults.length > 0 && {
								search_results: doneSearchResults,
								citations: doneSearchResults.map((result) => result.url),
							}),
							usage: null,
						};
						break;
					}

					// DeepSeek streams raw reasoning (reasoning_text) instead of a summary.
					case "response.reasoning_summary_part.added":
					case "response.reasoning_summary_text.delta":
					case "response.reasoning_text.delta":
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {
										role: "assistant",
										reasoning: data.delta ?? data.part?.text ?? "",
									},
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;

					case "response.refusal.delta":
						// A refusal goes to `delta.refusal`, never `delta.content`.
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {
										role: "assistant",
										refusal: typeof data.delta === "string" ? data.delta : "",
									},
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;

					case "response.content_part.added":
					case "response.output_text.delta":
					case "response.text.delta": {
						const refusalPart =
							data.type === "response.content_part.added" &&
							data.part?.type === "refusal";
						const partRefusal =
							refusalPart && typeof data.part.refusal === "string"
								? data.part.refusal
								: "";
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: refusalPart
										? {
												role: "assistant",
												...(partRefusal && { refusal: partRefusal }),
											}
										: {
												role: "assistant",
												content: data.delta ?? data.part?.text ?? "",
											},
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;
					}

					case "response.function_call_arguments.delta":
						// Streaming function call arguments from Responses API
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: data.output_index ?? 0,
												function: {
													arguments: data.delta ?? "",
												},
											},
										],
										role: "assistant",
									},
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;

					case "response.function_call_arguments.done":
						// Function call arguments complete - just emit empty delta
						// (id/type/name already sent in output_item.added, args sent in deltas)
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: { role: "assistant" },
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;

					case "response.output_text.annotation.added":
					case "response.output_item.annotations.added":
					case "response.content_part.annotations.added": {
						// Handle web search annotations/citations from OpenAI Responses API.
						// Annotations arrive flat ({type, url, title, ...}) and must be
						// mapped to the chat-completions nested url_citation shape.
						const rawAnnotations = data.annotation
							? [data.annotation]
							: (data.annotations ?? data.part?.annotations ?? []);
						const annotations: Annotation[] = [];
						for (const annotation of rawAnnotations) {
							if (annotation?.type !== "url_citation") {
								continue;
							}
							annotations.push({
								type: "url_citation",
								url_citation: {
									url: annotation.url ?? annotation.url_citation?.url ?? "",
									title: annotation.title ?? annotation.url_citation?.title,
									start_index:
										annotation.start_index ??
										annotation.url_citation?.start_index,
									end_index:
										annotation.end_index ?? annotation.url_citation?.end_index,
								},
							});
						}
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {
										role: "assistant",
										...(annotations.length > 0 && { annotations }),
									},
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;
					}

					case "response.completed": {
						// A response whose output contains function calls must end with
						// finish_reason "tool_calls" — OpenAI-compatible clients key tool
						// execution off the terminal finish reason, not just the deltas.
						const completedWithToolCalls = Array.isArray(data.response?.output)
							? data.response.output.some(
									(item: { type?: string }) => item.type === "function_call",
								)
							: false;
						const responseUsage = data.response?.usage;
						let usage = null;
						if (responseUsage) {
							usage = {
								prompt_tokens: responseUsage.input_tokens ?? 0,
								completion_tokens: responseUsage.output_tokens ?? 0,
								total_tokens: responseUsage.total_tokens ?? 0,
								...(responseUsage.output_tokens_details?.reasoning_tokens && {
									reasoning_tokens:
										responseUsage.output_tokens_details.reasoning_tokens,
								}),
								...(responseUsage.input_tokens_details?.cached_tokens && {
									prompt_tokens_details: {
										cached_tokens:
											responseUsage.input_tokens_details.cached_tokens,
									},
								}),
							};
						}
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {},
									finish_reason: completedWithToolCalls ? "tool_calls" : "stop",
								},
							],
							usage,
							...(typeof data.response?.service_tier === "string" && {
								service_tier: data.response.service_tier,
							}),
							...(typeof data.response?.reasoning?.context === "string" && {
								reasoning_context: data.response.reasoning.context,
							}),
						};
						break;
					}

					case "response.incomplete": {
						const incompleteUsage = data.response?.usage;
						let usage = null;
						if (incompleteUsage) {
							usage = {
								prompt_tokens: incompleteUsage.input_tokens ?? 0,
								completion_tokens: incompleteUsage.output_tokens ?? 0,
								total_tokens: incompleteUsage.total_tokens ?? 0,
								...(incompleteUsage.output_tokens_details?.reasoning_tokens && {
									reasoning_tokens:
										incompleteUsage.output_tokens_details.reasoning_tokens,
								}),
								...(incompleteUsage.input_tokens_details?.cached_tokens && {
									prompt_tokens_details: {
										cached_tokens:
											incompleteUsage.input_tokens_details.cached_tokens,
									},
								}),
							};
						}
						const reason = data.response?.incomplete_details?.reason;
						// Map incomplete reason to appropriate finish_reason
						const mappedFinishReason =
							reason === "content_filter" ? "content_filter" : "incomplete";
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: {},
									finish_reason: mappedFinishReason,
								},
							],
							usage,
							...(typeof data.response?.service_tier === "string" && {
								service_tier: data.response.service_tier,
							}),
							...(typeof data.response?.reasoning?.context === "string" && {
								reasoning_context: data.response.reasoning.context,
							}),
						};
						break;
					}

					default:
						logger.warn("[streaming] Unrecognized OpenAI event type", {
							provider: usedProvider,
							model: usedModel,
							eventType: data.type,
							dataKeys: Object.keys(data),
						});
						transformedData = {
							id: data.response?.id ?? `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created:
								data.response?.created_at ?? Math.floor(Date.now() / 1000),
							model: usedModel,
							choices: [
								{
									index: 0,
									delta: { role: "assistant" },
									finish_reason: null,
								},
							],
							usage: null,
						};
						break;
				}
			} else {
				transformedData = transformOpenaiStreaming(
					data,
					usedModel,
					supportsReasoning,
				);
			}
			break;
		}

		case "aws-bedrock": {
			const eventType = data.__aws_event_type;

			if (eventType === "contentBlockDelta" && data.delta?.text) {
				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								content: data.delta.text,
								role: "assistant",
							},
							finish_reason: null,
						},
					],
				};
			} else if (
				eventType === "contentBlockDelta" &&
				data.delta?.reasoningContent?.text
			) {
				const index = data.contentBlockIndex ?? 0;
				thinkingText?.set(
					index,
					(thinkingText.get(index) ?? "") + data.delta.reasoningContent.text,
				);
				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								reasoning: data.delta.reasoningContent.text,
								role: "assistant",
							},
							finish_reason: null,
						},
					],
				};
			} else if (eventType === "contentBlockStart" && data.start?.toolUse) {
				// Tool use start event contains the tool id and name
				const toolUse = data.start.toolUse;
				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: data.contentBlockIndex ?? 0,
										id: toolUse.toolUseId,
										type: "function",
										function: {
											name: toolUse.name,
											arguments: "",
										},
									},
								],
								role: "assistant",
							},
							finish_reason: null,
						},
					],
				};
			} else if (eventType === "contentBlockDelta" && data.delta?.toolUse) {
				// Tool use delta event contains partial JSON arguments
				// Per OpenAI spec, subsequent chunks omit id/type/name - only index and arguments
				const toolUse = data.delta.toolUse;
				// toolUse.input is a string (partial JSON), not an object
				const args =
					typeof toolUse.input === "string"
						? toolUse.input
						: JSON.stringify(toolUse.input ?? {});
				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: data.contentBlockIndex ?? 0,
										function: {
											arguments: args,
										},
									},
								],
								role: "assistant",
							},
							finish_reason: null,
						},
					],
				};
			} else if (
				eventType === "contentBlockDelta" &&
				typeof data.delta?.reasoningContent?.signature === "string"
			) {
				const index = data.contentBlockIndex ?? 0;
				transformedData = signedThinkingChunk(
					usedProvider,
					usedModel,
					{
						type: "thinking",
						thinking: takeThinkingText(thinkingText, index),
						signature: data.delta.reasoningContent.signature,
					},
					index,
				);
			} else if (
				eventType === "contentBlockDelta" &&
				typeof data.delta?.reasoningContent?.redactedContent === "string"
			) {
				transformedData = signedThinkingChunk(
					usedProvider,
					usedModel,
					{
						type: "redacted_thinking",
						data: data.delta.reasoningContent.redactedContent,
					},
					data.contentBlockIndex ?? 0,
				);
			} else if (
				eventType === "contentBlockDelta" &&
				isKnownNonRenderableAwsBedrockDelta(data.delta)
			) {
				// Bedrock contentBlockDelta is a documented union. Some known members
				// like reasoning signatures, citations, images, or tool results don't
				// have a direct OpenAI chat chunk representation, so we treat them as handled.
				transformedData = null;
			} else if (eventType === "contentBlockStop") {
				transformedData = null;
			} else if (eventType === "messageStart") {
				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
							},
							finish_reason: null,
						},
					],
				};
			} else if (eventType === "messageStop") {
				const stopReason = data.stopReason;
				let finishReason = "stop";
				if (
					stopReason === "max_tokens" ||
					stopReason === "model_context_window_exceeded"
				) {
					finishReason = "length";
				} else if (stopReason === "tool_use") {
					finishReason = "tool_calls";
				} else if (
					stopReason === "content_filtered" ||
					stopReason === "refusal"
				) {
					finishReason = "content_filter";
				}
				// Safeguard verdicts (Claude Code auto mode) arrive on messageStop.
				const safeguardResults = extractBedrockSafeguardResults(
					data.additionalModelResponseFields,
				);

				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: safeguardResults
								? { anthropic_safeguard_results: safeguardResults }
								: {},
							finish_reason: finishReason,
						},
					],
				};
			} else if (eventType === "metadata" && data.usage) {
				const inputTokens = data.usage.inputTokens ?? 0;
				const cacheReadTokens = data.usage.cacheReadInputTokens ?? 0;
				const cacheWriteTokens = data.usage.cacheWriteInputTokens ?? 0;
				const cacheDetails = extractBedrockCacheCreationDetails(data.usage);
				const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
				const hasCacheCreationDetails =
					cacheDetails.cacheCreation5mTokens !== null ||
					cacheDetails.cacheCreation1hTokens !== null;

				transformedData = {
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion.chunk",
					created: Math.floor(Date.now() / 1000),
					model: usedModel,
					choices: [
						{
							index: 0,
							delta: {},
							finish_reason: null,
						},
					],
					usage: {
						prompt_tokens: promptTokens,
						completion_tokens: data.usage.outputTokens ?? 0,
						total_tokens: data.usage.totalTokens ?? 0,
						...((cacheReadTokens > 0 || cacheWriteTokens > 0) && {
							prompt_tokens_details: {
								cached_tokens: cacheReadTokens,
								...(cacheWriteTokens > 0 && {
									cache_write_tokens: cacheWriteTokens,
									cache_creation_tokens: cacheWriteTokens,
								}),
								...(cacheWriteTokens > 0 &&
									hasCacheCreationDetails && {
										cache_creation: {
											ephemeral_5m_input_tokens:
												cacheDetails.cacheCreation5mTokens ??
												Math.max(
													0,
													cacheWriteTokens -
														(cacheDetails.cacheCreation1hTokens ?? 0),
												),
											ephemeral_1h_input_tokens:
												cacheDetails.cacheCreation1hTokens ?? 0,
										},
									}),
							},
						}),
					},
				};
			} else {
				logger.warn("[streaming] Unrecognized AWS Bedrock event type", {
					provider: usedProvider,
					model: usedModel,
					eventType,
					dataKeys: Object.keys(data),
				});
				transformedData = null;
			}
			break;
		}

		case "mistral":
		case "novita":
		case "zai":
		case "groq":
		case "cerebras":
		case "xai":
		case "deepseek":
		case "alibaba":
		case "moonshot":
		case "nebius":
		case "fireworks":
		case "canopywave":
		case "inference.net":
		case "together-ai":
		case "deepinfra":
		case "custom":
		case "bytedance":
		case "minimax":
		case "baidu":
		case "atria":
		case "atlascloud":
		case "cloudflare":
		case "hetzner":
		case "prime-intellect":
		case "xiaomi":
		case "tencent":
		case "vertex-openai":
		case "llmgateway": {
			// Mistral streams thinking models' content as typed chunks; flatten
			// them back to `content` / `reasoning_content` before the shared
			// OpenAI transform sees the delta.
			let openaiStreamData = data;
			if (usedProvider === "mistral" && Array.isArray(data.choices)) {
				openaiStreamData = {
					...data,
					choices: data.choices.map((choice: any) => {
						if (!Array.isArray(choice?.delta?.content)) {
							return choice;
						}
						const normalized = normalizeMistralContent(choice.delta.content);
						return {
							...choice,
							delta: {
								...choice.delta,
								content: normalized.content,
								...(normalized.reasoning && {
									reasoning_content: normalized.reasoning,
								}),
							},
						};
					}),
				};
			}

			// Transform standard OpenAI streaming format with finish reason mapping
			transformedData = transformOpenaiStreaming(
				openaiStreamData,
				usedModel,
				supportsReasoning,
			);

			// ZAI sends its search sources in a top-level `web_search` array.
			if (usedProvider === "zai" && Array.isArray(data.web_search)) {
				const zaiAnnotations: Annotation[] = data.web_search
					.filter(
						(result: { link?: unknown }) => typeof result?.link === "string",
					)
					.map((result: { link: string; title?: string }) => ({
						type: "url_citation",
						url_citation: { url: result.link, title: result.title },
					}));
				if (zaiAnnotations.length > 0) {
					transformedData ??= {
						id: data.id ?? `chatcmpl-${Date.now()}`,
						object: "chat.completion.chunk",
						created: data.created ?? Math.floor(Date.now() / 1000),
						model: usedModel,
						choices: [],
						usage: null,
					};
					if (!transformedData.choices?.[0]) {
						transformedData.choices = [
							{ index: 0, delta: { role: "assistant" }, finish_reason: null },
						];
					}
					const delta = (transformedData.choices[0].delta ??= {});
					delta.annotations = [...(delta.annotations ?? []), ...zaiAnnotations];
				}
			}

			if (
				usedProvider === "novita" &&
				Array.isArray(transformedData?.choices)
			) {
				for (const [position, choice] of transformedData.choices.entries()) {
					const choiceIndex =
						typeof choice?.index === "number" ? choice.index : position;
					const hasToolCallDelta =
						Array.isArray(choice?.delta?.tool_calls) &&
						choice.delta.tool_calls.length > 0;

					if (hasToolCallDelta) {
						toolCallChoiceIndices?.add(choiceIndex);
					}

					if (
						choice?.finish_reason === "stop" &&
						(hasToolCallDelta || toolCallChoiceIndices?.has(choiceIndex))
					) {
						choice.finish_reason = "tool_calls";
					}
				}
			}

			// Map non-standard finish reasons to OpenAI-compatible values
			if (transformedData?.choices?.[0]?.finish_reason === "end_turn") {
				transformedData.choices[0].finish_reason = "stop";
			} else if (transformedData?.choices?.[0]?.finish_reason === "abort") {
				logger.warn("[streaming] Upstream sent abort finish_reason", {
					provider: usedProvider,
					model: usedModel,
					chunk: data,
				});
				// "abort" is an upstream-initiated interruption, not a client
				// cancellation, so it counts as an upstream error.
				transformedData.choices[0].finish_reason = "upstream_error";
			} else if (transformedData?.choices?.[0]?.finish_reason === "tool_use") {
				transformedData.choices[0].finish_reason = "tool_calls";
			} else if (
				transformedData?.choices?.[0]?.finish_reason === "model_length"
			) {
				transformedData.choices[0].finish_reason = "length";
			} else if (transformedData?.choices?.[0]?.finish_reason === "sensitive") {
				transformedData.choices[0].finish_reason = "content_filter";
			}
			break;
		}

		default: {
			if (!options?.streamNotices?.unknownProvider) {
				logger.warn("[streaming] Unknown provider using OpenAI fallback", {
					provider: usedProvider,
					model: usedModel,
					dataKeys: Object.keys(data),
				});
				if (options?.streamNotices) {
					options.streamNotices.unknownProvider = true;
				}
			}
			transformedData = transformOpenaiStreaming(
				data,
				usedModel,
				supportsReasoning,
			);
			break;
		}
	}

	// Upstream model names are deployment identifiers. The client-facing stream
	// must consistently expose the gateway's canonical provider/model mapping.
	if (transformedData && typeof transformedData === "object") {
		transformedData.model = usedModel;
		for (const choice of transformedData.choices ?? []) {
			if (choice?.delta?.annotations?.length) {
				choice.delta.annotations = toOpenAiAnnotations(
					choice.delta.annotations,
				);
			}
		}
	}

	return transformedData;
}
