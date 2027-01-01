import { createHash, createHmac } from "node:crypto";

import { logger } from "@llmgateway/logger";
import {
	type ModelDefinition,
	models,
	getProviderDefinition,
	expandAllProviderRegions,
	type ProviderModelMapping,
	type ReasoningEffort,
	type ReasoningMode,
	type ProviderId,
	type BaseMessage,
	type CacheControl,
	type FunctionParameter,
	isInputAudioContent,
	isTextContent,
	type OpenAIFunctionToolInput,
	type OpenAIRequestBody,
	type OpenAIResponsesRequestBody,
	type OpenAIToolInput,
	type PerplexityAgentRequestBody,
	type PromptCacheOptions,
	type PromptCacheRetention,
	type ProviderCacheAutoTtl,
	type ProviderCacheControlMode,
	type ProviderRequestBody,
	type ReasoningDetail,
	REASONING_EFFORTS,
	type ResponsesToolChoice,
	supportsOpenAIExplicitPromptCache,
	supportsOpenAIExtendedPromptCache,
	supportsServiceTier,
	type ToolChoiceType,
	usesEncryptedReasoning,
	type WebSearchFormat,
	type WebSearchTool,
} from "@llmgateway/models";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";
import { FAL_IMAGE_SIZES } from "@llmgateway/shared/image-generation-config";

import {
	anthropicThinkingBlocksFor,
	DROP_MISMATCHED_THINKING,
	THINKING_BINDING_BETA,
	thinkingAcceptsBinding,
	toConverseReasoningContent,
} from "./anthropic-thinking.js";
import {
	isToolSearchTool,
	isWebFetchTool,
	stripAnthropicNativeBlocks,
	stripAnthropicToolExtensions,
	toAnthropicToolSearchTool,
	toAnthropicWebFetchTool,
	usesAnthropicMessagesApi,
} from "./anthropic-tool-search.js";
import {
	dropEmptyAssistantTurns,
	isBlankContent,
} from "./drop-empty-assistant-turns.js";
import { dropUnnamedToolCalls } from "./drop-unnamed-tool-calls.js";
import { toGoogleImageSize } from "./google-image-size.js";
import {
	googleInteractionsCover,
	mappingTakesGoogleInteractions,
	toGoogleInteractionsBody,
} from "./google-interactions.js";
import { liftToolResultImages } from "./lift-tool-result-images.js";
import {
	addsToolsInPlace,
	filterToolLoads,
	getForcedToolName,
	placeAnthropicToolAdditions,
} from "./mid-conversation-tools.js";
import { orderToolResultReminders } from "./order-tool-result-reminders.js";
import { parseDataUrl } from "./parse-data-url.js";
import { parseToolCallArguments } from "./parse-tool-call-arguments.js";
import { prepareSvgOnlyInput } from "./prepare-svg-only-input.js";
import { processImageUrl } from "./process-image-url.js";
import { usesAwsBedrockConverse } from "./provider-api-format.js";
import { RequestError } from "./request-error.js";
import { mappingSupportsToolChoice } from "./tool-choice-support.js";
import {
	getCallerCacheControls,
	getToolResultCacheControl,
	getToolResultText,
	longBlockMarkerLimit,
	MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS,
	toSystemReminderText,
	transformAnthropicMessages,
} from "./transform-anthropic-messages.js";
import { transformGoogleMessages } from "./transform-google-messages.js";
import { applyWebSearchFormat } from "./web-search-format.js";

type OpenAIImageQuality = "low" | "medium" | "high" | "xhigh" | "max" | "auto";
type OpenAIImageModeration = "auto" | "low";
/**
 * Bedrock Converse renders a turn's toolResult blocks in the preceding
 * assistant turn's toolUse order, not the order they were sent. Claude Code
 * and other agents send results in completion order, so a cachePoint after the
 * last result sent can land mid-group once Bedrock reorders, leaving the
 * results moved behind it uncached on every turn. Sort the results into toolUse
 * order and move the group's cachePoints after them, which is where the stable
 * prefix actually ends. Groups already in toolUse order are left untouched.
 */
function orderBedrockToolResults(
	blocks: any[],
	previousMessage: { role?: string; content?: unknown } | undefined,
): any[] {
	if (
		previousMessage?.role !== "assistant" ||
		!Array.isArray(previousMessage.content)
	) {
		return blocks;
	}
	const toolUseOrder = new Map<string, number>();
	for (const block of previousMessage.content) {
		const id = block?.toolUse?.toolUseId;
		if (typeof id === "string" && !toolUseOrder.has(id)) {
			toolUseOrder.set(id, toolUseOrder.size);
		}
	}
	const results = blocks.filter((block) => block?.toolResult);
	const rank = (block: any) =>
		toolUseOrder.get(block.toolResult.toolUseId) ?? Number.MAX_SAFE_INTEGER;
	const sorted = [...results].sort((a, b) => rank(a) - rank(b));
	if (sorted.every((block, i) => block === results[i])) {
		return blocks;
	}
	const rest = blocks.filter((block) => !block?.toolResult);
	return [...sorted, ...rest];
}

export { RequestError } from "./request-error.js";

/**
 * Hash a caller session id before using it as an upstream `prompt_cache_key`
 * so raw session ids (e.g. Claude Code session UUIDs from x-session-id /
 * x-session-affinity) are never exposed to providers. Keyed with the gateway's
 * API-key hash secret (GATEWAY_API_KEY_HASH_SECRET — required in production,
 * dev fallback otherwise) so a provider cannot correlate the hash back to a
 * known session id; the "prompt-cache-key:" prefix domain-separates these
 * digests from API-key fingerprints computed with the same secret. The hash
 * stays stable per session, which is all cache routing needs.
 */
export function hashSessionCacheKey(sessionId: string): string {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(`prompt-cache-key:${sessionId}`)
		.digest("hex")
		.slice(0, 32);
}

/**
 * Hash a caller-supplied `prompt_cache_key` before forwarding it upstream.
 * OpenAI, Azure, and Meta cap the field at 64 characters and reject anything
 * longer with a 400 (`string_above_max_length`). Rather than only clamping
 * over-length keys, always hash to a stable 32-char digest: every upstream
 * cache key the gateway sends (this, the session-id hash, the conversation
 * prefix hash) is then a uniform 32-char value, and raw caller values are never
 * exposed to providers. Keyed and domain-separated exactly like
 * `hashSessionCacheKey`, so cache routing stays stable per key.
 */
export function hashPromptCacheKey(key: string): string {
	return hashSessionCacheKey(key);
}

/**
 * Meta only routes prompt-cache lookups by `prompt_cache_key`: identical
 * prefixes sent without a key land on different backends and report
 * `cached_tokens: 0` every time (verified live), while the same requests with
 * a stable key hit the cache once warm. Callers rarely send the key, so
 * derive a stable per-conversation one from the conversation prefix: the
 * leading system messages plus the first other message, which stay
 * identical across an agent session's turns.
 */
export function deriveConversationCacheKey(
	messages: BaseMessage[],
): string | undefined {
	if (!messages.length) {
		return undefined;
	}
	const firstTurn = messages.findIndex((m) => m.role !== "system");
	const prefix = messages
		.slice(0, firstTurn === -1 ? messages.length : firstTurn + 1)
		.map((m) => ({ role: m.role, content: m.content }));
	return createHash("sha256")
		.update(JSON.stringify(prefix))
		.digest("hex")
		.slice(0, 32);
}

/**
 * The upstream `prompt_cache_key`: the caller's key, then the caller's session
 * id (both hashed), then — only when `conversation` is given, for providers
 * that route cache lookups by the key — one derived from the conversation
 * prefix.
 */
function resolveUpstreamPromptCacheKey(
	promptCacheKey: string | undefined,
	sessionId: string | undefined,
	conversation?: BaseMessage[],
): string | undefined {
	if (promptCacheKey !== undefined) {
		return hashPromptCacheKey(promptCacheKey);
	}
	if (sessionId !== undefined) {
		return hashSessionCacheKey(sessionId);
	}
	return conversation ? deriveConversationCacheKey(conversation) : undefined;
}

/**
 * Translate a Chat Completions `tool_choice` into the Responses API shape. A
 * named function choice nests the name under `function` in Chat Completions
 * but is flat (`{type:"function",name}`) in the Responses API, and upstreams
 * reject the nested form outright (Bedrock Mantle answers with
 * `Invalid 'tool_choice': value did not match any expected variant`). The
 * string modes are identical in both APIs.
 */
function toResponsesToolChoice(
	toolChoice: ToolChoiceType,
): ResponsesToolChoice {
	if (typeof toolChoice === "object") {
		// A web_search choice never reaches here: it is stripped before
		// tool_choice resolution and applied per-provider instead.
		if (toolChoice.type === "web_search") {
			return "auto";
		}
		return { type: "function", name: toolChoice.function.name };
	}
	return toolChoice;
}

/**
 * Recursively remove `default` keywords from a JSON schema. Keys inside a
 * `properties` map are property names, not schema keywords, so a property
 * literally named "default" is preserved.
 */
function stripSchemaDefaults(
	schema: unknown,
	isPropertiesMap = false,
): unknown {
	if (Array.isArray(schema)) {
		return schema.map((item) => stripSchemaDefaults(item));
	}
	if (schema && typeof schema === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(schema)) {
			if (!isPropertiesMap && key === "default") {
				continue;
			}
			out[key] = stripSchemaDefaults(
				value,
				!isPropertiesMap && key === "properties",
			);
		}
		return out;
	}
	return schema;
}

function getProviderMapping(
	mappings: ProviderModelMapping[] | undefined,
	usedProvider: ProviderId,
	usedRegion: string | null,
): ProviderModelMapping | undefined {
	if (!mappings) {
		return undefined;
	}
	const providerMappings = expandAllProviderRegions(mappings);
	return (
		providerMappings.find(
			(p) =>
				p.providerId === usedProvider &&
				(usedRegion ? p.region === usedRegion : !p.region),
		) ??
		providerMappings.find(
			(p) => p.providerId === usedProvider && p.region === undefined,
		) ??
		providerMappings.find((p) => p.providerId === usedProvider)
	);
}

interface OpenAIImageRequest {
	model: string;
	prompt: string;
	user?: string;
	size?: string;
	quality?: OpenAIImageQuality;
	moderation?: OpenAIImageModeration;
	complexity?: "low" | "medium" | "high";
	background?: string;
	output_format?: string;
	output_compression?: number;
	frame_count?: number;
	frame_duration_ms?: number;
	n?: number;
	image?: string | string[];
	svg?: SvgImageOptions | null;
}

/**
 * Narrow a free-form quality string to GPT Image quality values.
 * Returns undefined for unknown values so they get dropped from the request.
 */
function normalizeImageQuality(
	quality: string | undefined,
): OpenAIImageQuality | undefined {
	if (!quality) {
		return undefined;
	}
	const normalized = quality.toLowerCase();
	if (
		normalized === "low" ||
		normalized === "medium" ||
		normalized === "high" ||
		normalized === "xhigh" ||
		normalized === "max" ||
		normalized === "auto"
	) {
		return normalized;
	}
	return undefined;
}

/**
 * Narrow a free-form moderation string to the GPT Image moderation values.
 * Returns undefined for unknown values so they get dropped from the request.
 */
function normalizeImageModeration(
	moderation: string | undefined,
): OpenAIImageModeration | undefined {
	if (!moderation) {
		return undefined;
	}
	const normalized = moderation.toLowerCase();
	if (normalized === "auto" || normalized === "low") {
		return normalized;
	}
	return undefined;
}

/**
 * Decode an input image URL (https URL or data URL) into a Blob for multipart upload.
 * Returns the Blob with the mime type and a filename with a matching extension.
 */
async function fetchImageAsBlob(
	url: string,
	index: number,
	isProd: boolean,
	maxSizeMB: number,
	userPlan: "free" | "pro" | "enterprise" | null,
): Promise<{ blob: Blob; filename: string }> {
	const parsed = parseDataUrl(url);
	if (parsed) {
		const mimeType = parsed.mediaType || "image/png";
		const payload = parsed.data;
		const isBase64 = parsed.isBase64;
		const raw = isBase64
			? Buffer.from(payload, "base64")
			: Buffer.from(decodeURIComponent(payload), "utf-8");
		const buffer = new ArrayBuffer(raw.byteLength);
		new Uint8Array(buffer).set(raw);
		const ext = mimeType.split("/")[1]?.split("+")[0] ?? "png";
		return {
			blob: new Blob([buffer], { type: mimeType }),
			filename: `image-${index}.${ext}`,
		};
	}

	// Reuse SSRF validation and the streaming byte cap before building multipart.
	const { data, mimeType } = await processImageUrl(
		url,
		isProd,
		maxSizeMB,
		userPlan,
	);

	const raw = Buffer.from(data, "base64");
	const buffer = new ArrayBuffer(raw.byteLength);
	new Uint8Array(buffer).set(raw);
	const ext = mimeType.split("/")[1]?.split("+")[0] ?? "png";
	return {
		blob: new Blob([buffer], { type: mimeType }),
		filename: `image-${index}.${ext}`,
	};
}

async function fetchMarkupAsBlob(
	url: string,
	isProd: boolean,
	maxSizeMB: number,
	userPlan: "free" | "pro" | "enterprise" | null,
): Promise<Blob> {
	try {
		const { data, mimeType } = await processImageUrl(
			url,
			isProd,
			maxSizeMB,
			userPlan,
		);
		if (mimeType !== "image/png") {
			throw new RequestError("markup must be a PNG image.");
		}
		const { blob } = await fetchImageAsBlob(
			`data:${mimeType};base64,${data}`,
			0,
			isProd,
			maxSizeMB,
			userPlan,
		);
		return blob;
	} catch (error) {
		if (error instanceof RequestError) {
			throw error;
		}
		throw new RequestError(
			"Invalid markup image. Use a publicly accessible HTTPS PNG or a PNG data URL.",
		);
	}
}

/**
 * Maps an image MIME type to the AWS Bedrock Converse API image `format` enum.
 * Bedrock only accepts the bare subtype ("png", not "image/png") and supports a
 * fixed set of formats. Returns undefined for anything Bedrock cannot render so
 * the caller can skip the block instead of sending an invalid request.
 */
function bedrockImageFormat(mimeType: string): string | undefined {
	// processImageUrl returns the raw Content-Type for remote fetches, which can
	// carry parameters (e.g. "image/png; charset=binary"). Strip them first.
	switch (mimeType.toLowerCase().split(";", 1)[0].trim()) {
		case "image/png":
			return "png";
		case "image/jpeg":
		case "image/jpg":
			return "jpeg";
		case "image/gif":
			return "gif";
		case "image/webp":
			return "webp";
		default:
			return undefined;
	}
}

/**
 * Type guard to check if a tool is a function tool
 */
function isFunctionTool(
	tool: OpenAIToolInput,
): tool is OpenAIFunctionToolInput {
	return tool.type === "function";
}

/**
 * Enables DashScope web search on an OpenAI-compatible request body.
 *
 * Only ever called for a caller who forced the search, because forcing is the
 * one mode DashScope actually performs. `enable_search` alone is documented as
 * a hint the model may act on, but on these Qwen models it never fires — the
 * prompt comes back unchanged in size and the model states it has no live
 * access — so sending it by itself would bill nothing and retrieve nothing
 * while still consuming the route. `search_options.forced_search` is what
 * retrieves, and pairing the two guarantees a search ran, which is what lets
 * the response parser count one without any metadata to read.
 *
 * `search_strategy` is deliberately omitted. The documented "agent" and
 * "agent_max" policies are rejected with a 400 ("The current model does not
 * support the \"agent\" search strategy") by the Qwen max models mapped here,
 * and the legacy turbo/standard/pro/max tiers make almost no difference to how
 * much gets injected — measured at 724/726/728 prompt tokens for
 * turbo/standard/pro on an identical query — so they are not a cost lever
 * worth exposing.
 */
function applyDashScopeWebSearch(requestBody: Record<string, any>): void {
	requestBody.enable_search = true;
	requestBody.search_options = { forced_search: true };
}

/**
 * Anthropic (and Claude on Bedrock) reject stop sequences that are empty or
 * whitespace-only. Returns the usable entries, or undefined when none remain.
 */
function toNonWhitespaceStopSequences(
	stop: string | string[] | undefined,
): string[] | undefined {
	if (stop === undefined) {
		return undefined;
	}
	const sequences = (Array.isArray(stop) ? stop : [stop]).filter(
		(sequence) => sequence.trim() !== "",
	);
	return sequences.length > 0 ? sequences : undefined;
}

/** Providers whose `prepareRequestBody` branch builds a Chat Completions body. */
const OPENAI_CHAT_BODY_PROVIDERS: ReadonlySet<string> = new Set([
	"zai",
	"moonshot",
	"alibaba",
	"minimax",
	"inference.net",
	"together-ai",
	"cerebras",
	"xiaomi",
	"deepseek",
]);

/**
 * Ensures function-tool parameters form a valid JSON Schema object. Some
 * upstreams (e.g. DeepSeek) reject tools whose parameters omit `type` or set
 * it to null, which happens when SDKs serialize parameter-less tools.
 */
function normalizeToolParameters(tools?: OpenAIToolInput[]): typeof tools {
	if (!tools) {
		return tools;
	}
	return tools.map((tool) => {
		if (!isFunctionTool(tool)) {
			return tool;
		}
		const params = tool.function.parameters as
			Record<string, unknown> | null | undefined;
		if (
			params &&
			typeof params === "object" &&
			"type" in params &&
			params.type !== null &&
			params.type !== undefined
		) {
			return tool;
		}
		const baseParams =
			params && typeof params === "object" ? { ...params } : {};
		return {
			...tool,
			function: {
				...tool.function,
				parameters: {
					...baseParams,
					type: "object",
					properties: (baseParams as { properties?: unknown }).properties ?? {},
				} as FunctionParameter,
			},
		};
	});
}

function normalizeGoogleSchemaEnum(values: unknown): string[] | undefined {
	if (!Array.isArray(values)) {
		return undefined;
	}

	const normalized: string[] = [];
	for (const value of values) {
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		) {
			return undefined;
		}
		normalized.push(String(value));
	}

	return normalized;
}

/**
 * Converts OpenAI JSON schema format to Google's schema format
 * Google uses uppercase type names (STRING, OBJECT, ARRAY) vs OpenAI's lowercase (string, object, array)
 */
function convertOpenAISchemaToGoogle(
	schema: any,
	rootDefs: Record<string, any> = schema?.$defs ?? schema?.definitions ?? {},
	seenRefs: Set<string> = new Set(),
	rootSchema: any = schema,
): any {
	if (!schema || typeof schema !== "object") {
		return schema;
	}

	// Google's responseSchema has no $ref, so expand it inline. A recursive
	// reference collapses to a generic object instead of recursing forever.
	if (typeof schema.$ref === "string") {
		if (seenRefs.has(schema.$ref)) {
			return schema.description
				? { type: "OBJECT", description: schema.description }
				: { type: "OBJECT" };
		}
		const resolved = resolveRef(schema.$ref, rootDefs, rootSchema);
		if (resolved) {
			const expanded = convertOpenAISchemaToGoogle(
				resolved,
				rootDefs,
				new Set(seenRefs).add(schema.$ref),
				rootSchema,
			);
			if (schema.description && !expanded.description) {
				expanded.description = schema.description;
			}
			return expanded;
		}
	}

	const converted: any = {};

	// Convert type to uppercase. JSON Schema allows `type` to be an array
	// (e.g. ["string", "null"] for nullable fields); Google expects a single
	// uppercase type plus a `nullable` flag instead.
	if (schema.type) {
		if (Array.isArray(schema.type)) {
			const nonNullTypes = schema.type.filter((t: unknown) => t !== "null");
			if (nonNullTypes.length !== schema.type.length) {
				converted.nullable = true;
			}
			if (typeof nonNullTypes[0] === "string") {
				converted.type = nonNullTypes[0].toUpperCase();
			}
		} else if (typeof schema.type === "string") {
			converted.type = schema.type.toUpperCase();
		}
	}

	// Copy description if present
	if (schema.description) {
		converted.description = schema.description;
	}

	// Handle object properties
	if (schema.properties) {
		converted.properties = {};
		for (const [key, value] of Object.entries(schema.properties)) {
			converted.properties[key] = convertOpenAISchemaToGoogle(
				value,
				rootDefs,
				seenRefs,
				rootSchema,
			);
		}
	}

	// Handle array items
	if (schema.items) {
		converted.items = convertOpenAISchemaToGoogle(
			schema.items,
			rootDefs,
			seenRefs,
			rootSchema,
		);
	}

	// Unions: Google has `anyOf` but no null type, so a null member becomes
	// `nullable` and a lone remaining member is folded into this node. A
	// single-member `allOf` (older pydantic wraps described refs in one) is
	// folded the same way.
	const union = Array.isArray(schema.anyOf)
		? schema.anyOf
		: Array.isArray(schema.oneOf)
			? schema.oneOf
			: Array.isArray(schema.allOf) && schema.allOf.length === 1
				? schema.allOf
				: undefined;
	if (Array.isArray(union)) {
		const members = union.filter((member: any) => member?.type !== "null");
		if (members.length !== union.length) {
			converted.nullable = true;
		}
		const convertedMembers = members.map((member: any) =>
			convertOpenAISchemaToGoogle(member, rootDefs, seenRefs, rootSchema),
		);
		if (convertedMembers.length === 1) {
			Object.assign(converted, {
				...convertedMembers[0],
				...converted,
			});
		} else if (convertedMembers.length > 1) {
			converted.anyOf = convertedMembers;
		}
	}

	// Copy required array if present
	if (schema.required) {
		converted.required = schema.required;
	}

	// Google's Schema has no `const`: pin a primitive value as a single-member
	// enum, as stripUnsupportedSchemaProperties does for tool parameters. An
	// explicit `enum` wins, and a bare const takes its type from the value.
	const pinned =
		schema.enum === undefined &&
		converted.anyOf === undefined &&
		schema.const !== "" &&
		(typeof schema.const === "string" ||
			typeof schema.const === "number" ||
			typeof schema.const === "boolean")
			? schema.const
			: undefined;
	if (pinned !== undefined && !converted.type) {
		converted.type =
			typeof pinned === "number" && Number.isInteger(pinned)
				? "INTEGER"
				: (typeof pinned).toUpperCase();
	}

	// Google's Schema proto represents every enum member as a string, and
	// Vertex rejects an enum on any non-STRING schema with a 400. Keep a
	// numeric or boolean enum as a description hint so the type survives.
	const normalizedEnum = normalizeGoogleSchemaEnum(
		pinned === undefined ? schema.enum : [pinned],
	);
	if (normalizedEnum !== undefined) {
		if (!converted.type || converted.type === "STRING") {
			converted.enum = normalizedEnum;
		} else {
			const hint = `Allowed values: ${normalizedEnum.join(", ")}`;
			converted.description = converted.description
				? `${converted.description} (${hint})`
				: hint;
		}
	}

	// Copy other common JSON schema properties that Google supports
	if (schema.format) {
		converted.format = schema.format;
	}

	// Note: Google doesn't support additionalProperties in the same way as OpenAI
	// We skip it here as it's not part of Google's schema format

	return converted;
}

interface CacheMarked {
	cache_control?: { ttl?: string };
	content?: unknown;
	type?: unknown;
}

function asCacheMarkedList(value: unknown): CacheMarked[] {
	return Array.isArray(value)
		? value.filter(
				(item): item is CacheMarked => !!item && typeof item === "object",
			)
		: [];
}

/**
 * Anthropic processes breakpoints in order (tools, system, messages) and
 * rejects a ttl="1h" one after a shorter one. Drops the shorter markers that
 * precede the last 1h marker, keeping the breakpoint the caller paid the 1h
 * write premium for.
 */
function dropCacheMarkersBeforeLongerTtl(body: {
	tools?: unknown;
	system?: unknown;
	messages?: unknown;
}): void {
	const blocks = [
		...asCacheMarkedList(body.tools),
		...asCacheMarkedList(body.system),
		...asCacheMarkedList(body.messages).flatMap((message) =>
			asCacheMarkedList(message.content).flatMap((block) => [
				block,
				...(block.type === "tool_result"
					? asCacheMarkedList(block.content)
					: []),
			]),
		),
	].filter((block) => block.cache_control);
	let lastOneHour = -1;
	blocks.forEach((block, index) => {
		if (block.cache_control?.ttl === "1h") {
			lastOneHour = index;
		}
	});
	for (const block of blocks.slice(0, Math.max(lastOneHour, 0))) {
		if (block.cache_control?.ttl !== "1h") {
			delete block.cache_control;
		}
	}
}

/**
 * Recursively sanitizes schemas for Cerebras:
 * - Ensures additionalProperties: false is set on all object schemas
 * - Removes unsupported string validation fields (format, minLength, maxLength, pattern)
 */
function sanitizeCerebrasSchema(schema: any): any {
	if (!schema || typeof schema !== "object") {
		return schema;
	}

	if (Array.isArray(schema)) {
		return schema.map((item) => sanitizeCerebrasSchema(item));
	}

	const result: any = { ...schema };

	// If this is an object type schema, ensure additionalProperties is false
	if (result.type === "object") {
		result.additionalProperties = false;
	}

	// Remove unsupported string validation fields (Cerebras doesn't support them)
	if (result.type === "string") {
		delete result.format;
		delete result.minLength;
		delete result.maxLength;
		delete result.pattern;
	}

	// Recursively process properties
	if (result.properties) {
		result.properties = Object.fromEntries(
			Object.entries(result.properties).map(([key, value]) => [
				key,
				sanitizeCerebrasSchema(value),
			]),
		);
	}

	// Recursively process items (for arrays)
	if (result.items) {
		result.items = sanitizeCerebrasSchema(result.items);
	}

	// Recursively process anyOf, oneOf, allOf
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		if (result[key] && Array.isArray(result[key])) {
			result[key] = result[key].map((item: any) =>
				sanitizeCerebrasSchema(item),
			);
		}
	}

	// Recursively process $defs/definitions
	if (result.$defs) {
		result.$defs = Object.fromEntries(
			Object.entries(result.$defs).map(([key, value]) => [
				key,
				sanitizeCerebrasSchema(value),
			]),
		);
	}
	if (result.definitions) {
		result.definitions = Object.fromEntries(
			Object.entries(result.definitions).map(([key, value]) => [
				key,
				sanitizeCerebrasSchema(value),
			]),
		);
	}

	return result;
}

/**
 * Resolves a $ref path like "#/$defs/QuestionOption" to the actual definition
 */
function resolveRef(
	ref: string,
	rootDefs: Record<string, any>,
	rootSchema?: any,
): any {
	if (ref === "#") {
		return rootSchema ?? null;
	}
	if (!ref.startsWith("#/")) {
		return null;
	}
	const [first, ...rest] = ref
		.slice(2)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
	// Prefer the namespace the ref names, so #/definitions/X still resolves
	// when the root also carries $defs.
	let node: any =
		rootSchema?.[first] ??
		(first === "$defs" || first === "definitions" ? rootDefs : undefined);
	for (const segment of rest) {
		if (!node || typeof node !== "object") {
			return null;
		}
		node = node[segment];
	}
	return node && typeof node === "object" ? node : null;
}

/**
 * The only keys Google's `Schema` proto accepts inside a function
 * declaration's `parameters`. Anything else — a JSON Schema keyword Google
 * never modelled (`readOnly`, `additionalItems`, `const`, …) or a vendor
 * extension a client's schema generator invented (`~optional`, `x-*`) —
 * is rejected outright with `Invalid JSON payload received. Unknown name
 * "<key>" at 'tools[0].function_declarations[N]…': Cannot find field.`,
 * failing the entire request with a 400 even though only one property of one
 * tool carried the key.
 *
 * This is an allowlist on purpose. The previous denylist could only ever be
 * as complete as the last such outage: clients keep emitting new extension
 * keys, and every unanticipated one is a hard failure rather than a
 * degradation.
 *
 * Deliberately omitted even though Google does accept them: `minLength`,
 * `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`, `minProperties`,
 * `maxProperties` and `not`. The gateway has always stripped those, and
 * forwarding them would change how models fill tool arguments, so restoring
 * them is a separate behavioural change rather than part of this fix.
 * `pattern` is forwarded on string nodes only (verified live on the Gemini
 * API), since a pinned value format is what a caller means by it. `const` is
 * rewritten below. `additionalProperties` has no field in this carrier (the
 * Gemini API 400s on it); only `parametersJsonSchema` would carry it. `$ref` /
 * `$defs` / `definitions` are absent because they are consumed by the inline
 * expansion below instead of being forwarded.
 */
