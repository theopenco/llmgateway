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
				regions: [
					{ id: "global" },
					{
						id: "us",
						inputPrice: "1.1e-6",
						cachedInputPrice: "0.033e-6",
						cacheWriteInputPrice: "1.375e-6",
						outputPrice: "3.3e-6",
					},
				],
			},
		],
	},
] as const satisfies ModelDefinition[];
