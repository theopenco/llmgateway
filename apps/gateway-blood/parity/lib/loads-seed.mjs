// Tenants for tools that are added in the middle of a chat, and the models those cases ask for.
import { textRoutes } from "./providers.mjs";

/** Claude at four providers, of which the first two take a tool in place. */
export const CLAUDE = "claude-sonnet-5-5";
/** Gemini at Google's two, of which the first does so over the Interactions API. */
export const GEMINI = "gemini-3.8-flash";
/** One that OpenAI serves over its Responses API. */
export const GPT = textRoutes.find(
	({ provider, model, mapping }) =>
		provider === "openai" &&
		mapping.supportsResponsesApi &&
		mapping.tools &&
		!model.stability,
).model.id;
/** One no provider can add tools to in place. */
export const FIXED = "claude-haiku-4-5";

const AZURE = {
	provider: "azure-anthropic",
	options: { azure_anthropic_resource: "customer-resource" },
};
const VERTEX = {
	provider: "google-vertex",
	options: { google_vertex_project_id: "customer-project" },
};
const KEY_SETS = {
	anthropic: [{ provider: "anthropic" }],
	azure: [AZURE],
	bedrock: [{ provider: "aws-bedrock" }],
	two: [
		{ provider: "anthropic", description: "first" },
		{ provider: "anthropic", description: "second", sort_order: 1 },
	],
	both: [{ provider: "aws-bedrock" }, { provider: "anthropic" }],
	google: [{ provider: "google-ai-studio" }],
	vertex: [VERTEX],
	googles: [VERTEX, { provider: "google-ai-studio" }],
	hosted: [
		{
			provider: "google-ai-studio",
			base_url: "https://byok.parity.test/custom/v9",
		},
	],
	openai: [{ provider: "openai" }],
	capped: [{ provider: "anthropic", max_rpm: 1 }, { provider: "aws-bedrock" }],
};
export const LOADS_KEY_SETS = Object.keys(KEY_SETS);

/** One request a minute, the usual cap of these cases, which run with `warmUp`. */
const limited = (...providers) => ({
	rateLimits: providers.map(([provider, columns]) => ({
		provider,
		model: null,
		max_rpm: 1,
		...columns,
	})),
});
const LIMITS = {
	anthropic: limited(["anthropic"]),
	claudes: limited(["anthropic"], ["azure-anthropic"]),
	bedrock: limited(["aws-bedrock"]),
	all: limited(
		["anthropic"],
		["azure-anthropic"],
		["aws-bedrock"],
		["vertex-anthropic"],
	),
	soft: limited(
		["anthropic", { mode: "soft" }],
		["azure-anthropic", { mode: "soft" }],
	),
	lax: limited(["anthropic", { mode: "lax" }], ["azure-anthropic"]),
	google: limited(["google-ai-studio"]),
	googles: limited(["google-ai-studio"], ["google-vertex"]),
	openai: limited(["openai"]),
};
export const LOADS_LIMITS = Object.keys(LIMITS);

const smartly = (classifier, models) => ({
	org: { smart_routing_config: JSON.stringify({ classifier, models }) },
});
const policed = (rules) => ({
	org: {
		provider_compliance_policy: JSON.stringify({ enabled: true, ...rules }),
	},
});

const to = (model, providers) => ({
	graph: {
		entry: "only",
		nodes: [
			{ id: "only", type: "model", model, ...(providers && { providers }) },
		],
	},
});
const ROUTES = {
	claude: to(CLAUDE),
	bedrock: to(CLAUDE, ["aws-bedrock"]),
	mixed: to(CLAUDE, ["aws-bedrock", "anthropic"]),
	gemini: to(GEMINI),
	vertex: to(GEMINI, ["google-vertex"]),
	gpt: to(GPT),
	fixed: to(FIXED),
};
export const LOADS_ROUTES = Object.keys(ROUTES);

const named = (prefix, tenants) =>
	Object.fromEntries(
		Object.entries(tenants).map(([name, tenant]) => [
			`${prefix}_${name}`,
			tenant,
		]),
	);

export const LOADS_TENANTS = {
	...named(
		"loads_byok",
		Object.fromEntries(
			Object.entries(KEY_SETS).map(([name, providerKeys]) => [
				name,
				{ project: { mode: "api-keys" }, providerKeys },
			]),
		),
	),
	...named(
		"loads_hybrid",
		Object.fromEntries(
			Object.entries(KEY_SETS).map(([name, providerKeys]) => [
				name,
				{ project: { mode: "hybrid" }, providerKeys },
			]),
		),
	),
	...named("loads_limit", LIMITS),
	loads_smart: smartly("jev", [FIXED, "gemini-3.6-flash", CLAUDE, GEMINI, GPT]),
	loads_smart_none: smartly("none", [FIXED, CLAUDE, GEMINI]),
	loads_smart_google: smartly("jev", [FIXED, GEMINI]),
	loads_smart_fixed: smartly("jev", [FIXED, "gemini-3.6-flash"]),
	loads_barred: policed({ blockedProviders: ["anthropic", "azure-anthropic"] }),
	loads_only: policed({ allowedProviders: ["aws-bedrock", "google-vertex"] }),
	loads_denied: { rules: [["deny_providers", { providers: ["anthropic"] }]] },
	loads_caching: {
		project: { caching_enabled: true, cache_duration_seconds: 60 },
	},
	loads_quiet: { org: { retention_level: "none" } },
	loads_kept: {},
	loads_routes: {
		routes: ROUTES,
		org: {
			plan: "enterprise",
			retention_level: "none",
			enterprise_features: ["advanced_routing"],
		},
	},
};
