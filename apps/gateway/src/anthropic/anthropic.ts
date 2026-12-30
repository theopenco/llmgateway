import { randomUUID } from "node:crypto";

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { app } from "@/app.js";
import { extractAnthropicSafeguards } from "@/chat/tools/anthropic-safeguards.js";
import { forwardedCustomHeaders } from "@/chat/tools/extract-custom-headers.js";
import { internalApiOriginHeaders } from "@/lib/api-origin.js";
import {
	findApiKeyByToken,
	findOrganizationById,
	findProjectById,
} from "@/lib/cached-queries.js";
import { logGatewayClientError } from "@/lib/client-error-log.js";
import { getEffectiveRetentionLevel } from "@/lib/compliance.js";
import {
	buildAnthropicErrorBody,
	extractAnthropicErrorDetails,
	getAnthropicErrorType,
} from "@/lib/error-response.js";
import { rateLimitHeaders } from "@/lib/error-schemas.js";
import {
	anthropicErrorSchema,
	standardErrorResponses,
} from "@/lib/error-schemas.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { internalPrincipalHeaders } from "@/lib/internal-principal-headers.js";
import { streamSSE } from "@/lib/pending-work.js";
import { forwardRateLimitHeaders } from "@/lib/rate-limit-headers.js";
import { resolveRequestId } from "@/lib/request-id.js";
import { getClientSafetyIdentifierParams } from "@/lib/safety-identifier.js";
import { extractAnthropicSessionId } from "@/lib/session-id.js";
import { summarizeZodIssues } from "@/lib/zod-issue-log.js";

import {
	adoptAnthropicThinkingBlock,
	type AnthropicThinkingBlock,
	exposeAnthropicThinkingBlock,
	fromAnthropicReasoningDetail,
	leadingAnthropicThinking,
	pairedServerToolBlocks,
	toAnthropicReasoningDetail,
	TOOL_SEARCH_TOOL_TYPE_PREFIX,
} from "@llmgateway/actions";
import { logger, toError } from "@llmgateway/logger";
import { SHARED_SESSIONS_RESPONSE_HEADER } from "@llmgateway/shared/shared-sessions";

import {
	anthropicContentBlockInputSchema,
	anthropicCustomToolSchema,
	lowerMidConversationBlocks,
} from "./content-blocks.js";
import { readLeadingStreamError } from "./leading-stream-error.js";
import {
	buildOpenAiRequestRejectionMessage,
	detectOpenAiChatCompletionsFields,
} from "./openai-request-detection.js";
import { serverToolUsage } from "./server-tool-usage.js";
import { buildAnthropicErrorEvent } from "./streaming-error-translation.js";
import { mapAnthropicThinkingToReasoning } from "./thinking-to-reasoning.js";
import {
	anthropicToolChoiceDisablesParallelUse,
	isAnthropicToolChoice,
	mapAnthropicToolChoice,
} from "./tool-choice.js";

import type { ServerTypes } from "@/vars.js";
import type {
	AnthropicNativeBlock,
	CacheControl,
	ReasoningDetail,
} from "@llmgateway/models";
import type { Context } from "hono";

// Most of the request schema is built from unions (content blocks, tool
// variants), and a union issue's own message is a useless "Invalid input" —
// the actionable detail sits in its branch errors. Expand those, then dedupe
// and cap so a body that mismatches every branch doesn't produce a wall of
// text.
const MAX_REPORTED_ISSUES = 12;

async function shouldRetainPayloadLogs(c: Context): Promise<boolean> {
	const token = parseApiToken(c);
	const apiKey = token ? await findApiKeyByToken(token) : null;
	const project = apiKey ? await findProjectById(apiKey.projectId) : null;
	const organization = project
		? await findOrganizationById(project.organizationId)
		: null;

	return getEffectiveRetentionLevel(organization, apiKey) === "retain";
}

function flattenZodIssues(issues: z.ZodIssue[], depth = 0): string[] {
	const flattened: string[] = [];
	for (const issue of issues) {
		if (issue.code === "invalid_union" && depth < 3) {
			const nested = issue.errors.flatMap((unionIssues) =>
				flattenZodIssues(
					unionIssues.map((nestedIssue) => ({
						...nestedIssue,
						path: [...issue.path, ...nestedIssue.path],
					})),
					depth + 1,
				),
			);
			if (nested.length > 0) {
				flattened.push(...nested);
				continue;
			}
		}
		flattened.push(`${issue.path.join(".")}: ${issue.message}`);
	}
	return flattened;
}

function formatValidationIssues(error: z.ZodError): string {
	const unique = [...new Set(flattenZodIssues(error.issues))];
	const reported = unique.slice(0, MAX_REPORTED_ISSUES);
	if (unique.length > reported.length) {
		reported.push(`… and ${unique.length - reported.length} more`);
	}
	return reported.join(", ");
}

// Request validation runs before the handler, so its failures never reached the
// handler's own error formatting and leaked a raw `{ success: false, error:
// ZodError }` body — a shape no Anthropic client can parse. Render every
// validation failure in Anthropic's error envelope instead, and upgrade the
// message when the body is recognisably an OpenAI Chat Completions request.
//
// This hook only runs once the schema has already rejected the request, so it
// changes what a failure says, never whether one happens.
export const anthropic = new OpenAPIHono<ServerTypes>({
	defaultHook: async (result, c) => {
		if (result.success) {
			return;
		}

		let rawBody: unknown = null;
		let invalidJson = false;
		try {
			rawBody = await c.req.json();
		} catch {
			invalidJson = true;
		}

		const openAiFields = detectOpenAiChatCompletionsFields(rawBody);
		const isOpenAiBody = openAiFields.length > 0;
		const message = invalidJson
			? "Invalid JSON in request body"
			: isOpenAiBody
				? buildOpenAiRequestRejectionMessage(openAiFields)
				: `Invalid request format: ${formatValidationIssues(result.error)}`;
		logger.warn("Invalid Messages API request", {
			issues: summarizeZodIssues(result.error.issues),
			path: c.req.path,
			method: c.req.method,
		});

		await logGatewayClientError(c, {
			apiOrigin: "messages",
			rawBody,
			message,
			cause: invalidJson
				? "invalid_json"
				: isOpenAiBody
					? "openai_request_format"
					: "invalid_request_format",
		});

		return c.json(buildAnthropicErrorBody({ message, status: 400 }), 400);
	},
});

const anthropicMessageSchema = z.object({
	role: z.enum([
		"system",
		"developer",
		"user",
		"assistant",
		"tool",
		"function",
	]),
	content: z.union([z.string(), z.array(anthropicContentBlockInputSchema)]),
	// OpenAI message properties
	tool_call_id: z.string().optional(),
	name: z.string().optional(),
	tool_calls: z
		.array(
			z.object({
				id: z.string(),
				type: z.literal("function"),
				function: z.object({
					name: z.string(),
					arguments: z.string(),
				}),
			}),
		)
		.optional(),
	function_call: z
		.object({
			id: z.string().optional(),
			name: z.string(),
			arguments: z.union([z.string(), z.record(z.string(), z.unknown())]),
		})
		.optional(),
});

// Anthropic's server-side tool search tool. Matched by prefix so the undated
// aliases and any future dated version keep working. `name` is optional
// because several Anthropic SDKs omit it.
const anthropicToolSearchToolSchema = z.object({
	type: z.string().regex(/^tool_search_tool/),
	name: z.string().optional(),
});

// Anthropic server-side tools (e.g. web_search_20250305, web_fetch_20250910).
// These are executed by Anthropic, carry a versioned `type` instead of an
// `input_schema`, and must not be validated as custom tools.
const anthropicServerToolSchema = z.object({
	type: z.string(),
	name: z.string(),
	max_uses: z.number().optional(),
	allowed_domains: z.array(z.string()).optional(),
	blocked_domains: z.array(z.string()).optional(),
	// web_fetch only
	citations: z.object({ enabled: z.boolean() }).optional(),
	max_content_tokens: z.number().int().positive().optional(),
	user_location: z
		.object({
			type: z.literal("approximate").optional(),
			city: z.string().optional(),
			region: z.string().optional(),
			country: z.string().optional(),
			timezone: z.string().optional(),
		})
		.optional(),
	cache_control: z
		.object({
			type: z.enum(["ephemeral"]),
			ttl: z.enum(["5m", "1h"]).optional(),
		})
		.nullish(),
});

const anthropicToolSchema = z.union([
	anthropicCustomToolSchema,
	anthropicToolSearchToolSchema,
	anthropicServerToolSchema,
]);

