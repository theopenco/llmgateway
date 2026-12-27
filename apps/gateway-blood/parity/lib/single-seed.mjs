// Organizations with keys of their own for the providers behind /v1/rerank, /v1/ocr and /v1/search.

const PROVIDERS = [
	...["deepinfra", "cohere", "prime-intellect", "aws-bedrock"],
	...["mistral", "perplexity"],
];
const RERANKER = "qwen3-reranker-0.6b";
const keys = (columns = {}) =>
	PROVIDERS.map((provider) => ({ provider, ...columns }));

export const SINGLE_TENANTS = {
	single_own: { project: { mode: "api-keys" }, providerKeys: keys() },
	single_hybrid: { project: { mode: "hybrid" }, providerKeys: keys() },
	single_two: {
		project: { mode: "api-keys" },
		providerKeys: [
			...keys({ description: "first" }),
			...keys({ description: "second", sort_order: 1 }),
		],
	},
	single_address: {
		project: { mode: "api-keys" },
		providerKeys: keys({ base_url: "https://byok.parity.test/custom/v9///" }),
	},
	single_not_this_model: {
		project: { mode: "hybrid" },
		providerKeys: keys({ allowed_models: ["another"] }),
	},
	single_this_model: {
		project: { mode: "api-keys" },
		providerKeys: keys({
			allowed_models: [RERANKER, "mistral-ocr-latest", "perplexity-search"],
		}),
	},
	single_capped: {
		project: { mode: "api-keys" },
		providerKeys: keys({ max_rpm: 1 }),
	},
	single_odd_mode: { project: { mode: "other" } },
	single_retains: {
		org: { credits: "0", retention_level: "retain" },
		project: { mode: "api-keys" },
		providerKeys: keys(),
	},
	single_users: { project: { end_user_enabled: true } },
};
