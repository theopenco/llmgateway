import { logger } from "@llmgateway/logger";
import {
	type AnthropicMessage,
	type AnthropicNativeBlock,
	type BaseMessage,
	type CacheControl,
	type DocumentContent,
	type FileContent,
	isFileContent,
	isImageUrlContent,
	isTextContent,
	isToolResultContent,
	type MessageContent,
	type TextContent,
	type ToolResultContent,
	type ToolUseContent,
} from "@llmgateway/models";

import { anthropicThinkingBlocksFor } from "./anthropic-thinking.js";
import {
	isToolSearchBlock,
	withoutWebFetchBlocks,
} from "./anthropic-tool-search.js";
import { parseToolCallArguments } from "./parse-tool-call-arguments.js";
import { processImageUrl } from "./process-image-url.js";
import { RequestError } from "./request-error.js";
import {
	InvalidFileContentError,
	parseFileDataUrl,
	UnsupportedDocumentFormatError,
} from "./transform-google-messages.js";

/**
 * Breakpoints a request may carry across tools, system and messages together.
 * Anthropic, Vertex and Bedrock all reject the fifth.
 */
export const MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS = 4;

/** How Claude clients send a system message on models without the role. */
export function toSystemReminderText(text: string): string {
	return `<system-reminder>\n${text}\n</system-reminder>`;
}

/**
 * Breakpoints the automatic long-block markers may fill. In a conversation they
 * leave two for the conversation markers, which cache the whole prompt instead
 * of a fixed opening prefix.
 */
export function longBlockMarkerLimit(nonSystemMessageCount: number): number {
	return (
		MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS - (nonSystemMessageCount >= 3 ? 2 : 0)
	);
}

/**
 * Last caller-supplied cache breakpoint in an OpenAI-format content array. On a
 * tool message the array is lowered to a single tool_result block, so the last
 * marker is the one that ends the prefix.
 */
function findCacheControl(
	content: BaseMessage["content"],
): CacheControl | undefined {
	if (!Array.isArray(content)) {
		return undefined;
	}
	let marker: CacheControl | undefined;
	for (const part of content) {
		if (isTextContent(part) && part.cache_control) {
			marker = part.cache_control;
		}
	}
	return marker;
}

export function getToolResultCacheControl(
	message: BaseMessage,
): CacheControl | undefined {
	return message.tool_result_cache_control ?? findCacheControl(message.content);
}

export function getToolResultText(message: BaseMessage): string {
	if (!Array.isArray(message.content)) {
		return message.content ?? "";
	}
	return JSON.stringify(
		message.content.map((part) => {
			if (!isTextContent(part)) {
				return part;
			}
			const { cache_control: _marker, ...content } = part;
			return content;
		}),
	);
}

/**
 * Lowers an OpenAI `file` part to an Anthropic `document` block. Anthropic
 * reads PDFs as base64 and every other document as plain text.
 */
function toAnthropicDocument(part: FileContent): DocumentContent {
	if (!part.file.file_data) {
		throw new InvalidFileContentError(
			"Anthropic providers require base64 file_data on `file` content blocks; file_id references are not supported.",
		);
	}
	const parsed = parseFileDataUrl(part.file.file_data);
	if (!parsed?.data) {
		throw new InvalidFileContentError(
			"Invalid file_data: expected a base64-encoded data URL (e.g. 'data:application/pdf;base64,...').",
		);
	}
	const mimeType = parsed.mimeType.toLowerCase();
	const title = part.file.filename?.trim();
	if (mimeType === "application/pdf") {
		return {
			type: "document",
			source: { type: "base64", media_type: mimeType, data: parsed.data },
			...(title && { title }),
		};
	}
	if (mimeType.startsWith("text/")) {
		const text = Buffer.from(parsed.data, "base64").toString("utf8");
		if (!text.trim()) {
			throw new InvalidFileContentError(
				"Invalid file_data: the text document is empty.",
			);
		}
		return {
			type: "document",
			source: { type: "text", media_type: "text/plain", data: text },
			...(title && { title }),
		};
	}
	throw new UnsupportedDocumentFormatError(parsed.mimeType, "Anthropic");
}

