import type { ModelDefinition } from "@/models.js";

export const alephAlphaModels = [
	{
		id: "kolibri-1",
		name: "Bienenelfe 1",
		aliases: ["bienenelfe-1"],
		description:
			"Aleph Alpha's 78B mixture-of-experts reasoning model focused on German and English, with tool calling and a 262K context window.",
		family: "aleph-alpha",
		openWeights: true,
		releasedAt: new Date("2026-10-03"),
		providers: [
			{
				providerId: "hetzner",
				externalId: "Aleph-Alpha/Bienenelfe-1",
				inputPrice: "0.08e-6",
				cachedInputPrice: "0.021e-6",
				outputPrice: "0.33e-6",
				requestPrice: "0",
				contextSize: 262144,
				maxOutput: 131072,
				quantization: "fp4",
				streaming: true,
				reasoning: true,
				reasoningEfforts: [
					"none",
					"minimal",
					"low",
					"medium",
					"high",
					"xhigh",
					"max",
				],
				vision: false,
				tools: true,
				// Forced tool choices 400; "none" is honoured but may print the
				// call as text.
				supportedToolChoices: ["auto", "none"],
				jsonOutput: true,
				jsonOutputSchema: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
