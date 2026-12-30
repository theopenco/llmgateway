import type { ModelDefinition } from "@/models.js";

export const perplexityModels = [
	{
		id: "sonar-reasoning-pro",
		name: "Sonar Reasoning Pro",
		description: "Perplexity's advanced reasoning model with web search.",
		family: "perplexity",
		releasedAt: new Date("2025-03-07"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "sonar-reasoning-pro",
				inputPrice: "2e-6",
				outputPrice: "8e-6",
				requestPrice: "5.0e-3",
				imageInputPrice: "0",
				contextSize: 128000,
				maxOutput: undefined,
				streaming: true,
				vision: false,
				tools: false,
				test: "skip",
				jsonOutput: false,
				jsonOutputSchema: true,
				// Perplexity retires Sonar chat/completions on this date and the
				// Agent API rejects this model id outright with "model ... is not
				// supported", so there is nothing to migrate it to.
				deactivatedAt: new Date("2026-09-27"),
			},
		],
	},
	{
		id: "sonar-pro",
		name: "Sonar Pro",
		description: "Professional Sonar model with enhanced search capabilities.",
		family: "perplexity",
		releasedAt: new Date("2025-03-07"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "sonar-pro",
				inputPrice: "3e-6",
				outputPrice: "15e-6",
				requestPrice: "5.0e-3",
				imageInputPrice: "0",
				contextSize: 200000,
				maxOutput: undefined,
				streaming: true,
				vision: false,
				tools: false,
				test: "skip",
				jsonOutput: false,
				jsonOutputSchema: true,
				// See sonar-reasoning-pro: the Agent API has no equivalent model id.
				deactivatedAt: new Date("2026-09-27"),
			},
		],
	},
	{
		id: "sonar",
		name: "Sonar",
		description: "Standard Sonar model for search-augmented generation.",
		family: "perplexity",
		releasedAt: new Date("2025-01-01"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "perplexity/sonar",
				usesPerplexityAgentApi: true,
				inputPrice: "0.25e-6",
				outputPrice: "2.5e-6",
				// Perplexity publishes a $0.0625/M cache-read rate, but the Agent
				// API only ever reports cache *writes* for this model: repeated
				// identical requests come back with cache_read_input_tokens 0
				// because each turn injects fresh search results. Declaring
				// cachedInputPrice would claim a discount that never applies.
				cacheWriteInputPrice: "0.25e-6",
				webSearch: true,
				webSearchPrice: "0.0025",
				imageInputPrice: "0",
				contextSize: 130000,
				maxOutput: undefined,
				streaming: true,
				vision: false,
				tools: false,
				test: "skip",
				jsonOutput: false,
				jsonOutputSchema: true,
			},
		],
	},
	{
		id: "perplexity-search",
		name: "Perplexity Search",
		description:
			"Perplexity's standalone Search API. Returns ranked web results with extracted page snippets instead of generated text. Served via the /v1/search endpoint.",
		family: "perplexity",
		output: ["search"],
		releasedAt: new Date("2025-09-25"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "web",
				inputPrice: "0",
				outputPrice: "0",
				requestPrice: "0.005",
				contextSize: 0,
				streaming: false,
				tools: false,
				jsonOutput: false,
				search: true,
			},
		],
	},
	{
		id: "perplexity-search-fast",
		name: "Perplexity Search Fast",
		description:
			"Lower-latency, lower-cost variant of Perplexity's Search API. Returns ranked web results with extracted page snippets instead of generated text. Served via the /v1/search endpoint.",
		family: "perplexity",
		output: ["search"],
		releasedAt: new Date("2026-09-24"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "fast",
				inputPrice: "0",
				outputPrice: "0",
				requestPrice: "0.001",
				contextSize: 0,
				streaming: false,
				tools: false,
				jsonOutput: false,
				search: true,
			},
		],
	},
	{
		id: "guardian-1-decider",
		name: "Guardian 1 Decider",
		aliases: ["guardian-decider-latest"],
		aliasesAreVirtual: true,
		description:
			"Perplexity's decision model for cybersecurity. Reads logs, agent sessions or untrusted content, including images, and returns calibrated yes/no, choice and score answers with probabilities instead of generated text. Served via the /v1/decisions endpoint.",
		family: "perplexity",
		output: ["decision"],
		releasedAt: new Date("2026-12-15"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "guardian-1-decider",
				inputPrice: "0.02e-6",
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
	{
		id: "pplx-embed-v2-context-0.6b",
		name: "pplx-embed v2 Context 0.6B",
		description:
			"Perplexity's compact contextual embedding model for retrieval. 1024-dim output, shared embedding space with the 9B model at 1024 dims. Pass input_type `query` for search queries; inputs default to `document`.",
		family: "perplexity",
		output: ["embedding"],
		openWeights: true,
		releasedAt: new Date("2026-11-20"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "pplx-embed-v2-context-0.6b",
				inputPrice: "0.02e-6",
				outputPrice: "0",
				requestPrice: "0",
				contextSize: 32768,
				streaming: false,
				tools: false,
				jsonOutput: false,
				embeddings: true,
			},
		],
	},
	{
		id: "pplx-embed-v2-context-9b",
		name: "pplx-embed v2 Context 9B",
		description:
			"Perplexity's highest-quality contextual embedding model for retrieval. 2048-dim output by default, 1024 via dimensions (shared space with the 0.6B model). Pass input_type `query` for search queries; inputs default to `document`.",
		family: "perplexity",
		output: ["embedding"],
		openWeights: true,
		releasedAt: new Date("2026-11-20"),
		providers: [
			{
				providerId: "perplexity",
				externalId: "pplx-embed-v2-context-9b",
				inputPrice: "0.12e-6",
				outputPrice: "0",
				requestPrice: "0",
				contextSize: 32768,
				streaming: false,
				tools: false,
				jsonOutput: false,
				embeddings: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