async function toolResultBlocksWithImages(
	parts: MessageContent[],
	isProd: boolean,
	maxImageSizeMB: number,
	userPlan: "free" | "pro" | "enterprise" | null,
): Promise<AnthropicNativeBlock[]> {
	const blocks = await Promise.all(
		parts.map(async (part): Promise<AnthropicNativeBlock | null> => {
			if (isImageUrlContent(part)) {
				try {
					const { data, mimeType } = await processImageUrl(
						part.image_url.url,
						isProd,
						maxImageSizeMB,
						userPlan,
					);
					return {
						type: "image",
						source: { type: "base64", media_type: mimeType, data },
					};
				} catch (error) {
					// Same contract as the user-turn path: a client rejection is the
					// caller's to fix, a fetch failure degrades to a placeholder.
					if (error instanceof RequestError) {
						throw error;
					}
					logger.error("Failed to process tool result image for Anthropic", {
						err: error instanceof Error ? error : new Error(String(error)),
					});
					return { type: "text", text: "[Image failed to load]" };
				}
			}
			if (isTextContent(part)) {
				return part.text?.trim() ? { type: "text", text: part.text } : null;
			}
			return { type: "text", text: JSON.stringify(part) };
		}),
	);
	return blocks.filter((block): block is AnthropicNativeBlock => !!block);
}

/**
 * Caller breakpoints the message transform will emit, counted before automatic
 * ones are allocated. Bedrock also emits markers on tool results without
 * content, and drops text markers on assistant tool-call turns.
 */
export function getCallerCacheControls(
	messages: readonly BaseMessage[],
	format: "anthropic" | "bedrock" = "anthropic",
): CacheControl[] {
	return messages.flatMap((message) => {
		if (message.tool_call_id) {
			const marker = getToolResultCacheControl(message);
			return marker && (format === "bedrock" || message.content !== undefined)
				? [marker]
				: [];
		}
		if (
			format === "bedrock" &&
			message.role === "assistant" &&
			message.tool_calls?.length
		) {
			return [];
		}
		return Array.isArray(message.content)
			? message.content.flatMap((part) =>
					isTextContent(part) && part.text?.trim() && part.cache_control
						? [part.cache_control]
						: [],
				)
			: [];
	});
}

/**
 * Transforms Anthropic messages
 * @param initialCacheControlCount - Number of cache_control blocks already used (e.g., from system messages)
 * @param minCacheableChars - Minimum number of characters for a text block to be cacheable (defaults to 4096, i.e., ~1024 tokens)
 * @param autoInjectCacheControl - When false, suppress the gateway's auto-injection of cache_control markers. Caller-supplied markers still pass through.
 */