const GOOGLE_SUPPORTED_SCHEMA_KEYS: ReadonlySet<string> = new Set([
	"type",
	"format",
	"title",
	"description",
	"nullable",
	"enum",
	"items",
	"properties",
	"required",
	"default",
	"anyOf",
	"oneOf",
	"allOf",
	"propertyOrdering",
	"example",
	"pattern",
]);

/**
 * Keys whose value is an instance value rather than a subschema. They are
 * copied verbatim: recursing into them would apply the schema allowlist to the
 * value's own fields, so an object-typed `default` or `example` would arrive
 * at the provider emptied out.
 */
const GOOGLE_OPAQUE_SCHEMA_VALUE_KEYS: ReadonlySet<string> = new Set([
	"default",
	"example",
]);

/**
 * JSON Schema lets `type` be a list of alternatives — `["string", "null"]` is
 * how most schema generators express an optional field — but Google's `Schema`
 * proto models `type` as a single enum. A list fails the entire request with
 * `Invalid JSON payload received. Unknown name "type" at
 * 'tools[0].function_declarations[N].parameters.properties[M].value': Proto
 * field is not repeating, cannot start list.`, and since that is a 400 it
 * classifies as `client_error`: no fallback, no retry.
 *
 * Collapse it the way the `response_format` path already does: `"null"` becomes
 * `nullable: true` and the first remaining member becomes the type. Picking one
 * member of a genuine multi-type union does lose information, but a single node
 * cannot express the union in Google's schema, and a narrowed type still yields
 * usable tool calls where the alternative is that every request carrying the
 * tool fails.
 */
function normalizeGoogleSchemaType(type: unknown): {
	type?: string;
	nullable: boolean;
} {
	if (typeof type === "string") {
		return { type, nullable: false };
	}
	if (!Array.isArray(type)) {
		return { nullable: false };
	}

	const nullable = type.includes("null");
	const firstNonNull = type.find(
		(entry): entry is string => typeof entry === "string" && entry !== "null",
	);
	// `["null"]` on its own has no Google equivalent — its `Type` enum has no
	// NULL member — so fall back to a nullable string.
	const resolved = firstNonNull ?? (nullable ? "string" : undefined);

	return { type: resolved, nullable };
}

/**
 * Recursively drops everything Google's schema parser does not accept and
 * expands $ref references inline, since Google supports neither $ref nor the
 * bulk of JSON Schema's validation vocabulary.
 */
function stripUnsupportedSchemaProperties(
	schema: any,
	rootDefs?: Record<string, any>,
	seenRefs: Set<string> = new Set(),
): any {
	if (!schema || typeof schema !== "object") {
		return schema;
	}

	if (Array.isArray(schema)) {
		return schema.map((item) =>
			stripUnsupportedSchemaProperties(item, rootDefs, seenRefs),
		);
	}

	// Extract $defs or definitions from root schema if present (only on first call)
	const defs = rootDefs ?? schema.$defs ?? schema.definitions ?? {};

	// Handle $ref - expand the reference inline
	if (schema.$ref) {
		// Guard against self-referential schemas (recursive types). Since Google
		// doesn't support $ref, an inline-expanded cycle would recurse forever and
		// overflow the stack, so we collapse the recursive node to a generic object.
		if (seenRefs.has(schema.$ref)) {
			const fallback: any = { type: "object" };
			if (schema.description) {
				fallback.description = schema.description;
			}
			return fallback;
		}
		const resolved = resolveRef(schema.$ref, defs);
		if (resolved) {
			// Expand the reference, preserving only description and default from the original node
			const expanded = stripUnsupportedSchemaProperties(
				{ ...resolved },
				defs,
				new Set(seenRefs).add(schema.$ref),
			);
			if (schema.description && !expanded.description) {
				expanded.description = schema.description;
			}
			if (schema.default !== undefined && expanded.default === undefined) {
				expanded.default = schema.default;
			}
			return expanded;
		}
		// If reference couldn't be resolved, remove $ref and continue
	}

	const cleaned: any = {};
	let nullableFromType = false;
	let nullableFromConst = false;
	let constEnum: string[] | undefined;
	let constType: string | undefined;

	for (const [key, value] of Object.entries(schema)) {
		// Google's `parameters` carrier has no `const` vocabulary: pin the value
		// as a single-member `enum`, which constrains the model identically and
		// which the carrier accepts. An explicit `enum` always wins. (#4148)
		if (key === "const") {
			if ("enum" in schema) {
				continue;
			}
			if (value === null) {
				// Google's Type enum has no NULL member, so a null-only constraint
				// cannot survive as an enum: String(null) would demand the literal
				// string "null". Fold it into `nullable` with the type list below.
				nullableFromConst = true;
				continue;
			}
			// Deferred to the emit below: whether it may become an `enum`
			// depends on the node's `type`, which may come later.
			constEnum = normalizeGoogleSchemaEnum([value]);
			constType =
				typeof value === "number"
					? Number.isInteger(value)
						? "integer"
						: "number"
					: typeof value;
			continue;
		}

		if (!GOOGLE_SUPPORTED_SCHEMA_KEYS.has(key)) {
			continue;
		}

		// `pattern` only has meaning on strings; Google's proto accepts it on
		// any node but the model has nothing to match it against elsewhere.
		if (key === "pattern") {
			if (typeof value === "string") {
				cleaned.pattern = value;
			}
			continue;
		}

		if (key === "enum") {
			const normalizedEnum = normalizeGoogleSchemaEnum(value);
			if (normalizedEnum !== undefined) {
				cleaned.enum = normalizedEnum;
			}
			continue;
		}

		if (GOOGLE_OPAQUE_SCHEMA_VALUE_KEYS.has(key)) {
			cleaned[key] = value;
			continue;
		}

		if (key === "type") {
			const normalized = normalizeGoogleSchemaType(value);
			if (normalized.type !== undefined) {
				cleaned.type = normalized.type;
			}
			nullableFromType ||= normalized.nullable;
			continue;
		}

		// For `properties` (a map of user-named fields to schemas), recurse into
		// each value but do not filter the field names themselves — otherwise a
		// tool parameter legitimately named `examples`, `prefill`, `const`, etc.
		// would be silently dropped.
		if (key === "properties") {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				continue;
			}
			const cleanedProps: Record<string, any> = {};
			for (const [propName, propSchema] of Object.entries(value)) {
				cleanedProps[propName] = stripUnsupportedSchemaProperties(
					propSchema,
					defs,
					seenRefs,
				);
			}
			cleaned[key] = cleanedProps;
			continue;
		}

		// Draft-4 tuple validation puts a list in `items`, which hits the same
		// "Proto field is not repeating" 400 as a list-valued `type`; Google's
		// `items` is a single schema, so keep the first entry.
		if (key === "items" && Array.isArray(value)) {
			const [first] = value;
			if (first && typeof first === "object") {
				cleaned.items = stripUnsupportedSchemaProperties(first, defs, seenRefs);
			}
			continue;
		}

		// Recursively clean nested objects
		if (value && typeof value === "object") {
			cleaned[key] = stripUnsupportedSchemaProperties(value, defs, seenRefs);
		} else {
			cleaned[key] = value;
		}
	}

	// Applied after the loop so either source wins over an explicit
	// `nullable: false` that contradicts it, whichever key came first.
	if (nullableFromType || nullableFromConst) {
		cleaned.nullable = true;
		// A bare `const: null` carries no type; Vertex rejects an untyped node.
		if (nullableFromConst && cleaned.type === undefined) {
			cleaned.type = "string";
		}
	}

	// Vertex rejects an `enum` on any non-STRING schema with a 400, so a
	// numeric or boolean const is kept as a description hint instead, the
	// same way convertOpenAISchemaToGoogle treats such an enum. (#4148)
	if (constEnum !== undefined) {
		// A bare `const` (no `type`) is common from schema generators. Vertex
		// rejects an untyped node outright, and the Gemini API ignores an enum
		// it cannot type, so take the type from the value itself.
		if (cleaned.type === undefined && constType !== undefined) {
			cleaned.type = constType;
		}
		if (
			typeof cleaned.type !== "string" ||
			cleaned.type.toLowerCase() === "string"
		) {
			cleaned.enum = constEnum;
		} else {
			const hint = `Allowed values: ${constEnum.join(", ")}`;
			cleaned.description =
				typeof cleaned.description === "string" && cleaned.description
					? `${cleaned.description} (${hint})`
					: hint;
		}
	}

	// A `pattern` that survived on a non-string node has nothing to match.
	if (
		cleaned.pattern !== undefined &&
		typeof cleaned.type === "string" &&
		cleaned.type.toLowerCase() !== "string"
	) {
		delete cleaned.pattern;
	}

	// Filter 'required' array to only include properties that exist in 'properties'
	if (
		cleaned.required &&
		Array.isArray(cleaned.required) &&
		cleaned.properties
	) {
		const existingProps = Object.keys(cleaned.properties);
		cleaned.required = cleaned.required.filter((prop: string) =>
			existingProps.includes(prop),
		);
		// Remove empty required array
		if (cleaned.required.length === 0) {
			delete cleaned.required;
		}
	}

	return cleaned;
}

const GOOGLE_THINKING_LEVELS = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
] as const;

/**
 * Maps a reasoning effort to a Gemini 3+ `thinkingLevel`. Models reject levels
 * they do not support (e.g. `minimal` on Gemini 3.7+ Flash and Pro, `xhigh`
 * before Gemini 4 Hydrogen), so an undeclared level rises to the next declared
 * one, capped at the highest declared level. `xhigh` is sent only when the
 * mapping declares it.
 */
function getGoogleThinkingLevel(
	effort: string,
	declared: ReasoningEffort[] | undefined,
): string {
	// max shares the top level.
	const level =
		effort === "max"
			? ("xhigh" as const)
			: (GOOGLE_THINKING_LEVELS.find((l) => l === effort) ?? ("high" as const));
	const supported = GOOGLE_THINKING_LEVELS.filter((l) =>
		declared?.length ? declared.includes(l) : l !== "xhigh",
	);
	if (supported.length === 0) {
		return level === "xhigh" ? "high" : level;
	}
	const index = GOOGLE_THINKING_LEVELS.indexOf(level);
	return (
		supported.find((l) => GOOGLE_THINKING_LEVELS.indexOf(l) >= index) ??
		supported[supported.length - 1]
	);
}

/**
 * Whether the upstream answers 400 to an effort its mapping does not declare.
 * Only refusals seen from the provider or documented by it belong here: other
 * upstreams accept undeclared tiers, and moving those would change requests
 * that work.
 */
function refusesUndeclaredEffort(
	provider: ProviderId,
	family: string | undefined,
	effort: ReasoningEffort,
	declared: readonly ReasoningEffort[],
): boolean {
	switch (provider) {
		case "openai":
		case "azure":
		case "mistral":
			return true;
		case "zai":
			// Models that can turn thinking off get a toggle, never an effort.
			return !declared.includes("none");
		case "inference.net":
			// Its DeepSeek chat template takes low, high, xhigh and max.
			return (
				family === "deepseek" && (effort === "minimal" || effort === "medium")
			);
		default:
			return false;
	}
}

/**
 * The declared effort closest to `effort`: the next one up, capped at the
 * highest declared, like `getGoogleThinkingLevel`.
 */
function nearestDeclaredEffort(
	effort: ReasoningEffort,
	declared: readonly ReasoningEffort[],
): ReasoningEffort {
	const supported = REASONING_EFFORTS.filter((e) => declared.includes(e));
	const index = REASONING_EFFORTS.indexOf(effort);
	return (
		supported.find((e) => REASONING_EFFORTS.indexOf(e) >= index) ??
		supported[supported.length - 1] ??
		effort
	);
}

/**
 * A caller who asks for less reasoning than the model can do is raised to its
 * lowest effort only up to this one. Above it the request is refused, so nobody
 * pays for `medium` or `high` reasoning after switching it off.
 */
const HIGHEST_RAISED_TO: ReasoningEffort = "low";

/** Whether `effort` is below a lowest declared effort it may not be raised to. */
function isRefusedRaise(
	effort: ReasoningEffort,
	declared: readonly ReasoningEffort[],
): boolean {
	const rank = (e: ReasoningEffort) => REASONING_EFFORTS.indexOf(e);
	const lowest = REASONING_EFFORTS.find(
		(e) => e !== "none" && declared.includes(e),
	);
	return (
		lowest !== undefined &&
		rank(effort) < rank(lowest) &&
		rank(lowest) > rank(HIGHEST_RAISED_TO)
	);
}

/**
 * Maps the unified `image_config.image_size` to xAI's `resolution` enum, which
 * only accepts the lowercase tier names `1k` and `2k` and 422s on anything else
 * (including `1K` and pixel-dimension strings). Callers pass sizes in whichever
 * shape their other providers use, so a tier is resolved from the longest pixel
 * edge when dimensions are given. Returns undefined when the size names no
 * xAI tier, so the request omits `resolution` and gets xAI's 1k default rather
 * than a hard rejection.
 */
export function mapXaiImageResolution(imageSize: string): string | undefined {
	const normalized = imageSize.trim().toLowerCase();
	if (normalized === "1k" || normalized === "2k") {
		return normalized;
	}

	const dimensions = normalized.match(/^(\d+)\s*[x*]\s*(\d+)$/);
	if (dimensions) {
		const longestEdge = Math.max(Number(dimensions[1]), Number(dimensions[2]));
		return longestEdge > 1536 ? "2k" : "1k";
	}

	return undefined;
}

const MEGAPIXEL = 1024 * 1024;
const FAL_1K_MAX_PIXELS = 2 * MEGAPIXEL;
const FAL_2K_MAX_PIXELS = 8 * MEGAPIXEL;

/**
 * Maps `image_config.image_size` to the `1K`/`2K`/`4K` tier of fal models
 * sized by resolution (FLUX 3.1 Image). Tiers are ~1, 4 and 16 MP, so a
 * `WIDTHxHEIGHT` size picks the nearest tier by area. Undefined for other
 * values.
 */
export function mapFalImageResolution(imageSize: string): string | undefined {
	const normalized = imageSize.trim().toUpperCase();
	if (normalized === "1K" || normalized === "2K" || normalized === "4K") {
		return normalized;
	}

	const dimensions = normalized.match(/^(\d+)\s*[X*]\s*(\d+)$/);
	if (dimensions) {
		const pixels = Number(dimensions[1]) * Number(dimensions[2]);
		if (pixels <= FAL_1K_MAX_PIXELS) {
			return "1K";
		}
		return pixels <= FAL_2K_MAX_PIXELS ? "2K" : "4K";
	}

	return undefined;
}

/**
 * xAI's image models accept `quality` as a strict enum and 422 on anything
 * outside it, so the unified `auto` (meaning "let the provider decide") is
 * dropped rather than forwarded.
 */
export function mapXaiImageQuality(imageQuality: string): string | undefined {
	const normalized = imageQuality.trim().toLowerCase();
	return normalized === "low" ||
		normalized === "medium" ||
		normalized === "high"
		? normalized
		: undefined;
}

/**
 * Recursively sanitizes tool input schemas for AWS Bedrock Converse.
 * Bedrock is stricter than Anthropic's direct API and rejects several JSON Schema
 * keywords that appear in OpenAI-style tool definitions from external agents.
 *
 * We intentionally keep a conservative subset that Bedrock accepts reliably:
 * type, description, properties, items, required, enum, default, anyOf, oneOf, allOf.
 */
function sanitizeBedrockSchema(
	schema: any,
	rootDefs?: Record<string, any>,
	seenRefs: Set<string> = new Set(),
): any {
	if (!schema || typeof schema !== "object") {
		return schema;
	}

	if (Array.isArray(schema)) {
		return schema.map((item) =>
			sanitizeBedrockSchema(item, rootDefs, seenRefs),
		);
	}

	const defs = rootDefs ?? schema.$defs ?? schema.definitions ?? {};

	if (typeof schema.$ref === "string") {
		// Guard against self-referential schemas (recursive types). Bedrock doesn't
		// support $ref, so an inline-expanded cycle would recurse forever and
		// overflow the stack; collapse the recursive node to a generic object.
		if (seenRefs.has(schema.$ref)) {
			const fallback: any = { type: "object", properties: {} };
			if (schema.description) {
				fallback.description = schema.description;
			}
			return fallback;
		}
		const resolved = resolveRef(schema.$ref, defs);
		if (resolved) {
			const expanded = sanitizeBedrockSchema(
				{ ...resolved },
				defs,
				new Set(seenRefs).add(schema.$ref),
			);
			if (schema.description && !expanded.description) {
				expanded.description = schema.description;
			}
			if (schema.default !== undefined && expanded.default === undefined) {
				expanded.default = schema.default;
			}
			return expanded;
		}
	}

	const cleaned: any = {};
	const allowedKeys = new Set([
		"type",
		"description",
		"properties",
		"items",
		"required",
		"enum",
		"default",
		"anyOf",
		"oneOf",
		"allOf",
	]);

	for (const [key, value] of Object.entries(schema)) {
		if (!allowedKeys.has(key)) {
			continue;
		}

		if (key === "description" && typeof value === "string" && !value.trim()) {
			continue;
		}

		if (
			key === "properties" &&
			value &&
			typeof value === "object" &&
			!Array.isArray(value)
		) {
			cleaned.properties = Object.fromEntries(
				Object.entries(value).map(([propertyName, propertyValue]) => [
					propertyName,
					sanitizeBedrockSchema(propertyValue, defs, seenRefs),
				]),
			);
			continue;
		}

		if (value && typeof value === "object") {
			cleaned[key] = sanitizeBedrockSchema(value, defs, seenRefs);
		} else {
			cleaned[key] = value;
		}
	}

	if (
		cleaned.required &&
		Array.isArray(cleaned.required) &&
		cleaned.properties &&
		typeof cleaned.properties === "object"
	) {
		const existingProps = Object.keys(cleaned.properties);
		cleaned.required = cleaned.required.filter((prop: string) =>
			existingProps.includes(prop),
		);
		if (cleaned.required.length === 0) {
			delete cleaned.required;
		}
	}

	if (cleaned.type === "object" && !cleaned.properties) {
		cleaned.properties = {};
	}

	return cleaned;
}

/**
 * Transforms messages for models that don't support system roles by converting system messages to user messages
 */
function transformMessagesForNoSystemRole(messages: any[]): any[] {
	return messages.map((message) => {
		if (message.role === "system") {
			return {
				...message,
				role: "user",
			};
		}
		return message;
	});
}

/**
 * Rewrites a mid-conversation system message as the user `<system-reminder>`
 * Claude clients use on models without a system role inside `messages`.
 */
function toSystemReminderMessage(message: BaseMessage): BaseMessage {
	if (message.role !== "system") {
		return message;
	}
	return {
		...message,
		role: "user",
		content:
			typeof message.content === "string"
				? toSystemReminderText(message.content)
				: message.content.map((part) =>
						isTextContent(part) && part.text
							? { ...part, text: toSystemReminderText(part.text) }
							: part,
					),
	};
}

/**
 * Maps the OpenAI-only `developer` role to `system`. Applied only for mappings
 * that declare `supportsDeveloperRole: false`, i.e. upstreams that reject
 * `developer` with a 400 ("developer is not one of ['system', 'assistant',
 * 'user', 'tool', 'function']"). `developer` is semantically a system
 * instruction, so downgrading it to `system` is safe on those upstreams.
 */
function transformDeveloperRole(messages: any[]): any[] {
	return messages.map((message) =>
		message.role === "developer" ? { ...message, role: "system" } : message,
	);
}

/**
 * Transforms message content types for OpenAI's Responses API.
 * The Responses API uses different content type identifiers:
 * - "text" -> "input_text" (for user/system/tool messages) or "output_text" (for assistant messages)
 * - "image_url" -> "input_image"
 */
function transformContentForResponsesApi(content: any, role: string): any {
	// Handle string content - wrap it in the appropriate format
	if (typeof content === "string") {
		if (role === "assistant") {
			return [{ type: "output_text", text: content }];
		}
		return [{ type: "input_text", text: content }];
	}

	// Handle array content
	if (Array.isArray(content)) {
		return content.map((part: any) => {
			// Carry OpenAI explicit prompt cache breakpoints (GPT-5.6+) through the
			// content-type rewrite. Unsupported markers are already stripped before
			// this transform runs, so anything still present must be forwarded.
			const breakpoint =
				part.prompt_cache_breakpoint !== undefined
					? { prompt_cache_breakpoint: part.prompt_cache_breakpoint }
					: undefined;
			if (part.type === "text") {
				// Transform "text" to "input_text" or "output_text" based on role
				if (role === "assistant") {
					return { type: "output_text", text: part.text, ...breakpoint };
				}
				return { type: "input_text", text: part.text, ...breakpoint };
			}
			if (part.type === "image_url") {
				// Transform "image_url" to "input_image". The Responses API accepts
				// both base64 data URLs and regular URLs as-is, so pass the value
				// through directly — no need to scan/validate the (possibly huge)
				// data-URL payload here.
				const imageUrl = part.image_url?.url ?? part.image_url;
				const detail = part.image_url?.detail;
				return {
					type: "input_image",
					image_url: imageUrl,
					...(detail !== undefined && { detail }),
					...breakpoint,
				};
			}
			if (role === "tool") {
				return part.type === "file"
					? { type: "input_file", ...part.file, ...breakpoint }
					: { type: "input_text", text: JSON.stringify(part), ...breakpoint };
			}
			// Return other content types as-is (they may need additional handling)
			return part;
		});
	}

	// Responses API requires content to be a string or array, never null
	if (content === null || content === undefined) {
		if (role === "assistant") {
			return [{ type: "output_text", text: "" }];
		}
		return [{ type: "input_text", text: "" }];
	}

	// Return as-is if not string or array
	return content;
}

/**
 * Transforms messages for OpenAI's Responses API format.
 * The Responses API uses a flat list of "items" rather than messages:
 * - Regular messages become items with role/content
 * - Assistant tool_calls become separate { type: "function_call" } items
 * - Tool result messages (role "tool" and the legacy role "function") become
 *   { type: "function_call_output" } items
 * Content types are also transformed (text -> input_text/output_text, image_url -> input_image)
 *
 * Tool results are paired with their function call via `call_id`. The Chat
 * Completions spec requires `tool_call_id` on `tool` messages, but real callers
 * sometimes omit it (legacy `function` role results carry only `name`, and some
 * clients drop the id when replaying history). We recover the id from the
 * preceding unmatched function calls, but only when the pairing is unambiguous:
 * by explicit id, by a unique matching function name, or when exactly one call
 * is still unmatched. Ambiguous cases throw rather than risk attaching a result
 * to the wrong call.
 */
/**
 * Extract encrypted reasoning payloads carried on an assistant message
 * (`reasoning_details` entries of type "reasoning.encrypted") back into
 * Responses API `reasoning` input items. Clients receive these payloads on
 * prior responses (store:false + include:["reasoning.encrypted_content"]) and
 * replay them to preserve reasoning across calls without stored responses.
 * Only OpenAI-Responses-shaped payloads are forwarded — opaque blobs from a
 * different provider/format would be rejected upstream.
 */
interface OpenAIResponsesReasoningItem {
	type: "reasoning";
	id?: string;
	summary: unknown[];
	encrypted_content: string;
}

function isEncryptedReasoningDetail(
	detail: ReasoningDetail,
): detail is ReasoningDetail & { data: string } {
	return (
		detail !== null &&
		typeof detail === "object" &&
		detail.type === "reasoning.encrypted" &&
		typeof detail.data === "string" &&
		detail.data.length > 0 &&
		// Require the explicit provenance tag the gateway stamps on every
		// payload it emits — an untagged blob could be a foreign format that
		// must not be relabeled as OpenAI encrypted reasoning.
		detail.format === "openai-responses-v1"
	);
}

function extractEncryptedReasoningItems(
	msg: BaseMessage,
): OpenAIResponsesReasoningItem[] {
	if (msg.role !== "assistant" || !Array.isArray(msg.reasoning_details)) {
		return [];
	}
	const items: OpenAIResponsesReasoningItem[] = [];
	for (const detail of msg.reasoning_details) {
		if (isEncryptedReasoningDetail(detail)) {
			items.push({
				type: "reasoning",
				...(typeof detail.id === "string" && { id: detail.id }),
				summary: [],
				encrypted_content: detail.data,
			});
		}
	}
	return items;
}

