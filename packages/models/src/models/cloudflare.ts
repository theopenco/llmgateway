import type { ModelDefinition } from "@/models.js";

export const cloudflareModels = [
	{
		id: "clef-2",
		name: "Clef 2",
		description:
			"Cloudflare's open-weight multimodal decision model. Reads text and images and returns yes/no, choice and score answers with probabilities instead of generated text, for classification, routing and moderation. Served via the /v1/decisions endpoint.",
		family: "cloudflare",
		output: ["decision"],
		openWeights: true,
		releasedAt: new Date("2026-12-11"),
		providers: [
			{
				providerId: "cloudflare",
				externalId: "@cf/cloudflare/clef-2",
				inputPrice: "0.24e-6",
				outputPrice: "0",
				contextSize: 65536,
				streaming: false,
				vision: true,
				tools: false,
				jsonOutput: false,
				decisions: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