const anthropicRequestSchema = z.object({
	model: z.string().openapi({
		description: "The model to use for completion",
		example: "claude-3-5-sonnet-20241022",
	}),
	messages: z.array(anthropicMessageSchema).openapi({
		description: "Array of message objects",
	}),
	max_tokens: z.number().min(1).openapi({
		description: "Maximum number of tokens to generate",
		example: 1024,
	}),
	system: z
		.union([
			z.string(),
			z.array(
				z.object({
					type: z.literal("text"),
					text: z.string(),
					cache_control: z
						.object({
							type: z.enum(["ephemeral"]),
							ttl: z.enum(["5m", "1h"]).optional(),
						})
						.optional(),
				}),
			),
		])
		.optional()
		.openapi({
			description: "System prompt to provide context",
		}),
	temperature: z.number().min(0).max(1).optional().openapi({
		description: "Sampling temperature between 0 and 1",
		example: 0.7,
	}),
	top_p: z.number().min(0).max(1).optional().openapi({
		description: "Nucleus sampling threshold between 0 and 1",
	}),
	stop_sequences: z.array(z.string()).optional().openapi({
		description: "Custom text sequences that stop generation",
	}),
	tools: z.array(anthropicToolSchema).optional().openapi({
		description: "Available tools for the model to use",
	}),
	tool_choice: z
		.preprocess(
			// OpenAI-style values ("auto", { type: "function" }) were stripped before
			// this field existed; keep dropping them rather than turning them into 400s.
			(value) => (isAnthropicToolChoice(value) ? value : undefined),
			z
				.discriminatedUnion("type", [
					z.object({
						type: z.literal("auto"),
						disable_parallel_tool_use: z.boolean().optional(),
					}),
					z.object({
						type: z.literal("any"),
						disable_parallel_tool_use: z.boolean().optional(),
					}),
					z.object({
						type: z.literal("tool"),
						name: z.string(),
						disable_parallel_tool_use: z.boolean().optional(),
					}),
					z.object({ type: z.literal("none") }),
				])
				.optional(),
		)
		.openapi({
			description:
				"How the model should use the provided tools: `auto`, `any` (must call a tool), `tool` (must call the named tool) or `none`.",
		}),
	stream: z.boolean().optional().default(false).openapi({
		description: "Whether to stream the response",
		example: false,
	}),
	metadata: z
		.object({
			user_id: z.string().optional(),
		})
		.passthrough()
		.optional()
		.openapi({
			description:
				"Anthropic request metadata. Claude Code embeds the session id in user_id, which the gateway uses for sticky routing.",
		}),
	thinking: z
		.object({
			// Tolerant string (not an enum) so a future Anthropic thinking type
			// doesn't 400 the request; unknown types simply map to no reasoning.
			type: z.string(),
			budget_tokens: z.number().int().positive().optional(),
		})
		.optional()
		.openapi({
			description:
				"Anthropic extended-thinking configuration. Mapped onto the gateway's unified reasoning controls so the requested effort reaches the provider.",
		}),
	output_config: z
		.object({
			// Matches the chat completions reasoning-effort enum. Claude Code emits
			// the full range (including `xhigh` and `max`), so accept all of them;
			// tiers are never downgraded — downstream they map onto Anthropic's
			// native thinking controls (adaptive effort or a budget).
			effort: z
				.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
				.optional(),
			format: z
				.object({
					type: z.string(),
					schema: z.record(z.string(), z.unknown()).optional(),
				})
				.passthrough()
				.nullish(),
		})
		.passthrough()
		.optional()
		.openapi({
			description:
				"Anthropic output configuration. `effort` controls adaptive reasoning depth on Opus 4.7+ models. `format` requests structured output matching a JSON schema.",
		}),
	safeguards: z
		.array(z.object({ type: z.string() }).passthrough())
		.optional()
		.openapi({
			description:
				"Anthropic server-side safeguard review, sent by Claude Code in auto mode with its paired `anthropic-beta` value. Forwarded only to Claude on Anthropic, Amazon Bedrock, Google Vertex AI and Microsoft Foundry; the verdicts come back as `safeguard_results`.",
		}),
});

const anthropicContentBlockSchema = z.object({
	type: z.enum([
		"text",
		"tool_use",
		"thinking",
		"redacted_thinking",
		"server_tool_use",
		"web_search_tool_result",
		"web_fetch_tool_result",
		"tool_search_tool_result",
	]),
	text: z.string().optional(),
	citations: z.array(z.record(z.string(), z.unknown())).nullish(),
	thinking: z.string().optional(),
	signature: z.string().optional(),
	data: z.string().optional(),
	id: z.string().optional(),
	name: z.string().optional(),
	input: z.record(z.string(), z.unknown()).optional(),
	tool_use_id: z.string().optional(),
	// An array for web search results, an object for tool search results.
	content: z
		.union([z.array(z.unknown()), z.record(z.string(), z.unknown())])
		.optional(),
});

const anthropicResponseSchema = z.object({
	id: z.string(),
	type: z.literal("message"),
	role: z.literal("assistant"),
	model: z.string(),
	content: z.array(anthropicContentBlockSchema),
	stop_reason: z
		.enum([
			"end_turn",
			"max_tokens",
			"stop_sequence",
			"tool_use",
			"pause_turn",
			"refusal",
		])
		.nullable(),
	stop_sequence: z.string().nullable(),
	usage: z.object({
		input_tokens: z.number(),
		output_tokens: z.number(),
		// Anthropic emits these on caching-supported models, but we keep them
		// optional with a 0 default so the schema doesn't fail validation if an
		// older Claude model, a beta endpoint, or a future API change ever omits
		// them. The downstream conversion code already handles 0 correctly.
		cache_creation_input_tokens: z.number().optional().default(0),
		cache_read_input_tokens: z.number().optional().default(0),
		// Anthropic returns this breakdown when 5m/1h TTLs are mixed; emit it
		// whenever upstream gave us a per-TTL split so SDK clients can attribute
		// spend across the 1.25x and 2x cache write rates.
		cache_creation: z
			.object({
				ephemeral_5m_input_tokens: z.number(),
				ephemeral_1h_input_tokens: z.number(),
			})
			.optional(),
		server_tool_use: z
			.object({
				web_search_requests: z.number(),
				web_fetch_requests: z.number().optional(),
			})
			.optional(),
		cost: z.number().optional().openapi({
			description:
				"What the request was billed, in USD at list price: the same figure as `usage.cost` on chat completions. On streams it rides on the message_delta event.",
		}),
		cost_details: z.record(z.string(), z.unknown()).optional().openapi({
			description:
				"The components of `cost`, the same object as `usage.cost_details` on chat completions.",
		}),
	}),
	metadata: z.record(z.string(), z.unknown()).optional().openapi({
		description:
			"Gateway routing metadata, the same object /v1/chat/completions returns: used_provider, used_model, used_region and routing attempts. On streams it rides on the message_delta event.",
	}),
	safeguard_results: z
		.array(z.record(z.string(), z.unknown()))
		.optional()
		.openapi({
			description:
				"Anthropic's server-side safeguard verdicts, returned verbatim when the request carried `safeguards`. On streams it rides on the message_delta event's delta.",
		}),
});

type AnthropicRequest = z.infer<typeof anthropicRequestSchema>;
interface AnthropicWebSearchResult {
	type: "web_search_result";
	url: string;
	title: string;
	encrypted_content: string;
	page_age: string | null;
}

// Response-only Anthropic content blocks. Clients replay the assistant turn
// verbatim on the next request, so these arrive back here; none of them has an
// OpenAI-format equivalent, so they're dropped from the lowered content. Server
// tool blocks are carried separately on `anthropic_native_blocks` and spliced
// back in for Anthropic upstreams — see collectServerToolBlocks. Thinking
// rides on `reasoning_details` — see collectThinkingDetails.
const NON_FORWARDABLE_CONTENT_BLOCK_TYPES = new Set([
	"thinking",
	"redacted_thinking",
	"server_tool_use",
	"web_search_tool_result",
	"web_fetch_tool_result",
	"tool_search_tool_result",
]);

// A web search pair rebuilt from a non-Anthropic provider's citations has no
// `encrypted_content`, and Anthropic rejects one replayed without it.
function isSynthesizedWebSearchResult(block: {
	type: string;
	content?: unknown;
}): boolean {
	return (
		block.type === "web_search_tool_result" &&
		Array.isArray(block.content) &&
		block.content.some(
			(entry) =>
				!!entry &&
				typeof entry === "object" &&
				(entry as { encrypted_content?: unknown }).encrypted_content === "",
		)
	);
}

// The replayable server tool blocks of an assistant turn, as Anthropic
// returned them.
function collectServerToolBlocks(
	content: Array<{ type: string; content?: unknown }>,
): AnthropicNativeBlock[] {
	const blocks = pairedServerToolBlocks(content) as Array<
		AnthropicNativeBlock & { id?: unknown; tool_use_id?: unknown }
	>;
	const synthesizedIds = new Set(
		blocks.filter(isSynthesizedWebSearchResult).map((b) => b.tool_use_id),
	);
	return blocks.filter((block) =>
		block.type === "server_tool_use"
			? !synthesizedIds.has(block.id)
			: !synthesizedIds.has(block.tool_use_id),
	);
}

// Thinking blocks the gateway returned carry provider-sealed signatures,
// except the Anthropic API's own, which go out as issued and are sealed again
// here. prepareRequestBody replays the ones the serving provider issued, which
// keeps a thinking-enabled tool loop's cached prefix intact.
function collectThinkingDetails(
	content: Array<{
		type: string;
		thinking?: string;
		signature?: string;
		data?: string;
	}>,
): ReasoningDetail[] {
	return content.flatMap((block, index) => {
		if (block.type === "thinking" && block.signature) {
			return [
				toAnthropicReasoningDetail(
					adoptAnthropicThinkingBlock({
						type: "thinking",
						thinking: block.thinking ?? "",
						signature: block.signature,
					}),
					index,
				),
			];
		}
		if (block.type === "redacted_thinking" && block.data) {
			return [
				toAnthropicReasoningDetail(
					adoptAnthropicThinkingBlock({
						type: "redacted_thinking",
						data: block.data,
					}),
					index,
				),
			];
		}
		return [];
	});
}

// A thinking block or content block the inner response carries, as the
// Messages API client sees it.
function exposeThinking<T extends { type: string }>(block: T): T {
	if (
		(block.type === "thinking" &&
			typeof (block as { signature?: unknown }).signature === "string") ||
		(block.type === "redacted_thinking" &&
			typeof (block as { data?: unknown }).data === "string")
	) {
		return exposeAnthropicThinkingBlock(
			block as unknown as AnthropicThinkingBlock,
		) as unknown as T;
	}
	return block;
}

// Shaped like Anthropic's ids (no hyphens) for clients that validate them.
function generateServerToolUseId(): string {
	return `srvtoolu_${randomUUID().replaceAll("-", "")}`;
}

// Anthropic message ids are `msg_`-prefixed and SDK clients key on that prefix.
// The inner /v1/chat/completions response carries an OpenAI-style
// `chatcmpl-` id, so normalize it here — reusing the inner id keeps the
// response correlatable with the gateway log instead of inventing a new one.
function toAnthropicMessageId(id: unknown): string {
	if (typeof id !== "string" || id.length === 0) {
		return `msg_${randomUUID()}`;
	}
	if (id.startsWith("msg_")) {
		return id;
	}
	return `msg_${id.replace(/^chatcmpl[-_]/, "")}`;
}

// Map the inner chat completions response's url_citation annotations onto
// Anthropic web_search_result entries. The OpenAI-format annotations only
// carry url/title, so the Anthropic-only fields (encrypted_content, page_age)
// are emitted as empty placeholders. Duplicate url/title pairs are collapsed;
// `seen` lets streaming callers dedupe across multiple annotation chunks.
function mapAnnotationsToWebSearchResults(
	annotations: unknown,
	seen?: Set<string>,
): AnthropicWebSearchResult[] {
	if (!Array.isArray(annotations)) {
		return [];
	}
	const seenKeys = seen ?? new Set<string>();
	const results: AnthropicWebSearchResult[] = [];
	for (const annotation of annotations) {
		if (
			!annotation ||
			typeof annotation !== "object" ||
			(annotation as { type?: string }).type !== "url_citation"
		) {
			continue;
		}
		const urlCitation = (
			annotation as {
				url_citation?: { url?: string; title?: string };
			}
		).url_citation;
		if (!urlCitation || typeof urlCitation.url !== "string") {
			continue;
		}
		const url = urlCitation.url;
		const title =
			typeof urlCitation.title === "string" && urlCitation.title
				? urlCitation.title
				: url;
		const key = `${url}\n${title}`;
		if (seenKeys.has(key)) {
			continue;
		}
		seenKeys.add(key);
		results.push({
			type: "web_search_result",
			url,
			title,
			encrypted_content: "",
			page_age: null,
		});
	}
	return results;
}