function transformMessagesForResponsesApi(
	messages: any[],
	replayReasoningText = false,
	/** Tools by name; the ones a message loads move out of it, in place. */
	loadableTools = new Map<string, unknown>(),
): any[] {
	const items: any[] = [];
	const loadedNames = new Set<string>();
	const loadToolsAfter = (msg: { loads_tools?: string[] } | undefined) => {
		const tools = (msg?.loads_tools ?? []).flatMap((name) => {
			const tool = loadableTools.get(name);
			loadableTools.delete(name);
			return tool ? [{ name, tool }] : [];
		});
		if (tools.length > 0) {
			tools.forEach(({ name }) => loadedNames.add(name));
			items.push({
				type: "additional_tools",
				role: "developer",
				tools: tools.map(({ tool }) => tool),
			});
		}
	};

	// FIFO of function calls emitted from assistant tool_calls that have not yet
	// been consumed by a function_call_output. Used to recover the call_id of a
	// tool/function result message that omits tool_call_id.
	const pendingCalls: { callId: string; name?: string }[] = [];

	const resolveCallId = (msg: any): string | undefined => {
		// Explicit tool_call_id wins, but only if it references a real pending
		// call. An id that matches nothing is orphaned (OpenAI would reject the
		// function_call_output), so surface a clean 400 rather than trust it.
		if (msg.tool_call_id) {
			const idx = pendingCalls.findIndex((c) => c.callId === msg.tool_call_id);
			if (idx === -1) {
				return undefined;
			}
			pendingCalls.splice(idx, 1);
			return msg.tool_call_id;
		}
		// No explicit id: recover only when the pairing is unambiguous. Guessing
		// (oldest-first) silently misattributes a tool output to the wrong call
		// when parallel results arrive out of order, so prefer a clean 400.
		// Legacy `function` role (and tool messages that carry a function name):
		// pair only when exactly one pending call shares that name.
		if (msg.name) {
			const named = pendingCalls.filter((c) => c.name === msg.name);
			if (named.length === 1) {
				const idx = pendingCalls.findIndex((c) => c.name === msg.name);
				return pendingCalls.splice(idx, 1)[0].callId;
			}
		}
		// Otherwise recover only when exactly one call is still unmatched.
		if (pendingCalls.length === 1) {
			return pendingCalls.shift()?.callId;
		}
		return undefined;
	};

	for (const [index, msg] of messages.entries()) {
		loadToolsAfter(messages[index - 1]);
		// Tool/function result messages become function_call_output items
		if (msg.role === "tool" || msg.role === "function") {
			const callId = resolveCallId(msg);
			if (!callId) {
				throw new RequestError(
					"tool message could not be matched to a preceding tool call; the Responses API requires every function_call_output to reference a function_call (supply tool_call_id)",
				);
			}
			// The output takes input_text/input_image parts, so a screenshot
			// stays an image; text-only arrays keep the stringified form.
			const output =
				typeof msg.content === "string"
					? msg.content
					: Array.isArray(msg.content) &&
						  msg.content.some((part: any) => part?.type === "image_url")
						? transformContentForResponsesApi(msg.content, "tool")
						: msg.content !== null && msg.content !== undefined
							? JSON.stringify(msg.content)
							: "";
			items.push({
				type: "function_call_output",
				call_id: callId,
				output,
			});
			continue;
		}

		// Replay encrypted reasoning from prior turns ahead of the assistant
		// items it preceded, mirroring the item order the Responses API emits.
		if (msg.role === "assistant") {
			const reasoningItems = extractEncryptedReasoningItems(msg);
			items.push(...reasoningItems);
			// DeepSeek V4 400s a thinking-mode tool continuation unless the
			// turn's plain reasoning comes back as a `reasoning_text` item.
			if (
				replayReasoningText &&
				reasoningItems.length === 0 &&
				typeof msg.reasoning_content === "string" &&
				msg.tool_calls?.length > 0
			) {
				items.push({
					type: "reasoning",
					summary: [],
					content: [{ type: "reasoning_text", text: msg.reasoning_content }],
				});
			}
			// A reasoning-only carrier (a prior turn that ended before emitting a
			// message, e.g. on max_output_tokens) has no message to emit — the
			// reasoning items above are the whole turn.
			if (
				reasoningItems.length > 0 &&
				(msg.content === null || msg.content === undefined) &&
				(!msg.tool_calls || msg.tool_calls.length === 0)
			) {
				continue;
			}
		}

		// Assistant messages with tool_calls: emit function_call items and the
		// message(s) in the provider's original order. Separate phased message
		// items (message_items) are replayed individually, interleaved with the
		// calls per their preceding_tool_calls position; otherwise the single
		// message follows the function calls by default (matching the order the
		// Responses API emits and convertResponsesInputToMessages folded from),
		// with pre-tool commentary marked via content_before_tool_calls going
		// first.
		if (
			msg.role === "assistant" &&
			msg.tool_calls &&
			msg.tool_calls.length > 0
		) {
			const toolCallCount = msg.tool_calls.length;
			const messageItems: Array<{
				precedingToolCalls: number;
				item: Record<string, unknown>;
			}> = [];
			if (Array.isArray(msg.message_items) && msg.message_items.length > 0) {
				for (const item of msg.message_items) {
					messageItems.push({
						precedingToolCalls: item.preceding_tool_calls ?? toolCallCount,
						item: {
							role: "assistant",
							content: transformContentForResponsesApi(item.text, "assistant"),
							...(item.phase ? { phase: item.phase } : {}),
						},
					});
				}
			} else if (msg.content !== null && msg.content !== undefined) {
				// Single assistant message content (preserve empty strings)
				messageItems.push({
					precedingToolCalls: msg.content_before_tool_calls ? 0 : toolCallCount,
					item: {
						role: "assistant",
						content: transformContentForResponsesApi(msg.content, "assistant"),
						...(msg.phase ? { phase: msg.phase } : {}),
					},
				});
			}

			let nextMessage = 0;
			const emitMessagesUpTo = (callsEmitted: number) => {
				while (
					nextMessage < messageItems.length &&
					messageItems[nextMessage]!.precedingToolCalls <= callsEmitted
				) {
					items.push(messageItems[nextMessage]!.item);
					nextMessage++;
				}
			};

			// Emit each tool call as a separate function_call item, with any
			// message items restored to their original positions between them.
			msg.tool_calls.forEach((toolCall: any, callIndex: number) => {
				emitMessagesUpTo(callIndex);
				items.push({
					type: "function_call",
					call_id: toolCall.id,
					name: toolCall.function.name,
					// Models before GPT-5.6 put a tool added in place in a namespace
					// of its own name and require it back; later ones accept it.
					...(loadedNames.has(toolCall.function.name) && {
						namespace: toolCall.function.name,
					}),
					arguments: toolCall.function.arguments,
				});
				pendingCalls.push({
					callId: toolCall.id,
					name: toolCall.function?.name,
				});
			});
			emitMessagesUpTo(Number.MAX_SAFE_INTEGER);
			continue;
		}

		// Assistant messages carrying separate phased message items but no tool
		// calls: replay each item individually.
		if (
			msg.role === "assistant" &&
			Array.isArray(msg.message_items) &&
			msg.message_items.length > 0
		) {
			for (const item of msg.message_items) {
				items.push({
					role: "assistant",
					content: transformContentForResponsesApi(item.text, "assistant"),
					...(item.phase ? { phase: item.phase } : {}),
				});
			}
			continue;
		}

		// Regular messages: transform content types. The Responses API input
		// message items only accept `role`/`content` and reject `name` (Chat
		// Completions allows `name` on system/user/assistant messages), so it is
		// intentionally dropped here to avoid a 400 "Unknown parameter:
		// 'input[N].name'".
		items.push({
			role: msg.role,
			content: transformContentForResponsesApi(msg.content, msg.role),
			...(msg.role === "assistant" && msg.phase ? { phase: msg.phase } : {}),
		});
	}
	loadToolsAfter(messages.at(-1));

	return items;
}

/**
 * Validated copy of a caller's cache marker for an upstream that takes
 * Anthropic-style markers verbatim: `{type: "ephemeral"}` plus a known `ttl`.
 * Anything else is malformed and dropped.
 */
function normalizeCacheControl(marker: unknown): CacheControl | undefined {
	if (
		!marker ||
		typeof marker !== "object" ||
		(marker as { type?: unknown }).type !== "ephemeral"
	) {
		return undefined;
	}
	const ttl = (marker as { ttl?: unknown }).ttl;
	return ttl === "5m" || ttl === "1h"
		? { type: "ephemeral", ttl }
		: { type: "ephemeral" };
}

/**
 * Normalizes text-part markers (dropping malformed ones) and removes markers
 * from every other part type, which OpenAI-compatible upstreams do not take.
 */
function normalizeContentCacheControl(message: BaseMessage): BaseMessage {
	if (!Array.isArray(message.content)) {
		return message;
	}
	let mutated = false;
	const content = message.content.map((part) => {
		const record = part as unknown as Record<string, unknown>;
		if (record?.cache_control === undefined) {
			return part;
		}
		mutated = true;
		const { cache_control: marker, ...rest } = record;
		const normalized =
			record.type === "text" ? normalizeCacheControl(marker) : undefined;
		return (normalized
			? { ...rest, cache_control: normalized }
			: rest) as unknown as typeof part;
	});
	return mutated ? { ...message, content } : message;
}

/**
 * Moves a tool message's `tool_result_cache_control` onto its last text part,
 * the only place an OpenAI-compatible upstream can carry it. A string result
 * becomes a single text part.
 */
function attachToolResultCacheControl(message: BaseMessage): BaseMessage {
	if (message.tool_result_cache_control === undefined) {
		return message;
	}
	const { tool_result_cache_control: marker, ...rest } = message;
	const cacheControl = normalizeCacheControl(marker);
	if (!cacheControl) {
		return rest;
	}
	if (typeof rest.content === "string") {
		return rest.content === ""
			? rest
			: {
					...rest,
					content: [
						{ type: "text", text: rest.content, cache_control: cacheControl },
					],
				};
	}
	if (!Array.isArray(rest.content)) {
		return rest;
	}
	let lastText = -1;
	rest.content.forEach((part, index) => {
		if (isTextContent(part)) {
			lastText = index;
		}
	});
	if (lastText === -1) {
		return rest;
	}
	return {
		...rest,
		content: rest.content.map((part, index) =>
			index === lastText ? { ...part, cache_control: cacheControl } : part,
		),
	};
}

/**
 * Prepares the request body for different providers.
 *
 * @param usedProvider - Provider id used for routing.
 * @param usedInternalModel - Canonical LLM Gateway model id. Used
 *   for ALL internal lookups (model def + provider mapping). Never the
 *   provider-specific upstream id.
 * @param usedRegion - Region the request is bound to, when the mapping has
 *   per-region variants. Used together with `usedProvider` to disambiguate.
 * @param usedExternalId - Provider-specific upstream model id. Used only as
 *   the `model:` value in the upstream request body — never for lookups.
 * @param providerCacheControlMode - Project's provider cache-write policy.
 *   `auto` forwards caller markers and injects more on long prompts,
 *   `passthrough` only forwards, `off` strips everything.
 */
const WAN_EDIT_MAX_PIXELS = 2048 * 2048;

function exceedsWanEditPixelLimit(imageSize: string): boolean {
	if (imageSize.toUpperCase() === "4K") {
		return true;
	}
	const match = /^(\d+)[x*](\d+)$/i.exec(imageSize);
	return (
		match !== null && Number(match[1]) * Number(match[2]) > WAN_EDIT_MAX_PIXELS
	);
}

/** Why Alibaba cannot draw this, from the limits the mapping declares. */
function alibabaImageRefusal(
	model: string,
	mapping: ProviderModelMapping | undefined,
	config: { image_size?: string; n?: number; output_format?: string },
	inputImageCount: number,
	forcesAlpha: boolean,
): string | undefined {
	const { maxImagesPerRequest, maxInputImages, imagePixelLimits } =
		mapping ?? {};
	const { image_size: size, n, output_format: format } = config;
	if (n !== undefined && (!Number.isInteger(n) || n < 1)) {
		return `${model} takes a whole number of images from 1; n=${n} is not supported`;
	}
	if (n && maxImagesPerRequest !== undefined && n > maxImagesPerRequest) {
		return `${model} generates at most ${maxImagesPerRequest} images per request; n=${n} is not supported`;
	}
	if (maxInputImages !== undefined && inputImageCount > maxInputImages) {
		return `${model} accepts at most ${maxInputImages} input images`;
	}
	if (forcesAlpha && format && format !== "png") {
		return `${model} returns transparent images as PNG; output_format "${format}" is not supported with background "transparent"`;
	}
	if (!imagePixelLimits || !size || size === "auto") {
		return undefined;
	}
	const pixels = /^(\d+)[x*](\d+)$/i.exec(size);
	if (!pixels) {
		return `Unsupported image_size "${size}". ${model} takes WIDTHxHEIGHT`;
	}
	const { minPixels, maxPixels, maxAspectRatio } = imagePixelLimits;
	const width = Number(pixels[1]);
	const height = Number(pixels[2]);
	if (width * height < minPixels || width * height > maxPixels) {
		return `Unsupported image_size "${size}". ${model} takes ${minPixels} to ${maxPixels} pixels in total`;
	}
	if (Math.max(width, height) > Math.min(width, height) * maxAspectRatio) {
		return `Unsupported image_size "${size}". ${model} takes aspect ratios from 1:${maxAspectRatio} to ${maxAspectRatio}:1`;
	}
	return undefined;
}

function extractLastUserPromptAndImages(messages: BaseMessage[]): {
	prompt: string;
	imageUrls: string[];
} {
	const lastUserMessage = [...messages]
		.reverse()
		.find((m) => m.role === "user");
	let prompt = "";
	const imageUrls: string[] = [];
	if (typeof lastUserMessage?.content === "string") {
		prompt = lastUserMessage.content;
	} else if (Array.isArray(lastUserMessage?.content)) {
		for (const part of lastUserMessage.content) {
			if (part.type === "text" && part.text) {
				prompt += (prompt ? "\n" : "") + part.text;
			} else if (part.type === "image_url" && part.image_url) {
				const url =
					typeof part.image_url === "string"
						? part.image_url
						: part.image_url.url;
				if (url) {
					imageUrls.push(url);
				}
			}
		}
	}
	return { prompt, imageUrls };
}

const CLAUDE_MIN_THINKING_BUDGET = 1024;
const CLAUDE_MAX_THINKING_BUDGET = 128000;
// Reply allowance kept above the thinking budget in max_tokens.
const CLAUDE_MIN_RESPONSE_TOKENS = 1000;

/**
 * Claude thinking budget for an effort or explicit `reasoning.max_tokens`,
 * capped so budget plus a reply allowance fits the mapping's `maxOutput`:
 * Anthropic needs max_tokens > budget_tokens, and the gateway rejects an
 * effective max_tokens above `maxOutput` (e.g. effort "max" on a 32K model).
 */
function claudeThinkingBudget(
	effort: string | undefined,
	reasoningMaxTokens: number | undefined,
	noEffortBudget: number,
	maxOutput: number | undefined,
): number {
	let budget: number;
	if (reasoningMaxTokens !== undefined) {
		budget = Math.max(
			Math.min(reasoningMaxTokens, CLAUDE_MAX_THINKING_BUDGET),
			CLAUDE_MIN_THINKING_BUDGET,
		);
	} else if (!effort) {
		budget = noEffortBudget;
	} else {
		switch (effort) {
			case "low":
				budget = 1024;
				break;
			case "high":
				budget = 4000;
				break;
			case "xhigh":
				budget = 16000;
				break;
			case "max":
				budget = 32000;
				break;
			default:
				budget = 2000;
		}
	}
	if (maxOutput === undefined) {
		return budget;
	}
	return Math.max(
		Math.min(budget, maxOutput - CLAUDE_MIN_RESPONSE_TOKENS),
		Math.min(budget, CLAUDE_MIN_THINKING_BUDGET),
	);
}

/** Smallest max_tokens leaving a reply allowance above the budget, capped at `maxOutput`. */
function claudeThinkingMaxTokensFloor(
	budget: number,
	maxOutput: number | undefined,
): number {
	const floor = budget + CLAUDE_MIN_RESPONSE_TOKENS;
	return maxOutput === undefined ? floor : Math.min(floor, maxOutput);
}

// The Images API derives a ratio from pixel sizes ("3840x2160" → "3840:2160");
// reduce it ("16:9") so it matches the supported list.
function reduceAspectRatio(ratio: string | undefined): string | undefined {
	const match = ratio?.match(/^(\d+):(\d+)$/);
	if (!match) {
		return ratio;
	}
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (width === 0 || height === 0) {
		return ratio;
	}
	let a = width;
	let b = height;
	while (b) {
		[a, b] = [b, a % b];
	}
	return `${width / a}:${height / a}`;
}

