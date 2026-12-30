import { describe, expect, test } from "vitest";

import { getAppliedReasoningEffort } from "./applied-reasoning-effort.js";

import type { ProviderRequestBody, ReasoningEffort } from "@llmgateway/models";

describe("getAppliedReasoningEffort", () => {
	test.each<[string, object, ReasoningEffort, ReasoningEffort | null]>([
		["chat effort", { reasoning_effort: "low" }, "none", "low"],
		["Responses effort", { reasoning: { effort: "xhigh" } }, "max", "xhigh"],
		["Claude effort", { output_config: { effort: "high" } }, "xhigh", "high"],
		[
			"Bedrock effort",
			{
				additionalModelRequestFields: { output_config: { effort: "high" } },
			},
			"xhigh",
			"high",
		],
		[
			"Gemini level",
			{ generationConfig: { thinkingConfig: { thinkingLevel: "low" } } },
			"minimal",
			"low",
		],
		["thinking switch", { thinking: { type: "disabled" } }, "minimal", "none"],
		["Alibaba switch", { enable_thinking: false }, "none", "none"],
		[
			"chat template switch",
			{ chat_template_kwargs: { enable_thinking: false } },
			"none",
			"none",
		],
		[
			"budget",
			{ thinking: { type: "enabled", budget_tokens: 4000 } },
			"medium",
			"medium",
		],
		["switch without a level", { thinking: { type: "enabled" } }, "low", null],
		["nothing sent", {}, "none", null],
	])("%s", (_name, body, requested, applied) => {
		expect(
			getAppliedReasoningEffort(body as ProviderRequestBody, requested),
		).toBe(applied);
	});
});