const messages = createRoute({
	operationId: "v1_messages",
	summary: "Anthropic Messages",
	description: "Create a message using Anthropic's API format",
	method: "post",
	path: "/",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		body: {
			content: {
				"application/json": {
					schema: anthropicRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: anthropicResponseSchema,
				},
				"text/event-stream": {
					schema: z.string(),
				},
			},
			description: "Successful response",
		},
		...standardErrorResponses(anthropicErrorSchema),
	},
});

anthropic.openapi(messages, async (c) => {
	// Manual request parsing with better error handling
	let rawRequest: unknown;
	try {
		rawRequest = await c.req.json();
	} catch (error) {
		const message = `Invalid JSON in request body: ${error}`;
		logger.warn("Invalid Messages API JSON", {
			path: c.req.path,
			method: c.req.method,
		});
		await logGatewayClientError(c, {
			apiOrigin: "messages",
			rawBody: null,
			message,
			cause: "invalid_json",
		});
		throw new HTTPException(400, { message });
	}

	// Note: no OpenAI-format guard runs here. A body that reaches this point has
	// already satisfied the Anthropic schema, and rejecting it for carrying an
	// OpenAI-only parameter the schema stripped (`response_format`, `stop`,
	// `n`, …) would deny requests that succeed today. Unknown parameters stay
	// silently ignored; only structurally-OpenAI bodies are rejected, by the
	// schema itself, and the validation hook explains those.

	// Validate with our schema
	const validation = anthropicRequestSchema.safeParse(rawRequest);
	if (!validation.success) {
		const message = `Invalid request format: ${formatValidationIssues(validation.error)}`;
		logger.warn("Invalid Messages API request", {
			issues: summarizeZodIssues(validation.error.issues),
			path: c.req.path,
			method: c.req.method,
		});
		await logGatewayClientError(c, {
			apiOrigin: "messages",
			rawBody: rawRequest,
			message,
			cause: "invalid_request_format",
		});
		throw new HTTPException(400, { message });
	}

	const anthropicRequest: AnthropicRequest = validation.data;
	// Validation and lowering can drop markers. Keep their original presence
	// so the project duration never overrides a caller's caching strategy.
	const originalRequest = rawRequest as AnthropicRequest;
	const hasCacheMarker = (block: object) =>
		"cache_control" in block && Boolean(block.cache_control);
	const hasContentCacheMarker = (block: {
		type: string;
		tool?: { type: string; definition?: object };
	}) =>
		hasCacheMarker(block) ||
		// An inline definition may be superseded or removed during lowering.
		((block.type === "tool_addition" || block.type === "tool_removal") &&
			block.tool?.type === "tool_definition" &&
			block.tool.definition !== undefined &&
			hasCacheMarker(block.tool.definition));
	const hasClientCacheMarkers =
		(originalRequest.tools?.some(hasCacheMarker) ?? false) ||
		(Array.isArray(originalRequest.system) &&
			originalRequest.system.some(hasCacheMarker)) ||
		originalRequest.messages.some(
			(message) =>
				Array.isArray(message.content) &&
				message.content.some(hasContentCacheMarker),
		);
	const retainPayloadLogs = await shouldRetainPayloadLogs(c);

	// Transform Anthropic request to OpenAI format
	const openaiMessages: Array<Record<string, unknown>> = [];

	// Add system message if provided.
	// When the caller supplies cache_control on any text block, preserve the
	// per-block array form so the inner /v1/chat/completions path can forward
	// cache_control markers verbatim to Anthropic. Otherwise, join with " " to
	// preserve the legacy behavior (and matching token counts) for callers
	// that pass array-form system without caching opt-in.
	if (anthropicRequest.system) {
		if (typeof anthropicRequest.system === "string") {
			openaiMessages.push({
				role: "system",
				content: anthropicRequest.system,
			});
		} else {
			const hasAnyCacheControl = anthropicRequest.system.some(
				(block) => block.cache_control,
			);
			if (hasAnyCacheControl) {
				openaiMessages.push({
					role: "system",
					content: anthropicRequest.system.map((block) => ({
						type: "text",
						text: block.text,
						...(block.cache_control && {
							cache_control: block.cache_control,
						}),
					})),
				});
			} else {
				openaiMessages.push({
					role: "system",
					content: anthropicRequest.system.map((block) => block.text).join(" "),
				});
			}
		}
	}

	// Transform messages using the approach from claude-code-proxy

	// Ids of preceding assistant `function_call` turns (synthesized when the
	// client omitted one), so the legacy `function` result that follows can
	// reference the same call. Falling back to the function name instead would
	// break the tool_call_id pairing contract of the inner completions endpoint.
	const pendingLegacyToolCallIds: string[] = [];

	const {
		messages: loweredMessages,
		surfacedToolNames,
		inlineToolDefinitions,
	} = lowerMidConversationBlocks(anthropicRequest.messages);

	for (const message of loweredMessages) {
		// Handle tool role → convert to OpenAI tool format
		if (message.role === "tool") {
			openaiMessages.push({
				role: "tool",
				content:
					typeof message.content === "string"
						? message.content
						: JSON.stringify(message.content),
				tool_call_id: message.tool_call_id,
			});
			continue;
		}

		// Handle function role → convert to OpenAI tool format (legacy)
		if (message.role === "function") {
			openaiMessages.push({
				role: "tool",
				content: message.content,
				tool_call_id:
					message.tool_call_id ??
					pendingLegacyToolCallIds.shift() ??
					message.name,
			});
			continue;
		}

		// Handle assistant messages with tool_calls (OpenAI format)
		if (message.role === "assistant" && message.tool_calls) {
			openaiMessages.push({
				role: message.role,
				content: message.content || "",
				tool_calls: message.tool_calls,
			});
			continue;
		}

		// Handle assistant messages with function_call (legacy OpenAI format)
		if (message.role === "assistant" && message.function_call) {
			const toolCallId = message.function_call.id ?? `call_${randomUUID()}`;
			pendingLegacyToolCallIds.push(toolCallId);

			const toolCalls = [
				{
					id: toolCallId,
					type: "function" as const,
					function: {
						name: message.function_call.name,
						arguments:
							typeof message.function_call.arguments === "string"
								? message.function_call.arguments
								: JSON.stringify(message.function_call.arguments),
					},
				},
			];

			openaiMessages.push({
				role: message.role,
				content: message.content || "",
				tool_calls: toolCalls,
			});
			continue;
		}

		// Handle assistant messages with tool_use blocks (native Anthropic format)
		if (
			message.role === "assistant" &&
			Array.isArray(message.content) &&
			message.content.some((block) => block.type === "tool_use")
		) {
			const toolCalls = message.content
				.filter((block) => block.type === "tool_use")
				.map((block) => ({
					id: block.id,
					type: "function" as const,
					function: {
						name: block.name,
						arguments: JSON.stringify(block.input),
					},
				}));

			const textContent = message.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("");

			const serverToolBlocks = collectServerToolBlocks(message.content);
			const thinkingDetails = collectThinkingDetails(message.content);

			openaiMessages.push({
				role: message.role,
				content: textContent || "",
				tool_calls: toolCalls,
				...(serverToolBlocks.length > 0 && {
					anthropic_native_blocks: serverToolBlocks,
				}),
				...(thinkingDetails.length > 0 && {
					reasoning_details: thinkingDetails,
				}),
			});
			continue;
		}

		// Handle user messages with tool_result blocks (native Anthropic format)
		if (
			message.role === "user" &&
			Array.isArray(message.content) &&
			message.content.some((block) => block.type === "tool_result")
		) {
			// Group tool_result blocks by tool_use_id to avoid duplicates
			const toolResults = new Map<string, any[]>();
			for (const block of message.content) {
				if (block.type === "tool_result") {
					const toolUseId = block.tool_use_id;
					if (!toolResults.has(toolUseId)) {
						toolResults.set(toolUseId, []);
					}
					toolResults.get(toolUseId)!.push(block);
				}
			}

			// Convert each unique tool_use_id to a single tool message
			for (const [toolUseId, blocks] of toolResults) {
				// A breakpoint on the tool_result block or one of its content parts
				// has no home in the OpenAI message shape, so carry it alongside.
				// Left in the stringified text, a marker that moves to a later
				// result would change that text and break the cached prefix. Blocks
				// sharing a tool_use_id collapse into one message, so the last
				// marker wins: it is the one that ends the prefix.
				let toolResultCacheControl: CacheControl | undefined;
				// An image in a tool result (a screenshot tool, say) only survives
				// as an image part. The array form is kept for results that carry
				// one; text-only results keep the stringified form the cached
				// prefix of existing conversations was built on.
				const hasImageResult = blocks.some(
					(block) =>
						Array.isArray(block.content) &&
						block.content.some(isAnthropicImageBlock),
				);
				const combinedContent = blocks
					.map((block) => {
						if (typeof block.content === "string") {
							toolResultCacheControl =
								block.cache_control ?? toolResultCacheControl;
							return block.content;
						}
						const parts = (block.content ?? []).map((part: unknown) => {
							if (
								!part ||
								typeof part !== "object" ||
								!("cache_control" in part)
							) {
								return part;
							}
							const { cache_control: marker, ...rest } = part as {
								cache_control?: CacheControl;
							};
							toolResultCacheControl = marker ?? toolResultCacheControl;
							return rest;
						});
						toolResultCacheControl =
							block.cache_control ?? toolResultCacheControl;
						return JSON.stringify(parts);
					})
					.join("\n");

				// A client-side tool search answers with `tool_reference` blocks in
				// the tool_result content array. Stringifying them would leave
				// Anthropic nothing to expand, so keep the originals alongside the
				// lowered string and replay them on Anthropic upstreams.
				const referenceBlocks = blocks.flatMap((block) =>
					Array.isArray(block.content)
						? block.content.filter(
								(entry: unknown): entry is AnthropicNativeBlock =>
									!!entry &&
									typeof entry === "object" &&
									(entry as { type?: unknown }).type === "tool_reference",
							)
						: [],
				);

				openaiMessages.push({
					role: "tool",
					content: hasImageResult
						? blocks.flatMap((block) => toolResultToOpenAIParts(block.content))
						: combinedContent,
					tool_call_id: toolUseId,
					...(referenceBlocks.length > 0 && {
						anthropic_native_blocks: referenceBlocks,
					}),
					...(toolResultCacheControl && {
						tool_result_cache_control: toolResultCacheControl,
					}),
				});
			}

			// Handle any remaining text and documents as a user message, preserving
			// cache_control markers the same way the generic text path below does.
			const textBlocks = message.content.filter(
				(block) => block.type === "text",
			);
			const hasAnyCacheControl = textBlocks.some(
				(block) => block.cache_control,
			);
			const textContent = textBlocks.map((block) => block.text).join("");

			const hasDocument = message.content.some(
				(block) => block.type === "document",
			);
			const hasImage = message.content.some((block) => block.type === "image");

			if (hasAnyCacheControl || hasDocument || hasImage) {
				openaiMessages.push({
					role: "user",
					content: message.content.flatMap((block): unknown[] => {
						if (block.type === "document") {
							return [documentBlockToFilePart(block)];
						}
						if (block.type === "image") {
							return [anthropicImageSourceToOpenAIPart(block.source)];
						}
						if (block.type !== "text" || (hasDocument && !block.text)) {
							return [];
						}
						return [
							{
								type: "text",
								text: block.text,
								...(block.cache_control && {
									cache_control: block.cache_control,
								}),
							},
						];
					}),
				});
			} else if (textContent) {
				openaiMessages.push({
					role: "user",
					content: textContent,
				});
			}
			continue;
		}

		// Handle regular messages and multi-modal content
		if (Array.isArray(message.content)) {
			// Blocks that exist only in the Anthropic response format (extended
			// thinking, server-side web search) are dropped: the internal
			// OpenAI-format request has no equivalent, and forwarding them verbatim
			// would reach the provider as an unknown content type.
			const forwardableBlocks = message.content.filter(
				(block) => !NON_FORWARDABLE_CONTENT_BLOCK_TYPES.has(block.type),
			);
			const serverToolBlocks =
				message.role === "assistant"
					? collectServerToolBlocks(message.content)
					: [];
			const thinkingDetails =
				message.role === "assistant"
					? collectThinkingDetails(message.content)
					: [];

			// A turn made up entirely of dropped blocks (e.g. a `pause_turn` reply
			// carrying only server_tool_use) would otherwise become an empty
			// message, which providers reject. A search-only turn is the exception:
			// its blocks still have to reach Anthropic, so it is forwarded with
			// empty content and dropped again for providers that can't take them.
			if (forwardableBlocks.length === 0) {
				if (serverToolBlocks.length > 0) {
					openaiMessages.push({
						role: message.role,
						content: "",
						anthropic_native_blocks: serverToolBlocks,
					});
				}
				continue;
			}

			// Check if this is complex multi-modal content that should be flattened
			const hasOnlyText = forwardableBlocks.every(
				(block) => block.type === "text",
			);
			const hasAnyCacheControl = forwardableBlocks.some(
				(block) => block.type === "text" && block.cache_control,
			);

			if (hasOnlyText && !hasAnyCacheControl) {
				// For text-only content with no cache markers, flatten to a simple
				// string to avoid content type issues.
				const textContent = forwardableBlocks
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("");

				openaiMessages.push({
					role: message.role,
					content: textContent,
					...(serverToolBlocks.length > 0 && {
						anthropic_native_blocks: serverToolBlocks,
					}),
					...(thinkingDetails.length > 0 && {
						reasoning_details: thinkingDetails,
					}),
				});
			} else {
				// For multi-modal content, or text content with cache_control markers,
				// transform blocks while preserving cache_control so the inner
				// completions path can forward it to Anthropic.
				const content = forwardableBlocks.map((block) => {
					if (block.type === "text" && block.text) {
						return {
							type: "text",
							text: block.text,
							...(block.cache_control && {
								cache_control: block.cache_control,
							}),
						};
					}
					if (block.type === "image" && block.source) {
						return anthropicImageSourceToOpenAIPart(block.source);
					}
					if (block.type === "document") {
						return documentBlockToFilePart(block);
					}
					return block;
				});

				openaiMessages.push({
					role: message.role,
					content,
					...(serverToolBlocks.length > 0 && {
						anthropic_native_blocks: serverToolBlocks,
					}),
					...(thinkingDetails.length > 0 && {
						reasoning_details: thinkingDetails,
					}),
				});
			}
		} else {
			// Simple string content
			openaiMessages.push({
				role: message.role,
				content: message.content,
			});
		}
	}

	// Transform tools if provided. Custom tools map to OpenAI function tools;
	// Anthropic server-side tools (e.g. web_search_20250305) carry a versioned
	// `type` and no `input_schema`, so they're translated to the internal
	// `web_search` tool the chat completions endpoint understands. Server tools
	// we can't represent are dropped (with a warning) rather than rejected.
	// Tools a mid-conversation tool change defined inline are not in `tools`.
	const declaredToolNames = new Set(
		(anthropicRequest.tools ?? []).map((tool) => tool.name),
	);
	const requestTools = [
		...(anthropicRequest.tools ?? []),
		...[...inlineToolDefinitions.values()].filter(
			(tool) => !declaredToolNames.has(tool.name),
		),
	];

	let openaiTools;
	if (requestTools.length > 0) {
		openaiTools = requestTools
			.map((tool) => {
				if ("input_schema" in tool) {
					return {
						type: "function",
						function: {
							name: tool.name,
							description: tool.description,
							parameters: tool.input_schema,
							...(tool.strict !== undefined && { strict: tool.strict }),
						},
						// Carried through to Anthropic upstreams and stripped
						// elsewhere, where the tool is simply loaded eagerly.
						// A tool the client surfaced mid-conversation is loaded.
						...(tool.defer_loading === true &&
							!surfacedToolNames.has(tool.name) && { defer_loading: true }),
						// Same deal for the caller's cache breakpoint: tools are the
						// base of Anthropic's cache hierarchy, so dropping it here cost
						// the caller the largest cacheable prefix they have.
						...(tool.cache_control && { cache_control: tool.cache_control }),
						...(tool.allowed_callers && {
							allowed_callers: tool.allowed_callers,
						}),
						...(tool.eager_input_streaming !== undefined && {
							eager_input_streaming: tool.eager_input_streaming,
						}),
					};
				}

				if (tool.type.startsWith(TOOL_SEARCH_TOOL_TYPE_PREFIX)) {
					return {
						type: "tool_search",
						tool_search_type: tool.type,
						...(tool.name ? { name: tool.name } : {}),
					};
				}

				if (tool.type.startsWith("web_search")) {
					// The tool-search variant shares this branch's union but carries
					// none of the web-search options, so narrow before reading them.
					const searchTool = tool as z.infer<typeof anthropicServerToolSchema>;
					return {
						type: "web_search",
						...(searchTool.max_uses !== undefined
							? { max_uses: searchTool.max_uses }
							: {}),
						...(searchTool.user_location
							? { user_location: searchTool.user_location }
							: {}),
						...(searchTool.allowed_domains
							? { allowed_domains: searchTool.allowed_domains }
							: {}),
						...(searchTool.blocked_domains
							? { blocked_domains: searchTool.blocked_domains }
							: {}),
					};
				}

				if (tool.type.startsWith("web_fetch_")) {
					const fetchTool = tool as z.infer<typeof anthropicServerToolSchema>;
					return {
						type: "web_fetch",
						web_fetch_type: fetchTool.type,
						name: fetchTool.name,
						...(fetchTool.max_uses !== undefined && {
							max_uses: fetchTool.max_uses,
						}),
						...(fetchTool.allowed_domains && {
							allowed_domains: fetchTool.allowed_domains,
						}),
						...(fetchTool.blocked_domains && {
							blocked_domains: fetchTool.blocked_domains,
						}),
						...(fetchTool.citations && { citations: fetchTool.citations }),
						...(fetchTool.max_content_tokens !== undefined && {
							max_content_tokens: fetchTool.max_content_tokens,
						}),
					};
				}

				logger.warn("Dropping unsupported Anthropic server tool", {
					type: tool.type,
					name: tool.name,
				});
				return null;
			})
			.filter((tool): tool is NonNullable<typeof tool> => tool !== null);
	}

	// Build OpenAI request
	const openaiRequest: Record<string, unknown> = {
		model: anthropicRequest.model,
		...getClientSafetyIdentifierParams({
			user: anthropicRequest.metadata?.user_id,
		}),
		messages: openaiMessages,
		max_tokens: anthropicRequest.max_tokens,
		temperature: anthropicRequest.temperature,
		top_p: anthropicRequest.top_p,
		stream: anthropicRequest.stream,
	};

	if (openaiTools && openaiTools.length > 0) {
		openaiRequest.tools = openaiTools;
		const toolChoice = mapAnthropicToolChoice(anthropicRequest.tool_choice);
		if (toolChoice) {
			openaiRequest.tool_choice = toolChoice;
		}
		if (anthropicToolChoiceDisablesParallelUse(anthropicRequest.tool_choice)) {
			openaiRequest.parallel_tool_calls = false;
		}
	}

	// The inner chat completions schema caps `stop` at 4 entries (OpenAI
	// semantics). Forward the first 4 rather than rejecting: before stop
	// sequences were threaded through at all, extra entries were silently
	// dropped, so a 400 here would break previously-working requests.
	if (anthropicRequest.stop_sequences?.length) {
		openaiRequest.stop = anthropicRequest.stop_sequences.slice(0, 4);
	}

	// Anthropic structured outputs map onto chat completions `response_format`.
	// `strict` stays unset: OpenAI strict mode rejects schemas with optional
	// properties, which Anthropic accepts.
	const outputFormat = anthropicRequest.output_config?.format;
	if (outputFormat?.type === "json_schema" && outputFormat.schema) {
		openaiRequest.response_format = {
			type: "json_schema",
			json_schema: { name: "response", schema: outputFormat.schema },
		};
	}

	// Translate Anthropic reasoning controls (extended `thinking` and adaptive
	// `output_config.effort`) onto the unified reasoning fields the inner
	// /v1/chat/completions endpoint understands. Without this, native-Anthropic
	// clients like Claude Code lose reasoning entirely — the field is otherwise
	// dropped here and never reaches the provider.
	Object.assign(
		openaiRequest,
		mapAnthropicThinkingToReasoning(
			anthropicRequest.thinking,
			anthropicRequest.output_config?.effort,
		),
	);

	// Claude Code auto mode: the `safeguards` field and its paired beta ask
	// Anthropic to review risky tool calls server-side, at no charge. Neither
	// fits the chat completions shape, so carry them alongside.
	const anthropicSafeguards = extractAnthropicSafeguards(
		anthropicRequest.safeguards,
		c.req.header("anthropic-beta"),
	);
	if (anthropicSafeguards) {
		openaiRequest.anthropic_safeguards = anthropicSafeguards;
	}

	// Get user-agent for forwarding
	const userAgent = c.req.header("User-Agent") ?? "";

	// Sticky-routing session id: prefer an explicit header (x-session-id, or the
	// session-affinity/session-id headers coding agents such as pi attach),
	// otherwise derive it from Anthropic's metadata.user_id (Claude Code embeds
	// the session id here) and forward it to the chat completions endpoint, which
	// routes on it.
	const sessionId =
		c.req.header("x-session-id")?.trim() ||
		c.req.header("x-session-affinity")?.trim() ||
		c.req.header("session_id")?.trim() ||
		c.req.header("session-id")?.trim() ||
		extractAnthropicSessionId(anthropicRequest.metadata?.user_id);

	// Make internal request to the existing chat completions endpoint using app.request()
	const response = await app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: c.req.header("Authorization") ?? "",
			"x-api-key": c.req.header("x-api-key") ?? "",
			"User-Agent": userAgent,
			"x-request-id": resolveRequestId(c),
			"x-source": c.req.header("x-source") ?? "",
			"x-debug": c.req.header("x-debug") ?? "",
			"HTTP-Referer": c.req.header("HTTP-Referer") ?? "",
			...internalApiOriginHeaders("messages", { hasClientCacheMarkers }),
			...internalPrincipalHeaders(c.req.raw.headers),
			...forwardedCustomHeaders(c.req.raw.headers),
			...(sessionId ? { "x-session-id": sessionId } : {}),
			// Forward the fallback opt-out (presence-sensitive: the inner handler
			// checks headers.has()) so a hard provider pin (provider/model prefix
			// + x-no-fallback) works on the native Anthropic lane the same way it
			// does on /v1/chat/completions.
			...(c.req.header("x-no-fallback") !== undefined
				? { "x-no-fallback": c.req.header("x-no-fallback")! }
				: {}),
			// Forward the gateway response-cache opt-out so a native Anthropic
			// caller can request a fresh sample for a byte-identical body.
			...(c.req.header("x-no-cache") !== undefined
				? { "x-no-cache": c.req.header("x-no-cache")! }
				: {}),
			...(c.req.header("x-google-interactions") !== undefined
				? { "x-google-interactions": c.req.header("x-google-interactions")! }
				: {}),
			// Signal to the inner /v1/chat/completions handler that the caller used
			// Anthropic's explicit-budget thinking API (`thinking.type: "enabled"`).
			// On adaptive-only models the budget maps to an unsupported
			// reasoning.max_tokens; the inner handler uses this to mirror Anthropic's
			// own "use adaptive thinking" 400 (and log it as a client_error) instead
			// of surfacing the confusing OpenAI-flavored capability error.
			...(anthropicRequest.thinking?.type === "enabled"
				? { "x-llmgateway-thinking-type": "enabled" }
				: {}),
		},
		body: JSON.stringify(openaiRequest),
		// The client's disconnect cancels the upstream call in the chat handler.
		signal: c.req.raw.signal,
	});
	forwardRateLimitHeaders(c, response);

	if (!response.ok) {
		logger.warn("Anthropic -> OpenAI request failed", {
			status: response.status,
			statusText: response.statusText,
		});
		const errorData = await response.text();

		// The upstream here is our own /v1/chat/completions, which returns an
		// OpenAI envelope `{ error: { message, type, ... } }`. Surface that inner
		// message directly (both streaming and non-streaming) instead of dumping
		// the raw JSON, so native Anthropic clients get a clean error string.
		let parsedError: unknown = null;
		try {
			parsedError = JSON.parse(errorData);
		} catch {
			parsedError = null;
		}
		const innerMessage =
			parsedError &&
			typeof parsedError === "object" &&
			"error" in parsedError &&
			parsedError.error &&
			typeof parsedError.error === "object" &&
			"message" in parsedError.error &&
			typeof parsedError.error.message === "string"
				? parsedError.error.message
				: errorData || response.statusText;
		// Anthropic's machine-readable error detail, kept as-is. Claude Code reads
		// `error.details.error_code` (e.g. `auto_mode_gateway_check_retired` once
		// the API stops accepting its fallback auto mode classifier requests).
		const innerDetails = extractAnthropicErrorDetails(parsedError);

		// A 4xx (including safeguard preflight rejections) stays a plain HTTP
		// error for streaming clients too, as on Anthropic: nothing has been
		// streamed yet. Only server-side failures become an `error` event.
		if (anthropicRequest.stream && response.status >= 500) {
			// Derive the Anthropic error type from the HTTP status so streamed
			// errors match the non-streaming path.
			const errorEvent = buildAnthropicErrorEvent({
				type: "error",
				error: {
					type: getAnthropicErrorType(response.status),
					message: innerMessage,
					...(innerDetails && { details: innerDetails }),
				},
			});
			return streamSSE(c, async (stream) => {
				await stream.writeSSE({
					data: JSON.stringify(errorEvent),
					event: "error",
				});
				await stream.writeSSE({
					data: JSON.stringify({ type: "message_stop" }),
					event: "message_stop",
				});
			});
		}

		return c.json(
			buildAnthropicErrorBody({
				message: innerMessage,
				status: response.status,
				details: innerDetails,
			}),
			response.status as 400 | 401 | 402 | 403 | 404 | 429 | 500,
		);
	}

	// Surface gateway response-cache replays to native Anthropic clients, who
	// usually ignore the non-Anthropic `metadata` field carrying `cached`.
	const innerCacheStatus = response.headers.get("x-llmgateway-cache");
	if (innerCacheStatus) {
		c.header("x-llmgateway-cache", innerCacheStatus);
	}
	const sharedSessions = response.headers.get(SHARED_SESSIONS_RESPONSE_HEADER);
	if (sharedSessions) {
		c.header(SHARED_SESSIONS_RESPONSE_HEADER, sharedSessions);
	}

	// Handle streaming response
	if (anthropicRequest.stream) {
		// An upstream 4xx shows up as the inner stream's first event; answer it
		// with that status instead of opening a stream, as Anthropic does.
		const leading = response.body
			? await readLeadingStreamError(response.body)
			: undefined;
		if (leading?.kind === "error") {
			const errorEvent = buildAnthropicErrorEvent(leading.event);
			return c.json(
				buildAnthropicErrorBody({
					message: errorEvent.error.message,
					status: leading.status,
					details: errorEvent.error.details,
				}),
				leading.status as 400 | 401 | 402 | 403 | 404 | 413 | 429,
			);
		}
		const streamBody = leading?.body;

		return streamSSE(
			c,
			async (stream) => {
				if (!streamBody) {
					throw new HTTPException(500, { message: "No response body" });
				}

				const reader = streamBody.getReader();
				const decoder = new TextDecoder();

				// SSE keepalive to prevent proxy/load balancer and client idle
				// timeouts from closing the connection during quiet gaps (slow
				// time-to-first-token, long reasoning before output, slow tool-arg
				// generation). Without this, coding clients see "The socket
				// connection was closed unexpectedly". The inner
				// /v1/chat/completions keepalive is consumed by this translator and
				// never reaches the client, so we emit our own here. A `: ping`
				// comment is part of the SSE spec and ignored by the Anthropic SDK.
				const KEEPALIVE_INTERVAL_MS = 15000;
				const keepaliveInterval = setInterval(() => {
					stream.write(": ping\n").catch(() => {
						// Stream likely closed; cleanup happens in finally.
					});
				}, KEEPALIVE_INTERVAL_MS);

				let buffer = "";
				let messageId = "";
				let model = "";
				const contentBlocks: Array<{
					type: string;
					text?: string;
					id?: string;
					name?: string;
					input?: string;
					// Server tool results, for usage.server_tool_use.
					content?: unknown;
					// Web-search blocks are emitted complete (start + stop in one
					// go), so the end-of-stream stop flush must skip them.
					stopped?: boolean;
					// Rebuilt from citations rather than returned by the provider;
					// not a search to count (serverToolUsage).
					synthesized?: boolean;
				}> = [];
				// Dedupe web-search citations across annotation chunks.
				const seenCitationKeys = new Set<string>();
				// Server tool blocks the upstream returned verbatim. Once one
				// arrives, the annotation-based web search rebuild is redundant.
				let sawNativeServerToolBlocks = false;
				let usage: {
					input_tokens: number;
					output_tokens: number;
					cache_creation_input_tokens: number;
					cache_read_input_tokens: number;
					cache_creation?: {
						ephemeral_5m_input_tokens: number;
						ephemeral_1h_input_tokens: number;
					};
					cost?: number;
					cost_details?: Record<string, unknown>;
				} = {
					input_tokens: 0,
					output_tokens: 0,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 0,
				};
				let currentTextBlockIndex: number | null = null;
				let currentThinkingBlockIndex: number | null = null;
				const toolCallBlockIndex = new Map<number, number>();
				const toolCallUpstreamId = new Map<number, string>();
				// Tool calls seen before their name arrived; a tool_use block
				// cannot start with an empty name.
				const pendingToolCalls = new Map<
					number,
					{ id: string; name: string; input: string }
				>();
				let currentEventType: string | null = null;
				let stopReason: string | null = null;
				let sawRefusal = false;
				// Routing metadata from the inner final usage chunk.
				let responseMetadata: Record<string, unknown> | undefined;
				// Anthropic's server-side safeguard verdicts, re-emitted on the
				// final message_delta where Claude Code reads them.
				let safeguardResults: unknown;
				let messageDeltaSent = false;

				const extractUsage = (chunk: any) => {
					if (!chunk?.usage) {
						return;
					}
					const promptDetails = chunk.usage.prompt_tokens_details ?? {};
					const cacheRead: number = promptDetails.cached_tokens ?? 0;
					const cacheCreation: number =
						promptDetails.cache_write_tokens ??
						promptDetails.cache_creation_tokens ??
						0;
					const totalPrompt: number = chunk.usage.prompt_tokens ?? 0;
					const nonCachedInput = Math.max(
						0,
						totalPrompt - cacheRead - cacheCreation,
					);
					const breakdown = promptDetails.cache_creation as
						| {
								ephemeral_5m_input_tokens?: number;
								ephemeral_1h_input_tokens?: number;
						  }
						| undefined;
					usage = {
						input_tokens: nonCachedInput,
						output_tokens: chunk.usage.completion_tokens ?? 0,
						// Match Anthropic's API and always emit both fields
						// (set to 0 when inapplicable).
						cache_creation_input_tokens: cacheCreation,
						cache_read_input_tokens: cacheRead,
						...(breakdown &&
							cacheCreation > 0 && {
								cache_creation: {
									ephemeral_5m_input_tokens:
										breakdown.ephemeral_5m_input_tokens ?? 0,
									ephemeral_1h_input_tokens:
										breakdown.ephemeral_1h_input_tokens ?? 0,
								},
							}),
						...(typeof chunk.usage.cost === "number" && {
							cost: chunk.usage.cost,
						}),
						...(chunk.usage.cost_details && {
							cost_details: chunk.usage.cost_details,
						}),
					};
				};

				// The text block new text lands in. Blocks already closed (e.g. a
				// preamble text block stopped when web-search blocks were
				// emitted) are skipped — text after the search results must open
				// a new block.
				const findOpenTextBlock = (): number | null => {
					if (currentTextBlockIndex !== null) {
						return currentTextBlockIndex;
					}
					for (let i = contentBlocks.length - 1; i >= 0; i--) {
						if (contentBlocks[i].type === "text" && !contentBlocks[i].stopped) {
							return i;
						}
					}
					return null;
				};

				const ensureTextBlock = async (): Promise<number> => {
					const openIndex = findOpenTextBlock();
					if (openIndex !== null) {
						currentTextBlockIndex = openIndex;
						return openIndex;
					}
					const index = contentBlocks.length;
					currentTextBlockIndex = index;
					contentBlocks.push({ type: "text", text: "" });
					await stream.writeSSE({
						data: JSON.stringify({
							type: "content_block_start",
							index,
							content_block: { type: "text", text: "" },
						}),
						event: "content_block_start",
					});
					return index;
				};

				// Stops every open block. Runs again at stream end, so a block
				// started after an earlier flush still gets its stop, once.
				const sendContentBlockStops = async () => {
					for (let i = 0; i < contentBlocks.length; i++) {
						if (contentBlocks[i].stopped) {
							continue;
						}
						contentBlocks[i].stopped = true;
						await stream.writeSSE({
							data: JSON.stringify({
								type: "content_block_stop",
								index: i,
							}),
							event: "content_block_stop",
						});
					}
				};

				const sendMessageDelta = async () => {
					if (messageDeltaSent || stopReason === null) {
						return;
					}
					messageDeltaSent = true;
					const serverToolUseUsage = serverToolUsage(contentBlocks);
					await stream.writeSSE({
						data: JSON.stringify({
							type: "message_delta",
							delta: {
								stop_reason: stopReason,
								stop_sequence: null,
								...(safeguardResults !== undefined && {
									safeguard_results: safeguardResults,
								}),
							},
							usage: {
								...usage,
								...(serverToolUseUsage && {
									server_tool_use: serverToolUseUsage,
								}),
							},
							...(responseMetadata && { metadata: responseMetadata }),
						}),
						event: "message_delta",
					});
				};

				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) {
							break;
						}

						buffer += decoder.decode(value, { stream: true });
						const lines = buffer.split("\n");
						buffer = lines.pop() ?? "";

						for (const rawLine of lines) {
							const line = rawLine.endsWith("\r")
								? rawLine.slice(0, -1)
								: rawLine;

							if (line === "") {
								currentEventType = null;
								continue;
							}

							if (line.startsWith("event: ")) {
								currentEventType = line.slice(7).trim();
								continue;
							}

							if (line.startsWith("data: ")) {
								const data = line.slice(6).trim();
								if (data === "[DONE]") {
									await sendContentBlockStops();
									await sendMessageDelta();
									// Send final Anthropic streaming event
									await stream.writeSSE({
										data: JSON.stringify({
											type: "message_stop",
										}),
										event: "message_stop",
									});
									return;
								}

								// Skip empty data lines
								if (!data) {
									continue;
								}

								let chunk: any;
								try {
									chunk = JSON.parse(data);
								} catch {
									// Ignore parsing errors for individual chunks
									continue;
								}

								const looksLikeError =
									currentEventType === "error" ||
									(chunk &&
										typeof chunk === "object" &&
										(chunk.type === "error" ||
											(chunk.error &&
												typeof chunk.error === "object" &&
												!chunk.choices &&
												!chunk.id)));

								if (looksLikeError) {
									await stream.writeSSE({
										data: JSON.stringify(buildAnthropicErrorEvent(chunk)),
										event: "error",
									});
									await stream.writeSSE({
										data: JSON.stringify({ type: "message_stop" }),
										event: "message_stop",
									});
									return;
								}

								if (chunk.metadata && typeof chunk.metadata === "object") {
									responseMetadata = chunk.metadata;
								}

								if (!messageId && chunk.id) {
									messageId = toAnthropicMessageId(chunk.id);
									model = chunk.model ?? anthropicRequest.model;

									// Send message_start event
									await stream.writeSSE({
										data: JSON.stringify({
											type: "message_start",
											message: {
												id: messageId,
												type: "message",
												role: "assistant",
												model: model,
												content: [],
												stop_reason: null,
												stop_sequence: null,
												usage: {
													input_tokens: 0,
													output_tokens: 0,
													cache_creation_input_tokens: 0,
													cache_read_input_tokens: 0,
												},
											},
										}),
										event: "message_start",
									});
								}

								// Extract usage from any chunk that carries it. The
								// upstream chat completions endpoint emits usage in a
								// separate final chunk (no finish_reason), so we must not
								// gate this on choices/delta/finish_reason.
								extractUsage(chunk);

								const choice = chunk.choices?.[0];
								if (!choice) {
									continue;
								}

								const delta = choice.delta;
								if (!delta) {
									continue;
								}

								if (
									delta.anthropic_safeguard_results !== undefined &&
									delta.anthropic_safeguard_results !== null
								) {
									safeguardResults = delta.anthropic_safeguard_results;
								}

								// Handle reasoning delta. The upstream chat completions
								// stream normalizes provider reasoning fields to
								// `delta.reasoning`; surface it as an Anthropic
								// `thinking` block (which precedes text/tool output).
								const reasoningDelta =
									delta.reasoning ?? delta.reasoning_content;
								if (
									typeof reasoningDelta === "string" &&
									reasoningDelta.length > 0
								) {
									if (currentThinkingBlockIndex === null) {
										currentThinkingBlockIndex = contentBlocks.length;
										contentBlocks.push({ type: "thinking", text: "" });
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_start",
												index: currentThinkingBlockIndex,
												content_block: { type: "thinking", thinking: "" },
											}),
											event: "content_block_start",
										});
									}

									const thinkingBlock =
										contentBlocks[currentThinkingBlockIndex];
									if (thinkingBlock && thinkingBlock.text !== undefined) {
										thinkingBlock.text += reasoningDelta;
									}

									await stream.writeSSE({
										data: JSON.stringify({
											type: "content_block_delta",
											index: currentThinkingBlockIndex,
											delta: {
												type: "thinking_delta",
												thinking: reasoningDelta,
											},
										}),
										event: "content_block_delta",
									});
								}

								// The upstream signs a thinking block once it is complete and
								// sends redacted thinking whole. Clients must replay both
								// verbatim for the provider to keep the tool loop's cached
								// prefix.
								const thinkingBlocks = (
									(delta.reasoning_details ?? []) as ReasoningDetail[]
								).flatMap((detail) => {
									const block = fromAnthropicReasoningDetail(detail);
									return block ? [exposeAnthropicThinkingBlock(block)] : [];
								});
								for (const block of thinkingBlocks) {
									if (block.type === "redacted_thinking") {
										const index = contentBlocks.length;
										contentBlocks.push({ type: block.type, stopped: true });
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_start",
												index,
												content_block: block,
											}),
											event: "content_block_start",
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_stop",
												index,
											}),
											event: "content_block_stop",
										});
										continue;
									}

									// A signed block with no streamed text (omitted thinking
									// display) still has to reach the client.
									if (currentThinkingBlockIndex === null) {
										currentThinkingBlockIndex = contentBlocks.length;
										contentBlocks.push({
											type: "thinking",
											text: block.thinking,
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_start",
												index: currentThinkingBlockIndex,
												content_block: { type: "thinking", thinking: "" },
											}),
											event: "content_block_start",
										});
										if (block.thinking) {
											await stream.writeSSE({
												data: JSON.stringify({
													type: "content_block_delta",
													index: currentThinkingBlockIndex,
													delta: {
														type: "thinking_delta",
														thinking: block.thinking,
													},
												}),
												event: "content_block_delta",
											});
										}
									}

									await stream.writeSSE({
										data: JSON.stringify({
											type: "content_block_delta",
											index: currentThinkingBlockIndex,
											delta: {
												type: "signature_delta",
												signature: block.signature,
											},
										}),
										event: "content_block_delta",
									});
									contentBlocks[currentThinkingBlockIndex].stopped = true;
									await stream.writeSSE({
										data: JSON.stringify({
											type: "content_block_stop",
											index: currentThinkingBlockIndex,
										}),
										event: "content_block_stop",
									});
									currentThinkingBlockIndex = null;
								}

								// Handle web-search citation annotations. The upstream chat
								// completions stream surfaces provider web search results as
								// `delta.annotations` (url_citation entries); reconstruct the
								// Anthropic server_tool_use + web_search_tool_result block
								// pair so native SDK clients receive sources. Both blocks are
								// emitted complete, mirroring how Anthropic streams
								// web_search_tool_result content in the start event.
								if (
									Array.isArray(delta.annotations) &&
									delta.annotations.length > 0 &&
									!sawNativeServerToolBlocks &&
									!(
										Array.isArray(delta.anthropic_native_blocks) &&
										delta.anthropic_native_blocks.length > 0
									)
								) {
									const webSearchResults = mapAnnotationsToWebSearchResults(
										delta.annotations,
										seenCitationKeys,
									);
									if (webSearchResults.length > 0) {
										// Anthropic streams blocks strictly sequentially: a text
										// block open before the search (preamble) is closed first,
										// and the text citing the results opens as a NEW block
										// after them. Close any open text block so later text
										// deltas don't interleave with an index that precedes the
										// search blocks.
										if (currentTextBlockIndex !== null) {
											contentBlocks[currentTextBlockIndex].stopped = true;
											await stream.writeSSE({
												data: JSON.stringify({
													type: "content_block_stop",
													index: currentTextBlockIndex,
												}),
												event: "content_block_stop",
											});
											currentTextBlockIndex = null;
										}

										const serverToolUseId = generateServerToolUseId();
										const serverToolUseIndex = contentBlocks.length;
										contentBlocks.push({
											type: "server_tool_use",
											id: serverToolUseId,
											name: "web_search",
											stopped: true,
											synthesized: true,
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_start",
												index: serverToolUseIndex,
												content_block: {
													type: "server_tool_use",
													id: serverToolUseId,
													name: "web_search",
													input: {},
												},
											}),
											event: "content_block_start",
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_stop",
												index: serverToolUseIndex,
											}),
											event: "content_block_stop",
										});

										const toolResultIndex = contentBlocks.length;
										contentBlocks.push({
											type: "web_search_tool_result",
											content: webSearchResults,
											stopped: true,
											synthesized: true,
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_start",
												index: toolResultIndex,
												content_block: {
													type: "web_search_tool_result",
													tool_use_id: serverToolUseId,
													content: webSearchResults,
												},
											}),
											event: "content_block_start",
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_stop",
												index: toolResultIndex,
											}),
											event: "content_block_stop",
										});
									}
								}

								// Handle Anthropic's server tool blocks (tool search, web
								// search, web fetch), which the inner stream forwards
								// verbatim. Emitted complete (start + stop) like the
								// rebuilt web-search pair above, and for the same reason:
								// they carry no incremental deltas by the time they reach
								// here.
								if (
									Array.isArray(delta.anthropic_native_blocks) &&
									delta.anthropic_native_blocks.length > 0
								) {
									// Anthropic streams blocks strictly sequentially, so close
									// any open text block first — text that follows the search
									// opens a new block after it.
									if (currentTextBlockIndex !== null) {
										contentBlocks[currentTextBlockIndex].stopped = true;
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_stop",
												index: currentTextBlockIndex,
											}),
											event: "content_block_stop",
										});
										currentTextBlockIndex = null;
									}

									for (const block of delta.anthropic_native_blocks) {
										sawNativeServerToolBlocks = true;
										const blockIndex = contentBlocks.length;
										contentBlocks.push({
											type: block.type,
											content: block.content,
											stopped: true,
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_start",
												index: blockIndex,
												content_block: block,
											}),
											event: "content_block_start",
										});
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_stop",
												index: blockIndex,
											}),
											event: "content_block_stop",
										});
									}
								}

								// Upstream text block boundary after a server tool call:
								// each block carries its own citations, so close the open
								// one unless nothing was written to it yet.
								if (delta.anthropic_text_block_start === true) {
									const openIndex = findOpenTextBlock();
									if (
										openIndex !== null &&
										(contentBlocks[openIndex].text ?? "").length > 0
									) {
										contentBlocks[openIndex].stopped = true;
										await stream.writeSSE({
											data: JSON.stringify({
												type: "content_block_stop",
												index: openIndex,
											}),
											event: "content_block_stop",
										});
										currentTextBlockIndex = null;
									}
								}

								// Anthropic sends a cited text block's citations ahead of
								// its text.
								if (
									delta.anthropic_citation &&
									typeof delta.anthropic_citation === "object"
								) {
									const textIndex = await ensureTextBlock();
									await stream.writeSSE({
										data: JSON.stringify({
											type: "content_block_delta",
											index: textIndex,
											delta: {
												type: "citations_delta",
												citation: delta.anthropic_citation,
											},
										}),
										event: "content_block_delta",
									});
								}

								// Handle content delta; a refusal streams as text and ends
								// the turn with stop_reason "refusal".
								if (typeof delta.refusal === "string" && delta.refusal) {
									sawRefusal = true;
								}
								for (const text of [delta.content, delta.refusal]) {
									if (typeof text !== "string" || !text) {
										continue;
									}
									const textIndex = await ensureTextBlock();
									const textBlock = contentBlocks[textIndex];
									if (textBlock && textBlock.text !== undefined) {
										textBlock.text += text;
									}

									// Send content_block_delta event
									await stream.writeSSE({
										data: JSON.stringify({
											type: "content_block_delta",
											index: textIndex,
											delta: { type: "text_delta", text },
										}),
										event: "content_block_delta",
									});
								}

								// Handle tool calls
								if (delta.tool_calls) {
									for (const toolCall of delta.tool_calls) {
										if (toolCall.index === undefined) {
											continue;
										}

										let blockIndex = toolCallBlockIndex.get(toolCall.index);
										// Some upstreams reuse an index for another call,
										// announced by a new id and its function name. A call still
										// waiting for its name keeps its buffer and takes the new id.
										const upstreamId = toolCallUpstreamId.get(toolCall.index);
										const reusesIndex =
											blockIndex !== undefined &&
											!!toolCall.id &&
											!!toolCall.function?.name &&
											!!upstreamId &&
											toolCall.id !== upstreamId;
										if (
											toolCall.id &&
											(reusesIndex || blockIndex === undefined || !upstreamId)
										) {
											toolCallUpstreamId.set(toolCall.index, toolCall.id);
										}

										let argumentsDelta = toolCall.function?.arguments ?? "";
										if (blockIndex === undefined || reusesIndex) {
											const pending = (reusesIndex
												? undefined
												: pendingToolCalls.get(toolCall.index)) ?? {
												id: `tool_${toolCall.index}`,
												name: "",
												input: "",
											};
											pending.id = toolCall.id ?? pending.id;
											pending.name += toolCall.function?.name ?? "";
											pending.input += argumentsDelta;
											if (!pending.name) {
												pendingToolCalls.set(toolCall.index, pending);
												continue;
											}
											pendingToolCalls.delete(toolCall.index);
											argumentsDelta = pending.input;

											// Close the call this index belonged to, so clients that
											// track the open block see it end before the next starts.
											if (
												blockIndex !== undefined &&
												!contentBlocks[blockIndex].stopped
											) {
												contentBlocks[blockIndex].stopped = true;
												await stream.writeSSE({
													data: JSON.stringify({
														type: "content_block_stop",
														index: blockIndex,
													}),
													event: "content_block_stop",
												});
											}

											blockIndex = contentBlocks.length;
											toolCallBlockIndex.set(toolCall.index, blockIndex);
											contentBlocks.push({
												type: "tool_use",
												id: pending.id,
												name: pending.name,
												input: "",
											});

											await stream.writeSSE({
												data: JSON.stringify({
													type: "content_block_start",
													index: blockIndex,
													content_block: {
														type: "tool_use",
														id: pending.id,
														name: pending.name,
														input: {},
													},
												}),
												event: "content_block_start",
											});
										}

										if (argumentsDelta) {
											const toolBlock = contentBlocks[blockIndex] as {
												type: "tool_use";
												id: string;
												name: string;
												input: string;
											};
											toolBlock.input += argumentsDelta;

											await stream.writeSSE({
												data: JSON.stringify({
													type: "content_block_delta",
													index: blockIndex,
													delta: {
														type: "input_json_delta",
														partial_json: argumentsDelta,
													},
												}),
												event: "content_block_delta",
											});
										}
									}
								}

								// Capture the stop reason and flush content_block_stops,
								// but defer message_delta until the final usage chunk
								// (or stream end) so usage is included.
								if (choice.finish_reason) {
									stopReason = determineStopReason(
										choice.finish_reason,
										sawRefusal,
									);
									await sendContentBlockStops();
								}
							}
						}
					}

					// Stream ended without an explicit [DONE]. Emit any deferred
					// terminator events so downstream clients see a well-formed
					// Anthropic stream.
					await sendContentBlockStops();
					await sendMessageDelta();
					if (stopReason !== null) {
						await stream.writeSSE({
							data: JSON.stringify({ type: "message_stop" }),
							event: "message_stop",
						});
					}
				} catch (error) {
					// The 200 response and SSE headers are already sent, so throwing
					// here cannot produce an HTTP error — it would abruptly tear down
					// the socket and the client would see "The socket connection was
					// closed unexpectedly". Instead, emit a well-formed Anthropic
					// terminal sequence (error event + message_stop) so the client
					// ends the stream cleanly. A client-side abort needs no write.
					if (error instanceof Error && error.name === "AbortError") {
						logger.info("Anthropic streaming request aborted by client", {
							...(retainPayloadLogs && { message: error.message }),
							path: c.req.path,
						});
					} else {
						logger.error(
							"Anthropic streaming error (mid-stream)",
							retainPayloadLogs
								? toError(error)
								: new Error("Anthropic streaming error"),
							{ path: c.req.path },
						);
						try {
							await stream.writeSSE({
								data: JSON.stringify(
									buildAnthropicErrorEvent({
										type: "error",
										error: {
											type: "api_error",
											message: `Streaming error: ${error instanceof Error ? error.message : String(error)}`,
										},
									}),
								),
								event: "error",
							});
							await stream.writeSSE({
								data: JSON.stringify({ type: "message_stop" }),
								event: "message_stop",
							});
						} catch (sseError) {
							logger.error(
								"Failed to send Anthropic streaming error event",
								toError(sseError),
							);
						}
					}
				} finally {
					clearInterval(keepaliveInterval);
					reader.releaseLock();
				}
			},
			async (error) => {
				if (error.name === "AbortError") {
					logger.info("Anthropic streaming request aborted by client", {
						...(retainPayloadLogs && { message: error.message }),
						path: c.req.path,
					});
				} else {
					logger.error(
						"Anthropic streaming error (escaped handler)",
						retainPayloadLogs ? error : new Error("Anthropic streaming error"),
					);
				}
			},
		);
	}

	// Handle non-streaming response
	let openaiText = "";
	let openaiResponse: any;
	try {
		openaiText = await response.text();
		openaiResponse = JSON.parse(openaiText);
	} catch (error) {
		logger.error("Failed to parse OpenAI response", {
			errorName: error instanceof Error ? error.name : "ParseError",
			...(retainPayloadLogs && {
				err: toError(error),
				responseText: openaiText || "(empty)",
			}),
		});
		throw new HTTPException(500, {
			message: `Failed to parse OpenAI response: ${error instanceof Error ? error.message : String(error)}`,
		});
	}

	// Transform OpenAI response to Anthropic format
	const content: any[] = [];

	// Surface reasoning as Anthropic `thinking` blocks ahead of the text/tool
	// output. Signed blocks are returned only when they opened the upstream turn,
	// where this order reproduces it; otherwise the reasoning string becomes one
	// unsigned block that replay drops.
	const responseThinkingBlocks = leadingAnthropicThinking(
		openaiResponse.choices?.[0]?.message?.reasoning_details,
	);
	const responseReasoning =
		openaiResponse.choices?.[0]?.message?.reasoning ??
		openaiResponse.choices?.[0]?.message?.reasoning_content;
	if (responseThinkingBlocks.length > 0) {
		content.push(...responseThinkingBlocks.map(exposeAnthropicThinkingBlock));
	} else if (
		typeof responseReasoning === "string" &&
		responseReasoning.length > 0
	) {
		content.push({
			type: "thinking",
			thinking: responseReasoning,
		});
	}

	// Reconstruct Anthropic server-side web search blocks from the inner
	// response's url_citation annotations. The request direction already maps
	// web_search_20250305 onto the internal web_search tool, but without this
	// the response direction dropped the citations entirely and native
	// Anthropic SDK clients saw no sources. Anthropic places server_tool_use +
	// web_search_tool_result before the text that cites them.
	// Anthropic upstreams return the real blocks on `anthropic_native_blocks`.
	const responseNativeBlocks =
		openaiResponse.choices?.[0]?.message?.anthropic_native_blocks;
	const hasNativeBlocks =
		Array.isArray(responseNativeBlocks) && responseNativeBlocks.length > 0;
	const responseWebSearchResults = hasNativeBlocks
		? []
		: mapAnnotationsToWebSearchResults(
				openaiResponse.choices?.[0]?.message?.annotations,
			);
	// Blocks rebuilt from citations, which serverToolUsage does not count.
	const synthesizedBlocks = new Set<object>();
	if (responseWebSearchResults.length > 0) {
		const serverToolUseId = generateServerToolUseId();
		const toolUse = {
			type: "server_tool_use",
			id: serverToolUseId,
			name: "web_search",
			input: {},
		};
		const toolResult = {
			type: "web_search_tool_result",
			tool_use_id: serverToolUseId,
			content: responseWebSearchResults,
		};
		synthesizedBlocks.add(toolUse).add(toolResult);
		content.push(toolUse, toolResult);
	}

	// Anthropic's server tool blocks come back verbatim from the inner response.
	// They precede the text and tool_use blocks they led to, and the client has
	// to replay them for Anthropic to see the results on a later turn.
	if (hasNativeBlocks) {
		content.push(...responseNativeBlocks);
	}

	const responseRefusal = openaiResponse.choices?.[0]?.message?.refusal;
	const refused =
		typeof responseRefusal === "string" && responseRefusal.trim() !== "";
	// Anthropic has no refusal block; the refusal is the turn's text, in the
	// model's order.
	const refusalFirst =
		openaiResponse.choices?.[0]?.message?.refusal_before_content === true;
	if (refused && refusalFirst) {
		content.push({ type: "text", text: responseRefusal });
	}
	if (openaiResponse.choices?.[0]?.message?.content) {
		content.push({
			type: "text",
			text: openaiResponse.choices[0].message.content,
		});
	}
	if (refused && !refusalFirst) {
		content.push({ type: "text", text: responseRefusal });
	}

	// Handle tool calls
	if (openaiResponse.choices?.[0]?.message?.tool_calls) {
		for (const toolCall of openaiResponse.choices[0].message.tool_calls) {
			let input: any;
			try {
				input = JSON.parse(toolCall.function.arguments ?? "{}");
			} catch (err) {
				logger.error("Failed to parse anthropic tool call arguments", {
					errorName: err instanceof Error ? err.name : "ParseError",
					...(retainPayloadLogs && {
						err: err instanceof Error ? err : new Error(String(err)),
						arguments: toolCall.function.arguments,
					}),
				});
				throw new HTTPException(500, {
					message: "Failed to parse tool call arguments",
				});
			}
			content.push({
				type: "tool_use",
				id: toolCall.id,
				name: toolCall.function.name,
				input,
			});
		}
	}

	const usageDetails = openaiResponse.usage?.prompt_tokens_details ?? {};
	const cachedTokens: number = usageDetails.cached_tokens ?? 0;
	const cacheCreationTokens: number =
		usageDetails.cache_write_tokens ?? usageDetails.cache_creation_tokens ?? 0;
	const totalPromptTokens: number = openaiResponse.usage?.prompt_tokens ?? 0;
	const nonCachedInputTokens = Math.max(
		0,
		totalPromptTokens - cachedTokens - cacheCreationTokens,
	);
	const cacheCreationBreakdown = usageDetails.cache_creation as
		| {
				ephemeral_5m_input_tokens?: number;
				ephemeral_1h_input_tokens?: number;
		  }
		| undefined;

	// A turn with server tool blocks or citations comes back as Anthropic sent
	// it: the rebuild above loses the block order and the citations.
	const nativeContent = openaiResponse.choices?.[0]?.message?.anthropic_content;
	const responseContent: Array<{ type: string; name?: unknown }> =
		Array.isArray(nativeContent) ? nativeContent.map(exposeThinking) : content;
	const serverToolUseUsage = serverToolUsage(
		responseContent,
		synthesizedBlocks,
	);

	const anthropicResponse = {
		id: toAnthropicMessageId(openaiResponse.id),
		type: "message" as const,
		role: "assistant" as const,
		model: openaiResponse.model,
		content: responseContent,
		stop_reason: determineStopReason(
			openaiResponse.choices?.[0]?.finish_reason,
			refused,
		),
		stop_sequence: null,
		usage: {
			input_tokens: nonCachedInputTokens,
			output_tokens: openaiResponse.usage?.completion_tokens ?? 0,
			// Match Anthropic's actual API: always emit both fields (set to 0
			// when inapplicable) so SDK clients with strict typing can read them
			// without optionality checks.
			cache_creation_input_tokens: cacheCreationTokens,
			cache_read_input_tokens: cachedTokens,
			// Per Anthropic's spec, surface the per-TTL breakdown when upstream
			// supplied one so callers can attribute spend across the 5m (1.25x)
			// and 1h (2x) cache write rates.
			...(cacheCreationBreakdown &&
				cacheCreationTokens > 0 && {
					cache_creation: {
						ephemeral_5m_input_tokens:
							cacheCreationBreakdown.ephemeral_5m_input_tokens ?? 0,
						ephemeral_1h_input_tokens:
							cacheCreationBreakdown.ephemeral_1h_input_tokens ?? 0,
					},
				}),
			...(serverToolUseUsage && { server_tool_use: serverToolUseUsage }),
			...(typeof openaiResponse.usage?.cost === "number" && {
				cost: openaiResponse.usage.cost,
			}),
			...(openaiResponse.usage?.cost_details && {
				cost_details: openaiResponse.usage.cost_details,
			}),
		},
		...(openaiResponse.metadata &&
			typeof openaiResponse.metadata === "object" && {
				metadata: openaiResponse.metadata as Record<string, unknown>,
			}),
		...(Array.isArray(
			openaiResponse.choices?.[0]?.message?.anthropic_safeguard_results,
		) && {
			safeguard_results: openaiResponse.choices[0].message
				.anthropic_safeguard_results as Array<Record<string, unknown>>,
		}),
	};

	return c.json(anthropicResponse);
});