export async function prepareRequestBody(
	usedProvider: ProviderId,
	usedInternalModel: string,
	usedRegion: string | null,
	usedExternalId: string,
	messages: BaseMessage[],
	stream: boolean,
	temperature: number | undefined,
	max_tokens: number | undefined,
	top_p: number | undefined,
	frequency_penalty: number | undefined,
	presence_penalty: number | undefined,
	response_format: OpenAIRequestBody["response_format"],
	tools?: OpenAIToolInput[],
	tool_choice?: ToolChoiceType,
	reasoning_effort?:
		"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
	supportsReasoning?: boolean,
	isProd = false,
	maxImageSizeMB = 20,
	userPlan: "free" | "pro" | "enterprise" | null = null,
	sensitive_word_check?: { status: "DISABLE" | "ENABLE" },
	image_config?: {
		aspect_ratio?: string;
		image_size?: string;
		image_quality?: string;
		moderation?: string;
		complexity?: "low" | "medium" | "high";
		background?: string;
		output_format?: string;
		svg?: SvgImageOptions | null;
		output_compression?: number;
		frame_count?: number;
		frame_duration_ms?: number;
		markup?: { image_url: string };
		n?: number;
		seed?: number;
	},
	effort?: "low" | "medium" | "high",
	imageGenerations?: boolean,
	webSearchTool?: WebSearchTool,
	reasoning_max_tokens?: number,
	useResponsesApi?: boolean,
	prompt_cache_key?: string,
	prompt_cache_retention?: PromptCacheRetention,
	providerCacheControlMode: ProviderCacheControlMode = "auto",
	n?: number,
	service_tier?: "auto" | "default" | "flex" | "priority",
	verbosity?: "low" | "medium" | "high",
	prompt_cache_options?: PromptCacheOptions,
	session_id?: string,
	reasoning_context?: "auto" | "current_turn" | "all_turns",
	safety_identifier?: string,
	/**
	 * The mapping routing actually selected. Only Airside-listed pairs differ
	 * from the static catalogue lookup — their fields live in the carrier's
	 * row, and the static entry may be gone — so request shaping reads it.
	 */
	resolvedProviderMapping?: ProviderModelMapping,
	reasoning_mode?: ReasoningMode,
	providerCacheAutoTtl: ProviderCacheAutoTtl = "5m",
	parallel_tool_calls?: boolean,
	/**
	 * The mapping's declared web search shape. Passed on its own because
	 * Airside carriers on the OpenAI transport resolve no mapping here.
	 */
	webSearchFormat?: WebSearchFormat,
	/**
	 * The custom provider key opted in to forwarding caller `cache_control`
	 * markers. Only read when `usedProvider` is `custom`.
	 */
	forwardCacheControl = false,
	/**
	 * The caller used `/v1/responses`, where an unset tool `strict` means true,
	 * so it stays unset upstream.
	 */
	keepUnsetToolStrict = false,
	stop?: string | string[],
	seed?: number,
	/** The caller opted in to Google's Interactions API where it can serve. */
	googleInteractions = false,
): Promise<ProviderRequestBody | FormData> {
	const unnamedToolCalls = dropUnnamedToolCalls(messages);
	if (unnamedToolCalls.droppedToolCalls > 0) {
		logger.warn("Dropping unnamed tool calls from conversation history", {
			usedProvider,
			usedInternalModel,
			droppedToolCalls: unnamedToolCalls.droppedToolCalls,
		});
		messages = unnamedToolCalls.messages;
	}
	const emptyAssistantTurns = dropEmptyAssistantTurns(messages);
	if (emptyAssistantTurns.droppedTurns > 0) {
		logger.debug("Dropping empty assistant turns from conversation history", {
			usedProvider,
			usedInternalModel,
			droppedTurns: emptyAssistantTurns.droppedTurns,
		});
		messages = emptyAssistantTurns.messages;
	}
	// Check after dropping unnamed calls, so a marker on a dropped result does
	// not count, and before provider transforms can strip a caller's markers.
	const hasCacheMarker = (part: object) =>
		"cache_control" in part && part.cache_control !== undefined;
	const hasCallerCacheMarkers =
		providerCacheAutoTtl === "1h" &&
		providerCacheControlMode === "auto" &&
		(tools?.some(hasCacheMarker) ||
			messages.some(
				(message) =>
					message.tool_result_cache_control !== undefined ||
					(Array.isArray(message.content) &&
						message.content.some(hasCacheMarker)) ||
					message.anthropic_native_blocks?.some(hasCacheMarker),
			));
	tools = normalizeToolParameters(tools);
	// Claude on AWS Bedrock's Messages API is shaped as Anthropic from its
	// Bedrock mapping. The gateway passes the `anthropic` transport; callers
	// that pass `aws-bedrock` itself (key validation) land here the same way.
	if (usedProvider === "aws-bedrock") {
		const bedrockMapping = getProviderMapping(
			resolvedProviderMapping
				? [resolvedProviderMapping]
				: models.find((m) => m.id === usedInternalModel)?.providers,
			usedProvider,
			usedRegion,
		);
		if (bedrockMapping?.apiFormat === "anthropic-messages") {
			usedProvider = "anthropic";
			resolvedProviderMapping = bedrockMapping;
		}
	}
	// Anthropic's server-side tool search (`defer_loading` plus the tool search
	// tool) only exists on the Anthropic Messages API. Anywhere else the tools
	// are still sent, just without deferral, so the request degrades to ordinary
	// eager tool loading instead of failing on an unknown property.
	const anthropicMessagesApi = usesAnthropicMessagesApi(usedProvider);
	// Read before the strip below: Bedrock Converse has no per-tool field and
	// takes fine-grained tool streaming as a request-wide beta instead, so it
	// only applies when every tool opted in to unvalidated partial input.
	const functionToolsForEager = tools?.filter(isFunctionTool) ?? [];
	const eagerToolInputStreaming =
		functionToolsForEager.length > 0 &&
		functionToolsForEager.every((tool) => tool.eager_input_streaming === true);
	if (!anthropicMessagesApi) {
		if (tools?.some(isToolSearchTool)) {
			logger.warn(
				"Dropping Anthropic tool search for a non-Anthropic provider",
				{ usedProvider, usedInternalModel, toolCount: tools.length },
			);
		}
		if (tools?.some(isWebFetchTool)) {
			logger.warn("Dropping Anthropic web fetch for a non-Anthropic provider", {
				usedProvider,
				usedInternalModel,
			});
		}
		tools = stripAnthropicToolExtensions(tools);
		messages = stripAnthropicNativeBlocks(messages);
	}
	const modelDef = models.find((m) => m.id === usedInternalModel);
	// Org custom models keep the static lookup: their DB mapping was never
	// used for request shaping.
	// A web search request rerouted by `webSearchApiFormat` arrives under the
	// generic transport, but is still shaped by its own provider's mapping, as
	// is Claude on AWS Bedrock's Messages API under the Anthropic transport.
	const awsBedrockMessages =
		usedProvider === "anthropic" &&
		resolvedProviderMapping?.providerId === "aws-bedrock";
	// Meta Muse on Vertex rides the OpenAI Responses transport.
	const vertexResponses =
		usedProvider === "openai" &&
		resolvedProviderMapping?.providerId === "vertex-openai" &&
		resolvedProviderMapping.apiFormat === "openai-responses";
	const optionsProvider =
		resolvedProviderMapping &&
		((webSearchTool && resolvedProviderMapping.webSearchApiFormat) ||
			awsBedrockMessages ||
			vertexResponses)
			? (resolvedProviderMapping.providerId as ProviderId)
			: usedProvider;
	const providerMappingForOptions = getProviderMapping(
		resolvedProviderMapping && usedProvider !== "custom"
			? [resolvedProviderMapping]
			: modelDef?.providers,
		optionsProvider,
		usedRegion,
	);
	const toolLoadMapping = resolvedProviderMapping ?? providerMappingForOptions;
	const usesGoogleInteractions =
		googleInteractions &&
		usedProvider === "google-ai-studio" &&
		toolLoadMapping !== undefined &&
		mappingTakesGoogleInteractions(toolLoadMapping) &&
		googleInteractionsCover({
			// Cache-only search is dropped for Google below.
			webSearchTool:
				webSearchTool?.external_web_access === false
					? undefined
					: webSearchTool,
			imageGenerations,
			image_config,
			n,
			reasoning_max_tokens,
		});
	const toolsLoadInPlace = usesGoogleInteractions
		? // Google offers added tools only while the choice is `auto`.
			tool_choice === undefined || tool_choice === "auto"
		: addsToolsInPlace(
				usedProvider,
				toolLoadMapping,
				useResponsesApi ??
					providerMappingForOptions?.supportsResponsesApi === true,
			);
	const forcedToolName = getForcedToolName(tool_choice);
	messages = filterToolLoads(
		messages,
		(name) => toolsLoadInPlace && name !== forcedToolName,
	);
	// `supportedParameters` lists are partial, so their silence never gates
	// long-standing fields — but stop/seed were never forwarded before this
	// existed, so when a mapping declares a non-empty list omitting them, keep
	// the pre-existing omission instead of risking a 4xx from strict upstreams.
	const stopSeedParams = providerMappingForOptions?.supportedParameters;
	if (stopSeedParams && stopSeedParams.length > 0) {
		if (!stopSeedParams.includes("stop")) {
			stop = undefined;
		}
		if (!stopSeedParams.includes("seed")) {
			seed = undefined;
		}
	}
	// Cache-only search (`external_web_access: false`) exists only on OpenAI's
	// Responses API. Anywhere else the tool would run a live, billed search the
	// caller did not ask for, so it is dropped.
	if (
		webSearchTool?.external_web_access === false &&
		!(
			usedProvider === "openai" &&
			providerMappingForOptions?.webSearch === true &&
			(useResponsesApi ??
				providerMappingForOptions.supportsResponsesApi === true)
		)
	) {
		webSearchTool = undefined;
	}
	// A forced search maps to `tool_choice: "required"` in the tool shape,
	// unless the mapping declares it does not take that mode.
	const formatToolChoices = (
		resolvedProviderMapping ?? providerMappingForOptions
	)?.supportedToolChoices;
	let declaredWebSearchApplied = false;
	const applyDeclaredWebSearch = (body: Record<string, any>) => {
		if (webSearchTool && webSearchFormat) {
			declaredWebSearchApplied = true;
			applyWebSearchFormat(
				body,
				webSearchTool,
				webSearchFormat,
				!formatToolChoices?.length || formatToolChoices.includes("required"),
			);
		}
	};
	const applySamplingParams = (
		body: Record<string, any>,
		opts?: {
			maxTokensField?: "max_tokens" | "max_completion_tokens";
			omitStop?: boolean;
		},
	) => {
		if (temperature !== undefined) {
			body.temperature = temperature;
		}
		if (max_tokens !== undefined) {
			body[opts?.maxTokensField ?? "max_tokens"] = max_tokens;
		}
		if (top_p !== undefined) {
			body.top_p = top_p;
		}
		if (frequency_penalty !== undefined) {
			body.frequency_penalty = frequency_penalty;
		}
		if (presence_penalty !== undefined) {
			body.presence_penalty = presence_penalty;
		}
		if (stop !== undefined && !opts?.omitStop) {
			body.stop = stop;
		}
		if (seed !== undefined) {
			body.seed = seed;
		}
	};
	// Mappings that can turn thinking off declare `none` in `reasoningEfforts`;
	// elsewhere `none` sends nothing and the provider default is kept.
	const applyBinaryThinkingDisable = (body: Record<string, any>) => {
		if (reasoning_effort === "none") {
			const canDisableThinking =
				providerMappingForOptions?.reasoningEfforts?.includes("none") ?? false;
			if (supportsReasoning && canDisableThinking) {
				body.thinking = { type: "disabled" };
			}
		} else if (reasoning_effort !== undefined) {
			body.reasoning_effort = reasoning_effort;
		}
	};
	const supportedServiceTier =
		(service_tier === "flex" || service_tier === "priority") &&
		supportsServiceTier(
			usedInternalModel,
			usedProvider,
			service_tier,
			usedRegion,
		)
			? service_tier
			: undefined;

	// `none` reasoning effort is handled natively by a few providers:
	// OpenAI/Azure forward it (their newer models accept it to turn reasoning
	// off), and Google, Moonshot, Alibaba, MiniMax, Xiaomi, DeepSeek, Fireworks,
	// Together AI, ByteDance, and Z.ai reason by default so they must explicitly disable
	// thinking when asked. Claude (Anthropic, Vertex, Azure and Bedrock Converse)
	// receives it as `thinking: { type: "disabled" }` so an explicit disable
	// reaches the model. Every other provider treats the
	// absence of reasoning_effort as "off" already, so normalize `none` away for them to
	// avoid forwarding an unsupported enum value. A mapping that publishes
	// `none` in its `reasoningEfforts` catalog entry is authoritative too —
	// it documents that the provider accepts the value, so forward it even
	// when the provider is not in the allowlist above (#3423).
	const usesBedrockClaudeConverse =
		usesAwsBedrockConverse(
			usedProvider,
			providerMappingForOptions?.apiFormat,
		) && modelDef?.family === "anthropic";
	// Some adaptive-only Claude models (Fable 5, Sonnet 5.5, Opus 5.5) reject
	// `thinking: { type: "disabled" }`; adaptive mappings that accept it declare
	// `none` in `reasoningEfforts`. Budget-era Claude models all accept it.
	const claudeCanDisableThinking =
		providerMappingForOptions?.reasoningMode !== "adaptive" ||
		(providerMappingForOptions?.reasoningEfforts?.includes("none") ?? false);
	const handlesNoneNatively =
		usedProvider === "openai" ||
		usedProvider === "azure" ||
		usedProvider === "aws-mantle" ||
		usedProvider === "google-ai-studio" ||
		usedProvider === "google-vertex" ||
		usedProvider === "quartz" ||
		usedProvider === "moonshot" ||
		usedProvider === "alibaba" ||
		usedProvider === "minimax" ||
		usedProvider === "xiaomi" ||
		usedProvider === "deepseek" ||
		usedProvider === "fireworks" ||
		usedProvider === "together-ai" ||
		usedProvider === "bytedance" ||
		usedProvider === "zai" ||
		usedProvider === "anthropic" ||
		usedProvider === "vertex-anthropic" ||
		usedProvider === "azure-anthropic" ||
		usesBedrockClaudeConverse ||
		(providerMappingForOptions?.reasoningEfforts?.includes("none") ?? false);
	// Tencent thinks on `high` when a request sets no level, DeepInfra not at all.
	// Ask for `high` there, so the answer does not depend on the route.
	if (
		supportsReasoning &&
		usedProvider === "deepinfra" &&
		usedInternalModel === "hy4.1-flash" &&
		reasoning_effort === undefined &&
		reasoning_max_tokens === undefined
	) {
		reasoning_effort = "high";
	}
	// Automatic routing skips mappings that do not declare the requested effort,
	// but a request that names the provider still arrives here. Where the
	// upstream is known to answer 400 to an undeclared tier, send the nearest
	// declared one instead; everywhere else tiers are forwarded as-is. Providers
	// that take a thinking budget instead of an effort enum (Anthropic, Google)
	// translate each tier to a budget below. Runs before `none` is dropped: a
	// model that always reasons would then use its default, often its highest.
	const declaredEfforts = providerMappingForOptions?.reasoningEfforts;
	if (
		reasoning_effort !== undefined &&
		declaredEfforts?.length &&
		!declaredEfforts.includes(reasoning_effort) &&
		// The provider serving the request, not the transport it is shaped for:
		// Meta Muse on Vertex arrives here as "openai".
		refusesUndeclaredEffort(
			optionsProvider,
			modelDef?.family,
			reasoning_effort,
			declaredEfforts,
		)
	) {
		if (isRefusedRaise(reasoning_effort, declaredEfforts)) {
			throw new RequestError(
				`Model ${usedInternalModel} on ${optionsProvider} does not support reasoning_effort "${reasoning_effort}". Supported values are: ${declaredEfforts.join(", ")}.`,
			);
		}
		reasoning_effort = nearestDeclaredEffort(reasoning_effort, declaredEfforts);
	}
	if (reasoning_effort === "none" && !handlesNoneNatively) {
		reasoning_effort = undefined;
	}

	// `verbosity` is only understood by OpenAI GPT-5+ models. Capability
	// validation rejects unsupported pinned models upfront, but auto routing and
	// retry fallbacks can still land on a mapping without verbosity support, so
	// strip it here instead of forwarding an unknown parameter upstream.
	if (
		verbosity !== undefined &&
		providerMappingForOptions?.verbosity !== true
	) {
		verbosity = undefined;
	}

	// Handle OpenAI / Azure image generation models (e.g. gpt-image-2)
	if (
		imageGenerations &&
		(usedProvider === "openai" || usedProvider === "azure")
	) {
		const { prompt, imageUrls } = extractLastUserPromptAndImages(messages);

		// Pass image_size straight through to OpenAI as `WxH` (or `auto`).
		// OpenAI returns a 4xx for unsupported sizes, which we propagate.
		const openaiSize = image_config?.image_size;
		const openaiQuality = normalizeImageQuality(image_config?.image_quality);
		const openaiModeration = normalizeImageModeration(image_config?.moderation);

		const openaiImageRequest: OpenAIImageRequest = {
			model: usedExternalId,
			prompt,
			...(safety_identifier !== undefined && { user: safety_identifier }),
			...(openaiSize && { size: openaiSize }),
			...(openaiQuality && { quality: openaiQuality }),
			...(openaiModeration && { moderation: openaiModeration }),
			...(image_config?.complexity && { complexity: image_config.complexity }),
			...(image_config?.frame_count !== undefined && {
				frame_count: image_config.frame_count,
			}),
			...(image_config?.frame_duration_ms !== undefined && {
				frame_duration_ms: image_config.frame_duration_ms,
			}),
			...(image_config?.background && { background: image_config.background }),
			...(image_config?.output_format && {
				output_format: image_config.output_format,
				...(image_config.svg && { svg: image_config.svg }),
			}),
			...(image_config?.output_compression !== undefined && {
				output_compression: image_config.output_compression,
			}),
			...(image_config?.n && { n: image_config.n }),
		};

		if (imageUrls.length > 0) {
			// Edits flow: chat.ts swaps the URL to /v1/images/edits, which requires
			// multipart/form-data with binary image files rather than JSON.
			const formData = new FormData();
			formData.append("model", openaiImageRequest.model);
			formData.append("prompt", openaiImageRequest.prompt);
			if (openaiImageRequest.user !== undefined) {
				formData.append("user", openaiImageRequest.user);
			}
			if (openaiImageRequest.size) {
				formData.append("size", openaiImageRequest.size);
			}
			if (openaiImageRequest.quality) {
				formData.append("quality", openaiImageRequest.quality);
			}
			if (openaiImageRequest.moderation) {
				formData.append("moderation", openaiImageRequest.moderation);
			}
			if (openaiImageRequest.complexity) {
				formData.append("complexity", openaiImageRequest.complexity);
			}
			if (openaiImageRequest.background) {
				formData.append("background", openaiImageRequest.background);
			}
			if (openaiImageRequest.output_format) {
				formData.append("output_format", openaiImageRequest.output_format);
			}
			if (openaiImageRequest.svg) {
				formData.append("svg[model]", openaiImageRequest.svg.model);
				const effort = openaiImageRequest.svg.reasoning?.effort;
				if (effort) {
					formData.append("svg[reasoning][effort]", effort);
				}
			}
			if (openaiImageRequest.output_compression !== undefined) {
				formData.append(
					"output_compression",
					String(openaiImageRequest.output_compression),
				);
			}
			if (openaiImageRequest.n !== undefined) {
				formData.append("n", String(openaiImageRequest.n));
			}

			for (const field of ["frame_count", "frame_duration_ms"] as const) {
				if (openaiImageRequest[field] !== undefined) {
					formData.append(field, String(openaiImageRequest[field]));
				}
			}
			if (image_config?.markup) {
				const blob = await fetchMarkupAsBlob(
					image_config.markup.image_url,
					isProd,
					maxImageSizeMB,
					userPlan,
				);
				formData.append("markup", blob, "markup.png");
			}
			const decoded = await Promise.all(
				imageUrls.map((url, index) =>
					fetchImageAsBlob(url, index, isProd, maxImageSizeMB, userPlan),
				),
			);
			const fieldName = decoded.length === 1 ? "image" : "image[]";
			for (const { blob, filename } of decoded) {
				formData.append(fieldName, blob, filename);
			}
			return formData;
		}

		return openaiImageRequest as unknown as ProviderRequestBody;
	}

	// Handle xAI image generation models
	if (imageGenerations && usedProvider === "xai") {
		const { prompt, imageUrls } = extractLastUserPromptAndImages(messages);

		// xAI Grok Imagine uses OpenAI-compatible image generation format
		// When images are present, use the edits format
		const xaiQuality = image_config?.image_quality
			? mapXaiImageQuality(image_config.image_quality)
			: undefined;
		const xaiResolution = image_config?.image_size
			? mapXaiImageResolution(image_config.image_size)
			: undefined;
		const xaiImageRequest: any = {
			model: usedExternalId,
			prompt,
			response_format: "url",
			...(image_config?.aspect_ratio && {
				aspect_ratio: image_config.aspect_ratio,
			}),
			...(xaiQuality && { quality: xaiQuality }),
			...(xaiResolution && { resolution: xaiResolution }),
			...(image_config?.n && { n: image_config.n }),
		};

		if (imageUrls.length === 1) {
			xaiImageRequest.image = {
				url: imageUrls[0],
				type: "image_url",
			};
		} else if (imageUrls.length > 1) {
			xaiImageRequest.images = imageUrls.map((url) => ({
				url,
				type: "image_url",
			}));
		}

		return xaiImageRequest;
	}

	// Handle Z.AI image generation models
	if (imageGenerations && usedProvider === "zai") {
		const { prompt } = extractLastUserPromptAndImages(messages);

		// Z.AI CogView uses OpenAI-compatible image generation format
		const zaiImageRequest: any = {
			model: usedExternalId,
			prompt,
			...(image_config?.image_size && { size: image_config.image_size }),
			...(image_config?.n && { n: image_config.n }),
		};

		return zaiImageRequest;
	}

	// Handle MiniMax H3 Image. Reference images switch chat.ts to the JSON
	// /v1/images/edits endpoint, which takes them as images[].image_url.
	if (imageGenerations && usedProvider === "minimax") {
		const { prompt, imageUrls } = extractLastUserPromptAndImages(messages);

		// `size` takes WxH; 1K/2K/4K are area tiers combined with aspect_ratio.
		// MiniMax 400s when aspect_ratio or area accompanies a WxH size.
		const imageSize = image_config?.image_size;
		const pixelSize =
			imageSize && /^\d+x\d+$/i.test(imageSize)
				? imageSize.toLowerCase()
				: undefined;
		const area =
			imageSize && ["1K", "2K", "4K"].includes(imageSize.toUpperCase())
				? imageSize.toUpperCase()
				: undefined;
		const outputFormat = image_config?.output_format;

		return {
			model: usedExternalId,
			prompt,
			...(imageUrls.length > 0 && {
				images: imageUrls.map((url) => ({ image_url: url })),
			}),
			...(pixelSize && { size: pixelSize }),
			...(!pixelSize && area && { area }),
			...(!pixelSize &&
				image_config?.aspect_ratio && {
					aspect_ratio: image_config.aspect_ratio,
				}),
			...(image_config?.n && { n: image_config.n }),
			...(outputFormat &&
				["png", "jpeg", "jpg", "webp"].includes(outputFormat) && {
					output_format: outputFormat,
				}),
			...(image_config?.output_compression !== undefined && {
				output_compression: image_config.output_compression,
			}),
		} as unknown as ProviderRequestBody;
	}

	// Meta's Images API (Muse Image 2). Reference images switch chat.ts to the
	// JSON /v1/images/edits endpoint; Responses API mappings (Muse Image 1) are
	// shaped in the switch below instead.
	if (
		imageGenerations &&
		usedProvider === "meta" &&
		providerMappingForOptions?.supportsResponsesApi !== true
	) {
		const { prompt, imageUrls } = extractLastUserPromptAndImages(messages);
		const maxInputImages = providerMappingForOptions?.maxInputImages;
		if (maxInputImages !== undefined && imageUrls.length > maxInputImages) {
			throw new RequestError(
				`${usedInternalModel} accepts at most ${maxInputImages} input images`,
			);
		}
		// Meta downloads remote URLs itself and some hosts refuse it, so inline
		// them through the SSRF-guarded fetch. Data URLs take the same path for
		// its size limit.
		const images = await Promise.all(
			imageUrls.map(async (url) => {
				const { data, mimeType } = await processImageUrl(
					url,
					isProd,
					maxImageSizeMB,
					userPlan,
				);
				return { image_url: `data:${mimeType};base64,${data}` };
			}),
		);
		const outputFormat = image_config?.output_format;
		// The gateway accepts 1024X1024 and 1024*1024; Meta takes only WxH.
		const size = image_config?.image_size?.toLowerCase().replaceAll("*", "x");

		return {
			model: usedExternalId,
			prompt,
			...(images.length > 0 && { images }),
			...(size && { size }),
			...(image_config?.n && { n: image_config.n }),
			...(outputFormat &&
				["png", "jpeg", "jpg", "webp"].includes(outputFormat) && {
					output_format: outputFormat,
				}),
			...(safety_identifier !== undefined && { safety_identifier }),
		} as unknown as ProviderRequestBody;
	}

	// Handle Alibaba image generation models
	if (imageGenerations && usedProvider === "alibaba") {
		const { prompt, imageUrls } = extractLastUserPromptAndImages(messages);

		// Build Alibaba DashScope content array: images first, then text
		const alibabaContent: any[] = [];
		for (const url of imageUrls) {
			alibabaContent.push({ image: url });
		}
		// force_rgba only adds the alpha channel; the prompt has to say what is
		// transparent. Image edits already carry the hint.
		const forcesAlpha =
			providerMappingForOptions?.supportsTransparentBackground === true &&
			image_config?.background === "transparent";
		const refusal = alibabaImageRefusal(
			usedInternalModel,
			providerMappingForOptions,
			image_config ?? {},
			imageUrls.length,
			forcesAlpha,
		);
		if (refusal) {
			throw new RequestError(refusal);
		}
		const transparencyHint = "Background: transparent.";
		alibabaContent.push({
			text:
				forcesAlpha && !prompt.includes(transparencyHint)
					? `${prompt}\n\n${transparencyHint}`
					: prompt,
		});

		// Alibaba DashScope multimodal generation format
		const alibabaImageRequest: any = {
			model: usedExternalId,
			input: {
				messages: [
					{
						role: "user",
						content: alibabaContent,
					},
				],
			},
			parameters: {
				watermark: false,
				...(image_config?.n && { n: image_config.n }),
				...(image_config?.seed !== undefined && { seed: image_config.seed }),
				...(forcesAlpha && { force_rgba: true }),
			},
		};

		// Wan 2.7 caps edits at 2K (2048*2048 pixels); 4K is text-to-image only.
		if (
			imageUrls.length > 0 &&
			image_config?.image_size &&
			usedExternalId.startsWith("wan2.7-image") &&
			exceedsWanEditPixelLimit(image_config.image_size)
		) {
			throw new RequestError(
				'Wan 2.7 image edits support at most 2K (2048x2048 pixels); use "1K", "2K" or a smaller size with input images',
			);
		}

		// Alibaba wants WIDTH*HEIGHT and picks a size itself when none is sent.
		if (image_config?.image_size && image_config.image_size !== "auto") {
			alibabaImageRequest.parameters.size = image_config.image_size.replace(
				/x/i,
				"*",
			);
		}

		return alibabaImageRequest;
	}

	// Handle ByteDance Seedream image generation
	if (imageGenerations && usedProvider === "bytedance") {
		const { prompt, imageUrls } = extractLastUserPromptAndImages(messages);

		// Seedream 5.5 adds native background (transparent needs png) and
		// png/jpeg output format controls.
		const supportsOutputOptions = usedInternalModel === "seedream-5-5";
		const background =
			supportsOutputOptions &&
			(image_config?.background === "auto" ||
				image_config?.background === "opaque" ||
				image_config?.background === "transparent")
				? image_config.background
				: undefined;
		const outputFormat =
			supportsOutputOptions &&
			(image_config?.output_format === "png" ||
				image_config?.output_format === "jpeg")
				? image_config.output_format
				: undefined;

		const bytedanceImageRequest: any = {
			model: usedExternalId,
			prompt,
			...(image_config?.image_size && { size: image_config.image_size }),
			...(imageUrls.length === 1 && { image: imageUrls[0] }),
			...(imageUrls.length > 1 && { image: imageUrls }),
			...(background && { background }),
			...(outputFormat && { output_format: outputFormat }),
			...(supportsOutputOptions &&
				image_config?.seed !== undefined && { seed: image_config.seed }),
		};

		return bytedanceImageRequest;
	}

	// Handle Tencent Hy Image generation (TokenHub's Chat/Messages image API)
	if (imageGenerations && usedProvider === "tencent") {
		const lastUserMessage = [...messages]
			.reverse()
			.find((m) => m.role === "user");
		const content: Array<
			| { type: "text"; text: string }
			| { type: "image_url"; image_url: { url: string } }
		> = [];
		if (typeof lastUserMessage?.content === "string") {
			content.push({ type: "text", text: lastUserMessage.content });
		} else if (Array.isArray(lastUserMessage?.content)) {
			for (const part of lastUserMessage.content) {
				if (part.type === "text" && part.text) {
					content.push({ type: "text", text: part.text });
				} else if (part.type === "image_url" && part.image_url) {
					const url =
						typeof part.image_url === "string"
							? part.image_url
							: part.image_url.url;
					if (url) {
						content.push({ type: "image_url", image_url: { url } });
					}
				}
			}
		}

		return {
			model: usedExternalId,
			messages: [{ role: "user", content }],
			...(image_config?.image_size && { size: image_config.image_size }),
			...(image_config?.seed !== undefined && { seed: image_config.seed }),
		} as ProviderRequestBody;
	}

	// Handle fal text-to-image models (synchronous fal.run API)
	if (imageGenerations && usedProvider === "fal-ai") {
		const { prompt } = extractLastUserPromptAndImages(messages);
		// FLUX 3.1 Image takes a resolution tier and an aspect ratio instead of
		// pixel dimensions, and ignores num_images and seed.
		const resolutions = providerMappingForOptions?.supportedImageResolutions;
		if (resolutions?.length) {
			const requestedSize =
				image_config?.image_size && image_config.image_size !== "auto"
					? image_config.image_size
					: "1K";
			const resolution = mapFalImageResolution(requestedSize);
			if (!resolution || !resolutions.includes(resolution)) {
				throw new RequestError(
					`Unsupported image_size "${requestedSize}". Supported sizes: ${resolutions.join(", ")}, or WIDTHxHEIGHT`,
				);
			}
			const requestedCount = image_config?.n ?? 1;
			if (requestedCount > 1) {
				throw new RequestError(
					`${usedInternalModel} generates one image per request; n=${requestedCount} is not supported`,
				);
			}
			const aspectRatio = reduceAspectRatio(image_config?.aspect_ratio);
			const aspectRatios = providerMappingForOptions?.supportedAspectRatios;
			if (
				aspectRatio !== undefined &&
				aspectRatios?.length &&
				!aspectRatios.includes(aspectRatio)
			) {
				throw new RequestError(
					`Unsupported aspect_ratio "${aspectRatio}". Supported aspect ratios: ${aspectRatios.join(", ")}`,
				);
			}
			const format = image_config?.output_format;
			return {
				prompt,
				resolution: resolution.toLowerCase(),
				...(aspectRatio !== undefined && { aspect_ratio: aspectRatio }),
				...((format === "png" || format === "jpeg") && {
					output_format: format,
				}),
			} as unknown as ProviderRequestBody;
		}
		// Always send a size: fal's defaults differ per model, and billing keys
		// on the requested size, so only priced presets are accepted.
		const imageSize = image_config?.image_size ?? "1024x1024";
		if (!(FAL_IMAGE_SIZES as readonly string[]).includes(imageSize)) {
			throw new RequestError(
				`Unsupported image_size "${imageSize}". Supported sizes: ${FAL_IMAGE_SIZES.join(", ")}`,
			);
		}
		const [width, height] = imageSize.split("x").map(Number);
		// Recraft accepts neither num_images nor output_format.
		const isRecraft = usedInternalModel.startsWith("recraft-");
		const outputFormat = image_config?.output_format;
		return {
			prompt,
			image_size: { width, height },
			...(!isRecraft &&
				image_config?.n !== undefined && { num_images: image_config.n }),
			...(!isRecraft &&
				(outputFormat === "png" ||
					outputFormat === "jpeg" ||
					outputFormat === "webp") && { output_format: outputFormat }),
			...(!isRecraft &&
				image_config?.seed !== undefined && { seed: image_config.seed }),
		} as unknown as ProviderRequestBody;
	}

	// Check if the model supports system role. Look up by canonical model id.
	const supportsSystemRole =
		(modelDef as ModelDefinition)?.supportsSystemRole !== false;

	let processedMessages = messages;

	// Rewrite the OpenAI-only `developer` role to `system` for mappings that
	// declare they don't accept it (`supportsDeveloperRole: false`). Some
	// OpenAI-compatible upstreams reject `developer` with a 400 ("developer is
	// not one of ['system', 'assistant', 'user', 'tool', 'function']"). Mappings
	// default to accepting `developer`, so this only rewrites where explicitly
	// opted out.
	if (providerMappingForOptions?.supportsDeveloperRole === false) {
		processedMessages = transformDeveloperRole(processedMessages);
	}

	// Transform messages if model doesn't support system role
	if (!supportsSystemRole) {
		processedMessages = transformMessagesForNoSystemRole(processedMessages);
	}

	// Provider cache-write policy, split into the two things it actually
	// controls. `off` is the only mode that touches caller-supplied markers;
	// `passthrough` differs from `auto` purely by not adding markers of our own,
	// so a client that manages its own caching (Claude Code, Cursor, Cline) keeps
	// working while traffic that sends no markers never pays the write premium.
	const allowProviderCacheWrites = providerCacheControlMode !== "off";
	const autoInjectCacheControl = providerCacheControlMode === "auto";
	const applyOpenAIPromptCacheFields = (
		body: Pick<
			OpenAIResponsesRequestBody,
			"prompt_cache_retention" | "prompt_cache_options"
		>,
	) => {
		if (usedProvider === "openai") {
			if (
				allowProviderCacheWrites &&
				prompt_cache_retention !== undefined &&
				(prompt_cache_retention !== "24h" ||
					supportsOpenAIExtendedPromptCache(usedInternalModel))
			) {
				body.prompt_cache_retention = prompt_cache_retention;
			}
			if (supportsOpenAIExplicitPromptCache(usedInternalModel)) {
				if (!allowProviderCacheWrites) {
					// The project opted out of provider cache writes, but GPT-5.6
					// implicit caching auto-writes (billed at 1.25x) on every
					// request. Force explicit mode — with all breakpoint markers
					// stripped, this disables caching (and its write fees) entirely.
					body.prompt_cache_options = { mode: "explicit" };
				} else if (prompt_cache_options !== undefined) {
					body.prompt_cache_options = prompt_cache_options;
				} else if (!autoInjectCacheControl) {
					// Passthrough: implicit caching writes a cache the caller never
					// asked for. Explicit mode confines writes to the caller's own
					// breakpoints, which is what this mode promises.
					body.prompt_cache_options = { mode: "explicit" };
				}
			}
		}

		// Bedrock serves GPT-5.6+ on Mantle and on the runtime /openai/v1
		// surface (cross-region profiles) with the same implicit caching, and
		// bills its writes at 1.25x. Breakpoints are already stripped for this
		// provider, so explicit mode disables caching for off-mode projects.
		if (
			usedProvider === "aws-mantle" &&
			!allowProviderCacheWrites &&
			supportsOpenAIExplicitPromptCache(usedInternalModel)
		) {
			body.prompt_cache_options = { mode: "explicit" };
		}
	};
	const automaticCacheTtl =
		autoInjectCacheControl &&
		!hasCallerCacheMarkers &&
		providerCacheAutoTtl === "1h" &&
		providerMappingForOptions?.cacheWriteInputPrice1h !== undefined
			? ("1h" as const)
			: undefined;

	// A tool message's `tool_result_cache_control` only has a destination on the
	// Anthropic Messages API, where it becomes a marker on the tool_result block
	// the message is lowered to, and on Bedrock Converse, where it becomes a
	// cachePoint after the toolResult. Anywhere else it would reach the upstream
	// as an unknown message field, and a project that opted out of provider
	// cache writes must not emit it at all.
	// A custom provider key that opted in forwards caller markers to its
	// OpenAI-compatible upstream (typically a router in front of Claude). It
	// never adds markers of its own, and `off` still strips everything.
	const forwardCustomCacheControl =
		usedProvider === "custom" &&
		forwardCacheControl &&
		allowProviderCacheWrites;
	if (forwardCustomCacheControl) {
		processedMessages = processedMessages.map(attachToolResultCacheControl);
	}
	const bedrockConverseApi = usesAwsBedrockConverse(
		usedProvider,
		providerMappingForOptions?.apiFormat,
	);
	if (
		!(anthropicMessagesApi || bedrockConverseApi) ||
		!allowProviderCacheWrites
	) {
		processedMessages = processedMessages.map((m) => {
			if (m.tool_result_cache_control === undefined) {
				return m;
			}
			const { tool_result_cache_control: _dropped, ...rest } = m;
			return rest;
		});
	}

	// Strip Anthropic-style cache_control markers from caller-supplied content
	// parts. We do this in two cases:
	//   1) The resolved provider doesn't natively understand cache_control —
	//      strip from text blocks so we don't forward an unknown field that
	//      strict providers (OpenAI, Google, etc.) would 400 on.
	//   2) The project set providerCacheControlMode="off" — strip from ALL
	//      content blocks so we honor the user's intent that this project never
	//      writes to provider cache. This covers callers that always emit
	//      cache_control markers regardless of the user's usage pattern (Claude
	//      Code, Cursor, Cline, etc.). Without this, a coding agent on a
	//      sparse-use account would still pay the 1.25× / 2× cache-write premium
	//      because the agent's markers would flow through unchanged.
	// Anthropic and AWS Bedrock branches below transform/forward markers on
	// their own; Alibaba accepts `cache_control: {type: "ephemeral"}` on its
	// OpenAI-compatible surface but supports only a fixed 5-minute TTL, so any
	// Anthropic-style `ttl: "1h"` must be normalized away before forwarding.
	const providerHandlesCacheControl =
		usedProvider === "anthropic" ||
		usedProvider === "vertex-anthropic" ||
		usedProvider === "azure-anthropic" ||
		usedProvider === "aws-bedrock" ||
		usedProvider === "alibaba" ||
		forwardCustomCacheControl;
	const stripAllCacheControl = !allowProviderCacheWrites;
	const stripTextCacheControl = !providerHandlesCacheControl;
	if (stripAllCacheControl || stripTextCacheControl) {
		processedMessages = processedMessages.map((m) => {
			if (!Array.isArray(m.content)) {
				return m;
			}
			let mutated = false;
			const newContent = m.content.map((part) => {
				const asRecord = part as unknown as Record<string, unknown>;
				if (
					asRecord &&
					typeof asRecord === "object" &&
					asRecord.cache_control !== undefined &&
					(stripAllCacheControl || asRecord.type === "text")
				) {
					mutated = true;
					const { cache_control: _ignored, ...rest } = asRecord;
					return rest as unknown as typeof part;
				}
				return part;
			});
			return mutated ? { ...m, content: newContent } : m;
		});
	} else if (forwardCustomCacheControl) {
		processedMessages = processedMessages.map(normalizeContentCacheControl);
	} else if (usedProvider === "alibaba") {
		// Alibaba's cache_control accepts only `{type: "ephemeral"}` (5m fixed).
		// Drop the `ttl` field if present so Anthropic-style requests don't trip
		// the upstream's strict validation.
		processedMessages = processedMessages.map((m) => {
			if (!Array.isArray(m.content)) {
				return m;
			}
			let mutated = false;
			const newContent = m.content.map((part) => {
				const asRecord = part as unknown as Record<string, unknown>;
				const cc = asRecord?.cache_control as
					Record<string, unknown> | undefined;
				if (
					asRecord &&
					typeof asRecord === "object" &&
					asRecord.type === "text" &&
					cc &&
					typeof cc === "object" &&
					"ttl" in cc
				) {
					mutated = true;
					const { ttl: _ttl, ...ccRest } = cc;
					// If stripping `ttl` leaves an empty/malformed marker (e.g. the
					// caller passed only `{ttl: "1h"}` with no `type`), drop the
					// `cache_control` field entirely rather than forwarding `{}`,
					// which Alibaba would either ignore or reject as malformed.
					if (Object.keys(ccRest).length === 0 || !("type" in asRecord)) {
						const { cache_control: _omit, ...rest } = asRecord;
						return rest as unknown as typeof part;
					}
					return {
						...asRecord,
						cache_control: ccRest,
					} as unknown as typeof part;
				}
				return part;
			});
			return mutated ? { ...m, content: newContent } : m;
		});
	}

	// Strip OpenAI-style `prompt_cache_breakpoint` markers unless the resolved
	// provider/model pair supports explicit prompt caching (OpenAI, GPT-5.6 and
	// later families). OpenAI's older models and every other provider reject the
	// unknown field with a 400. Also strip when the project opted out of
	// provider cache writes — explicit breakpoints trigger cache writes billed
	// at the 1.25x premium, same as Anthropic cache_control markers above.
	const keepPromptCacheBreakpoints =
		usedProvider === "openai" &&
		supportsOpenAIExplicitPromptCache(usedInternalModel) &&
		allowProviderCacheWrites;
	if (!keepPromptCacheBreakpoints) {
		processedMessages = processedMessages.map((m) => {
			if (!Array.isArray(m.content)) {
				return m;
			}
			let mutated = false;
			const newContent = m.content.map((part) => {
				const asRecord = part as unknown as Record<string, unknown>;
				if (
					asRecord &&
					typeof asRecord === "object" &&
					asRecord.prompt_cache_breakpoint !== undefined
				) {
					mutated = true;
					const { prompt_cache_breakpoint: _ignored, ...rest } = asRecord;
					return rest as unknown as typeof part;
				}
				return part;
			});
			return mutated ? { ...m, content: newContent } : m;
		});
	}

	// DeepSeek (and Moonshot) thinking-mode endpoints reject assistant messages
	// containing tool_calls unless `reasoning_content` is present. OpenAI-compat
	// clients usually drop reasoning between turns, so translate the OpenAI-style
	// `reasoning` field back to provider-style `reasoning_content`. DeepSeek's
	// own API accepts an empty string, but Moonshot's newer reasoning models
	// (kimi-k2.5, kimi-k2.6) and Novita's DeepSeek V4 treat it as missing, so
	// every other host gets a single space. Any host of DeepSeek V4 can enforce
	// the constraint, including Airside carriers (e.g. Luminal) that reach this
	// function as the "openai" transport, so match V4 by the canonical model id.
	// Reflection's Beam chat template is stricter still: it rejects every
	// earlier assistant turn without non-empty `reasoning_content`, tool call
	// or not, so it gets the backfill on all assistant turns.
	const isDeepseekV4 = usedInternalModel.startsWith("deepseek-v4");
	const isReflectionBeam = usedInternalModel.startsWith("beam-");
	const isMiniMaxM4 =
		usedProvider === "minimax" && usedInternalModel === "minimax-m4";
	if (
		usedProvider === "deepseek" ||
		usedProvider === "moonshot" ||
		isDeepseekV4 ||
		isMiniMaxM4 ||
		isReflectionBeam
	) {
		const fallback = usedProvider === "deepseek" ? "" : " ";
		processedMessages = processedMessages.map((m) => {
			if (m.role !== "assistant") {
				return m;
			}
			// Never send both fields: Runware treats `reasoning` as an alias of
			// `reasoning_content` and rejects a message carrying both.
			const { reasoning, ...rest } = m;
			if (
				m.reasoning_content !== undefined &&
				!(isReflectionBeam && !m.reasoning_content)
			) {
				return reasoning === undefined ? m : rest;
			}
			if (
				!isReflectionBeam &&
				(!m.tool_calls ||
					!Array.isArray(m.tool_calls) ||
					m.tool_calls.length === 0)
			) {
				return m;
			}
			// M4's adaptive thinking can omit reasoning on a tool call. Replay
			// the actual reasoning when present and leave those turns alone.
			if (isMiniMaxM4 && !reasoning) {
				return rest;
			}
			return { ...rest, reasoning_content: reasoning || fallback };
		});
	}

	if (
		(usedProvider === "novita" && usedInternalModel === "glm-5.3-flash") ||
		(usedProvider === "baidu" && usedInternalModel === "kimi-k3") ||
		(usedProvider === "moonshot" && usedInternalModel === "kimi-k3.2-flash") ||
		(usedProvider === "sakana" && usedInternalModel === "sakana-namazu") ||
		(usedProvider === "tencent" &&
			["kimi-k2.8-preview", "glm-5.3-flash", "glm-5.3-flashx"].includes(
				usedInternalModel,
			))
	) {
		// These deployments reject empty text blocks in otherwise valid messages.
		processedMessages = processedMessages.map((message) => {
			if (!Array.isArray(message.content)) {
				return message;
			}
			const content = message.content.filter(
				(part) => !isTextContent(part) || part.text !== "",
			);
			return content.length ? { ...message, content } : message;
		});
	}

	// Some deployments fetch remote image URLs themselves but only decode a
	// subset of the formats they accept inline (Novita's ERNIE 4.5 VL rejects a
	// remote PNG while accepting the same bytes as a data URL), so mappings that
	// declare `requiresBase64Images` get their remote images inlined here,
	// before any provider branch runs. Every non-`data:` URL goes through
	// `processImageUrl` with the SSRF guard left on (its default): the guard is
	// what enforces https-only and refuses internal hosts, so an `http://` URL
	// is rejected rather than quietly forwarded to the provider to fetch.
	// `resolvedProviderMapping` covers mappings shaped under another transport
	// (AWS Bedrock's OpenAI format), which the provider-keyed lookup misses.
	if (
		(providerMappingForOptions ?? resolvedProviderMapping)?.requiresBase64Images
	) {
		processedMessages = await Promise.all(
			processedMessages.map(async (m) => {
				if (!Array.isArray(m.content)) {
					return m;
				}
				const content = await Promise.all(
					m.content.map(async (part) => {
						if (part?.type !== "image_url" || !part.image_url) {
							return part;
						}
						const imageUrl =
							typeof part.image_url === "string"
								? part.image_url
								: part.image_url.url;
						if (!imageUrl || imageUrl.startsWith("data:")) {
							return part;
						}
						const { data, mimeType } = await processImageUrl(
							imageUrl,
							isProd,
							maxImageSizeMB,
							userPlan,
						);
						return {
							...part,
							image_url: {
								...(typeof part.image_url === "object" && part.image_url),
								url: `data:${mimeType};base64,${data}`,
							},
						};
					}),
				);
				return { ...m, content };
			}),
		);
	}

	// DashScope reads `input_audio.data` as a URL and 400s on the bare base64
	// OpenAI sends, so inline audio goes up as a data URL.
	if (usedProvider === "alibaba") {
		processedMessages = processedMessages.map((m) => {
			if (!Array.isArray(m.content)) {
				return m;
			}
			let mutated = false;
			const content = m.content.map((part) => {
				if (
					!isInputAudioContent(part) ||
					/^(data:|https?:\/\/)/i.test(part.input_audio.data)
				) {
					return part;
				}
				mutated = true;
				return {
					...part,
					input_audio: {
						...part.input_audio,
						data: `data:;base64,${part.input_audio.data}`,
					},
				};
			});
			return mutated ? { ...m, content } : m;
		});
	}

	const messagesWithGoogleSignatures = processedMessages;
	processedMessages = processedMessages.map((message: BaseMessage) => {
		if (
			!message.tool_calls?.some((call) => call.extra_content) &&
			(!Array.isArray(message.content) ||
				!message.content.some(
					(part) => isTextContent(part) && part.extra_content,
				))
		) {
			return message;
		}
		return {
			...message,
			...(Array.isArray(message.content) && {
				content: message.content.map((part) => {
					if (!isTextContent(part) || !part.extra_content) {
						return part;
					}
					const { extra_content: _extraContent, ...rest } = part;
					return rest;
				}),
			}),
			...(message.tool_calls && {
				tool_calls: message.tool_calls.map(
					({ extra_content: _extraContent, ...rest }) => rest,
				),
			}),
		};
	});

	// Responses converts opaque reasoning to native input items; Google
	// restores signatures from the original metadata above.
	const messagesWithReasoningDetails = processedMessages;

	// `reasoning_details` is the gateway's carrier for opaque reasoning payloads
	// (e.g. OpenAI encrypted reasoning); `phase` and `content_before_tool_calls`
	// are OpenAI Responses assistant-message markers. No chat-completions
	// upstream understands them, and strict providers reject unknown message
	// fields, so strip them from every path except the Responses API transform
	// above and Claude's Messages/Converse transforms below, which rebuild each
	// message and replay the provider's own thinking blocks from it. An
	// assistant message that carried only reasoning (no content/tool_calls — an
	// incomplete prior turn replayed for the Responses API, or a signed turn
	// with blank content) becomes empty here, so drop it.
	const replaysAnthropicThinking =
		(modelDef?.family === "anthropic" ||
			resolvedProviderMapping?.reasoning === true) &&
		(usesAnthropicMessagesApi(usedProvider) ||
			usesAwsBedrockConverse(
				usedProvider,
				providerMappingForOptions?.apiFormat,
			));
	processedMessages = processedMessages.flatMap((m) => {
		if (
			m.reasoning_details === undefined &&
			m.phase === undefined &&
			m.content_before_tool_calls === undefined &&
			m.message_items === undefined
		) {
			return [m];
		}
		const {
			reasoning_details: reasoningDetails,
			phase: _phase,
			content_before_tool_calls: _contentBeforeToolCalls,
			message_items: _messageItems,
			...rest
		} = m;
		if (
			reasoningDetails !== undefined &&
			m.role === "assistant" &&
			isBlankContent(m.content) &&
			(!m.tool_calls || m.tool_calls.length === 0)
		) {
			return [];
		}
		return [
			replaysAnthropicThinking && reasoningDetails !== undefined
				? { ...rest, reasoning_details: reasoningDetails }
				: rest,
		];
	});

	// The OpenAI-style `reasoning` field on replayed assistant turns is tolerated
	// (and ignored) by most OpenAI-compatible upstreams, but Fireworks validates
	// the message schema strictly and rejects it with "Extra inputs are not
	// permitted, field: 'messages[N].reasoning'". This breaks every multi-turn
	// continuation of a reasoning model. The providers that actually consume the
	// field translate it to `reasoning_content` above, so dropping it here costs
	// nothing. Do not "rescue" the text into `reasoning_content` instead:
	// Fireworks accepts that field but silently discards it, so replaying an
	// ~800-token `reasoning_content` leaves prompt_tokens byte-identical to
	// omitting it. Any existing `reasoning_content` is left untouched below.
	if (usedProvider === "fireworks") {
		processedMessages = processedMessages.map((m) => {
			if (m.reasoning === undefined) {
				return m;
			}
			const { reasoning: _reasoning, ...rest } = m;
			return rest;
		});
	}

	// Mistral validates the message schema just as strictly and rejects both
	// `reasoning` and `reasoning_content` with "Extra inputs are not permitted".
	if (usedProvider === "mistral") {
		processedMessages = processedMessages.map((m) => {
			if (m.reasoning === undefined && m.reasoning_content === undefined) {
				return m;
			}
			const {
				reasoning: _reasoning,
				reasoning_content: _reasoningContent,
				...rest
			} = m;
			return rest;
		});
	}

	// Start with a base structure that can be modified for each provider
	const requestBody: any = {
		model: usedExternalId,
		messages: processedMessages,
		stream: stream,
	};
	// Filter to only function tools for the base request body
	// (web_search tools are extracted and handled separately via webSearchTool parameter)
	if (tools && tools.length > 0) {
		const functionTools = tools.filter(isFunctionTool);
		if (functionTools.length > 0) {
			requestBody.tools = functionTools;
		}
	}

	// `parallel_tool_calls` is only valid next to tools (OpenAI rejects it
	// otherwise). OpenAI and Azure document it; other OpenAI-compatible mappings
	// opt in through supportedParameters. Anthropic maps it onto tool_choice in
	// its case below; provider-native formats delete it from the base body.
	const acceptsParallelToolCalls =
		usedProvider === "openai" ||
		usedProvider === "azure" ||
		providerMappingForOptions?.supportedParameters?.includes(
			"parallel_tool_calls",
		) === true;
	if (
		parallel_tool_calls !== undefined &&
		requestBody.tools !== undefined &&
		acceptsParallelToolCalls
	) {
		requestBody.parallel_tool_calls = parallel_tool_calls;
	}

	// Resolve tool_choice against what the mapping declares it accepts. Fall
	// back to "auto" when the mapping omits "tool_choice" from
	// supportedParameters, or when the requested tool_choice mode isn't listed
	// in the mapping's supportedToolChoices. This keeps forced-tool requests
	// working on providers that only accept a subset of tool_choice modes,
	// instead of hard-coding per-provider downgrades here.
	// `tool_choice: {type: "web_search"}` is a gateway-level directive, consumed
	// via `webSearchTool.forced` and translated into whatever each upstream
	// understands (DashScope's `search_options.forced_search`, Anthropic's
	// forced server tool, or `"required"` for a mapping declaring the tool
	// `webSearchFormat`). No provider
	// accepts it under this name in a chat-completions body, so it is never
	// forwarded verbatim.
	const isWebSearchToolChoice =
		typeof tool_choice === "object" &&
		tool_choice !== null &&
		(tool_choice as { type?: string }).type === "web_search";

	let resolvedToolChoice = isWebSearchToolChoice ? undefined : tool_choice;
	if (tool_choice && !isWebSearchToolChoice) {
		const mapping = providerMappingForOptions;

		// `reasoning_effort` is already normalized above, so "none" here means the
		// mapping really turns thinking off upstream — which some mappings require
		// before they accept a forced tool choice.
		const modeSupported =
			!mapping ||
			mappingSupportsToolChoice(mapping, tool_choice, {
				thinkingDisabled: reasoning_effort === "none",
			});

		resolvedToolChoice = modeSupported ? tool_choice : "auto";
		requestBody.tool_choice = resolvedToolChoice;
	}

	const forcesToolUse =
		tools &&
		tools.filter(isFunctionTool).length > 0 &&
		(resolvedToolChoice === "required" ||
			(typeof resolvedToolChoice === "object" &&
				resolvedToolChoice.type === "function"));

	if (forcesToolUse && usedProvider === "alibaba") {
		const isExplicitThinkingModel =
			providerMappingForOptions?.reasoning === true;
		if (!isExplicitThinkingModel) {
			requestBody.enable_thinking = false;
		}
	}

	// Per-provider tool_choice downgrades are declared on the model mappings via
	// `supportedToolChoices` and applied in the resolution block above.

	// Override temperature to 1 for GPT-5 models (they only support temperature = 1)
	if (usedInternalModel.startsWith("gpt-5")) {
		temperature = 1;
	}

	// OpenAI family models, Meta's Model API and QuiverAI require max_tokens >= 16
	if (
		(modelDef?.family === "openai" ||
			usedProvider === "meta" ||
			usedProvider === "meta-contributor" ||
			usedProvider === "quiver" ||
			vertexResponses) &&
		max_tokens !== undefined &&
		max_tokens < 16
	) {
		max_tokens = 16;
	}

	switch (usedProvider) {
		case "azure":
		case "sakana":
		case "meta":
		case "meta-contributor":
		case "aws-mantle":
		case "quiver":
		case "openai": {
			// Determine whether to use Responses API format.
			// If useResponsesApi is explicitly passed (derived from endpoint URL), use it.
			// Otherwise, fall back to checking the model definition.
			let shouldUseResponsesApi: boolean;
			if (useResponsesApi !== undefined) {
				shouldUseResponsesApi = useResponsesApi;
			} else {
				shouldUseResponsesApi =
					providerMappingForOptions?.supportsResponsesApi === true;
			}

			if (shouldUseResponsesApi) {
				// Transform to responses API format
				// gpt-5-pro only supports "high" reasoning effort
				const defaultEffort =
					usedInternalModel === "gpt-5-pro" ? "high" : "medium";

				// Transform messages for responses API:
				// - Convert content types (text -> input_text/output_text, image_url -> input_image)
				// - Convert assistant tool_calls to function_call items
				// - Convert tool role messages to function_call_output items
				// QuiverAI fails on encrypted reasoning another provider issued, so
				// drop it, along with turns that carried nothing else.
				const responsesMessages =
					usedProvider === "quiver"
						? messagesWithReasoningDetails.flatMap((m) => {
								const { reasoning_details: reasoningDetails, ...rest } = m;
								return reasoningDetails !== undefined &&
									m.role === "assistant" &&
									isBlankContent(m.content) &&
									!m.tool_calls?.length
									? []
									: [rest];
							})
						: messagesWithReasoningDetails;
				// Chat Completions treats an unset `strict` as false, the Responses
				// API as true. Only OpenAI and Azure get the default: carriers on the
				// "openai" transport keep the omission.
				const strictHost = resolvedProviderMapping?.providerId ?? usedProvider;
				const defaultStrict =
					!keepUnsetToolStrict &&
					(strictHost === "openai" || strictHost === "azure")
						? false
						: undefined;
				// Only function tools; web_search is handled separately.
				const responsesTools = (tools ?? [])
					.filter(isFunctionTool)
					.map((tool) => {
						const strict = tool.function.strict ?? defaultStrict;
						return {
							type: "function" as const,
							name: tool.function.name,
							description: tool.function.description,
							parameters: tool.function.parameters as FunctionParameter,
							...(typeof strict === "boolean" && { strict }),
						};
					});
				const toolsToLoad = new Set(
					responsesMessages.flatMap((m) => m.loads_tools ?? []),
				);
				const loadableTools = new Map(
					responsesTools
						.filter((tool) => toolsToLoad.has(tool.name))
						.map((tool) => [tool.name, tool]),
				);
				const responsesInput = transformMessagesForResponsesApi(
					responsesMessages,
					isDeepseekV4,
					loadableTools,
				);
				const transformedMessages =
					usedProvider === "quiver"
						? prepareSvgOnlyInput(responsesInput, image_config)
						: responsesInput;

				// Bedrock Mantle only accepts `data:` (or `s3://`) image URLs and
				// rejects remote http(s) references outright, so fetch user-supplied
				// image URLs (SSRF-guarded) and inline them as data URLs upstream.
				if (usedProvider === "aws-mantle") {
					for (const item of transformedMessages) {
						// Tool-result images ride on a function_call_output's `output`.
						const parts = Array.isArray(item?.content)
							? item.content
							: Array.isArray(item?.output)
								? item.output
								: [];
						for (const part of parts) {
							if (
								part?.type === "input_image" &&
								typeof part.image_url === "string" &&
								(part.image_url.startsWith("http://") ||
									part.image_url.startsWith("https://"))
							) {
								const { data, mimeType } = await processImageUrl(
									part.image_url,
									isProd,
									maxImageSizeMB,
									userPlan,
								);
								part.image_url = `data:${mimeType};base64,${data}`;
							}
						}
					}
				}

				// Fugu always reasons and only accepts "high"/"xhigh"/"max" effort — it
				// has no off switch and rejects none/minimal/low/medium — so every tier
				// at or below "high" (including a dropped "none") collapses onto its
				// minimum ("high"). "max" is forwarded unchanged: it is a distinct top
				// tier on fugu-ultra-v1.1 (what the "fugu-ultra" alias resolves to),
				// and the older deployments still accept it as an alias of "xhigh".
				const responsesReasoningEffort =
					usedProvider === "sakana"
						? reasoning_effort === "xhigh" || reasoning_effort === "max"
							? reasoning_effort
							: "high"
						: (reasoning_effort ?? defaultEffort);

				const useModelDefaultEffort =
					reasoning_effort === undefined &&
					optionsProvider === "openai" &&
					providerMappingForOptions?.reasoningEfforts?.includes("none");
				const reasoningSummary =
					providerMappingForOptions?.reasoningSummary ?? "detailed";
				const reasoningSummaryField =
					reasoningSummary === "omit" ? {} : { summary: reasoningSummary };

				// Muse Spark and Arrow pick their own effort when it is omitted and
				// reject "none", so only forward one the caller explicitly set.
				const responsesBody: OpenAIResponsesRequestBody = {
					model: usedExternalId,
					input: transformedMessages,
					reasoning:
						usedProvider === "meta" ||
						usedProvider === "meta-contributor" ||
						usedProvider === "quiver" ||
						vertexResponses
							? {
									...(reasoning_effort !== undefined && {
										effort: reasoning_effort,
									}),
									...reasoningSummaryField,
								}
							: {
									...(!useModelDefaultEffort && {
										effort: responsesReasoningEffort,
									}),
									...reasoningSummaryField,
									// reasoning.context is only documented on OpenAI's
									// Responses API surface; other providers reject
									// unknown reasoning fields.
									...(reasoning_context !== undefined &&
										(optionsProvider === "openai" ||
											optionsProvider === "azure") && {
											context: reasoning_context,
										}),
									// Capability validation already rejected requests no
									// mapping can serve; the mapping check here keeps a
									// fallback route from sending the field to a deployment
									// that rejects it.
									...(reasoning_mode !== undefined &&
										providerMappingForOptions?.reasoningModes?.includes(
											reasoning_mode,
										) && { mode: reasoning_mode }),
								},
				};

				// Run stateless upstream and ask for encrypted reasoning payloads so
				// reasoning can be replayed on later turns (the gateway never uses
				// upstream response storage — conversations are always resent in
				// full).
				if (getProviderDefinition(usedProvider)?.encryptedReasoning) {
					responsesBody.store = false;
					// Only mappings that reason return replayable payloads.
					if (usesEncryptedReasoning(providerMappingForOptions)) {
						responsesBody.include = ["reasoning.encrypted_content"];
					}
				}

				if (usedProvider === "aws-mantle") {
					// Mantle stores responses for 30 days by default (store: true).
					// The gateway reconstructs conversations itself and never reads
					// provider-stored responses, so opt out to keep the provider's
					// zero-retention data policy accurate.
					responsesBody.store = false;
					const prefix = usedRegion
						? getProviderDefinition(usedProvider)?.regionConfig
								?.modelPrefixMap?.[usedRegion]
						: undefined;
					if (prefix) {
						responsesBody.model = `${prefix}${usedExternalId}`;
					}
				}

				if (usedProvider === "quiver") {
					responsesBody.store = false;
					// Effort is Arrow's quality control.
					const quality = providerMappingForOptions?.reasoningEfforts?.find(
						(effort) => effort === image_config?.image_quality,
					);
					if (quality && reasoning_effort === undefined) {
						responsesBody.reasoning = {
							...responsesBody.reasoning,
							effort: quality,
						};
					}
				}

				if (usedProvider === "openai" || usedProvider === "azure") {
					if (supportedServiceTier) {
						responsesBody.service_tier = supportedServiceTier;
					}
				}

				applyOpenAIPromptCacheFields(responsesBody);

				// prompt_cache_key influences upstream cache-shard routing; only
				// OpenAI, Azure (v1 surface — the Responses API path is always v1),
				// Bedrock Mantle, and Meta support it. Sakana does not document the
				// field. Prefer the caller's explicit key, then the salted hash of
				// the caller's session id, then (Meta Muse only, where Meta's API
				// needs the key for hits at all and Vertex routes on it) a key
				// derived from the conversation prefix.
				if (
					allowProviderCacheWrites &&
					(usedProvider === "openai" ||
						usedProvider === "azure" ||
						usedProvider === "aws-mantle" ||
						usedProvider === "meta" ||
						usedProvider === "meta-contributor")
				) {
					const upstreamCacheKey = resolveUpstreamPromptCacheKey(
						prompt_cache_key,
						session_id,
						usedProvider === "meta" ||
							usedProvider === "meta-contributor" ||
							vertexResponses
							? processedMessages
							: undefined,
					);
					if (upstreamCacheKey !== undefined) {
						responsesBody.prompt_cache_key = upstreamCacheKey;
					}
				}

				// Abuse-attribution identifier. OpenAI, Azure (whose v1 surface is
				// what the Responses API path always uses) and Meta document
				// `safety_identifier`; Bedrock Mantle does not, and an unknown field
				// risks a 400.
				if (
					safety_identifier !== undefined &&
					(usedProvider === "openai" ||
						usedProvider === "azure" ||
						usedProvider === "meta" ||
						usedProvider === "meta-contributor")
				) {
					responsesBody.safety_identifier = safety_identifier;
				}

				// Add streaming support
				if (stream) {
					responsesBody.stream = true;
				}

				// Tools loaded in place already went into the input.
				const topLevelTools = responsesTools.filter(
					(tool) => !toolsToLoad.has(tool.name),
				);
				if (topLevelTools.length > 0) {
					responsesBody.tools = topLevelTools;
				}

				// Add web search tool for Responses API
				if (webSearchTool) {
					responsesBody.tools ??= [];
					const webSearch: {
						type: "web_search";
						user_location?: unknown;
						search_context_size?: string;
						external_web_access?: false;
					} = { type: "web_search" };
					if (webSearchTool.user_location) {
						webSearch.user_location = webSearchTool.user_location;
					}
					if (webSearchTool.search_context_size) {
						webSearch.search_context_size = webSearchTool.search_context_size;
					}
					if (webSearchTool.external_web_access === false) {
						webSearch.external_web_access = false;
					}
					responsesBody.tools.push(webSearch);
					// Without this OpenAI returns only the sources the answer cites
					// inline; with it, every page the search read. Azure and Mantle
					// are unverified, so they keep the default.
					if (usedProvider === "openai") {
						responsesBody.include = [
							...(responsesBody.include ?? []),
							"web_search_call.action.sources",
						];
					}
					// The Responses API takes the same directive the gateway accepts,
					// so a forced search is forwarded rather than translated. Verified
					// live: "What is 2+2?" produces no web_search_call without it and
					// one with it.
					// Bedrock Mantle rejects that choice ("Tool choice 'web_search'
					// is not supported"), so it gets "required" instead, which
					// forces a search when web search is the only tool.
					if (webSearchTool.forced) {
						responsesBody.tool_choice =
							usedProvider === "aws-mantle"
								? "required"
								: { type: "web_search" };
					}
				}

				if (usedProvider === "meta" && usedInternalModel === "muse-image-1.0") {
					const supportedSizes = [
						"1024x1024",
						"1024x1536",
						"1536x1024",
					] as const;
					const requestedSize = image_config?.image_size;
					if (
						requestedSize !== undefined &&
						!supportedSizes.includes(
							requestedSize as (typeof supportedSizes)[number],
						)
					) {
						throw new RequestError(
							`Invalid image_size for Muse Image: "${requestedSize}". Allowed values: ${supportedSizes.join(
								", ",
							)}`,
						);
					}
					responsesBody.tools ??= [];
					responsesBody.tools.push({
						type: "image_generation",
						...(requestedSize && {
							size: requestedSize as (typeof supportedSizes)[number],
						}),
					});
				}
				if (resolvedToolChoice) {
					responsesBody.tool_choice = toResponsesToolChoice(resolvedToolChoice);
				}
				if (
					acceptsParallelToolCalls &&
					parallel_tool_calls !== undefined &&
					(responsesBody.tools?.length || toolsToLoad.size > 0)
				) {
					responsesBody.parallel_tool_calls = parallel_tool_calls;
				}

				// Add optional parameters if they are provided
				if (temperature !== undefined) {
					responsesBody.temperature = temperature;
				}
				if (max_tokens !== undefined) {
					responsesBody.max_output_tokens = max_tokens;
				}

				// Handle response_format for Responses API - transform to text.format
				if (response_format) {
					if (
						response_format.type === "json_schema" &&
						response_format.json_schema
					) {
						responsesBody.text = {
							format: {
								type: "json_schema",
								name: response_format.json_schema.name,
								schema: response_format.json_schema.schema as Record<
									string,
									unknown
								>,
								strict: response_format.json_schema.strict,
							},
						};
					} else if (response_format.type === "json_object") {
						responsesBody.text = {
							format: { type: "json_object" },
						};
					}
				}

				if (verbosity !== undefined) {
					responsesBody.text = {
						...responsesBody.text,
						verbosity,
					};
				}

				return responsesBody;
			} else {
				// Use regular chat completions format
				if (
					usedProvider === "openai" ||
					usedProvider === "azure" ||
					usedProvider === "meta" ||
					usedProvider === "meta-contributor"
				) {
					if (safety_identifier !== undefined) {
						if (usedProvider !== "azure") {
							requestBody.safety_identifier = safety_identifier;
						} else {
							// Azure's deployment-based APIs predate safety_identifier but
							// accept `user` for the same abuse-attribution purpose.
							requestBody.user = safety_identifier;
						}
					}
				}

				if (usedProvider === "openai" || usedProvider === "azure") {
					if (supportedServiceTier) {
						requestBody.service_tier = supportedServiceTier;
					}
				}

				// AWS Bedrock's OpenAI format is shaped under this transport, so
				// its tier support is keyed on the resolved mapping's provider.
				if (
					resolvedProviderMapping?.providerId === "aws-bedrock" &&
					(service_tier === "flex" || service_tier === "priority") &&
					supportsServiceTier(
						usedInternalModel,
						"aws-bedrock",
						service_tier,
						usedRegion,
					)
				) {
					requestBody.service_tier = service_tier;
				}

				if (usedProvider === "openai" && allowProviderCacheWrites) {
					const upstreamCacheKey = resolveUpstreamPromptCacheKey(
						prompt_cache_key,
						session_id,
					);
					if (upstreamCacheKey !== undefined) {
						requestBody.prompt_cache_key = upstreamCacheKey;
					}
				}
				applyOpenAIPromptCacheFields(requestBody);

				if (stream) {
					requestBody.stream_options = {
						include_usage: true,
					};
				}
				if (response_format) {
					requestBody.response_format = response_format;
				}

				// Add web search for OpenAI Chat Completions
				// For search models (gpt-4o-search-preview, gpt-4o-mini-search-preview), use web_search_options
				// For other models that support web search, add web_search tool
				// A mapping that declares its format gets exactly that shape.
				if (webSearchFormat) {
					applyDeclaredWebSearch(requestBody);
				} else if (webSearchTool) {
					if (usedInternalModel.includes("-search-")) {
						// Search models use web_search_options parameter
						const webSearchOptions: any = {};
						if (webSearchTool.user_location) {
							webSearchOptions.user_location = {
								type: "approximate",
								approximate: {
									city: webSearchTool.user_location.city,
									region: webSearchTool.user_location.region,
									country: webSearchTool.user_location.country,
								},
							};
						}
						if (webSearchTool.search_context_size) {
							webSearchOptions.search_context_size =
								webSearchTool.search_context_size;
						}
						requestBody.web_search_options =
							Object.keys(webSearchOptions).length > 0 ? webSearchOptions : {};
					} else {
						// Regular models with web search support use web_search tool
						requestBody.tools ??= [];
						const webSearch: any = { type: "web_search" };
						if (webSearchTool.user_location) {
							webSearch.user_location = webSearchTool.user_location;
						}
						if (webSearchTool.search_context_size) {
							webSearch.search_context_size = webSearchTool.search_context_size;
						}
						requestBody.tools.push(webSearch);
					}
				}

				// GPT-5 models use max_completion_tokens instead of max_tokens.
				// OpenAI's o-series reasoning models reject `stop` on Chat
				// Completions ("Unsupported parameter: 'stop'").
				applySamplingParams(requestBody, {
					maxTokensField: usedInternalModel.startsWith("gpt-5")
						? "max_completion_tokens"
						: "max_tokens",
					omitStop: /^o\d/.test(usedInternalModel),
				});
				if (reasoning_effort !== undefined) {
					if (usedProvider === "sakana") {
						// Streaming Fugu uses Chat Completions, which (like its Responses
						// API) only accepts "high"/"xhigh"/"max". Collapse the lower
						// OpenAI tiers onto "high" and forward the top tiers unchanged.
						requestBody.reasoning_effort =
							reasoning_effort === "xhigh" || reasoning_effort === "max"
								? reasoning_effort
								: "high";
					} else {
						requestBody.reasoning_effort = reasoning_effort;
					}
				}
				if (verbosity !== undefined) {
					requestBody.verbosity = verbosity;
				}
				if (n !== undefined && n > 1) {
					requestBody.n = n;
				}
			}
			break;
		}
		case "zai": {
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format;
			}

			// zai's glm-4.6 hangs indefinitely when a tool parameter schema
			// contains a `default` keyword (verified live 2026-07-14). Defaults
			// are advisory in JSON Schema, so strip them for all zai models.
			if (Array.isArray(requestBody.tools)) {
				requestBody.tools = requestBody.tools.map(
					(tool: { function?: { parameters?: unknown } }) =>
						tool?.function?.parameters
							? {
									...tool,
									function: {
										...tool.function,
										parameters: stripSchemaDefaults(tool.function.parameters),
									},
								}
							: tool,
				);
			}

			// Add web search tool for ZAI
			// ZAI uses a web_search tool with enable flag and search_engine config
			if (webSearchTool && !webSearchFormat) {
				requestBody.tools ??= [];
				requestBody.tools.push({
					type: "web_search",
					web_search: {
						enable: true,
						search_engine: "search-prime",
						// Returns the sources in a top-level `web_search` array.
						search_result: true,
					},
				});
			}

			applySamplingParams(requestBody);
			// ZAI/GLM models use a `thinking` parameter instead of `reasoning_effort`.
			// Mirror the OpenAI/Anthropic/Google contract: thinking is opt-in via
			// `reasoning_effort`. "none" explicitly disables thinking, "minimal" and
			// unset also disable, anything else enables. Exception: disabling
			// thinking corrupts GLM structured output (verified live: glm-4.5 emits
			// tool calls as raw <tool_call> text, glm-4.6v-flashx appends a stray
			// "End" token after JSON output), so for requests with tools or a
			// response_format leave the provider default rather than disabling —
			// unless the caller explicitly asked for "none".
			if (supportsReasoning) {
				// glm-5.3 dropped support for disabling thinking: sending
				// thinking.type "disabled" fails the request, and effort is
				// selected via the native `reasoning_effort` field (low/high/max,
				// default max). A zai mapping whose declared reasoningEfforts
				// exclude "none" is such an always-on model: keep thinking
				// enabled and forward the effort tier, which was raised to a
				// declared one above (none/minimal become low).
				const declaredEfforts = providerMappingForOptions?.reasoningEfforts;
				const alwaysThinks =
					declaredEfforts !== undefined && !declaredEfforts.includes("none");
				if (alwaysThinks) {
					requestBody.thinking = { type: "enabled" };
					if (reasoning_effort !== undefined) {
						requestBody.reasoning_effort = reasoning_effort;
					}
				} else if (reasoning_effort === "none") {
					requestBody.thinking = { type: "disabled" };
				} else {
					const wantsThinking =
						reasoning_effort !== undefined && reasoning_effort !== "minimal";
					if (wantsThinking || (!requestBody.tools && !response_format)) {
						requestBody.thinking = {
							type: wantsThinking ? "enabled" : "disabled",
						};
					}
				}
			}
			// Add sensitive_word_check if provided (Z.ai specific)
			if (sensitive_word_check) {
				requestBody.sensitive_word_check = sensitive_word_check;
			}
			break;
		}
		case "moonshot": {
			// The Kimi K3 family has its own parameter surface: output length is capped via
			// `max_completion_tokens` (the K2-era `max_tokens` is not documented
			// for it), and thinking is configured through the native top-level
			// `reasoning_effort` field instead of the binary `thinking` toggle.
			const isKimiK3 = usedInternalModel.startsWith("kimi-k3");
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format;
			}

			applySamplingParams(requestBody, {
				maxTokensField: isKimiK3 ? "max_completion_tokens" : "max_tokens",
			});
			// Moonshot's K2-era thinking models don't recognize `reasoning_effort`;
			// they take a binary `thinking` parameter (`{ type: "enabled" |
			// "disabled" }`) and think by default. Map `none`/`minimal` to an
			// explicit disable and every other tier to an explicit enable; when no
			// effort is requested, send nothing and keep the provider default
			// (thinking on). Mappings that can turn thinking off declare `none` in
			// `reasoningEfforts`; always-on models (kimi-k2.7-code*) reject
			// `"disabled"` with a 400, so collapse disable requests onto their
			// minimum (thinking stays on). Kimi K3 instead takes the top-level
			// `reasoning_effort` field natively (currently only "max") and always
			// thinks, so forward the effort as-is and collapse disable requests
			// onto the provider default.
			if (supportsReasoning && reasoning_effort !== undefined) {
				const wantsThinking =
					reasoning_effort !== "none" && reasoning_effort !== "minimal";
				if (isKimiK3) {
					if (wantsThinking) {
						requestBody.reasoning_effort = reasoning_effort;
					}
				} else {
					const canDisableThinking =
						providerMappingForOptions?.reasoningEfforts?.includes("none") ??
						false;
					if (wantsThinking) {
						requestBody.thinking = { type: "enabled" };
					} else if (canDisableThinking) {
						requestBody.thinking = { type: "disabled" };
					}
				}
			}
			break;
		}
		case "alibaba": {
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format.json_schema?.schema
					? {
							...response_format,
							json_schema: {
								...response_format.json_schema,
								schema: describeRefusedKeywords(
									response_format.json_schema.schema,
									(key) => ALIBABA_REFUSED_KEYWORDS.has(key),
								),
							},
						}
					: response_format;
			}

			if (webSearchTool?.forced && !webSearchFormat) {
				applyDashScopeWebSearch(requestBody);
			}

			applySamplingParams(requestBody);
			// Budget-controlled mappings use enable_thinking and thinking_budget;
			// mappings declaring native reasoning_effort receive it directly.
			if (
				supportsReasoning &&
				providerMappingForOptions?.reasoningMaxTokens === true &&
				(reasoning_effort !== undefined || reasoning_max_tokens !== undefined)
			) {
				if (reasoning_effort === "none" && reasoning_max_tokens === undefined) {
					requestBody.enable_thinking = false;
				} else {
					const getThinkingBudget = (effort?: string) => {
						switch (effort) {
							case "minimal":
								return 512;
							case "low":
								return 2048;
							case "high":
								return 24576;
							case "xhigh":
							case "max":
								// DashScope has no tier above xhigh, so max shares its
								// top thinking budget.
								return 65536;
							case "medium":
							default:
								return 8192; // Balanced default
						}
					};
					let thinkingBudget =
						reasoning_max_tokens ?? getThinkingBudget(reasoning_effort);
					// DashScope rejects requests where thinking_budget >= max_tokens
					// for some models (verified live on glm-5.2), so keep the budget
					// below the caller's completion limit.
					if (max_tokens !== undefined && thinkingBudget >= max_tokens) {
						thinkingBudget = Math.max(1, max_tokens - 1);
					}
					requestBody.enable_thinking = true;
					requestBody.thinking_budget = thinkingBudget;
				}
			} else if (
				supportsReasoning &&
				reasoning_effort !== undefined &&
				providerMappingForOptions?.supportedParameters?.includes(
					"reasoning_effort",
				)
			) {
				requestBody.reasoning_effort = reasoning_effort;
			}
			break;
		}
		case "minimax": {
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format;
			}

			applySamplingParams(requestBody, {
				maxTokensField: isMiniMaxM4 ? "max_completion_tokens" : "max_tokens",
			});
			// M4 always returns native `reasoning_content`; `reasoning_split` is a
			// no-op there.
			if (supportsReasoning && !isMiniMaxM4) {
				requestBody.extra_body = {
					...(requestBody.extra_body ?? {}),
					reasoning_split: true,
				};
			}
			// Mappings listing `reasoning_effort` in supportedParameters
			// (MiniMax-M4, MiniMax-M3.1-Flash) take a graduated effort and reject
			// disabling thinking, so none/minimal collapse onto the lowest declared
			// tier.
			// The older thinking models ignore `reasoning_effort` and take a
			// binary `thinking` parameter (`{ type: "adaptive" | "disabled" }`)
			// and think by default. Map `none`/`minimal` to an explicit disable and
			// every other tier to an explicit enable; when no effort is requested,
			// send nothing and keep the provider default (thinking on). Only
			// MiniMax-M3 can actually turn thinking off — the M2.x family silently
			// ignores `"disabled"` and keeps thinking (verified live) — so mappings
			// that can disable declare `none` in `reasoningEfforts` and disable
			// requests collapse onto the minimum (thinking stays on) elsewhere.
			if (
				supportsReasoning &&
				reasoning_effort !== undefined &&
				providerMappingForOptions?.supportedParameters?.includes(
					"reasoning_effort",
				)
			) {
				const wantsThinking =
					reasoning_effort !== "none" && reasoning_effort !== "minimal";
				const lowestEffort =
					providerMappingForOptions.reasoningEfforts?.[0] ?? "low";
				requestBody.reasoning_effort = wantsThinking
					? reasoning_effort
					: lowestEffort;
			} else if (supportsReasoning && reasoning_effort !== undefined) {
				const wantsThinking =
					reasoning_effort !== "none" && reasoning_effort !== "minimal";
				const canDisableThinking =
					providerMappingForOptions?.reasoningEfforts?.includes("none") ??
					false;
				if (wantsThinking) {
					requestBody.thinking = { type: "adaptive" };
				} else if (canDisableThinking) {
					requestBody.thinking = { type: "disabled" };
				}
			}
			break;
		}
		case "anthropic":
		case "vertex-anthropic":
		case "azure-anthropic": {
			// Remove generic tool_choice that was added earlier
			delete requestBody.tool_choice;
			delete requestBody.parallel_tool_calls;

			// Anthropic's equivalent of OpenAI's `safety_identifier`. Accepted on
			// both the direct API and Vertex `rawPredict` (verified live). AWS
			// Bedrock does not forward it (`forwardsSafetyIdentifier: false`).
			if (safety_identifier !== undefined && !awsBedrockMessages) {
				requestBody.metadata = { user_id: safety_identifier };
			}

			// `none` is an explicit disable: it sends `thinking: { type: "disabled" }`
			// (unless a budget is also given) and never enables thinking. Models that
			// cannot disable thinking get no `thinking` field, as without an effort.
			const thinkingDisabled =
				supportsReasoning &&
				claudeCanDisableThinking &&
				reasoning_effort === "none" &&
				reasoning_max_tokens === undefined;
			const thinkingEffort =
				reasoning_effort === "none" ? undefined : reasoning_effort;

			// Anthropic's Messages API requires max_tokens to be set. When the
			// caller didn't specify one, fall back to the model's full advertised
			// maxOutput (e.g. 128000 for Opus 4.7) rather than Anthropic's
			// historical 1024 default — that default silently truncates large
			// responses and mid-emission tool calls, breaking agent loops.
			const modelMaxOutput = providerMappingForOptions?.maxOutput;
			// Set max_tokens, ensuring it's higher than thinking budget when reasoning is enabled
			// Use reasoning_max_tokens if provided, otherwise fall back to reasoning_effort mapping
			const thinkingBudget = supportsReasoning
				? claudeThinkingBudget(
						thinkingEffort,
						reasoning_max_tokens,
						0,
						modelMaxOutput,
					)
				: 0;
			const fallbackMaxTokens = Math.max(
				modelMaxOutput ?? 4096,
				claudeThinkingMaxTokensFloor(thinkingBudget, modelMaxOutput),
			);
			requestBody.max_tokens = max_tokens ?? fallbackMaxTokens;

			// Only the system messages that open the conversation go into
			// Anthropic's system field (required for prompt caching). Hoisting a
			// later one would change the prefix every time a client such as Claude
			// Code appends one, re-writing the cached conversation on each turn, so
			// those stay in place: natively where the mapping accepts the role at
			// that position, otherwise as a user system-reminder. Reminders that
			// interrupt tool results move after the complete result set.
			const conversationStart = processedMessages.findIndex(
				(m) => m.role !== "system",
			);
			const systemMessages =
				conversationStart === -1
					? processedMessages
					: processedMessages.slice(0, conversationStart);
			const conversationMessages =
				conversationStart === -1
					? []
					: orderToolResultReminders(
							processedMessages.slice(conversationStart),
						);
			const nonSystemMessages =
				providerMappingForOptions?.midConversationSystem === true
					? conversationMessages
					: conversationMessages.map(toSystemReminderMessage);

			// Anthropic requires longer-TTL cache breakpoints to come before
			// shorter ones ("a 1-hour cache entry must appear before any 5-minute
			// cache entries" —
			// platform.claude.com/docs/en/build-with-claude/prompt-caching;
			// processing order: tools, system, messages). With caller markers, the gateway's heuristics
			// inject ttl-less markers (5m default), so when the caller placed an
			// explicit ttl:"1h" marker in the messages, any auto-injected marker
			// would land before it and Anthropic rejects the request ("a ttl='1h'
			// cache_control block must not come after a ttl='5m' cache_control
			// block"). Defer entirely to the caller's caching strategy in that
			// case — including when the 1h marker rides on a tool_result, which
			// this check would otherwise miss. A 1h marker only on system is safe:
			// message-level 5m markers after it satisfy the ordering.
			const callerMessageCacheControls =
				getCallerCacheControls(nonSystemMessages);
			const callerUses1hTtlInMessages = callerMessageCacheControls.some(
				(marker) => marker.ttl === "1h",
			);
			const autoCacheControlEnabled =
				autoInjectCacheControl && !callerUses1hTtlInMessages;

			// Build the system field with cache_control for long prompts
			// Track cache_control usage across tools, system and messages
			const maxCacheControlBlocks = MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS;

			// Anthropic renders `tools` before `system` and `messages`, so a caller
			// breakpoint on the last tool caches the largest prefix available — and
			// it is the one an agentic client (Claude Code) reliably sets.
			const anthropicFunctionTools = (tools ?? []).filter(isFunctionTool);

			// Being first also makes a 5m tool marker the one thing that can strand
			// a caller's later 1h marker on the wrong side of Anthropic's ordering
			// rule ("a 1-hour cache entry must appear before any 5-minute cache
			// entries"). Auto-injected markers are always ttl-less/5m and land after
			// the tools, so they are safe; a caller mixing TTLs is not. Drop the 5m
			// tool marker in that case rather than emit a request Anthropic rejects
			// — the 1h breakpoint the caller paid the 2x write premium for is the
			// one worth keeping.
			const callerUses1hTtlAfterTools =
				callerUses1hTtlInMessages ||
				systemMessages.some(
					(sysMsg) =>
						Array.isArray(sysMsg.content) &&
						sysMsg.content.some(
							(part) => isTextContent(part) && part.cache_control?.ttl === "1h",
						),
				);
			let lastOneHourToolIndex = -1;
			anthropicFunctionTools.forEach((tool, index) => {
				if (tool.cache_control?.ttl === "1h") {
					lastOneHourToolIndex = index;
				}
			});

			// Decide here which tool markers actually ship, so the budget seeded
			// below matches them exactly. Counting them after the fact would let the
			// system and message passes spend slots the tools already took, and
			// Anthropic rejects the fifth breakpoint outright.
			let toolMarkersKeptSoFar = 0;
			// A tool added in place, which takes a user turn, is sent without its
			// marker.
			const lastUserIndex = nonSystemMessages
				.map((message) => message.role === "user" || message.role === "tool")
				.lastIndexOf(true);
			const toolsToLoad = new Set(
				nonSystemMessages
					.slice(0, lastUserIndex + 1)
					.flatMap((message) => message.loads_tools ?? []),
			);
			const toolCacheControlKept = anthropicFunctionTools.map((tool, index) => {
				const marker = tool.cache_control;
				if (
					!allowProviderCacheWrites ||
					!marker ||
					toolsToLoad.has(tool.function.name) ||
					toolMarkersKeptSoFar >= maxCacheControlBlocks
				) {
					return false;
				}
				const orderingSafe =
					marker.ttl === "1h" ||
					(!callerUses1hTtlAfterTools && index > lastOneHourToolIndex);
				if (!orderingSafe) {
					return false;
				}
				toolMarkersKeptSoFar++;
				return true;
			});
			let systemCacheControlCount = toolMarkersKeptSoFar;

			// Get the minCacheableTokens from the model definition (default to 1024 if not specified)
			const minCacheableTokens =
				providerMappingForOptions?.minCacheableTokens ?? 1024;
			// Approximate 4 characters per token
			const minCacheableChars = minCacheableTokens * 4;

			if (systemMessages.length > 0) {
				const systemContent: Array<{
					type: "text";
					text: string;
					cache_control?: { type: "ephemeral"; ttl?: "5m" | "1h" };
				}> = [];

				// Detect whether any text block in the incoming system messages has
				// a caller-supplied cache_control marker. If so, we preserve the
				// per-block structure so we can forward markers verbatim. Otherwise
				// we fall back to the legacy behavior of concatenating each system
				// message's text into a single block (and applying the length-based
				// heuristic per concatenated block).
				const callerSetCacheControl = systemMessages.some((sysMsg) => {
					if (!Array.isArray(sysMsg.content)) {
						return false;
					}
					return sysMsg.content.some(
						(c) => isTextContent(c) && !!c.cache_control,
					);
				});

				if (callerSetCacheControl) {
					for (const sysMsg of systemMessages) {
						if (typeof sysMsg.content === "string") {
							if (!sysMsg.content.trim()) {
								continue;
							}
							systemContent.push({ type: "text", text: sysMsg.content });
						} else if (Array.isArray(sysMsg.content)) {
							for (const part of sysMsg.content) {
								if (!isTextContent(part) || !part.text || !part.text.trim()) {
									continue;
								}
								const explicit = part.cache_control;
								if (explicit) {
									if (systemCacheControlCount < maxCacheControlBlocks) {
										systemCacheControlCount++;
										systemContent.push({
											type: "text",
											text: part.text,
											cache_control: explicit,
										});
									} else {
										systemContent.push({ type: "text", text: part.text });
									}
								} else {
									systemContent.push({ type: "text", text: part.text });
								}
							}
						}
					}
				} else {
					for (const sysMsg of systemMessages) {
						let text: string;
						if (typeof sysMsg.content === "string") {
							text = sysMsg.content;
						} else if (Array.isArray(sysMsg.content)) {
							// Concatenate text from array content (legacy behavior).
							text = sysMsg.content
								.filter((c) => c.type === "text" && "text" in c)
								.map((c) => (c as { type: "text"; text: string }).text)
								.join("");
						} else {
							continue;
						}

						if (!text || text.trim() === "") {
							continue;
						}

						const shouldCache =
							autoCacheControlEnabled &&
							text.length >= minCacheableChars &&
							systemCacheControlCount + callerMessageCacheControls.length <
								maxCacheControlBlocks &&
							systemCacheControlCount <
								longBlockMarkerLimit(nonSystemMessages.length);

						if (shouldCache) {
							systemCacheControlCount++;
							systemContent.push({
								type: "text",
								text,
								cache_control: {
									type: "ephemeral",
									...(automaticCacheTtl && { ttl: automaticCacheTtl }),
								},
							});
						} else {
							systemContent.push({ type: "text", text });
						}
					}
				}

				if (systemContent.length > 0) {
					requestBody.system = systemContent;
				}
			}

			const transformedMessages = await transformAnthropicMessages(
				nonSystemMessages.map((m) => ({
					...m, // Preserve original properties for transformation
					role:
						m.role === "assistant" || m.role === "system"
							? m.role
							: m.role === "tool"
								? "user" // Tool results become user messages in Anthropic
								: "user",
					content: m.content,
					tool_calls: m.tool_calls, // Include tool_calls for transformation
				})),
				isProd,
				// Bedrock's thinking signatures replay only on Bedrock.
				awsBedrockMessages ? "aws-bedrock" : usedProvider,
				usedInternalModel,
				maxImageSizeMB,
				userPlan,
				systemCacheControlCount, // Pass count to respect the 4 block limit
				minCacheableChars, // Model-specific minimum cacheable characters
				autoCacheControlEnabled,
				automaticCacheTtl,
				optionsProvider === "deepseek",
			);
			const toAnthropicTool = (tool: OpenAIFunctionToolInput) => ({
				name: tool.function.name,
				description: tool.function.description,
				input_schema: tool.function.parameters,
				...(tool.function.strict === true && { strict: true }),
				// Bedrock rejects programmatic tool calling.
				...(tool.allowed_callers &&
					!awsBedrockMessages && {
						allowed_callers: tool.allowed_callers,
					}),
				...(tool.eager_input_streaming !== undefined && {
					eager_input_streaming: tool.eager_input_streaming,
				}),
			});
			const { messages: anthropicMessages, placed: toolsAddedInPlace } =
				placeAnthropicToolAdditions(
					transformedMessages,
					new Map(
						anthropicFunctionTools.map((tool) => [
							tool.function.name,
							toAnthropicTool(tool),
						]),
					),
				);
			requestBody.messages = anthropicMessages;

			// Transform tools from OpenAI format to Anthropic format
			if (tools && tools.length > 0) {
				// Filter to only function tools (web_search is handled separately)
				const functionTools = anthropicFunctionTools;
				if (functionTools.length > 0) {
					const topLevelTools = functionTools.map((tool, index) => ({
						...toAnthropicTool(tool),
						// Anthropic strips deferred tools from the rendered tools
						// section before the cache key is computed, so forwarding this
						// is what keeps a large tool catalogue out of the cached prefix.
						...(tool.defer_loading === true && { defer_loading: true }),
						// Budget and TTL ordering were both settled above, where the
						// system pass needed the resulting count.
						...(toolCacheControlKept[index] && {
							cache_control: tool.cache_control,
						}),
					}));
					requestBody.tools = topLevelTools.filter(
						(tool) => !toolsAddedInPlace.has(tool.name),
					);
					if (requestBody.tools.length === 0) {
						delete requestBody.tools;
					}
				}
				// The tool search tool has to come first: Anthropic rejects a request
				// whose tools are all deferred, and it is the one tool that never is.
				const toolSearchTools = tools.filter(isToolSearchTool);
				if (toolSearchTools.length > 0) {
					requestBody.tools = [
						...toolSearchTools.map(toAnthropicToolSearchTool),
						...((requestBody.tools as unknown[]) ?? []),
					];
				}
				// Anthropic does not offer web fetch on Google Cloud or AWS Bedrock.
				const webFetchTools = tools.filter(isWebFetchTool);
				if (
					webFetchTools.length > 0 &&
					(usedProvider === "vertex-anthropic" || awsBedrockMessages)
				) {
					logger.warn("Dropping Anthropic web fetch", {
						usedProvider: optionsProvider,
						usedInternalModel,
					});
				} else if (webFetchTools.length > 0) {
					requestBody.tools = [
						...((requestBody.tools as unknown[]) ?? []),
						...webFetchTools.map(toAnthropicWebFetchTool),
					];
				}
			}

			// Add web search tool for Anthropic
			// Anthropic uses the web_search_20250305 tool type
			if (webSearchTool) {
				requestBody.tools ??= [];
				const webSearch: any = {
					type: "web_search_20250305",
					name: "web_search",
				};
				if (webSearchTool.max_uses) {
					webSearch.max_uses = webSearchTool.max_uses;
				}
				// Anthropic accepts either allowed_domains or blocked_domains, not both.
				if (webSearchTool.allowed_domains?.length) {
					webSearch.allowed_domains = webSearchTool.allowed_domains;
				} else if (webSearchTool.blocked_domains?.length) {
					webSearch.blocked_domains = webSearchTool.blocked_domains;
				}
				if (webSearchTool.user_location) {
					// Anthropic requires the discriminating `type: "approximate"`.
					webSearch.user_location = {
						...webSearchTool.user_location,
						type: "approximate",
					};
				}
				requestBody.tools.push(webSearch);
			}

			// Handle tool_choice parameter - transform OpenAI format to Anthropic format
			if (resolvedToolChoice) {
				if (
					typeof resolvedToolChoice === "object" &&
					resolvedToolChoice.type === "function"
				) {
					// Transform OpenAI format to Anthropic format
					requestBody.tool_choice = {
						type: "tool",
						name: resolvedToolChoice.function.name,
					};
				} else if (resolvedToolChoice === "required") {
					requestBody.tool_choice = { type: "any" };
				} else if (resolvedToolChoice === "auto") {
					// "auto" is the default behavior for Anthropic, omit it
				} else if (resolvedToolChoice === "none") {
					requestBody.tool_choice = { type: "none" };
				}
			}
			// Anthropic has no parallel_tool_calls; the same switch lives on
			// tool_choice, which rejects it alongside type "none".
			if (
				parallel_tool_calls === false &&
				(requestBody.tools?.length || toolsAddedInPlace.size > 0) &&
				requestBody.tool_choice?.type !== "none"
			) {
				requestBody.tool_choice = {
					...(requestBody.tool_choice ?? { type: "auto" }),
					disable_parallel_tool_use: true,
				};
			}

			if (thinkingDisabled) {
				requestBody.thinking = { type: "disabled" };
			}

			// Enable thinking for reasoning-capable Anthropic models when reasoning_effort or reasoning_max_tokens is specified
			if (supportsReasoning && (thinkingEffort || reasoning_max_tokens)) {
				if (providerMappingForOptions?.reasoningMode === "adaptive") {
					// Opus 4.7+ uses adaptive thinking: `thinking: { type: "adaptive" }` with
					// `output_config.effort` controlling depth. `budget_tokens` is rejected.
					// The model decides whether to engage thinking based on prompt complexity.
					// `display: "summarized"` is required on Opus 4.7/4.8 to receive readable
					// thinking text — their default flipped to "omitted" (empty thinking,
					// signature only), unlike Opus 4.6 which defaults to "summarized".
					requestBody.thinking = { type: "adaptive", display: "summarized" };
					if (effort === undefined && thinkingEffort) {
						const mapEffort = (
							e: typeof reasoning_effort,
						): "low" | "medium" | "high" | "xhigh" | "max" => {
							switch (e) {
								case "minimal":
								case "low":
									return "low";
								case "medium":
									return "medium";
								case "high":
									return "high";
								case "xhigh":
									return "xhigh";
								case "max":
									return "max";
								default:
									return "high";
							}
						};
						requestBody.output_config ??= {};
						requestBody.output_config.effort = mapEffort(thinkingEffort);
					}
				} else {
					requestBody.thinking = {
						type: "enabled",
						budget_tokens: thinkingBudget,
					};
					// Anthropic rejects the request outright when `max_tokens` is not
					// strictly greater than `thinking.budget_tokens`. The budget is only
					// lowered to fit `maxOutput` (1024 is Anthropic's minimum), so a
					// caller-supplied max_tokens that leaves no room for a reply is
					// raised to the budget plus a minimum response allowance, capped at
					// `maxOutput` — mirroring the aws-bedrock branch.
					const reasoningFloor = claudeThinkingMaxTokensFloor(
						thinkingBudget,
						modelMaxOutput,
					);
					if (requestBody.max_tokens < reasoningFloor) {
						requestBody.max_tokens = reasoningFloor;
					}
				}
				// Anthropic requires temperature to be exactly 1 when thinking is
				// enabled — but only for models that still accept temperature. The
				// newest adaptive models (Opus 4.7/4.8, Sonnet 5, Fable 5) deprecated
				// temperature and reject non-default values, so honor the mapping's
				// supportedParameters and omit it there (the API defaults to 1).
				const anthropicSupportedParams =
					providerMappingForOptions?.supportedParameters;
				if (
					!anthropicSupportedParams ||
					anthropicSupportedParams.includes("temperature")
				) {
					temperature = 1;
				} else {
					temperature = undefined;
				}
				// Anthropic also rejects `top_p` below 0.95 when thinking is enabled
				// or in adaptive mode ("`top_p` must be greater than or equal to 0.95
				// or unset"). Drop a caller-supplied top_p that would violate this
				// rather than forwarding it and 400ing.
				if (top_p !== undefined && top_p < 0.95) {
					top_p = undefined;
				}
			}

			// Add optional parameters if they are provided
			if (temperature !== undefined) {
				requestBody.temperature = temperature;
			}
			if (top_p !== undefined) {
				requestBody.top_p = top_p;
			}
			// Anthropic rejects whitespace-only stop sequences (e.g. "\n", common
			// in OpenAI clients), so drop them rather than 400ing.
			const anthropicStopSequences = toNonWhitespaceStopSequences(stop);
			if (anthropicStopSequences) {
				requestBody.stop_sequences = anthropicStopSequences;
			}
			// Note: frequency_penalty, presence_penalty and seed are NOT supported by Anthropic's Messages API
			if (effort !== undefined) {
				requestBody.output_config ??= {};
				requestBody.output_config.effort = effort;
			}

			if (
				response_format?.type === "json_schema" &&
				response_format.json_schema
			) {
				const { schema: requested, strict } = response_format.json_schema;
				if (
					awsBedrockMessages &&
					strict === false &&
					hasSchemaDictionary(requested)
				) {
					// Keep non-strict dictionaries as user-level guidance, not system instructions.
					requestBody.messages = [
						...anthropicMessages,
						{
							role: "user",
							content: `Respond with only JSON matching this schema, without Markdown fences:\n${JSON.stringify(requested)}`,
						},
					];
				} else {
					const schema = {
						...describeRefusedKeywords(requested, anthropicRefusesKeyword),
						additionalProperties: false,
					} as Record<string, unknown>;
					// Keep the effort set above: output_config holds both effort and format.
					requestBody.output_config = {
						...requestBody.output_config,
						format: {
							type: "json_schema",
							schema,
						},
					};
				}
			}

			// `tool_choice: {type: "web_search"}` forces the server tool. Budgeted
			// thinking and models without forced tool choice reject that, so there
			// the search stays an offer.
			if (
				webSearchTool?.forced &&
				requestBody.thinking?.type !== "enabled" &&
				(!providerMappingForOptions ||
					mappingSupportsToolChoice(providerMappingForOptions, "required"))
			) {
				requestBody.tool_choice = {
					...requestBody.tool_choice,
					type: "tool",
					name: "web_search",
				};
			}

			dropCacheMarkersBeforeLongerTtl(requestBody);

			// Claude hosts verified to take the binding beta; Vertex is not yet.
			// Bedrock's Messages API arrives here as `anthropic`.
			const claudeHost = resolvedProviderMapping?.providerId ?? usedProvider;
			if (
				(claudeHost === "anthropic" ||
					claudeHost === "azure-anthropic" ||
					claudeHost === "aws-bedrock") &&
				thinkingAcceptsBinding(requestBody.thinking) &&
				requestBody.messages.some(
					(message: { content: unknown }) =>
						Array.isArray(message.content) &&
						message.content.some(
							(block: { type?: unknown }) =>
								block.type === "thinking" || block.type === "redacted_thinking",
						),
				)
			) {
				requestBody.thinking.block_binding = DROP_MISMATCHED_THINKING;
			}

			if (usedProvider === "vertex-anthropic") {
				requestBody.anthropic_version = "vertex-2023-10-16";
				delete requestBody.model;
			}
			break;
		}
		case "aws-bedrock": {
			if (providerMappingForOptions?.apiFormat === "openai-chat-completions") {
				if (stream) {
					requestBody.stream_options = {
						include_usage: true,
					};
				}
				if (response_format) {
					requestBody.response_format = response_format;
				}
				if (temperature !== undefined) {
					requestBody.temperature = temperature;
				}
				if (max_tokens !== undefined) {
					requestBody.max_completion_tokens = max_tokens;
				}
				if (top_p !== undefined) {
					requestBody.top_p = top_p;
				}
				if (stop !== undefined) {
					requestBody.stop = stop;
				}
				if (reasoning_effort !== undefined) {
					// Bedrock's chat completions surface ignores the nested
					// `reasoning.effort` form; only the top-level field is applied.
					requestBody.reasoning_effort =
						reasoning_effort === "minimal" ? "low" : reasoning_effort;
				}
				if (n !== undefined && n > 1) {
					requestBody.n = n;
				}
				break;
			}

			// AWS Bedrock uses the Converse API format
			delete requestBody.model; // Model is in the URL path
			delete requestBody.stream; // Will be added to inferenceConfig
			delete requestBody.messages; // Will be transformed to Bedrock format
			delete requestBody.tools; // Will be transformed to Bedrock format
			delete requestBody.tool_choice; // Converse uses toolConfig.toolChoice
			delete requestBody.parallel_tool_calls; // No Converse equivalent

			// Track cache point usage (Bedrock enforces the same per-request limit)
			let bedrockCacheControlCount = 0;
			// Models without prompt caching (Llama, Pixtral) 400 on any
			// cachePoint; a priced cache rate marks the ones that have it.
			const bedrockSupportsCachePoints =
				providerMappingForOptions?.cachedInputPrice !== undefined ||
				providerMappingForOptions?.cacheReadInputPrice !== undefined ||
				providerMappingForOptions?.cacheWriteInputPrice !== undefined;
			const bedrockMaxCacheControlBlocks = bedrockSupportsCachePoints
				? MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS
				: 0;
			interface BedrockCachePoint {
				cachePoint: { type: "default"; ttl?: "5m" | "1h" };
			}

			// Get the minCacheableTokens from the model definition (default to 1024 if not specified)
			const bedrockMinCacheableTokens =
				providerMappingForOptions?.minCacheableTokens ?? 1024;
			// Approximate 4 characters per token
			const bedrockMinCacheableChars = bedrockMinCacheableTokens * 4;

			// AWS Bedrock supports 1h TTL only on Claude Opus/Haiku/Sonnet 4.5+. For
			// other models, forwarding ttl:"1h" causes Bedrock to reject the request.
			// Use cacheWriteInputPrice1h on the model definition as the source of
			// truth and silently downgrade unsupported 1h hints to the default 5m.
			const bedrockSupports1hTtl =
				providerMappingForOptions?.cacheWriteInputPrice1h !== undefined;
			const createBedrockCachePoint = (
				ttl?: "5m" | "1h",
			): BedrockCachePoint => {
				const effectiveTtl =
					ttl === "1h" && !bedrockSupports1hTtl ? undefined : ttl;
				return {
					cachePoint: {
						type: "default",
						...(effectiveTtl && { ttl: effectiveTtl }),
					},
				};
			};

			// Mirror the Anthropic branch: only the system messages that open the
			// conversation go into Bedrock's system field (required for prompt
			// caching). Converse has no system role inside messages, so a later one
			// becomes a user system-reminder, after any interrupted tool results.
			const bedrockConversationStart = processedMessages.findIndex(
				(m) => m.role !== "system",
			);
			const bedrockSystemMessages =
				bedrockConversationStart === -1
					? processedMessages
					: processedMessages.slice(0, bedrockConversationStart);
			const bedrockNonSystemMessages =
				bedrockConversationStart === -1
					? []
					: orderToolResultReminders(
							processedMessages.slice(bedrockConversationStart),
						).map(toSystemReminderMessage);
			const bedrockLongBlockLimit = longBlockMarkerLimit(
				bedrockNonSystemMessages.length,
			);

			// Mirror the Anthropic branch: Bedrock enforces the same
			// longer-TTL-first ordering for cachePoints, and heuristic injection
			// emits ttl-less (5m default) points. When the caller placed an
			// explicit ttl:"1h" marker in the messages — and the model actually
			// supports 1h, i.e. the marker won't be downgraded to 5m — suppress
			// heuristic cachePoint injection so an auto-added 5m point can't
			// precede the caller's 1h point.
			const bedrockCallerCacheControls = getCallerCacheControls(
				bedrockNonSystemMessages,
				"bedrock",
			);
			let bedrockPendingCallerMarkers = bedrockCallerCacheControls.length;
			const bedrockCallerUses1hTtlInMessages =
				bedrockSupports1hTtl &&
				bedrockCallerCacheControls.some((marker) => marker.ttl === "1h");
			const bedrockAutoCachePointEnabled =
				autoInjectCacheControl && !bedrockCallerUses1hTtlInMessages;

			// Build the system field with cachePoint for long prompts.
			// AWS Bedrock uses "cachePoint" (not "cacheControl") as a SEPARATE
			// content block after the text block. Honor caller-supplied
			// cache_control markers (Anthropic format) by mapping them to
			// cachePoint, and fall back to a length heuristic when nothing was
			// explicitly opted in.
			if (bedrockSystemMessages.length > 0) {
				const systemContent: Array<{ text: string } | BedrockCachePoint> = [];

				const collectedBedrockBlocks: Array<{
					text: string;
					hasExplicitCacheControl: boolean;
					ttl?: "5m" | "1h";
				}> = [];
				for (const sysMsg of bedrockSystemMessages) {
					if (typeof sysMsg.content === "string") {
						if (sysMsg.content.trim()) {
							collectedBedrockBlocks.push({
								text: sysMsg.content,
								hasExplicitCacheControl: false,
							});
						}
					} else if (Array.isArray(sysMsg.content)) {
						for (const part of sysMsg.content as any[]) {
							if (part.type === "text" && part.text && part.text.trim()) {
								collectedBedrockBlocks.push({
									text: part.text,
									hasExplicitCacheControl: !!part.cache_control,
									ttl: part.cache_control?.ttl,
								});
							}
						}
					}
				}

				const callerSetBedrockCacheControl = collectedBedrockBlocks.some(
					(b) => b.hasExplicitCacheControl,
				);

				for (const block of collectedBedrockBlocks) {
					systemContent.push({ text: block.text });

					if (block.hasExplicitCacheControl) {
						if (bedrockCacheControlCount < bedrockMaxCacheControlBlocks) {
							bedrockCacheControlCount++;
							systemContent.push(createBedrockCachePoint(block.ttl));
						}
						continue;
					}

					const shouldHeuristicCache =
						bedrockAutoCachePointEnabled &&
						!callerSetBedrockCacheControl &&
						block.text.length >= bedrockMinCacheableChars &&
						bedrockCacheControlCount + bedrockPendingCallerMarkers <
							bedrockMaxCacheControlBlocks &&
						bedrockCacheControlCount < bedrockLongBlockLimit;

					if (shouldHeuristicCache) {
						bedrockCacheControlCount++;
						systemContent.push(createBedrockCachePoint(automaticCacheTtl));
					}
				}

				if (systemContent.length > 0) {
					requestBody.system = systemContent;
				}
			}

			// Transform non-system messages to Bedrock format.
			// Bedrock expects all tool results for an assistant tool_use turn to be grouped
			// into the next user message instead of split across multiple user messages.
			const bedrockMessages: any[] = [];
			let pendingToolResultMessage: any | null = null;

			const flushPendingToolResults = () => {
				if (pendingToolResultMessage?.content?.length) {
					pendingToolResultMessage.content = orderBedrockToolResults(
						pendingToolResultMessage.content,
						bedrockMessages[bedrockMessages.length - 1],
					);
					bedrockMessages.push(pendingToolResultMessage);
				}
				pendingToolResultMessage = null;
			};

			for (const msg of bedrockNonSystemMessages) {
				const originalRole =
					msg.role === "user" && msg.tool_call_id ? "tool" : msg.role;

				if (originalRole === "tool" && msg.tool_call_id) {
					pendingToolResultMessage ??= {
						role: "user",
						content: [],
					};

					const textContent = getToolResultText(msg);

					pendingToolResultMessage.content.push({
						toolResult: {
							toolUseId: msg.tool_call_id,
							content: [
								{
									text:
										textContent && textContent.trim()
											? textContent
											: "No output",
								},
							],
						},
					});
					// In an agentic loop the caller's breakpoint sits on the last tool
					// result, which is where the stable prefix ends.
					const toolResultCacheControl = getToolResultCacheControl(msg);
					if (toolResultCacheControl) {
						bedrockPendingCallerMarkers--;
						if (bedrockCacheControlCount < bedrockMaxCacheControlBlocks) {
							bedrockCacheControlCount++;
							pendingToolResultMessage.content.push(
								createBedrockCachePoint(toolResultCacheControl.ttl),
							);
						}
					}
					continue;
				}

				flushPendingToolResults();

				const role = msg.role === "user" ? "user" : "assistant";
				// Converse's form of the Anthropic thinking blocks that open the turn.
				const reasoningBlocks =
					role === "assistant"
						? anthropicThinkingBlocksFor(
								"aws-bedrock",
								msg.reasoning_details,
							).map((block) => ({
								reasoningContent: toConverseReasoningContent(block),
							}))
						: [];
				const bedrockMessage: any = {
					role,
					content: [...reasoningBlocks],
				};

				// Handle assistant messages with tool calls
				if (msg.role === "assistant" && msg.tool_calls?.length) {
					// Add text content if present. The OpenAI schema also allows an array
					// of text parts here, which Converse takes as one text block per part.
					if (typeof msg.content === "string") {
						if (msg.content) {
							bedrockMessage.content.push({
								text: msg.content,
							});
						}
					} else if (Array.isArray(msg.content)) {
						for (const part of msg.content as any[]) {
							if (part.type === "text" && part.text?.trim()) {
								bedrockMessage.content.push({
									text: part.text,
								});
							}
						}
					}

					// Add tool use blocks
					msg.tool_calls.forEach((toolCall: any) => {
						bedrockMessage.content.push({
							toolUse: {
								toolUseId: toolCall.id,
								name: toolCall.function.name,
								input: parseToolCallArguments(toolCall),
							},
						});
					});

					bedrockMessages.push(bedrockMessage);
					continue;
				}

				// Handle regular content (user/assistant messages)
				// AWS Bedrock uses "cachePoint" (not "cacheControl") as a SEPARATE content block after the text block
				if (typeof msg.content === "string") {
					if (msg.content.trim()) {
						// Add text block first
						bedrockMessage.content.push({
							text: msg.content,
						});

						// Add cachePoint as separate block for long user messages (model-specific threshold)
						const shouldCache =
							bedrockAutoCachePointEnabled &&
							msg.content.length >= bedrockMinCacheableChars &&
							bedrockCacheControlCount + bedrockPendingCallerMarkers <
								bedrockMaxCacheControlBlocks &&
							bedrockCacheControlCount < bedrockLongBlockLimit;

						if (shouldCache) {
							bedrockCacheControlCount++;
							bedrockMessage.content.push(
								createBedrockCachePoint(automaticCacheTtl),
							);
						}
					}
				} else if (Array.isArray(msg.content)) {
					// Handle multi-part content (text + images)
					for (const part of msg.content as any[]) {
						if (part.type === "text") {
							if (part.text && part.text.trim()) {
								// Add text block first
								bedrockMessage.content.push({
									text: part.text,
								});

								if (part.cache_control) {
									bedrockPendingCallerMarkers--;
									if (bedrockCacheControlCount < bedrockMaxCacheControlBlocks) {
										bedrockCacheControlCount++;
										bedrockMessage.content.push(
											createBedrockCachePoint(part.cache_control.ttl),
										);
									}
								} else {
									// Add cachePoint as separate block for long text parts
									// (model-specific threshold)
									const shouldCache =
										bedrockAutoCachePointEnabled &&
										part.text.length >= bedrockMinCacheableChars &&
										bedrockCacheControlCount + bedrockPendingCallerMarkers <
											bedrockMaxCacheControlBlocks &&
										bedrockCacheControlCount < bedrockLongBlockLimit;

									if (shouldCache) {
										bedrockCacheControlCount++;
										bedrockMessage.content.push(
											createBedrockCachePoint(automaticCacheTtl),
										);
									}
								}
							}
						} else if (part.type === "image_url" && part.image_url) {
							// Convert the OpenAI/Anthropic image block into the Bedrock
							// Converse `image` block. The Anthropic endpoint already
							// rewrites incoming image blocks into image_url data URLs, so
							// this covers both API surfaces. processImageUrl resolves data
							// URLs and (SSRF-guarded) remote URLs to raw base64 bytes,
							// which is exactly what Bedrock's source.bytes expects.
							const imageUrl =
								typeof part.image_url === "string"
									? part.image_url
									: part.image_url.url;

							try {
								const { data, mimeType } = await processImageUrl(
									imageUrl,
									isProd,
									maxImageSizeMB,
									userPlan,
								);
								const format = bedrockImageFormat(mimeType);
								if (!format) {
									logger.warn("Skipping unsupported image type for Bedrock", {
										mimeType,
									});
									continue;
								}
								bedrockMessage.content.push({
									image: {
										format,
										source: {
											bytes: data,
										},
									},
								});
							} catch (error) {
								// A client rejection is the user's to act on: degrading to a
								// placeholder would return a 200 that silently ignores the
								// image and still bills for the turn.
								if (error instanceof RequestError) {
									throw error;
								}
								logger.error("Failed to process image for Bedrock", {
									err:
										error instanceof Error ? error : new Error(String(error)),
								});
								bedrockMessage.content.push({
									text: "[Image failed to load]",
								});
							}
						}
					}
				}

				// Bedrock's Converse API rejects messages whose content array is
				// empty ("The content field in the Message object at messages.N is
				// empty"), while the Anthropic API accepts empty assistant turns.
				// Mirror transformAnthropicMessages and drop such messages, including
				// a turn left with only its thinking — Bedrock accepts the resulting
				// consecutive same-role messages.
				if (bedrockMessage.content.length === reasoningBlocks.length) {
					continue;
				}

				bedrockMessages.push(bedrockMessage);
			}

			flushPendingToolResults();

			// Turn-boundary caching: place a cachePoint after the last content
			// block of the message just before the final user turn. This caches
			// the entire conversation prefix (all prior turns) so only the
			// newest user message is uncached. This mirrors the Anthropic
			// turn-boundary logic in transformAnthropicMessages.
			if (bedrockAutoCachePointEnabled && bedrockMessages.length >= 3) {
				let lastUserIdx = -1;
				for (let i = bedrockMessages.length - 1; i >= 0; i--) {
					if (bedrockMessages[i].role === "user") {
						lastUserIdx = i;
						break;
					}
				}

				const boundaryIdx = lastUserIdx > 0 ? lastUserIdx - 1 : -1;
				if (
					boundaryIdx >= 0 &&
					bedrockCacheControlCount < bedrockMaxCacheControlBlocks
				) {
					const boundaryMsg = bedrockMessages[boundaryIdx];
					if (
						Array.isArray(boundaryMsg.content) &&
						boundaryMsg.content.length > 0
					) {
						const lastBlock =
							boundaryMsg.content[boundaryMsg.content.length - 1];
						// Only add if the last block isn't already a cachePoint.
						if (!lastBlock.cachePoint) {
							boundaryMsg.content.push(
								createBedrockCachePoint(automaticCacheTtl),
							);
							bedrockCacheControlCount++;
						}
					}
				}
			}

			// And after the final message, as in transformAnthropicMessages, so a
			// growing conversation reads the whole previous request back.
			if (
				bedrockAutoCachePointEnabled &&
				bedrockMessages.length >= 3 &&
				bedrockCacheControlCount < bedrockMaxCacheControlBlocks
			) {
				const tail = bedrockMessages[bedrockMessages.length - 1].content;
				if (tail.length > 0 && !tail[tail.length - 1].cachePoint) {
					tail.push(createBedrockCachePoint(automaticCacheTtl));
				}
			}

			requestBody.messages = bedrockMessages;

			// Transform tools from OpenAI format to Bedrock format
			if (tools && tools.length > 0) {
				// Filter to only function tools (web_search is handled separately)
				const functionTools = tools.filter(isFunctionTool);
				if (functionTools.length > 0) {
					requestBody.toolConfig = {
						tools: functionTools.map((tool) => ({
							toolSpec: {
								name: tool.function.name,
								description: tool.function.description,
								inputSchema: {
									json: sanitizeBedrockSchema(
										tool.function.parameters ?? {
											type: "object",
											properties: {},
										},
									),
								},
							},
						})),
					};
				}
			}

			// Bedrock's Converse API rejects any request whose message history
			// contains toolUse/toolResult blocks unless `toolConfig` is also
			// defined ("The toolConfig field must be defined when using toolUse
			// and toolResult content blocks."). OpenAI and Anthropic both accept
			// tool blocks in history without re-declaring tools on the follow-up
			// turn, so a request that omits `tools` but continues a tool-use
			// conversation succeeds on those providers and only 400s on Bedrock.
			// When that happens, synthesize a minimal toolConfig from the tool
			// names already present in the assistant toolUse blocks so the
			// history validates.
			if (!requestBody.toolConfig) {
				const historyToolNames = new Set<string>();
				for (const bedrockMessage of bedrockMessages) {
					if (!Array.isArray(bedrockMessage.content)) {
						continue;
					}
					for (const block of bedrockMessage.content) {
						if (block?.toolUse?.name) {
							historyToolNames.add(block.toolUse.name);
						}
					}
				}

				if (historyToolNames.size > 0) {
					requestBody.toolConfig = {
						tools: Array.from(historyToolNames).map((name) => ({
							toolSpec: {
								name,
								inputSchema: {
									json: {
										type: "object",
										properties: {},
									},
								},
							},
						})),
					};
				}
			}

			// Add inferenceConfig for optional parameters
			const inferenceConfig: any = {};
			if (temperature !== undefined) {
				inferenceConfig.temperature = temperature;
			}
			// Converse caps Claude at 4096 output tokens when maxTokens is omitted,
			// cutting off long replies and adaptive thinking mid-turn. Mirror the
			// Anthropic path and default to the model's advertised maxOutput.
			const bedrockMaxTokens =
				max_tokens ?? providerMappingForOptions?.maxOutput;
			if (bedrockMaxTokens !== undefined) {
				inferenceConfig.maxTokens = bedrockMaxTokens;
			}
			if (top_p !== undefined) {
				inferenceConfig.topP = top_p;
			}
			if (stop !== undefined) {
				// Claude on Bedrock applies Anthropic's non-whitespace rule.
				const stopSequences =
					modelDef?.family === "anthropic"
						? toNonWhitespaceStopSequences(stop)
						: Array.isArray(stop)
							? stop
							: [stop];
				if (stopSequences) {
					inferenceConfig.stopSequences = stopSequences;
				}
			}

			if (Object.keys(inferenceConfig).length > 0) {
				requestBody.inferenceConfig = inferenceConfig;
			}

			// `none` explicitly disables Claude's thinking, mirroring the Anthropic
			// branch; it never enables thinking.
			const bedrockThinkingEffort =
				reasoning_effort === "none" ? undefined : reasoning_effort;
			if (
				usesBedrockClaudeConverse &&
				claudeCanDisableThinking &&
				supportsReasoning &&
				reasoning_effort === "none" &&
				reasoning_max_tokens === undefined
			) {
				requestBody.additionalModelRequestFields ??= {};
				requestBody.additionalModelRequestFields.thinking = {
					type: "disabled",
				};
			}

			// Enable thinking for Bedrock Anthropic models when reasoning is supported
			if (
				supportsReasoning &&
				(effort || bedrockThinkingEffort || reasoning_max_tokens)
			) {
				// Claude models on Converse all use budget thinking; adaptive ones are
				// on the Messages API.
				const bedrockMaxOutput = providerMappingForOptions?.maxOutput;
				const thinkingBudget = claudeThinkingBudget(
					bedrockThinkingEffort,
					reasoning_max_tokens,
					2000,
					bedrockMaxOutput,
				);
				requestBody.additionalModelRequestFields ??= {};
				requestBody.additionalModelRequestFields.thinking = {
					type: "enabled",
					budget_tokens: thinkingBudget,
				};
				// Ensure maxTokens leaves room for the thinking budget plus a
				// minimum response.
				const reasoningFloor = claudeThinkingMaxTokensFloor(
					thinkingBudget,
					bedrockMaxOutput,
				);
				inferenceConfig.maxTokens ??= reasoningFloor;
				if (inferenceConfig.maxTokens < reasoningFloor) {
					inferenceConfig.maxTokens = reasoningFloor;
				}
				// Anthropic requires temperature to be exactly 1 when thinking is
				// enabled — but only for models that still accept temperature, so
				// honor the mapping's supportedParameters.
				const bedrockSupportedParams =
					providerMappingForOptions?.supportedParameters;
				if (
					!bedrockSupportedParams ||
					bedrockSupportedParams.includes("temperature")
				) {
					inferenceConfig.temperature = 1;
				}
				// Anthropic rejects `top_p` below 0.95 when thinking is enabled or in
				// adaptive mode ("`top_p` must be greater than or equal to 0.95 or
				// unset"). Drop a caller-supplied topP that would violate this rather
				// than forwarding it and 400ing.
				if (inferenceConfig.topP !== undefined && inferenceConfig.topP < 0.95) {
					delete inferenceConfig.topP;
				}
				if (Object.keys(inferenceConfig).length > 0) {
					requestBody.inferenceConfig = inferenceConfig;
				}
			}

			// Converse takes Claude's forced tool choice as `toolConfig.toolChoice`.
			// Budget thinking rejects it ("Thinking may not be enabled when
			// tool_choice forces tool use"), so those requests stay on auto, as
			// before. Converse has no `none`.
			if (
				usesBedrockClaudeConverse &&
				requestBody.toolConfig &&
				tools?.some(isFunctionTool) &&
				requestBody.additionalModelRequestFields?.thinking?.type !== "enabled"
			) {
				if (resolvedToolChoice === "required") {
					requestBody.toolConfig.toolChoice = { any: {} };
				} else if (
					typeof resolvedToolChoice === "object" &&
					resolvedToolChoice.type === "function"
				) {
					requestBody.toolConfig.toolChoice = {
						tool: { name: resolvedToolChoice.function.name },
					};
				}
			}

			// Handle response_format for AWS Bedrock via additionalModelRequestFields
			// This passes Anthropic-specific parameters through the Converse API
			if (
				response_format?.type === "json_schema" &&
				response_format.json_schema
			) {
				const schema = {
					...describeRefusedKeywords(
						response_format.json_schema.schema,
						anthropicRefusesKeyword,
					),
					additionalProperties: false,
				} as Record<string, unknown>;
				requestBody.additionalModelRequestFields ??= {};
				requestBody.additionalModelRequestFields.anthropic_beta = [
					"structured-outputs-2025-11-13",
				];
				requestBody.additionalModelRequestFields.output_format = {
					type: "json_schema",
					schema,
				};
				requestBody.additionalModelResponseFieldPaths = ["/output_format"];
			}

			if (
				usesBedrockClaudeConverse &&
				stream &&
				eagerToolInputStreaming &&
				requestBody.toolConfig
			) {
				requestBody.additionalModelRequestFields ??= {};
				requestBody.additionalModelRequestFields.anthropic_beta = [
					...(requestBody.additionalModelRequestFields.anthropic_beta ?? []),
					"fine-grained-tool-streaming-2025-05-14",
				];
			}

			if (
				usesBedrockClaudeConverse &&
				thinkingAcceptsBinding(
					requestBody.additionalModelRequestFields?.thinking,
				) &&
				bedrockMessages.some((message) =>
					message.content.some(
						(block: { reasoningContent?: unknown }) => block.reasoningContent,
					),
				)
			) {
				requestBody.additionalModelRequestFields.thinking.block_binding =
					DROP_MISMATCHED_THINKING;
				requestBody.additionalModelRequestFields.anthropic_beta = [
					...(requestBody.additionalModelRequestFields.anthropic_beta ?? []),
					THINKING_BINDING_BETA,
				];
			}

			break;
		}
		case "google-ai-studio":
		case "google-vertex":
		case "quartz": {
			delete requestBody.model; // Not used in body
			delete requestBody.stream; // Stream is handled via URL parameter
			delete requestBody.messages; // Not used in body for Google providers
			delete requestBody.parallel_tool_calls; // No Gemini equivalent
			// Map OpenAI tool_choice to Google's toolConfig format
			if (
				resolvedToolChoice &&
				tools &&
				tools.filter(isFunctionTool).length > 0
			) {
				if (resolvedToolChoice === "required") {
					requestBody.toolConfig = {
						functionCallingConfig: { mode: "ANY" },
					};
				} else if (resolvedToolChoice === "none") {
					requestBody.toolConfig = {
						functionCallingConfig: { mode: "NONE" },
					};
				} else if (
					typeof resolvedToolChoice === "object" &&
					resolvedToolChoice.type === "function"
				) {
					requestBody.toolConfig = {
						functionCallingConfig: {
							mode: "ANY",
							allowedFunctionNames: [resolvedToolChoice.function.name],
						},
					};
				}
			}
			delete requestBody.tool_choice;

			requestBody.contents = await transformGoogleMessages(
				messagesWithGoogleSignatures,
				isProd,
				maxImageSizeMB,
				userPlan,
				undefined,
				usedProvider,
				usesGoogleInteractions,
			);

			// Transform tools from OpenAI format to Google format
			if (tools && tools.length > 0) {
				// Filter to only function tools (web_search is handled separately)
				const functionTools = tools.filter(isFunctionTool);
				if (functionTools.length > 0) {
					requestBody.tools = [
						{
							functionDeclarations: functionTools.map((tool) => {
								// Recursively strip additionalProperties and $schema from parameters as Google doesn't accept them
								const cleanParameters = stripUnsupportedSchemaProperties(
									tool.function.parameters ?? {},
								);
								return {
									name: tool.function.name,
									description: tool.function.description,
									parameters: cleanParameters,
								};
							}),
						},
					];
				}
			}

			// Add web search tool for Google (google_search grounding)
			if (webSearchTool) {
				requestBody.tools ??= [];
				requestBody.tools.push({ google_search: {} });
				// Gemini 3+ rejects a request that mixes a built-in tool with
				// function declarations unless server-side tool invocation is opted
				// into: "Please enable tool_config.include_server_side_tool_invocations
				// to use Built-in tools with Function calling." Agentic clients send
				// both (Codex CLI always includes web_search alongside its function
				// tools), so opt in whenever the combination occurs rather than
				// dropping either capability.
				const hasFunctionDeclarations = requestBody.tools.some(
					(tool: Record<string, unknown>) => "functionDeclarations" in tool,
				);
				if (hasFunctionDeclarations) {
					requestBody.toolConfig = {
						...requestBody.toolConfig,
						includeServerSideToolInvocations: true,
					};
				}
			}

			requestBody.generationConfig = {};

			// Add optional parameters if they are provided
			if (temperature !== undefined) {
				requestBody.generationConfig.temperature = temperature;
			}
			if (max_tokens !== undefined) {
				requestBody.generationConfig.maxOutputTokens = max_tokens;
			}
			if (top_p !== undefined) {
				requestBody.generationConfig.topP = top_p;
			}
			if (stop !== undefined) {
				requestBody.generationConfig.stopSequences = Array.isArray(stop)
					? stop
					: [stop];
			}
			if (seed !== undefined) {
				requestBody.generationConfig.seed = seed;
			}
			// Google's equivalent of OpenAI's n: candidateCount (1-8, non-streaming
			// only). Gated upstream by the mapping's supportsN/maxN/supportsNStreaming.
			if (n !== undefined && n > 1) {
				requestBody.generationConfig.candidateCount = n;
			}

			// Handle JSON output mode for Google
			if (response_format?.type === "json_object") {
				requestBody.generationConfig.responseMimeType = "application/json";
			} else if (response_format?.type === "json_schema") {
				requestBody.generationConfig.responseMimeType = "application/json";
				if (response_format.json_schema?.schema) {
					// AI Studio and Vertex take standard JSON Schema ($ref, $defs,
					// anyOf, type arrays, numeric enums) via responseJsonSchema; the
					// compatible transports still get the OpenAPI-subset conversion in
					// responseSchema.
					if (
						usedProvider === "google-ai-studio" ||
						usedProvider === "google-vertex"
					) {
						requestBody.generationConfig.responseJsonSchema =
							pinJsonSchemaConst(
								foldSingleMemberAllOf(response_format.json_schema.schema),
							);
					} else {
						requestBody.generationConfig.responseSchema =
							convertOpenAISchemaToGoogle(response_format.json_schema.schema);
					}
				}
			}

			// Enable thinking/reasoning content exposure for Google models that support reasoning
			if (supportsReasoning) {
				if (reasoning_effort === "none") {
					// Google reasons by default, so `none` must explicitly turn
					// thinking off (mirrors Anthropic dropping thinking when reasoning
					// is disabled). Leave thinkingBudget unset.
					requestBody.generationConfig.thinkingConfig = {
						includeThoughts: false,
					};
				} else {
					requestBody.generationConfig.thinkingConfig = {
						includeThoughts: true,
					};

					if (reasoning_max_tokens !== undefined) {
						// Google's thinkingBudget: just use the provided value directly
						// Google maps this internally to thinkingLevel, so exact token control isn't guaranteed
						requestBody.generationConfig.thinkingConfig.thinkingBudget =
							reasoning_max_tokens;
					} else if (
						reasoning_effort !== undefined &&
						!/^gemini-2[.-]/.test(usedExternalId)
					) {
						// Gemini 3+ takes a thinkingLevel; Google is retiring the
						// thinkingBudget fallback. Gemini 2.x rejects thinkingLevel.
						requestBody.generationConfig.thinkingConfig.thinkingLevel =
							getGoogleThinkingLevel(
								reasoning_effort,
								providerMappingForOptions?.reasoningEfforts,
							);
					} else if (reasoning_effort !== undefined) {
						const getThinkingBudget = (effort: string) => {
							switch (effort) {
								case "minimal":
									return 512; // Minimum supported by most models
								case "low":
									return 2048;
								case "high":
									return 24576;
								case "xhigh":
								case "max":
									// Google has no tier above xhigh, so max shares its
									// top thinking budget.
									return 65536;
								case "medium":
								default:
									return 8192; // Balanced default
							}
						};
						requestBody.generationConfig.thinkingConfig.thinkingBudget =
							getThinkingBudget(reasoning_effort);
					}
				}
			}

			// Add image generation config if provided
			// Only mappings with native alpha output take imageConfig.background;
			// the others 400 on the field.
			const googleBackground =
				providerMappingForOptions?.supportsTransparentBackground === true &&
				(image_config?.background === "auto" ||
					image_config?.background === "opaque" ||
					image_config?.background === "transparent")
					? image_config.background.toUpperCase()
					: undefined;
			// Layered SVG: an editable image/svg+xml document plus a PNG preview.
			const googleSvgLayering =
				providerMappingForOptions?.svgOutput === true &&
				image_config?.output_format === "svg";
			if (
				image_config?.aspect_ratio !== undefined ||
				image_config?.image_size !== undefined ||
				googleBackground !== undefined ||
				googleSvgLayering
			) {
				// Set responseModalities to enable image output
				requestBody.generationConfig.responseModalities = ["TEXT", "IMAGE"];
				requestBody.generationConfig.imageConfig = {};
				if (image_config?.aspect_ratio !== undefined) {
					requestBody.generationConfig.imageConfig.aspectRatio =
						image_config.aspect_ratio;
				}
				if (image_config?.image_size !== undefined) {
					requestBody.generationConfig.imageConfig.imageSize =
						toGoogleImageSize(image_config.image_size);
				}
				if (googleBackground !== undefined) {
					requestBody.generationConfig.imageConfig.background =
						googleBackground;
				}
				if (googleSvgLayering) {
					requestBody.generationConfig.imageConfig.task = "SVG_LAYERING";
				}
			}

			// OFF fully disables the safety filters (unlike BLOCK_NONE, which
			// still runs the classifiers); requires Gemini 2.0+, which all
			// active mappings on these providers are.
			requestBody.safetySettings = [
				{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
				{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
				{
					category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
					threshold: "OFF",
				},
				{
					category: "HARM_CATEGORY_DANGEROUS_CONTENT",
					threshold: "OFF",
				},
			];

			if (usesGoogleInteractions) {
				return toGoogleInteractionsBody(
					requestBody,
					usedExternalId,
					stream,
				) as unknown as ProviderRequestBody;
			}

			break;
		}
		case "inference.net":
		case "together-ai": {
			if (stream && usedProvider === "together-ai") {
				requestBody.stream_options = {
					include_usage: true,
				};
			}

			if (usedExternalId.startsWith(`${usedProvider}/`)) {
				requestBody.model = usedExternalId.substring(usedProvider.length + 1);
			}

			// Together routes requests sharing a `prompt_cache_key` to the same
			// cluster, so later turns of a conversation reuse its prompt cache.
			if (usedProvider === "together-ai" && allowProviderCacheWrites) {
				const upstreamCacheKey = resolveUpstreamPromptCacheKey(
					prompt_cache_key,
					session_id,
					processedMessages,
				);
				if (upstreamCacheKey !== undefined) {
					requestBody.prompt_cache_key = upstreamCacheKey;
				}
			}

			// Together rejects assistant tool_call messages whose content is null
			// with a bare "Input validation error", even though the OpenAI spec
			// allows null there; an empty string is accepted.
			requestBody.messages = (requestBody.messages as BaseMessage[]).map((m) =>
				m.role === "assistant" &&
				(m.content === null || m.content === undefined)
					? { ...m, content: "" }
					: m,
			);

			if (response_format) {
				requestBody.response_format = response_format;
			}

			applySamplingParams(requestBody);

			// Together AI is OpenAI-compatible on `reasoning_effort`, so graded
			// tiers are forwarded verbatim (unsupported ones surface the provider's
			// 4xx). Turning thinking *off* is not uniform:
			// Together runs reasoning models on two serving stacks, each with its
			// own switch (verified live against the API). The gpt-oss and Gemma
			// deployments validate `reasoning_effort` — they name their accepted
			// literals in the 400 — and take `none` there, while `thinking` is
			// ignored. The DeepSeek V4 Pro, MiniMax M3 and Kimi deployments do the
			// reverse: they accept any `reasoning_effort` string without complaint
			// and keep thinking on, and only `thinking: { type: "disabled" }`
			// (which they validate) actually turns it off. Mappings on the second
			// stack set `requiresDisableThinkingParam`; either way only mappings
			// that declare `none` in `reasoningEfforts` can disable at all.
			if (supportsReasoning && reasoning_effort !== undefined) {
				if (reasoning_effort !== "none") {
					requestBody.reasoning_effort = reasoning_effort;
				} else if (
					providerMappingForOptions?.reasoningEfforts?.includes("none")
				) {
					requestBody.reasoning_effort = "none";
				}
			}
			break;
		}
		case "cerebras": {
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				// Cerebras requires strict: true for json_schema mode
				// and schema must be sanitized (no unsupported string fields)
				if (response_format.type === "json_schema") {
					requestBody.response_format = {
						...response_format,
						json_schema: {
							...response_format.json_schema,
							strict: true,
							schema: response_format.json_schema?.schema
								? sanitizeCerebrasSchema(response_format.json_schema.schema)
								: response_format.json_schema?.schema,
						},
					};
				} else {
					requestBody.response_format = response_format;
				}
			}

			// Cerebras requires strict: true inside each tool's function object
			// and additionalProperties: false on all object schemas
			if (requestBody.tools && Array.isArray(requestBody.tools)) {
				requestBody.tools = requestBody.tools.map((tool: any) => ({
					...tool,
					function: {
						...tool.function,
						strict: true,
						parameters: tool.function.parameters
							? sanitizeCerebrasSchema(tool.function.parameters)
							: tool.function.parameters,
					},
				}));
			}
			applySamplingParams(requestBody);
			if (reasoning_effort !== undefined) {
				requestBody.reasoning_effort = reasoning_effort;
			}
			break;
		}
		case "perplexity": {
			// Perplexity retires Sonar's chat/completions on 2026-09-27. Mappings
			// flagged for the Agent API send a Responses-shaped body to
			// `/v1/agent` instead; the rest keep the legacy path below until then.
			if (providerMappingForOptions?.usesPerplexityAgentApi) {
				// Perplexity rejects an empty text part outright ("content part N:
				// text cannot be empty") where the chat-completions upstreams
				// tolerated it, so drop the empties and any message left with
				// nothing to say. Both carry no information, so nothing is lost.
				const agentInput = transformMessagesForResponsesApi(
					messagesWithReasoningDetails,
				)
					.map((item) => {
						if (!Array.isArray(item?.content)) {
							return item;
						}
						return {
							...item,
							content: item.content.filter(
								(part: { text?: unknown }) =>
									typeof part?.text !== "string" || part.text.trim() !== "",
							),
						};
					})
					.filter(
						(item) => !Array.isArray(item?.content) || item.content.length > 0,
					);

				const agentBody: PerplexityAgentRequestBody = {
					model: usedExternalId,
					input: agentInput,
				};

				// Sonar searched on every call. The Agent API leaves the decision to
				// the model unless the search is forced, so force it here to keep
				// these model ids grounded the way callers already rely on. Verified
				// live: without a forced tool_choice the same prompt comes back with
				// no search_results item and no search charge. Third-party models on
				// the Agent API (`webSearch` unset) answer without a search.
				if (providerMappingForOptions.webSearch) {
					const webSearch: NonNullable<
						PerplexityAgentRequestBody["tools"]
					>[number] = { type: "web_search" };
					if (webSearchTool?.max_uses !== undefined) {
						webSearch.max_results = webSearchTool.max_uses;
					}
					if (webSearchTool?.user_location) {
						webSearch.user_location = webSearchTool.user_location;
					}
					if (webSearchTool?.search_context_size) {
						webSearch.search_context_size = webSearchTool.search_context_size;
					}
					// Only `allowed_domains` maps cleanly: Perplexity's
					// `search_domain_filter` takes a "-example.com" entry to exclude, so
					// blocked domains go through with the documented minus prefix.
					const domainFilter = [
						...(webSearchTool?.allowed_domains ?? []),
						...(webSearchTool?.blocked_domains ?? []).map((d) => `-${d}`),
					];
					if (domainFilter.length > 0) {
						webSearch.filters = { search_domain_filter: domainFilter };
					}
					agentBody.tools = [webSearch];
					agentBody.tool_choice = "required";
				}
				if (supportsReasoning && reasoning_effort !== undefined) {
					agentBody.reasoning = { effort: reasoning_effort };
				}

				if (stream) {
					agentBody.stream = true;
				}
				if (temperature !== undefined) {
					agentBody.temperature = temperature;
				}
				if (top_p !== undefined) {
					agentBody.top_p = top_p;
				}
				if (max_tokens !== undefined) {
					agentBody.max_output_tokens = max_tokens;
				}
				if (response_format?.type === "json_schema") {
					if (response_format.json_schema) {
						agentBody.text = {
							format: {
								type: "json_schema",
								name: response_format.json_schema.name ?? "response",
								schema: response_format.json_schema.schema as Record<
									string,
									unknown
								>,
							},
						};
					}
				} else if (response_format?.type === "json_object") {
					agentBody.text = { format: { type: "json_object" } };
				}

				return agentBody;
			}
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			// Perplexity supports json_schema but doesn't accept 'name' or 'strict' fields
			if (response_format) {
				if (
					response_format.type === "json_schema" &&
					response_format.json_schema
				) {
					requestBody.response_format = {
						type: "json_schema",
						json_schema: {
							schema: response_format.json_schema.schema,
						},
					};
				} else {
					requestBody.response_format = response_format;
				}
			}

			applySamplingParams(requestBody);
			break;
		}
		case "xiaomi": {
			// Xiaomi expects tool message content as a plain string, so images move
			// to the user turn first and the remaining text parts are flattened.
			requestBody.messages = liftToolResultImages(requestBody.messages).map(
				(m: BaseMessage) =>
					m.role === "tool" && Array.isArray(m.content)
						? {
								...m,
								content: m.content
									.filter(isTextContent)
									.map((c) => c.text)
									.filter(Boolean)
									.join("\n"),
							}
						: m,
			);

			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format;
			}

			applySamplingParams(requestBody);
			// Xiaomi natively accepts `reasoning_effort` low/medium/high (verified
			// live: high consistently thinks longer than low) but rejects every
			// other tier with a 400, and thinking models think by default. Forward
			// the native tiers verbatim (unsupported ones surface the provider's
			// 4xx) and translate `none` to the documented
			// binary disable (`thinking: { type: "disabled" }`, verified to zero
			// out reasoning tokens).
			applyBinaryThinkingDisable(requestBody);
			break;
		}

		case "deepseek": {
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format;
			}

			applySamplingParams(requestBody);

			// DeepSeek V4 models think by default. Translate reasoning_effort "none"
			// to the documented binary disable (thinking: { type: "disabled" },
			// verified to zero out reasoning tokens).
			applyBinaryThinkingDisable(requestBody);
			break;
		}

		default: {
			if (stream) {
				requestBody.stream_options = {
					include_usage: true,
				};
			}
			if (response_format) {
				requestBody.response_format = response_format;
			}

			// Fireworks selects the processing tier with the OpenAI-compatible
			// `service_tier` body field on its chat completions endpoint. Its
			// schema only accepts auto/default/flex/priority, and supportedServiceTier
			// already narrows to the tiers the catalog declares for this mapping.
			if (usedProvider === "fireworks" && supportedServiceTier) {
				requestBody.service_tier = supportedServiceTier;
			}

			applyDeclaredWebSearch(requestBody);

			// Vertex's OpenAI-compatible chat completions endpoint requires the
			// model field to be partner-prefixed, e.g. "xai/grok-4.20-reasoning".
			// Derive the prefix from the model family so we don't have to encode
			// it per-mapping.
			if (
				usedProvider === "vertex-openai" &&
				!usedExternalId.includes("/") &&
				modelDef?.family
			) {
				requestBody.model = `${modelDef.family}/${usedExternalId}`;
			}

			// GPT-5 models use max_completion_tokens instead of max_tokens
			applySamplingParams(requestBody, {
				maxTokensField: usedInternalModel.startsWith("gpt-5")
					? "max_completion_tokens"
					: "max_tokens",
			});
			if (reasoning_effort !== undefined) {
				// Check if the model supports reasoning_effort parameter
				const supported = providerMappingForOptions?.supportedParameters;
				if (
					!supported ||
					supported.length === 0 ||
					supported.includes("reasoning_effort")
				) {
					requestBody.reasoning_effort = reasoning_effort;
				}
			}
			break;
		}
	}

	if (
		supportsReasoning &&
		reasoning_effort === "none" &&
		providerMappingForOptions?.requiresDisableThinkingParam &&
		providerMappingForOptions.reasoningEfforts?.includes("none")
	) {
		delete requestBody.reasoning_effort;
		requestBody.thinking = { type: "disabled" };
	}

	// A declared format replaces the provider's own search translation on every
	// branch that builds an OpenAI-compatible chat body. Native APIs (Anthropic,
	// Bedrock, Gemini, Responses) keep theirs: the format names a chat shape.
	if (
		!declaredWebSearchApplied &&
		OPENAI_CHAT_BODY_PROVIDERS.has(usedProvider)
	) {
		applyDeclaredWebSearch(requestBody);
	}

	// BytePlus only caches a prompt prefix when the request opts in; without the
	// flag it always reports zero cached tokens, whatever the prompt length.
	if (
		usedProvider === "bytedance" &&
		providerMappingForOptions?.cachedInputPrice
	) {
		requestBody.caching = { type: "enabled" };
	}

	// vLLM chat-template thinking flags are handled after the provider switch so
	// every provider branch (not just the OpenAI-compatible default) applies them
	// uniformly. Hybrid models that keep thinking off by default (e.g. DeepSeek
	// V3.2 on Novita) ignore `reasoning_effort` and require the chat-template flag
	// to turn reasoning on; mappings that think by default (e.g. InclusionAI
	// Ling-3.0-flash) declare `chatTemplateThinkingKey` for the flag that controls
	// thinking. `reasoning_effort: "none"` flips it to false to turn thinking off,
	// and any other effort flips it to true. A `reasoning_max_tokens` budget (from
	// an Anthropic `thinking.budget_tokens`) is intentionally dropped for these
	// mappings: the chat-template flag is a binary on/off toggle with no budget
	// dimension, so the gateway only conveys whether thinking is on.
	if (supportsReasoning && (reasoning_effort || reasoning_max_tokens)) {
		if (providerMappingForOptions?.chatTemplateThinkingKey) {
			requestBody.chat_template_kwargs = {
				...(requestBody.chat_template_kwargs ?? {}),
				[providerMappingForOptions.chatTemplateThinkingKey]:
					reasoning_effort !== "none",
			};
		} else if (providerMappingForOptions?.requiresEnableThinking) {
			requestBody.chat_template_kwargs = {
				...(requestBody.chat_template_kwargs ?? {}),
				thinking: true,
			};
		}
	}

	// Only a Chat Completions body still has `tool` messages here; the native
	// formats (Anthropic, Bedrock, Gemini, Responses) carry the images themselves.
	if (Array.isArray(requestBody.messages)) {
		requestBody.messages = liftToolResultImages(requestBody.messages);
	}

	return requestBody;
}
/**
 * Gemini's responseJsonSchema ignores `allOf`, leaving the field unconstrained.
 * Fold the single-member `allOf` older pydantic emits around described refs
 * into its parent so the constraint survives.
 */
