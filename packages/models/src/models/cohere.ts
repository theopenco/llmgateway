import type { ModelDefinition } from "@/models.js";

export const cohereModels = [
	{
		id: "embed-v5.0-pro",
		name: "Embed 5 Pro",
		description:
			"Cohere's highest-quality embedding model for enterprise retrieval, multilingual across 100+ languages. 128K context, 2048-dim output by default (256–1536 via dimensions).",
		family: "cohere",
		output: ["embedding"],
		releasedAt: new Date("2026-09-30"),
		providers: [
			{
				providerId: "cohere",
				externalId: "embed-v5.0-pro",
				inputPrice: "0.12e-6",
				outputPrice: "0",
				requestPrice: "0",
				contextSize: 128000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				embeddings: true,
			},
		],
	},
	{
		id: "embed-v5.0-fast",
		name: "Embed 5 Fast",
		description:
			"Lighter, lower-latency version of Cohere Embed 5 Pro that shares its embedding space. 128K context, 2048-dim output by default (256–1536 via dimensions).",
		family: "cohere",
		output: ["embedding"],
		releasedAt: new Date("2026-09-30"),
		providers: [
			{
				providerId: "cohere",
				externalId: "embed-v5.0-fast",
				inputPrice: "0.08e-6",
				outputPrice: "0",
				requestPrice: "0",
				contextSize: 128000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				embeddings: true,
			},
		],
	},
	{
		id: "rerank-v5.0-pro",
		name: "Rerank 5 Pro",
		description:
			"Cohere's highest-quality reranker for complex, reasoning-heavy queries and long or domain-specific documents. 32K context, multilingual.",
		family: "cohere",
		output: ["rerank"],
		releasedAt: new Date("2026-10-21"),
		providers: [
			{
				providerId: "cohere",
				externalId: "rerank-v5.0-pro",
				inputPrice: "0.05e-6",
				outputPrice: "0",
				requestPrice: "0",
				contextSize: 32768,
				streaming: false,
				tools: false,
				jsonOutput: false,
				rerank: true,
			},
		],
	},
	{
		id: "rerank-v5.0-fast",
		name: "Rerank 5 Fast",
		description:
			"Low-latency, high-throughput Cohere reranker for high-volume search and agents. Outperforms Rerank 4 Pro. 32K context, multilingual.",
		family: "cohere",
		output: ["rerank"],
		releasedAt: new Date("2026-10-21"),
		providers: [
			{
				providerId: "cohere",
				externalId: "rerank-v5.0-fast",
				inputPrice: "0.02e-6",
				outputPrice: "0",
				requestPrice: "0",
				contextSize: 32768,
				streaming: false,
				tools: false,
				jsonOutput: false,
				rerank: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