/**
 * Lower a document block to the internal `file` part. A url or file-id
 * source would have the provider fetch content the gateway never saw, so only
 * inline sources are accepted.
 */
function documentBlockToFilePart(block: {
	source: { type: string; media_type?: unknown; data?: unknown };
	title?: string | null;
}) {
	const { source } = block;
	let fileData: string | undefined;
	if (typeof source.data === "string") {
		if (source.type === "base64" && typeof source.media_type === "string") {
			fileData = `data:${source.media_type};base64,${source.data}`;
		} else if (source.type === "text") {
			fileData = `data:text/plain;base64,${Buffer.from(source.data, "utf8").toString("base64")}`;
		}
	}
	if (!fileData) {
		throw new HTTPException(400, {
			message: `Document source type "${source.type}" is not supported. Send the document inline with a "base64" or "text" source.`,
		});
	}
	return {
		type: "file",
		file: {
			...(block.title && { filename: block.title }),
			file_data: fileData,
		},
	};
}

interface AnthropicImageBlock {
	type: "image";
	source:
		| { type: "base64"; media_type: string; data: string }
		| { type: "url"; url: string };
}

function isAnthropicImageBlock(block: unknown): block is AnthropicImageBlock {
	if (!block || typeof block !== "object") {
		return false;
	}
	const candidate = block as { type?: unknown; source?: unknown };
	if (candidate.type !== "image" || !candidate.source) {
		return false;
	}
	const source = candidate.source as { type?: unknown };
	return source.type === "base64" || source.type === "url";
}

