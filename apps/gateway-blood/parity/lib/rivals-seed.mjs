// Organizations whose own providers serve models of the catalogue, which compete with its other providers.
import { FOUR, FOUR_PROVIDERS, models } from "./providers.mjs";
import { to } from "./routes-seed.mjs";

const custom = (name, columns) => ({
	provider: "custom",
	name,
	base_url: "http://127.0.0.1:{port}",
	...columns,
});
const CHEAP = { input_price: "0.00000001", output_price: "0.00000002" };
const DEAR = { input_price: "0.01", output_price: "0.02" };
const ABLE = {
	vision: true,
	tools: true,
	reasoning: true,
	json_output: true,
	audio: true,
};
/** What an organization says about its deployment of a model, of the first of its keys unless `at` names another. */
const offer = (tenant, columns, { at = 0, model = FOUR.id } = {}) => ({
	id: `parity-custom-${tenant}-${model}-${at}`,
	provider_key_id: `parity-provider-key-${tenant}${at || ""}`,
	model_name: model,
	...columns,
});

const POLICY = {
	provider_compliance_policy: JSON.stringify({
		enabled: true,
		allowedCountries: ["CH"],
	}),
};

/** Without `providerKeys` one own provider, `acme`; `offers` are the arguments of `offer`. */
const TENANTS = {
	cheap: { offers: [[{ ...CHEAP, ...ABLE }]] },
	cheap_own: { offers: [[{ ...CHEAP, ...ABLE }]], mode: "api-keys" },
	unsure: { offers: [[CHEAP]] },
	dear: { offers: [[{ ...DEAR, ...ABLE }]] },
	dear_own: { offers: [[{ ...DEAR, ...ABLE }]], mode: "api-keys" },
	dear_keyed: {
		offers: [[{ ...DEAR, ...ABLE }]],
		mode: "api-keys",
		keys: [custom("acme"), { provider: FOUR_PROVIDERS[1] }],
	},
	// A retry may go to any own provider, also to one that says nothing about the model, or has no address.
	dear_among: {
		offers: [[{ ...DEAR, ...ABLE }, { at: 1 }]],
		mode: "api-keys",
		keys: [
			custom("other", { custom_models_only: true }),
			custom("acme"),
			{ provider: FOUR_PROVIDERS[1] },
		],
	},
	dear_baseless: {
		offers: [[{ ...DEAR, ...ABLE }]],
		mode: "api-keys",
		keys: [custom("acme", { base_url: null }), { provider: FOUR_PROVIDERS[1] }],
	},
	dear_capped: {
		offers: [[{ ...DEAR, ...ABLE }]],
		mode: "api-keys",
		keys: [custom("acme", { max_rpm: 1 }), { provider: FOUR_PROVIDERS[1] }],
	},
	cheap_keyed: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		mode: "api-keys",
		keys: [custom("acme"), { provider: FOUR_PROVIDERS[1] }],
	},
	credits: { offers: [[{ ...CHEAP, ...ABLE }]], mode: "credits" },
	priced_per_request: { offers: [[{ request_price: "0.001", ...ABLE }]] },
	half_priced: { offers: [[{ input_price: "0.000001", ...ABLE }]] },
	unpriced: { offers: [[ABLE]] },
	free: { offers: [[{ input_price: "0", output_price: "0", ...ABLE }]] },
	inactive: { offers: [[{ ...CHEAP, status: "inactive" }]] },
	key_off: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		keys: [custom("acme", { status: "inactive" })],
	},
	key_elsewhere: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		keys: [custom("acme", { allowed_models: ["other"] })],
	},
	key_capped: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		keys: [custom("acme", { max_rpm: 1 })],
	},
	key_baseless: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		keys: [custom("acme", { base_url: null })],
	},
	small: {
		offers: [[{ ...CHEAP, ...ABLE, context_size: 8000, max_output: 50 }]],
	},
	large: {
		offers: [
			[{ ...CHEAP, ...ABLE, context_size: 9_000_000, max_output: 100_000 }],
		],
	},
	picky: {
		offers: [
			[
				{
					...CHEAP,
					...ABLE,
					supported_parameters: JSON.stringify(["temperature", "tools"]),
				},
			],
		],
	},
	unstreamed: { offers: [[{ ...CHEAP, ...ABLE, streaming: "false" }]] },
	cached: {
		offers: [[{ ...CHEAP, ...ABLE, cached_input_price: "0.000000001" }]],
	},
	// The second is cheaper, but both are ranked with the price of the one that is listed first.
	two: {
		keys: [custom("acme"), custom("beta")],
		offers: [
			[{ ...DEAR, ...ABLE }],
			[{ ...CHEAP, ...ABLE }, { at: 1 }],
			[{ ...CHEAP, ...ABLE }, { model: "gpt-4o-mini" }],
			[
				{ ...CHEAP, ...ABLE },
				{ model: "gpt-4o-mini", at: 1 },
			],
		],
	},
	two_unlike: {
		keys: [custom("acme"), custom("beta")],
		offers: [
			[{ ...CHEAP, tools: false, json_output: false }],
			[{ ...DEAR, ...ABLE }, { at: 1 }],
		],
	},
	several_models: {
		offers: [
			[{ ...CHEAP, ...ABLE }],
			[{ ...CHEAP, ...ABLE }, { model: "gpt-5-nano" }],
			[{ ...CHEAP, ...ABLE }, { model: "gpt-4o-mini" }],
			[{ ...CHEAP, ...ABLE }, { model: "claude-sonnet-4-5" }],
		],
	},
	failing: { offers: [[{ ...CHEAP, ...ABLE }]], mode: "api-keys" },
	failing_keyed: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		keys: [custom("acme"), { provider: FOUR_PROVIDERS[1] }],
	},
	refused_keyed: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		keys: [custom("acme"), { provider: FOUR_PROVIDERS[1] }],
	},
	only_own: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["allow_providers", { providers: ["custom:acme"] }]],
	},
	any_own: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["allow_providers", { providers: ["custom"] }]],
	},
	only_other_own: {
		keys: [custom("acme"), custom("beta")],
		offers: [[{ ...CHEAP, ...ABLE }], [{ ...DEAR, ...ABLE }, { at: 1 }]],
		rules: [["allow_providers", { providers: ["custom:beta"] }]],
	},
	no_own: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["deny_providers", { providers: ["custom"] }]],
	},
	not_this_own: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["deny_providers", { providers: ["custom:acme"] }]],
	},
	cheap_only: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["allow_pricing", { maxInputPrice: 0.00000005 }]],
	},
	no_dear: {
		offers: [[{ ...DEAR, ...ABLE }]],
		rules: [["allow_pricing", { maxInputPrice: 0.00001 }]],
	},
	not_the_model: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["deny_models", { models: [`acme/${FOUR.id}`] }]],
	},
	nobody: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rules: [["allow_providers", { providers: ["openai"] }]],
	},
	restricted: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		org: {
			provider_access_restriction: JSON.stringify({
				mode: "deny",
				providers: [FOUR_PROVIDERS[0]],
				models: [],
				mappings: [],
			}),
		},
	},
	restricted_to_own: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		org: {
			provider_access_restriction: JSON.stringify({
				mode: "allow",
				providers: ["custom"],
				models: [],
				mappings: [],
			}),
		},
	},
	limited: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		rateLimits: [{ provider: "custom", model: FOUR.id, max_rpm: 1 }],
	},
	policed: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		org: POLICY,
		keys: [
			custom("acme", {
				compliance_attestation: JSON.stringify({
					apiTraining: false,
					promptLogging: false,
					retentionPeriod: "0 days",
					soc2: 2,
					headquarters: "CH",
				}),
			}),
		],
	},
	policed_silent: { offers: [[{ ...CHEAP, ...ABLE }]], org: POLICY },
	policed_by_name: {
		offers: [[{ ...CHEAP, ...ABLE }]],
		org: {
			provider_compliance_policy: JSON.stringify({
				enabled: true,
				blockedProviders: ["custom:acme", FOUR_PROVIDERS[0]],
			}),
		},
	},
	no_feature: { offers: [[{ ...CHEAP, ...ABLE }]], features: [] },
};

