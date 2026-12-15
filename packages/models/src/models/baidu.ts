import type { ModelDefinition } from "@/models.js";

export const baiduModels = [
	{
		id: "ernie-5.5-flash-preview",
		name: "ERNIE 5.5 Flash Preview",
		description:
			"Baidu's 280B-parameter Mixture-of-Experts model (14B active) with a 1M-token context window, tuned for coding, agentic work, knowledge work and deep research.",
		family: "baidu",
		openWeights: true,
		releasedAt: new Date("2026-11-11"),
		output: ["text"],
		providers: [
			{
				providerId: "baidu",
				externalId: "ernie-5.5-flash-preview",
				inputPrice: "0.28e-6",
				cachedInputPrice: "0.028e-6",
				outputPrice: "1.13e-6",
				requestPrice: "0",
				contextSize: 1048576,
				maxOutput: 1024000,
				streaming: true,
				reasoning: true,
				reasoningEfforts: ["none", "low", "medium", "high"],
				// Qianfan ignores reasoning_effort="none"; its thinking switch works.
				requiresDisableThinkingParam: true,
				vision: false,
				tools: true,
				jsonOutput: true,
				jsonOutputSchema: true,
			},
		],
	},
	{
		id: "ernie-4.5-vl-424b-a47b",
		name: "ERNIE 4.5 VL 424B A47B",
		description:
			"Baidu's multimodal Mixture-of-Experts model (424B total, 47B active) jointly trained on text and images, with an optional thinking mode.",
		family: "baidu",
		openWeights: true,
		releasedAt: new Date("2025-06-30"),
		providers: [
			{
				providerId: "novita",
				externalId: "baidu/ernie-4.5-vl-424b-a47b",
				deactivatedAt: new Date("2026-10-28"),
				inputPrice: "0.42e-6",
				outputPrice: "1.25e-6",
				requestPrice: "0",
				contextSize: 123000,
				maxOutput: 16000,
				streaming: true,
				vision: true,
				// The deployment rejects a remote PNG URL with a bare "invalid
				// request error" (a remote JPEG works), but accepts the same PNG
				// bytes as a data URL, so images are inlined before they go out.
				requiresBase64Images: true,
				tools: false,
				// "model features function calling not support" / "does not support
				// feature: structured-outputs" — both are hard 400s upstream.
				jsonOutput: false,
				reasoning: true,
				chatTemplateThinkingKey: "enable_thinking",
				// Thinking is off by default and controlled solely via the
				// chat-template flag. `reasoning_effort` must NOT be forwarded:
				// sent alongside the flag it suppresses reasoning entirely.
				supportedParameters: [
					"temperature",
					"max_tokens",
					"top_p",
					"frequency_penalty",
					"presence_penalty",
					"stop",
					"stream",
				],
			},
		],
	},
] as const satisfies ModelDefinition[];
