import { HTTPException } from "hono/http-exception";

import { validateModelOutput } from "@/lib/validate-model-output.js";

import { logger } from "@llmgateway/logger";
import { supportsWebSearch } from "@llmgateway/models";

import type {
	ModelDefinition,
	Provider,
	ProviderModelMapping,
	ReasoningMode,
	WebSearchTool,
} from "@llmgateway/models";

export interface ValidateModelCapabilitiesOptions {
	response_format?: {
		type: "text" | "json_object" | "json_schema";
	};
	reasoning_effort?: string;
	reasoning_max_tokens?: number;
	reasoning_mode?: ReasoningMode;
	verbosity?: string;
	tools?: unknown[];
	tool_choice?: unknown;
	webSearchTool?: WebSearchTool;
	hasImages?: boolean;
	inputImageCount?: number;
	hasDocuments?: boolean;
	hasAssistantPrefill?: boolean;
}

/**
 * Validates that a model supports the requested capabilities.
 *
 * Checks JSON output, JSON schema output, reasoning, tools, and web search capabilities.
 * For "auto", "smart" and "custom" models, these checks are skipped as capabilities will be resolved dynamically.
 *
 * @throws HTTPException if the model doesn't support a requested capability
 */
export function validateModelCapabilities(
	modelInfo: ModelDefinition,
	requestedModel: string,
	requestedProvider: Provider | undefined,
	options: ValidateModelCapabilitiesOptions,
): void {
	const {
		response_format,
		reasoning_effort,
		reasoning_max_tokens,
		reasoning_mode,
		verbosity,
		tools,
		tool_choice,
		webSearchTool,
		hasImages,
		inputImageCount,
		hasDocuments,
		hasAssistantPrefill,
	} = options;

	// Custom providers have no catalog entry, so the gateway cannot know which
	// capabilities they support. Skip all capability validation and let the
	// upstream provider reject anything it doesn't support.
	if (requestedProvider === "custom") {
		return;
	}

	// Chat completions serve text and image output (image generation is routed
	// through this endpoint). Any model that only produces embeddings, OCR,
	// video, or audio belongs to a dedicated endpoint and is rejected here with
	// a pointer to the right one.
	validateModelOutput(modelInfo, requestedModel, ["text", "image"]);

	const providersToCheck = (
		requestedProvider
			? modelInfo.providers.filter(
					(p) => (p as ProviderModelMapping).providerId === requestedProvider,
				)
			: modelInfo.providers
	) as ProviderModelMapping[];
	// "auto", "smart" and "custom" models are resolved dynamically, so most
	// capability checks are skipped for them.
	const isDynamicModel =
		requestedModel === "auto" ||
		requestedModel === "smart" ||
		requestedModel === "custom";

	// Validate vision capability when the request contains images.
	if (hasImages && !isDynamicModel) {
		const supportsVision = providersToCheck.some(
			(provider) => provider.vision === true,
		);

		if (!supportsVision) {
			throw new HTTPException(400, {
				message: requestedProvider
					? `Provider ${requestedProvider} does not support image input for model ${requestedModel}. Remove the image content or use a vision-capable model.`
					: `Model ${requestedModel} does not support image input. Remove the image content or use a vision-capable model.`,
			});
		}
	}

	// Routing skips mappings whose `maxChatInputImages` the request exceeds;
	// reject here when that leaves none (a pinned provider or a single
	// mapping) instead of sending a request the upstream refuses with a 400.
	if (inputImageCount !== undefined && inputImageCount > 0 && !isDynamicModel) {
		const acceptsImageCount = providersToCheck.some(
			(provider) =>
				provider.vision === true &&
				(provider.maxChatInputImages === undefined ||
					inputImageCount <= provider.maxChatInputImages),
		);

		if (!acceptsImageCount) {
			const limit = Math.max(
				...providersToCheck.map((provider) => provider.maxChatInputImages ?? 0),
			);
			throw new HTTPException(400, {
				message: requestedProvider
					? `Provider ${requestedProvider} accepts at most ${limit} images per request for model ${requestedModel}, counted across every message; this request carries ${inputImageCount}. Send fewer images, or use another provider.`
					: `Model ${requestedModel} accepts at most ${limit} images per request, counted across every message; this request carries ${inputImageCount}. Send fewer images.`,
			});
		}
	}

	// Validate document capability when the request contains `file` content blocks.
	if (hasDocuments && !isDynamicModel) {
		const supportsDocuments = providersToCheck.some(
			(provider) => provider.document === true,
		);

		if (!supportsDocuments) {
			throw new HTTPException(400, {
				message: requestedProvider
					? `Provider ${requestedProvider} does not support document input for model ${requestedModel}. Remove the file content or use a document-capable model.`
					: `Model ${requestedModel} does not support document input. Remove the file content or use a document-capable model.`,
			});
		}
	}

	// Validate assistant prefill when the conversation ends on an assistant turn.
	// Routing already skips mappings that declare `supportsAssistantPrefill: false`,
	// but that filter is bypassed when the provider is pinned explicitly or the
	// model has a single mapping, so reject here instead of letting the upstream
	// return its own 400.
	if (hasAssistantPrefill && !isDynamicModel) {
		const supportsAssistantPrefill = providersToCheck.some(
			(provider) => provider.supportsAssistantPrefill !== false,
		);

		if (!supportsAssistantPrefill) {
			throw new HTTPException(400, {
				message: requestedProvider
					? `Provider ${requestedProvider} does not support a conversation ending on an assistant message for model ${requestedModel}. End the conversation with a user or tool message, or use another provider.`
					: `Model ${requestedModel} does not support a conversation ending on an assistant message. End the conversation with a user or tool message.`,
			});
		}
	}

	// Validate JSON object output capability
	if (response_format?.type === "json_object") {
		const supportsJsonOutput = providersToCheck.some(
			(provider) => provider.jsonOutput === true,
		);

		if (!supportsJsonOutput) {
			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support JSON output mode`,
			});
		}
	}

	// Validate JSON schema output capability
	if (response_format?.type === "json_schema" && !isDynamicModel) {
		const supportsJsonSchema = providersToCheck.some(
			(provider) => provider.jsonOutputSchema === true,
		);

		if (!supportsJsonSchema) {
			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support JSON schema output mode`,
			});
		}
	}

	// Check if reasoning_effort is specified but model doesn't support reasoning
	if (reasoning_effort !== undefined && !isDynamicModel) {
		const supportsReasoning = providersToCheck.some(
			(provider) => provider.reasoning === true,
		);

		if (!supportsReasoning) {
			logger.warn(
				`Reasoning effort specified for non-reasoning model: ${requestedModel}`,
				{
					requestedModel,
					requestedProvider,
					reasoning_effort,
					modelProviders: modelInfo.providers.map((p) => ({
						providerId: p.providerId,
						reasoning: (p as ProviderModelMapping).reasoning,
					})),
				},
			);

			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support reasoning. Remove the reasoning_effort parameter or use a reasoning-capable model.`,
			});
		}
	}

	// Check if verbosity is specified but model doesn't support it
	if (verbosity !== undefined && !isDynamicModel) {
		const supportsVerbosity = providersToCheck.some(
			(provider) => provider.verbosity === true,
		);

		if (!supportsVerbosity) {
			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support the verbosity parameter. Remove the verbosity parameter or use a model that supports it (OpenAI GPT-5 and later).`,
			});
		}
	}

	// Check if reasoning.max_tokens is specified but model doesn't support it
	if (reasoning_max_tokens !== undefined && !isDynamicModel) {
		// A mapping that thinks through a binary chat-template flag
		// (`chatTemplateThinkingKey`) also accepts a budget: the budget is dropped
		// and only the on/off state is conveyed, so it is not "unsupported" the way
		// it is on a provider with no thinking control at all.
		const reasoningMaxTokens = providersToCheck.some(
			(provider) =>
				provider.reasoningMaxTokens === true ||
				provider.chatTemplateThinkingKey !== undefined,
		);

		if (!reasoningMaxTokens) {
			logger.warn(
				`reasoning.max_tokens specified for model that doesn't support it: ${requestedModel}`,
				{
					requestedModel,
					requestedProvider,
					reasoning_max_tokens,
					modelProviders: modelInfo.providers.map((p) => ({
						providerId: p.providerId,
						reasoningMaxTokens: (p as ProviderModelMapping).reasoningMaxTokens,
					})),
				},
			);

			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support reasoning.max_tokens. Remove the reasoning.max_tokens parameter or use a model that supports explicit reasoning token budgets (Anthropic or Google thinking models).`,
			});
		}
	}

	// Rejecting here is what keeps an unsupported mode from being dropped on
	// the way upstream: the request would otherwise succeed in standard mode
	// while the caller believes they paid for pro.
	if (reasoning_mode !== undefined && !isDynamicModel) {
		const supportsMode = providersToCheck.some((provider) =>
			provider.reasoningModes?.includes(reasoning_mode),
		);

		if (!supportsMode) {
			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support reasoning.mode "${reasoning_mode}". Remove the reasoning.mode parameter or use a model whose reasoning_modes on /v1/models include it.`,
			});
		}
	}

	// Check if tools are specified but model doesn't support them
	if ((tools !== undefined || tool_choice !== undefined) && !isDynamicModel) {
		const supportsTools = providersToCheck.some(
			(provider) => provider.tools === true,
		);

		const webSearchSupported = providersToCheck.some((provider) =>
			supportsWebSearch(provider),
		);

		// Determine if we have function tools (web_search tools were already extracted earlier)
		// After extraction, `tools` only contains function tools
		const hasFunctionTools = tools && tools.length > 0;

		// The request is web-search-only if:
		// 1. A web search tool was extracted (webSearchTool is set)
		// 2. No function tools remain in the tools array
		const isWebSearchOnly = webSearchTool !== undefined && !hasFunctionTools;

		// Allow the request if:
		// 1. Model supports regular tools, OR
		// 2. Model supports web search AND request only uses web search (no function tools)
		if (!supportsTools && !(webSearchSupported && isWebSearchOnly)) {
			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support tool calls. Remove the tools/tool_choice parameter or use a tool-capable model.`,
			});
		}

		// If web_search tool is specifically requested, ensure the model supports it
		if (webSearchTool && !webSearchSupported) {
			throw new HTTPException(400, {
				message: `Model ${requestedModel} does not support web search. Remove the web_search tool or use a chat model.`,
			});
		}
	}
}