function foldSingleMemberAllOf(schema: any): any {
	if (Array.isArray(schema)) {
		return schema.map((item) => foldSingleMemberAllOf(item));
	}
	if (!schema || typeof schema !== "object") {
		return schema;
	}
	const result: any = {};
	for (const [key, value] of Object.entries(schema)) {
		result[key] = foldSingleMemberAllOf(value);
	}
	const member = result.allOf?.[0];
	if (
		Array.isArray(result.allOf) &&
		result.allOf.length === 1 &&
		member &&
		typeof member === "object" &&
		!Array.isArray(member)
	) {
		delete result.allOf;
		return { ...member, ...result };
	}
	return result;
}

function pinnableConstType(value: unknown): string | undefined {
	if (typeof value === "string") {
		return value === "" ? undefined : "string";
	}
	if (typeof value !== "number") {
		return undefined;
	}
	if (!Number.isInteger(value)) {
		return "number";
	}
	return Number.isSafeInteger(value) ? "integer" : undefined;
}

const JSON_SCHEMA_SUBSCHEMA_KEYS = [
	"items",
	"prefixItems",
	"additionalProperties",
	"anyOf",
	"oneOf",
	"allOf",
] as const;

const JSON_SCHEMA_SUBSCHEMA_MAP_KEYS = [
	"properties",
	"$defs",
	"definitions",
] as const;

