import {
	REASONING_EFFORTS,
	type ProviderRequestBody,
	type ReasoningEffort,
} from "@llmgateway/models";

interface ReasoningFields {
	reasoning_effort?: unknown;
	reasoning?: { effort?: unknown };
	output_config?: { effort?: unknown };
	thinking?: { type?: unknown; budget_tokens?: unknown };
	enable_thinking?: unknown;
	thinking_budget?: unknown;
	chat_template_kwargs?: Record<string, unknown>;
	generationConfig?: {
		thinkingConfig?: { thinkingLevel?: unknown; thinkingBudget?: unknown };
	};
	generation_config?: { thinking_level?: unknown };
}

/**
 * The reasoning effort a prepared request applies, read from the body that goes
 * upstream so it follows every substitution made on the way. `null` when the
 * body carries neither an effort, a budget nor an off switch: the provider then
 * uses its own default.
 */
export function getAppliedReasoningEffort(
	body: ProviderRequestBody | FormData,
	requested: ReasoningEffort,
): ReasoningEffort | null {
	if (body instanceof FormData) {
		return null;
	}
	const bedrockFields = (
		body as { additionalModelRequestFields?: ReasoningFields }
	).additionalModelRequestFields;
	const fields = { ...body, ...bedrockFields } as ReasoningFields;
	const thinkingConfig = fields.generationConfig?.thinkingConfig;

	const sent =
		fields.reasoning_effort ??
		fields.reasoning?.effort ??
		fields.output_config?.effort ??
		thinkingConfig?.thinkingLevel ??
		fields.generation_config?.thinking_level;
	const effort = REASONING_EFFORTS.find((e) => e === sent);
	if (effort) {
		return effort;
	}
	if (
		fields.thinking?.type === "disabled" ||
		fields.enable_thinking === false ||
		Object.values(fields.chat_template_kwargs ?? {}).includes(false)
	) {
		return "none";
	}
	const budget =
		fields.thinking?.budget_tokens ??
		fields.thinking_budget ??
		thinkingConfig?.thinkingBudget;
	return budget === undefined ? null : requested;
}
