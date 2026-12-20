import type { ModelDefinition } from "@/models.js";

export const primeIntellectModels = [
	{
		id: "intellect-4",
		name: "INTELLECT-4",
		description:
			"Prime Intellect's 284B mixture-of-experts model (13B active), post-trained from DeepSeek V4 Flash for long-running agentic work, with reasoning and a 1M context window.",
		family: "prime-intellect",
		openWeights: true,
		releasedAt: new Date("2026-12-18"),
		providers: [
			{
				providerId: "prime-intellect",
				externalId: "PrimeIntellect/INTELLECT-4",
				inputPrice: "0.1e-6",
				cachedInputPrice: "0.01e-6",
				outputPrice: "0.4e-6",
				requestPrice: "0",
				contextSize: 1048576,
				maxOutput: 131072,
				quantization: "fp8",
				streaming: true,
				reasoning: true,
				reasoningEfforts: ["low", "high", "max"],
				// Reasoning is always on, but the model can go straight to a tool
				// call without emitting any reasoning.
				reasoningOutput: "omit",
				vision: false,
				tools: true,
				supportedToolChoices: ["auto", "none", "required", "function"],
				jsonOutput: true,
				jsonOutputSchema: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