/** Copies a schema object with `map` applied to each direct subschema. */
function mapSubschemas(schema: any, map: (subschema: any) => any): any {
	const result: any = { ...schema };
	for (const key of JSON_SCHEMA_SUBSCHEMA_KEYS) {
		if (result[key] !== undefined) {
			result[key] = map(result[key]);
		}
	}
	for (const key of JSON_SCHEMA_SUBSCHEMA_MAP_KEYS) {
		const members = result[key];
		if (members && typeof members === "object" && !Array.isArray(members)) {
			result[key] = Object.fromEntries(
				Object.entries(members).map(([name, member]) => [name, map(member)]),
			);
		}
	}
	return result;
}

// Bedrock cannot constrain arbitrary dictionary keys. Closing these objects
// would silently turn a dictionary into an empty object.
function hasSchemaDictionary(schema: unknown): boolean {
	if (Array.isArray(schema)) {
		return schema.some(hasSchemaDictionary);
	}
	if (!schema || typeof schema !== "object") {
		return false;
	}
	const node = schema as Record<string, unknown>;
	if (
		node.additionalProperties === true ||
		(node.additionalProperties !== null &&
			typeof node.additionalProperties === "object")
	) {
		return true;
	}
	return (
		JSON_SCHEMA_SUBSCHEMA_KEYS.some((key) => hasSchemaDictionary(node[key])) ||
		JSON_SCHEMA_SUBSCHEMA_MAP_KEYS.some((key) => {
			const members = node[key];
			return (
				members &&
				typeof members === "object" &&
				Object.values(members).some(hasSchemaDictionary)
			);
		})
	);
}

