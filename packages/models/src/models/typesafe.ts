import type { ModelDefinition } from "@/models.js";

export const typesafeModels = [
	{
		id: "jev-1.16.0",
		name: "Jev 1.16",
		aliases: ["jev-preview"],
		aliasesAreVirtual: true,
		description:
			"TypeSafe's System One decision model. Takes a state plus named typed questions and returns calibrated yes/no, choice and score answers with probabilities instead of generated text. Served via the /v1/decisions endpoint and the TypeSafe-compatible /v1/systemone endpoint.",
		family: "typesafe",
		output: ["decision"],
		releasedAt: new Date("2026-12-16"),
		providers: [
			{
				providerId: "typesafe",
				externalId: "jev-1.16.0",
				inputPrice: "0.042e-6",
				outputPrice: "0",
				// Long-context mode, which the gateway turns on for long or image
				// requests.
				contextSize: 262144,
				streaming: false,
				vision: true,
				tools: false,
				jsonOutput: false,
				decisions: true,
				decisionBoxQuestions: true,
			},
		],
	},
	{
		id: "jev-1.14.0",
		name: "Jev 1.14",
		aliases: ["jev", "jev-latest"],
		aliasesAreVirtual: true,
		description:
			"TypeSafe's System One decision model. Takes a state plus named typed questions and returns calibrated yes/no, choice and score answers with probabilities instead of generated text. Served via the /v1/decisions endpoint and the TypeSafe-compatible /v1/systemone endpoint.",
		family: "typesafe",
		output: ["decision"],
		releasedAt: new Date("2026-10-14"),
		providers: [
			{
				providerId: "typesafe",
				externalId: "jev-1.14.0",
				inputPrice: "0.042e-6",
				outputPrice: "0",
				// Long-context mode, which the gateway turns on for long or image
				// requests.
				contextSize: 262144,
				streaming: false,
				vision: true,
				tools: false,
				jsonOutput: false,
				decisions: true,
				decisionBoxQuestions: true,
			},
		],
	},
	{
		id: "jev-1.13.0",
		name: "Jev 1.13",
		description:
			"TypeSafe's System One decision model. Takes a state plus named typed questions and returns calibrated yes/no, choice and score answers with probabilities instead of generated text. Served via the /v1/decisions endpoint and the TypeSafe-compatible /v1/systemone endpoint.",
		family: "typesafe",
		output: ["decision"],
		releasedAt: new Date("2026-09-15"),
		providers: [
			{
				providerId: "typesafe",
				externalId: "jev-1.13.0",
				inputPrice: "0.042e-6",
				outputPrice: "0",
				contextSize: 262144,
				streaming: false,
				vision: true,
				tools: false,
				jsonOutput: false,
				decisions: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