/** The models `auto` chooses among, cheapest first, one that thinks, and one everybody has given up. */
const HAIKU = "claude-haiku-4-5";
const SONNET = "claude-sonnet-4-6";
const THINKER = "gpt-5-mini";
const RETIRED = "gpt-4o-search-preview";
const HERS = { model: HAIKU };
/** One that several providers of the catalogue have given up. */
export const GIVEN_UP = models.find(
	({ family, output, providers }) =>
		family === "openai" &&
		(!output || output.includes("text")) &&
		providers.every(
			({ deactivatedAt }) => deactivatedAt && deactivatedAt < new Date(),
		) &&
		providers.length > 1,
);
const SWORN = custom("acme", {
	compliance_attestation: JSON.stringify({
		apiTraining: false,
		promptLogging: false,
		retentionPeriod: "0 days",
		soc2: 2,
		headquarters: "CH",
	}),
});
const policy = (rules) => ({
	provider_compliance_policy: JSON.stringify({ enabled: true, ...rules }),
});
const smartly = (models, classifier = "none") => ({
	smart_routing_config: JSON.stringify({ classifier, models }),
});
const BOTH_KEYS = [custom("acme"), custom("beta")];

/** The same for requests that leave the model to `auto`, `smart` or a dynamic route. */
const CHOOSING = {
	// For the listings of carriers: no model of its own.
	listed: { offers: [] },
	listed_credits: { offers: [], mode: "credits", keys: [] },
	listed_own: {
		offers: [],
		mode: "api-keys",
		keys: [{ provider: "anthropic" }, { provider: "openai" }],
	},
	listed_keyed: { offers: [], keys: [{ provider: "anthropic" }] },
	listed_retired: { offers: [], org: smartly([GIVEN_UP.id]) },
	cheap: { offers: [[{ ...CHEAP, ...ABLE }, HERS]] },
	cheap_own: { offers: [[{ ...CHEAP, ...ABLE }, HERS]], mode: "api-keys" },
	dear: { offers: [[{ ...DEAR, ...ABLE }, HERS]] },
	dear_own: { offers: [[{ ...DEAR, ...ABLE }, HERS]], mode: "api-keys" },
	keyed: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		keys: [custom("acme"), { provider: "anthropic" }],
	},
	keyed_own: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		mode: "api-keys",
		keys: [custom("acme"), { provider: "anthropic" }],
	},
	dear_keyed: {
		offers: [[{ ...DEAR, ...ABLE }, HERS]],
		mode: "api-keys",
		keys: [custom("acme"), { provider: "anthropic" }],
	},
	other_model: { offers: [[{ ...CHEAP, ...ABLE }, { model: SONNET }]] },
	every_model: {
		offers: [
			[{ ...DEAR, ...ABLE }, HERS],
			[{ ...CHEAP, ...ABLE }, { model: SONNET }],
			[{ ...CHEAP, ...ABLE }, { model: THINKER }],
		],
		keys: BOTH_KEYS,
	},
	two: {
		offers: [
			[{ ...DEAR, ...ABLE }, HERS],
			[
				{ ...CHEAP, ...ABLE },
				{ ...HERS, at: 1 },
			],
		],
		keys: BOTH_KEYS,
	},
	thinker: { offers: [[{ ...CHEAP, ...ABLE }, { model: THINKER }]] },
	unsure: { offers: [[CHEAP, HERS]] },
	small: { offers: [[{ ...CHEAP, ...ABLE, context_size: 3000 }, HERS]] },
	unpriced: { offers: [[ABLE, HERS]] },
	zero: { offers: [[{ input_price: "0", output_price: "0", ...ABLE }, HERS]] },
	cache_priced: {
		offers: [
			[
				{
					...CHEAP,
					...ABLE,
					cached_input_price: "0.000000001",
					cache_write_input_price: "0.0000000125",
				},
				HERS,
			],
		],
		org: smartly([HAIKU, THINKER, SONNET], "jev"),
	},
	retired: {
		offers: [[{ ...CHEAP, ...ABLE }, { model: RETIRED }]],
		org: smartly([RETIRED]),
		auto: RETIRED,
	},
	retired_unpriced: {
		offers: [[ABLE, { model: RETIRED }]],
		org: smartly([RETIRED]),
		auto: RETIRED,
	},
	credits: { offers: [[{ ...CHEAP, ...ABLE }, HERS]], mode: "credits" },
	key_off: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		keys: [custom("acme", { status: "inactive" })],
	},
	key_capped: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		keys: [custom("acme", { max_rpm: 1 })],
	},
	key_baseless: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		keys: [custom("acme", { base_url: null })],
	},
	limited: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		rateLimits: [{ provider: "custom", model: HAIKU, max_rpm: 1 }],
	},
	only_own: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		rules: [["allow_providers", { providers: ["custom:acme", "llmgateway"] }]],
	},
	only_name: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		rules: [["allow_models", { models: [`acme/${HAIKU}`, "auto", "smart"] }]],
	},
	no_own: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		rules: [["deny_providers", { providers: ["custom"] }]],
	},
	not_anthropic: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		rules: [["deny_providers", { providers: ["anthropic"] }]],
	},
	restricted: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		org: {
			provider_access_restriction: JSON.stringify({
				mode: "deny",
				providers: ["anthropic"],
				models: [],
				mappings: [],
			}),
		},
	},
	policed: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		org: policy({ allowedCountries: ["CH"] }),
		keys: [SWORN],
	},
	policed_silent: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		org: policy({ allowedCountries: ["CH"] }),
	},
	policed_by_name: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		org: policy({ blockedProviders: ["custom:acme"] }),
	},
	policed_name: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		org: policy({ blockedModels: ["auto", "smart"] }),
	},
	policed_model: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		org: policy({ blockedModels: [HAIKU] }),
	},
	failing: {
		offers: [[{ ...CHEAP, ...ABLE }, HERS]],
		keys: [custom("acme"), { provider: "anthropic" }],
	},
};
/** Where the dynamic routes of these organizations end. */
const ROUTES = (auto = HAIKU) => ({
	plain: to(auto),
	named: to(auto, ["anthropic", "custom:acme"]),
	"by-name": to(auto, ["acme"]),
	"any-own": to(auto, ["custom", "anthropic"]),
	"other-own": to(auto, ["beta"]),
	others: to(auto, ["anthropic"]),
	thinker: to(THINKER),
	sonnet: to(SONNET),
	retired: to(GIVEN_UP.id),
	cloud: to(auto, ["aws-bedrock"]),
});