// Claude's structured outputs answer 400 to numeric constraints and to array
// constraints beyond `minItems` of 0 or 1:
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs/schema-rules
const ANTHROPIC_REFUSED_KEYWORDS: ReadonlySet<string> = new Set([
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"maxItems",
	"uniqueItems",
	"contains",
	"minContains",
	"maxContains",
]);

function anthropicRefusesKeyword(key: string, value: unknown): boolean {
	return (
		ANTHROPIC_REFUSED_KEYWORDS.has(key) ||
		(key === "minItems" && value !== 0 && value !== 1)
	);
}

// DashScope's JSON Schema mode answers 400 to these array keywords:
// https://www.alibabacloud.com/help/en/model-studio/qwen-structured-output
const ALIBABA_REFUSED_KEYWORDS: ReadonlySet<string> = new Set([
	"uniqueItems",
	"contains",
	"minContains",
	"maxContains",
]);

/**
 * Moves schema keywords the upstream answers 400 to into the description, as
 * the Anthropic SDKs do: the model still sees the constraint, but the upstream
 * no longer enforces it.
 */
function describeRefusedKeywords(
	schema: any,
	refuses: (key: string, value: unknown) => boolean,
): any {
	if (Array.isArray(schema)) {
		return schema.map((item) => describeRefusedKeywords(item, refuses));
	}
	if (!schema || typeof schema !== "object") {
		return schema;
	}
	const result = mapSubschemas(schema, (subschema) =>
		describeRefusedKeywords(subschema, refuses),
	);
	const refused = Object.entries(result).filter(([key, value]) =>
		refuses(key, value),
	);
	if (refused.length === 0) {
		return result;
	}
	const constraints = refused
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
		.join(", ");
	return {
		...Object.fromEntries(
			Object.entries(result).filter(([key, value]) => !refuses(key, value)),
		),
		description:
			typeof result.description === "string" && result.description
				? `${result.description} (${constraints})`
				: constraints,
	};
}

function pinJsonSchemaConst(schema: any): any {
	if (Array.isArray(schema)) {
		return schema.map((item) => pinJsonSchemaConst(item));
	}
	if (!schema || typeof schema !== "object") {
		return schema;
	}
	const result = mapSubschemas(schema, pinJsonSchemaConst);
	const constType = pinnableConstType(result.const);
	const declaredTypes: unknown[] = [result.type ?? constType].flat();
	if (
		constType === undefined ||
		result.enum !== undefined ||
		result.$ref !== undefined ||
		result.anyOf !== undefined ||
		result.oneOf !== undefined ||
		!(
			declaredTypes.includes(constType) ||
			(constType === "integer" && declaredTypes.includes("number"))
		)
	) {
		return result;
	}
	const { const: pinned, ...rest } = result;
	return {
		...rest,
		type: typeof rest.type === "string" ? rest.type : constType,
		enum: [pinned],
	};
}

export interface SvgImageOptions {
	model: string;
	reasoning?: {
		effort?:
			"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
	} | null;
}
