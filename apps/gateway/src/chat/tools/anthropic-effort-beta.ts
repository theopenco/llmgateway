import { INLINE_TOOLS_BETA, THINKING_BINDING_BETA } from "@llmgateway/actions";

import type {
	AnthropicRequestBody,
	ProviderRequestBody,
} from "@llmgateway/models";

/**
 * Anthropic's `effort-2025-11-24` beta unlocks effort-based reasoning, i.e. the
 * `thinking: { type: "adaptive" }` + `output_config.effort` request fields.
 * `prepareRequestBody` emits those fields both for the explicit `effort` request
 * param and when a standard OpenAI `reasoning_effort` is mapped onto an adaptive
 * model (Opus 4.7+). The beta header must accompany the body in either case —
 * without it Anthropic silently ignores the fields and the model performs no
 * reasoning at all.
 *
 * `output_config` is also used for structured outputs (`output_config.format`),
 * which relies on a different beta, so we key specifically off `output_config.effort`.
 */
export function anthropicRequestNeedsEffortBeta(
	usedProvider: string,
	requestBody: ProviderRequestBody | FormData,
): boolean {
	if (usedProvider !== "anthropic" || requestBody instanceof FormData) {
		return false;
	}
	const body = requestBody as AnthropicRequestBody;
	return (
		body.thinking?.type === "adaptive" ||
		body.output_config?.effort !== undefined
	);
}

/**
 * Betas the Anthropic API needs for tools the body carries: `strict` rides on
 * structured outputs, `allowed_callers` on programmatic tool calling, and the
 * first web fetch tool version on its own beta, which Microsoft Foundry takes
 * too. All are ignored, or rejected, without their header.
 */
export function anthropicToolBetas(
	usedProvider: string,
	requestBody: ProviderRequestBody | FormData,
): string[] {
	if (
		(usedProvider !== "anthropic" && usedProvider !== "azure-anthropic") ||
		requestBody instanceof FormData
	) {
		return [];
	}
	const { tools: topLevelTools = [], messages } =
		requestBody as AnthropicRequestBody;
	// Tools added mid-conversation carry their definition in the message.
	const addedTools = messages.flatMap((message) =>
		message.role === "system"
			? message.content.flatMap((block) =>
					block.type === "tool_addition"
						? [
								(
									block as unknown as {
										tool: { definition: (typeof topLevelTools)[number] };
									}
								).tool.definition,
							]
						: [],
				)
			: [],
	);
	const tools = [...topLevelTools, ...addedTools];
	const betas: string[] = [];
	if (
		usedProvider === "anthropic" &&
		tools.some((tool) => tool.strict === true)
	) {
		betas.push("structured-outputs-2025-11-13");
	}
	if (
		usedProvider === "anthropic" &&
		tools.some((tool) => tool.allowed_callers !== undefined)
	) {
		betas.push("advanced-tool-use-2025-11-20");
	}
	if (
		tools.some(
			(tool) => (tool as { type?: unknown }).type === "web_fetch_20250910",
		)
	) {
		betas.push("web-fetch-2025-09-10");
	}
	if (addedTools.length > 0) {
		betas.push(INLINE_TOOLS_BETA);
	}
	return betas;
}

/**
 * `thinking.block_binding` rides on its own beta. Bedrock takes it in the body
 * instead, and Vertex gets no binding.
 */
export function anthropicThinkingBetas(
	usedProvider: string,
	requestBody: ProviderRequestBody | FormData,
): string[] {
	if (
		(usedProvider !== "anthropic" && usedProvider !== "azure-anthropic") ||
		requestBody instanceof FormData
	) {
		return [];
	}
	return (requestBody as AnthropicRequestBody).thinking?.block_binding
		? [THINKING_BINDING_BETA]
		: [];
}

/** Append a beta to `anthropic-beta`, keeping the header free of duplicates. */
export function appendAnthropicBeta(
	headers: Record<string, string>,
	beta: string,
): void {
	const current = headers["anthropic-beta"];
	if (!current) {
		headers["anthropic-beta"] = beta;
		return;
	}
	if (!current.split(",").some((entry) => entry.trim() === beta)) {
		headers["anthropic-beta"] = `${current},${beta}`;
	}
}