Object.assign(
	TENANTS,
	Object.fromEntries(
		Object.entries(CHOOSING).map(([short, { auto, org, ...rest }]) => [
			`auto_${short}`,
			{
				...rest,
				routes: ROUTES(auto),
				features: ["advanced_routing"],
				org: { ...smartly([HAIKU, THINKER, SONNET]), ...org },
			},
		]),
	),
);

// Several of one organization that fail at once, and a name that belonged to a key that is gone.
Object.assign(TENANTS, {
	name_again: {
		keys: [custom("acme", { status: "deleted" }), custom("acme")],
		offers: [[{ ...DEAR, ...ABLE }], [{ ...CHEAP, ...ABLE }, { at: 1 }]],
	},
	three_failing: {
		keys: [
			custom("acme"),
			custom("beta"),
			custom("gamma"),
			{ provider: FOUR_PROVIDERS[1] },
		],
		offers: [
			[{ ...CHEAP, ...ABLE }],
			[{ ...CHEAP, ...ABLE }, { at: 1 }],
			[{ ...DEAR, ...ABLE }, { at: 2 }],
		],
	},
	three_alone: {
		mode: "api-keys",
		keys: [custom("acme"), custom("beta"), custom("gamma")],
		offers: [
			[{ ...CHEAP, ...ABLE }],
			[{ ...CHEAP, ...ABLE }, { at: 1 }],
			[{ ...DEAR, ...ABLE }, { at: 2 }],
		],
	},
});

export const RIVAL_TENANTS = Object.fromEntries(
	Object.entries(TENANTS).map(
		([
			short,
			{
				offers,
				mode = "hybrid",
				keys = [custom("acme")],
				features = ["custom_providers"],
				org,
				...rest
			},
		]) => {
			const name = `rival_${short}`;
			return [
				name,
				{
					...rest,
					org: {
						plan: "enterprise",
						retention_level: "none",
						enterprise_features: features,
						...org,
					},
					project: { mode },
					providerKeys: keys,
					customModels: offers.map(([columns, more]) =>
						offer(name, columns, more),
					),
				},
			];
		},
	),
);