export async function transformAnthropicMessages(
	messages: BaseMessage[],
	isProd = false,
	provider?: string,
	_model?: string,
	maxImageSizeMB = 20,
	userPlan: "free" | "pro" | "enterprise" | null = null,
	initialCacheControlCount = 0,
	minCacheableChars = 1024 * 4,
	autoInjectCacheControl = true,
	automaticCacheTtl?: "1h",
	unsignedThinkingReplay = false,
): Promise<Array<AnthropicMessage & { loads_tools?: string[] }>> {
	const results: Array<AnthropicMessage & { loads_tools?: string[] }> = [];

	// Long-block markers are placed before the caller's later markers are
	// counted, so they can take a caller's slot. Keep them on direct Anthropic
	// and AWS Bedrock, where they always ran, until caller markers are reserved
	// first.
	const shouldApplyCacheControl =
		(provider === "anthropic" || provider === "aws-bedrock") &&
		autoInjectCacheControl;

	// Continue the budget the tools and system passes already spent from.
	let cacheControlCount = initialCacheControlCount;
	const maxCacheControlBlocks = MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS;
	const longBlockLimit = longBlockMarkerLimit(messages.length);

	// Breakpoints the caller placed further on. Auto-injection leaves room for
	// them: spending the budget on early long blocks would drop the caller's
	// trailing marker, the one that keeps a growing conversation cached.
	let pendingCallerMarkers = getCallerCacheControls(messages).length;

	// Keep track of all tool_use IDs seen so far to ensure uniqueness
	const seenToolUseIds = new Set<string>();
	// Map original IDs to unique IDs - using arrays to handle multiple mappings for duplicate IDs
	const idMapping = new Map<string, string[]>();
	// Keep track of how many tool results we've seen for each original ID
	const toolResultCount = new Map<string, number>();

	// Group consecutive tool messages with the same tool_call_id to combine their content
	const groupedMessages: BaseMessage[] = [];
	const toolMessageGroups = new Map<string, BaseMessage[]>();

	for (const message of messages) {
		// Check if this is a tool message
		const originalRole =
			message.role === "user" && message.tool_call_id ? "tool" : message.role;
		if (originalRole === "tool" && message.tool_call_id) {
			if (!toolMessageGroups.has(message.tool_call_id)) {
				toolMessageGroups.set(message.tool_call_id, []);
			}
			toolMessageGroups.get(message.tool_call_id)!.push(message);
		} else {
			// Process any accumulated tool message groups first
			for (const [_toolCallId, toolMessages] of Array.from(toolMessageGroups)) {
				if (toolMessages.length > 0) {
					// Process each tool message individually (don't combine them)
					// This allows the individual tool_result handling to assign the correct unique IDs
					toolMessages.forEach((toolMessage) => {
						groupedMessages.push(toolMessage);
					});
				}
			}
			toolMessageGroups.clear();

			// Add the non-tool message
			groupedMessages.push(message);
		}
	}

	// Process any remaining tool message groups at the end
	for (const [_toolCallId, toolMessages] of Array.from(toolMessageGroups)) {
		if (toolMessages.length > 0) {
			// Process each tool message individually (don't combine them)
			// This allows the individual tool_result handling to assign the correct unique IDs
			toolMessages.forEach((toolMessage) => {
				groupedMessages.push(toolMessage);
			});
		}
	}

	for (const [messageIndex, m] of groupedMessages.entries()) {
		let content: MessageContent[] = [];

		// A tool-result message has its content rebuilt into a tool_result block
		// below, discarding whatever we would assemble here — so skip the whole
		// first pass for it. Assembling it would fetch (and size-check) images
		// that never reach the provider, and its cache_control accounting would
		// spend one of Anthropic's 4 slots on a block that is thrown away,
		// starving the real cacheable blocks (and the turn boundary) of markers.
		const originalRole = m.role === "user" && m.tool_call_id ? "tool" : m.role;
		const isDiscardedToolResult =
			originalRole === "tool" && !!m.tool_call_id && m.content !== undefined;

		// The caller's own breakpoint does survive: Anthropic accepts
		// cache_control on a tool_result block, and in an agentic loop that is
		// exactly where the stable prefix ends. It arrives either on the dedicated
		// message field (Anthropic Messages API callers, whose tool_result content
		// is lowered to a string) or on a text part (OpenAI-format callers).
		const toolResultCacheControl = isDiscardedToolResult
			? getToolResultCacheControl(m)
			: undefined;

		// Handle existing content
		if (isDiscardedToolResult) {
			content = [];
		} else if (Array.isArray(m.content)) {
			// Process all images in parallel for better performance
			content = await Promise.all(
				m.content.map(async (part: MessageContent) => {
					if (isImageUrlContent(part)) {
						try {
							const { data, mimeType } = await processImageUrl(
								part.image_url.url,
								isProd,
								maxImageSizeMB,
								userPlan,
							);
							return {
								type: "image",
								source: {
									type: "base64",
									media_type: mimeType,
									data: data,
								},
							};
						} catch (error) {
							// A client rejection is the user's to act on: degrading to a
							// placeholder would return a 200 that silently ignores the
							// image and still bills for the turn.
							if (error instanceof RequestError) {
								throw error;
							}
							// The URL stays out of the log and the placeholder: a data URL
							// is the whole image payload.
							logger.error("Failed to process image for Anthropic", {
								err: error instanceof Error ? error : new Error(String(error)),
							});
							// Fallback to text representation
							return {
								type: "text",
								text: "[Image failed to load]",
							} as TextContent;
						}
					}
					if (isFileContent(part)) {
						return toAnthropicDocument(part);
					}
					if (isTextContent(part) && part.text?.trim()) {
						if (part.cache_control) {
							pendingCallerMarkers--;
							// Count caller-supplied markers toward Anthropic's 4-block
							// cap so subsequent auto-injection and the turn-boundary
							// placement don't push the total over 4 (which Anthropic
							// rejects with a 400). Without this, a coding agent like
							// Claude Code that sends 4 markers itself would hit the
							// "Found 5" error after we add our own.
							if (cacheControlCount < maxCacheControlBlocks) {
								cacheControlCount++;
								return part;
							}
							// Past the cap the marker has to go: the budget may already
							// be spent by the tools and system that render ahead of these
							// messages, and the earlier markers cover the longer prefixes
							// anyway. Same treatment an over-budget system marker gets.
							const { cache_control: _dropped, ...rest } = part;
							return rest;
						} else if (
							shouldApplyCacheControl &&
							part.text.length >= minCacheableChars &&
							cacheControlCount + pendingCallerMarkers <
								maxCacheControlBlocks &&
							cacheControlCount < longBlockLimit
						) {
							// Automatically add cache_control for long text blocks.
							cacheControlCount++;
							return {
								...part,
								cache_control: {
									type: "ephemeral",
									...(automaticCacheTtl && { ttl: automaticCacheTtl }),
								},
							};
						}
					}
					return part;
				}),
			);
		} else if (m.content && typeof m.content === "string") {
			// Handle string content - automatically add cache_control for long prompts
			const shouldCache =
				shouldApplyCacheControl &&
				m.content.length >= minCacheableChars &&
				cacheControlCount + pendingCallerMarkers < maxCacheControlBlocks &&
				cacheControlCount < longBlockLimit;
			const textContent: TextContent = {
				type: "text",
				text: m.content,
				...(shouldCache && {
					cache_control: {
						type: "ephemeral",
						...(automaticCacheTtl && { ttl: automaticCacheTtl }),
					},
				}),
			};
			if (shouldCache) {
				cacheControlCount++;
			}
			content = [textContent];
		}

		// Handle OpenAI-style tool_calls by converting them to Anthropic tool_use content blocks
		if (m.tool_calls && Array.isArray(m.tool_calls)) {
			const toolUseBlocks: ToolUseContent[] = m.tool_calls.map(
				(toolCall, index) => {
					let uniqueId = toolCall.id;

					// Handle duplicates within the same message first
					const duplicatesInSameMessage = m
						.tool_calls!.slice(0, index)
						.filter((tc) => tc.id === toolCall.id);
					if (duplicatesInSameMessage.length > 0) {
						uniqueId = `${toolCall.id}_${duplicatesInSameMessage.length + 1}`;
					}

					// Ensure global uniqueness
					if (seenToolUseIds.has(uniqueId)) {
						let counter = 1;
						let newId = `${uniqueId}_${counter}`;
						while (seenToolUseIds.has(newId)) {
							counter++;
							newId = `${uniqueId}_${counter}`;
						}
						uniqueId = newId;
					}

					// Track the mapping and mark as seen
					if (!idMapping.has(toolCall.id)) {
						idMapping.set(toolCall.id, []);
					}
					idMapping.get(toolCall.id)!.push(uniqueId);
					seenToolUseIds.add(uniqueId);

					return {
						type: "tool_use",
						id: uniqueId,
						name: toolCall.function.name,
						input: parseToolCallArguments(toolCall),
					};
				},
			);
			content = content.concat(toolUseBlocks);
		}

		// Handle OpenAI-style tool role messages by converting them to Anthropic tool_result content blocks
		// (originalRole was computed above, since the mapped role will be "user")
		if (originalRole === "tool" && m.tool_call_id && m.content !== undefined) {
			// For tool results, we need to check if content is JSON string and parse it appropriately
			let toolResultContent: string;
			const contentStr = getToolResultText(m);
			try {
				// Try to parse as JSON to see if it's structured data
				const parsed = JSON.parse(contentStr);
				// Re-serializing a number can round large IDs or change its notation.
				if (typeof parsed === "object" || typeof parsed === "number") {
					toolResultContent = contentStr;
				} else {
					toolResultContent = String(parsed);
				}
			} catch {
				// If it's not valid JSON, use as-is
				toolResultContent = contentStr;
			}

			// Anthropic requires non-empty content for tool_result blocks
			if (!toolResultContent || toolResultContent.trim() === "") {
				toolResultContent = "No output";
			}

			// Use the mapped IDs if they exist, otherwise use the original ID
			const mappedToolUseIds = idMapping.get(m.tool_call_id) ?? [
				m.tool_call_id,
			];

			// Get the current count for this original ID and increment it
			const currentCount = toolResultCount.get(m.tool_call_id) ?? 0;
			toolResultCount.set(m.tool_call_id, currentCount + 1);

			// A client-side tool search returns `tool_reference` blocks in the
			// tool_result content array. Stringifying that array would leave
			// Anthropic nothing to expand, so replay the original blocks verbatim.
			// An image part (a screenshot returned by a tool) has to stay a block:
			// stringified, the model would read base64 as text. Text parts ride
			// along as text blocks so the result keeps its order.
			const imageResultBlocks =
				Array.isArray(m.content) && m.content.some(isImageUrlContent)
					? await toolResultBlocksWithImages(
							m.content,
							isProd,
							maxImageSizeMB,
							userPlan,
						)
					: undefined;
			const resultContent: ToolResultContent["content"] =
				m.anthropic_native_blocks && m.anthropic_native_blocks.length > 0
					? m.anthropic_native_blocks
					: (imageResultBlocks ?? toolResultContent);

			// If there are multiple mapped IDs, create tool_result blocks for each one
			// This handles the case where we have duplicate tool_use but only one tool_result
			if (mappedToolUseIds.length > 1 && currentCount === 0) {
				// Create tool_result blocks for all mapped IDs
				content = mappedToolUseIds.map(
					(mappedId) =>
						({
							type: "tool_result",
							tool_use_id: mappedId,
							content: resultContent,
						}) as ToolResultContent,
				);
			} else {
				// Use the appropriate mapped ID based on the count
				const toolUseId = mappedToolUseIds[currentCount] ?? mappedToolUseIds[0];
				content = [
					{
						type: "tool_result",
						tool_use_id: toolUseId,
						content: resultContent,
					} as ToolResultContent,
				];
			}

			// Re-attach the caller's breakpoint to the last block, which is where the
			// prefix ends, without exceeding Anthropic's four-breakpoint limit.
			if (toolResultCacheControl) {
				pendingCallerMarkers--;
			}
			if (toolResultCacheControl && cacheControlCount < maxCacheControlBlocks) {
				const last = content[content.length - 1] as ToolResultContent;
				last.cache_control = toolResultCacheControl;
				cacheControlCount++;
			}
		}

		// Filter out empty text content blocks as Anthropic requires non-empty text
		const filteredContent = content.filter(
			(part) =>
				!(isTextContent(part) && (!part.text || part.text.trim() === "")),
		);

		// Server tool blocks the client replayed from a previous assistant turn.
		// A tool search pair belongs immediately before the tool_use blocks it
		// led to, which is where Anthropic emitted it;
		// Anthropic expands the `tool_reference` entries they carry throughout the
		// history, so keeping them lets Claude reuse a tool it already discovered
		// instead of searching for it again.
		// Google Cloud has no web fetch, so a fetch from an earlier turn cannot
		// be replayed there.
		const assistantNativeBlocks =
			m.role === "assistant" ? (m.anthropic_native_blocks ?? []) : [];
		const nativeBlocks =
			provider === "vertex-anthropic"
				? withoutWebFetchBlocks(assistantNativeBlocks)
				: assistantNativeBlocks;

		// Ensure we have at least some content - if all content was filtered out but we have tool_calls, that's still valid
		if (
			filteredContent.length === 0 &&
			nativeBlocks.length === 0 &&
			(!m.tool_calls || m.tool_calls.length === 0)
		) {
			// Skip messages with no valid content
			const previous = results.at(-1);
			if (m.loads_tools && previous) {
				previous.loads_tools = [
					...(previous.loads_tools ?? []),
					...m.loads_tools,
				];
			}
			continue;
		}

		// Map role correctly for Anthropic (no tool role; a system message only
		// reaches here on mappings that accept it mid-conversation)
		const anthropicRole =
			m.role === "assistant" || m.role === "system" ? m.role : "user";

		// Other server tool calls (web search, web fetch) go first: the text they
		// were lowered with is the answer built on their results.
		const toolSearchBlocks = nativeBlocks.filter(isToolSearchBlock);
		const leadingNativeBlocks = nativeBlocks.filter(
			(block) => !isToolSearchBlock(block),
		);
		let anthropicContent: AnthropicMessage["content"] = filteredContent;
		if (toolSearchBlocks.length > 0) {
			const firstToolUseIdx = filteredContent.findIndex(
				(part) => part.type === "tool_use",
			);
			anthropicContent =
				firstToolUseIdx === -1
					? [...filteredContent, ...toolSearchBlocks]
					: [
							...filteredContent.slice(0, firstToolUseIdx),
							...toolSearchBlocks,
							...filteredContent.slice(firstToolUseIdx),
						];
		}
		anthropicContent = [...leadingNativeBlocks, ...anthropicContent];

		// Thinking opens the turn, as Anthropic emitted it. Replaying it keeps the
		// cached prefix of a tool loop intact.
		const thinkingBlocks =
			m.role === "assistant" && provider
				? anthropicThinkingBlocksFor(provider, m.reasoning_details)
				: [];
		// DeepSeek's Anthropic API 400s a thinking-mode tool loop unless every
		// assistant message in it carries thinking, but accepts it unsigned.
		// Responses API clients split a turn's text and tool calls into two
		// assistant messages, so cover every one except a trailing prefill.
		if (
			unsignedThinkingReplay &&
			m.role === "assistant" &&
			thinkingBlocks.length === 0 &&
			(m.tool_calls?.length || messageIndex < groupedMessages.length - 1)
		) {
			thinkingBlocks.push({
				type: "thinking",
				thinking: (m.reasoning_content ?? m.reasoning ?? "").trim(),
				signature: "",
			});
		}

		results.push({
			content: [...thinkingBlocks, ...anthropicContent],
			role: anthropicRole,
			...(m.loads_tools && { loads_tools: m.loads_tools }),
		});
	}

	// Anthropic rejects a system message inside `messages` unless it follows a
	// user turn and precedes an assistant turn or ends the conversation. A run
	// placed anywhere else goes as a user reminder, as on models without the role.
	for (let start = 0; start < results.length; start++) {
		if (results[start]!.role !== "system") {
			continue;
		}
		let end = start;
		while (results[end + 1]?.role === "system") {
			end++;
		}
		const next = results[end + 1];
		if (
			results[start - 1]?.role !== "user" ||
			(next !== undefined && next.role !== "assistant")
		) {
			for (let i = start; i <= end; i++) {
				results[i] = {
					...results[i]!,
					role: "user",
					content: results[i]!.content.map((part) =>
						part.type === "text"
							? {
									...part,
									text: toSystemReminderText((part as TextContent).text),
								}
							: part,
					),
				};
			}
		}
		start = end;
	}

	// Conversation caching, from a conversation's second turn on. The marker
	// before the last user message keeps a stable prefix cached when only the
	// final message changes between requests. The marker on the final message
	// caches the whole prompt, so the next request in a growing conversation
	// reads it back; in an agent loop it is the only one that lands, because
	// the message before the newest tool result holds only tool_use.
	if (autoInjectCacheControl && results.length >= 3) {
		// Budget against what the messages actually carry: replayed native
		// blocks bypass the running count above.
		const placed = results.flatMap((message) =>
			message.content.flatMap((part) => {
				const marker = (part as { cache_control?: CacheControl }).cache_control;
				return marker ? [marker] : [];
			}),
		);
		// A caller using the 1h TTL in messages keeps sole control, as above.
		let free =
			!automaticCacheTtl && placed.some((marker) => marker.ttl === "1h")
				? 0
				: maxCacheControlBlocks - initialCacheControlCount - placed.length;

		let lastUserIdx = -1;
		for (let i = results.length - 1; i >= 0; i--) {
			if (results[i]!.role === "user") {
				lastUserIdx = i;
				break;
			}
		}

		for (const index of [lastUserIdx - 1, results.length - 1]) {
			const content = index >= 0 ? results[index]!.content : [];
			for (let i = content.length - 1; i >= 0 && free > 0; i--) {
				const part = content[i] as MessageContent;
				if (isTextContent(part) || isToolResultContent(part)) {
					// A copy: the block may be the caller's own object, which a fallback
					// re-prepares for the next provider.
					if (!part.cache_control) {
						content[i] = {
							...part,
							cache_control: {
								type: "ephemeral",
								...(automaticCacheTtl && { ttl: automaticCacheTtl }),
							},
						};
						free--;
					}
					break;
				}
			}
		}
	}

	return results;
}