function anthropicImageSourceToOpenAIPart(
	source: AnthropicImageBlock["source"],
): { type: "image_url"; image_url: { url: string } } {
	const url =
		source.type === "base64"
			? `data:${source.media_type};base64,${source.data}`
			: source.url;
	return { type: "image_url", image_url: { url } };
}

/**
 * Lower a tool_result content array to OpenAI content parts. Text and image
 * blocks map one to one; anything else keeps the stringified form the
 * string-only path uses, so no block is silently lost.
 */
function toolResultToOpenAIParts(
	content: string | unknown[] | undefined,
): Array<
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string } }
> {
	if (typeof content === "string") {
		return content ? [{ type: "text", text: content }] : [];
	}
	return (content ?? []).map((block) => {
		if (isAnthropicImageBlock(block)) {
			return anthropicImageSourceToOpenAIPart(block.source);
		}
		const text = block as { type?: unknown; text?: unknown };
		if (text.type === "text" && typeof text.text === "string") {
			return { type: "text", text: text.text };
		}
		return { type: "text", text: JSON.stringify(block) };
	});
}

function determineStopReason(
	finishReason: string | undefined,
	// The turn carried a chat `refusal`; it ends as Anthropic's "refusal".
	refused = false,
): "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | "refusal" | null {
	switch (finishReason) {
		case "stop":
			return refused ? "refusal" : "end_turn";
		case "length":
			return "max_tokens";
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "refusal";
		// Unknown finish reasons fall back to "end_turn" rather than null:
		// a null stopReason would suppress the terminal message_delta and
		// message_stop events in the streaming path, leaving clients with a
		// malformed stream.
		default:
			return refused ? "refusal" : "end_turn";
	}
}
