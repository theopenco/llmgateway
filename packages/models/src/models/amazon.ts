import type { ModelDefinition } from "@/models.js";

export const amazonModels = [
	{
		id: "ergo-1.0",
		name: "Ergo 1.0",
		description:
			"Amazon's open-weight reasoning MoE model (1.1T total, 55B active) for software engineering and agentic workflows, with a 1M-token context window.",
		family: "amazon",
		output: ["text"],
		releasedAt: new Date("2026-12-01"),
		providers: [
			{
				providerId: "aws-bedrock",
				externalId: "amazon.ergo-1.0",
				apiFormat: "openai-chat-completions",
				crossRegionProfiles: true,
				inputPrice: "1.0e-6",
				cachedInputPrice: "0.03e-6",
				cacheWriteInputPrice: "1.25e-6",
				outputPrice: "3.0e-6",
				requestPrice: "0",
				contextSize: 1000000,
				maxOutput: 131072,
				streaming: true,
				reasoning: true,
				reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
				vision: false,
				tools: true,
				jsonOutput: true,
				jsonOutputSchema: true,
				// Reasoning is hidden; only reasoning_tokens are reported.
				reasoningOutput: "omit",
				// Sampling parameters are fixed upstream (temperature 1, top_p 0.99,
				// penalties 0) and any other value is a 400, so they are stripped.
				supportedParameters: [
					"max_tokens",
					"response_format",
					"tools",
					"tool_choice",
					"parallel_tool_calls",
					"reasoning_effort",
				],
				// `us` gets the 10% geographic uplift from expandProviderRegions.
				regions: [{ id: "global" }, { id: "us" }],
			},
		],
	},
] as const satisfies ModelDefinition[];
