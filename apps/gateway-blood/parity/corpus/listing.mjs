// listing/*: which models a caller is shown (`/v1/models`, the AI SDK's `/config`), what is left of a key and its
// organization (`/v1/key`, `/v1/credits`), and the pages that are the same for everybody.
import { casesWith } from "../lib/cases.mjs";
import { FOUR, FOUR_PROVIDERS } from "../lib/providers.mjs";
import { hashToken, orgId, upsert } from "../lib/seed.mjs";

const { call } = casesWith({ env: "openai" });
const { call: inEurope } = casesWith({ env: "eu" });
const get = (name, path, options = {}) =>
	call(`listing/${name}`, { method: "GET", path, ...options });
const MODELS = "/v1/models";
const CONFIG = "/v4/ai/config";
const nobody = { headers: { Authorization: null } };

// Everybody's list ---------------------------------------------------------------------------------

get("public", MODELS, nobody);
get("public-mapped", `${MODELS}?mapped=true`, { ...nobody, coldOnly: true });
get("public-everything", `${MODELS}?include_deactivated=true&mapped=true`, {
	...nobody,
	coldOnly: true,
});
get("public-strict", `${MODELS}?exclude_deprecated=true&no_training=true`, {
	...nobody,
	coldOnly: true,
});
for (const [name, query] of [
	["off", "?mapped=false&no_training="],
	["escaped", "?%6dapped=%74rue"],
	["restricted", "?include_restricted=true"],
	["unknown", "?a=1&mapped"],
]) {
	get(`query-${name}`, `${MODELS}${query}`, { ...nobody, coldOnly: true });
}
for (const [name, query] of [
	["twice", "?mapped=true&mapped=true"],
	["twice-both", "?no_training=a&mapped=1&no_training=b&mapped=2"],
]) {
	get(`query-${name}`, `${MODELS}${query}`, { ...nobody, expect: 400 });
}
call("listing/head", { method: "HEAD", path: MODELS, ...nobody });
get("one-model", `${MODELS}/${FOUR.id}`, { expect: 404 });
get("slash", `${MODELS}/`, { expect: 404 });

// Customers ----------------------------------------------------------------------------------------

const asking = [
	["models", MODELS],
	["config", CONFIG],
	["key", "/v1/key"],
	["credits", "/v1/credits"],
];
/** Who has a list of their own. The others are refused, each in the words of its endpoint. */
const LISTED = [
	...["t01", "hybrid", "hybridbyok", "byok", "apikeysmode", "enterprise"],
	...["iamallow", "iamdeny", "iamprovider", "nocredits", "keylimit"],
	...["projectspent", "keyperiod", "developer", "teamin", "unicode"],
	...["dev_fresh", "dev_day", "dev_week", "dev_ended", "dev_legacy"],
	...["dev_hybrid", "chat_starter", "chat_plus", "free_paidonly"],
	...["iam_team_allow_providers_passes", "iam_member_deny_pricing_stops"],
	...["iam_key_allow_pricing_passes", "iam_key_allow_ip_cidrs_passes"],
	...["free_freeonly", "orgoff"],
];
const REFUSED = {
	keyoff: 401,
	keydeleted: 401,
	keyexpired: 401,
	orgdeleted: 410,
	projectdeleted: 410,
	outsider: 403,
	developerout: 403,
};
for (const tenant of LISTED) {
	for (const [name, path] of asking) {
		get(`${tenant}/${name}`, path, {
			tenant,
			coldOnly: tenant !== "t01" && tenant !== "hybridbyok",
		});
	}
	get(`${tenant}/mapped`, `${MODELS}?mapped=true`, { tenant, coldOnly: true });
}
for (const [tenant, expect] of Object.entries(REFUSED)) {
	for (const [name, path] of asking) {
		get(`${tenant}/${name}`, path, { tenant, expect, coldOnly: true });
	}
}
for (const [name, path] of asking) {
	get(`stopped-address/${name}`, path, {
		tenant: "iam_key_deny_ip_cidrs_stops",
		coldOnly: true,
	});
	for (const [who, headers] of Object.entries({
		"no-key": { Authorization: null },
		basic: { Authorization: "Basic x" },
		unknown: { Authorization: "Bearer nobody" },
		"other-header": { Authorization: null, "x-api-key": "parity-token-t02" },
		"both-headers": { "x-api-key": "nobody" },
	})) {
		get(`${who}/${name}`, path, { tenant: "t02", headers, coldOnly: true });
	}
	call(`listing/posted/${name}`, { path, body: {}, expect: 404 });
	call(`listing/head/${name}`, { method: "HEAD", path, coldOnly: true });
}
for (const version of ["v1", "v2", "v3", "v5"]) {
	get(`config-of-${version}`, `/${version}/ai/config`, { coldOnly: true });
}

// What an organization, a carrier or an end user adds ----------------------------------------------

const stamps = {
	created_at: "2026-01-02 03:04:05.6789",
	updated_at: "2026-01-02 03:04:05.6789",
};
/** Rows for one case. They go again in the opposite order, as they refer to each other. */
const withRows = (rows) => ({
	before: async (_redis, database) => {
		for (const [table, row] of rows) {
			await database.query(upsert(table, { ...stamps, ...row }));
		}
	},
	after: async (_redis, database) => {
		for (const [table, row] of rows.toReversed()) {
			await database.query(`delete from "${table}" where id = $1`, [row.id]);
		}
	},
});
const own = (id, tenant, row) => [
	"provider_key",
	{
		id: `parity-own-${id}`,
		organization_id: orgId(tenant),
		provider: "custom",
		token_masked: "sk-•••",
		token_hash: `hash-own-${id}`,
		token_ciphertext: "none",
		...row,
	},
];
const model = (id, key, tenant, row = {}) => [
	"custom_model",
	{
		id: `parity-custom-${id}`,
		provider_key_id: `parity-own-${key}`,
		organization_id: orgId(tenant),
		model_name: id,
		...row,
	},
];
const customs = (tenant) => [
	own("acme", tenant, {
		name: "acme",
		base_url: "https://own.example/v1",
		compliance_attestation: JSON.stringify({ apiTraining: false, soc2: 2 }),
	}),
	own("plain", tenant, { name: "plain", base_url: "https://own.example/v1" }),
	model("ours", "acme", tenant, {
		display_name: 'Ours "1"',
		input_price: "0.000001",
		output_price: "2e-6",
		cached_input_price: "0",
		context_size: 1000,
		max_output: 2000,
		streaming: "only",
		vision: true,
		tools: true,
		supported_parameters: JSON.stringify(["temperature"]),
	}),
	model(FOUR.id, "plain", tenant, { json_output: true, reasoning: true }),
];
const views = [
	["models", MODELS],
	["mapped", `${MODELS}?mapped=true&no_training=true`],
	["config", CONFIG],
];
for (const tenant of ["hybrid", "byok", "t03", "dev_hybrid"]) {
	for (const [name, path] of views) {
		get(`customs/${tenant}/${name}`, path, {
			tenant,
			...withRows(customs(tenant)),
			coldOnly: tenant !== "hybrid",
		});
	}
}

const listed = (id, provider, row = {}) => [
	"model_provider_mapping",
	{
		id: `parity-listed-${id}`,
		model_id: FOUR.id,
		provider_id: provider,
		external_id: "listed",
		source: "airside",
		streaming: true,
		...row,
	},
];
const carried = [
	["provider", { id: "parity-cloud", name: "Cloud", description: "" }],
	[
		"model",
		{
			id: "parity-carried",
			name: "Carried",
			description: "Only here",
			family: "parity",
			released_at: "2026-02-03 04:05:06.789",
		},
	],
	["provider_company", { id: "parity-company", name: "Parity Cloud" }],
	[
		"provider_claim",
		{
			id: "parity-claim",
			provider_company_id: "parity-company",
			provider_id: "parity-cloud",
			matched_domain: "cloud.example",
			kind: "custom",
			status: "active",
			custom_name: "Parity Cloud",
			custom_base_url: "https://cloud.example/v1",
			api_training: false,
		},
	],
	listed("new", "parity-cloud", {
		model_id: "parity-carried",
		input_price: "0.0000015",
		output_price: "0.000003",
		context_size: 5000,
		max_output: 9000,
		max_temperature: 1.5,
	}),
	listed("place", "parity-cloud", {
		model_id: "parity-carried",
		region: "mars",
		input_price: "0.1",
	}),
	listed("replaced", FOUR_PROVIDERS[0], { input_price: "0.000009" }),
	listed("gone", FOUR_PROVIDERS[1], { status: "inactive" }),
	[
		"discount",
		{
			id: "parity-listed-discount",
			provider: "parity-cloud",
			discount_percent: "0.35",
		},
	],
];
for (const [name, path] of views) {
	get(`carriers/${name}`, path, withRows(carried));
	get(`carriers/public-${name}`, path, { ...nobody, ...withRows(carried) });
}

/** An end user of tenant t04, with a token of their own. */
const guest = (mode, session = {}, project = "parity-project-guests") => [
	[
		"project",
		{
			id: project,
			name: "Guests",
			organization_id: orgId("t04"),
			end_user_enabled: true,
			mode: "hybrid",
			allowed_origins: JSON.stringify(["https://shop.example"]),
		},
	],
	[
		"end_customer",
		{
			id: "parity-guest",
			organization_id: orgId("t04"),
			project_id: project,
			external_id: "guest",
			mode,
		},
	],
	[
		"wallet",
		{
			id: "parity-purse",
			organization_id: orgId("t04"),
			project_id: project,
			end_customer_id: "parity-guest",
			balance: "3",
			mode,
		},
	],
	[
		"api_key",
		{
			id: "parity-guest-key",
			project_id: project,
			created_by: "parity-user-t04",
			description: "Guests",
			key_type: "end_user_customer",
			end_customer_wallet_id: "parity-purse",
			token_hash: "hash-guest-key",
			token_masked: "•••",
		},
	],
	[
		"end_user_session",
		{
			id: "parity-session",
			organization_id: orgId("t04"),
			project_id: project,
			end_customer_id: "parity-guest",
			wallet_id: "parity-purse",
			created_by: "parity-user-t04",
			token_hash: hashToken("es_parity"),
			expires_at: "2099-01-01 00:00:00",
			...session,
		},
	],
];
const token = { Authorization: "Bearer es_parity" };
for (const [who, rows, headers = {}] of [
	["live", guest("live")],
	["test", guest("test")],
	[
		"some-models",
		guest("live", { scope: JSON.stringify({ models: [FOUR.id] }) }),
	],
	["over", guest("live", { expires_at: "2026-01-01 00:00:00" })],
	["shop", guest("live"), { Origin: "https://shop.example" }],
	["elsewhere", guest("live"), { Origin: "https://other.example" }],
]) {
	for (const [name, path] of asking) {
		get(`guest-${who}/${name}`, path, {
			tenant: "t04",
			headers: { ...token, ...headers },
			coldOnly: true,
			...withRows(rows),
		});
	}
}

const policies = {
	training: { blockApiTraining: true },
	soc2: { requireSoc2Type2: true, blockPromptLogging: true },
	lists: { allowedModels: [FOUR.id], blockedProviders: [FOUR_PROVIDERS[0]] },
};
for (const [name, policy] of Object.entries(policies)) {
	const columns = { provider_compliance_policy: { enabled: true, ...policy } };
	for (const [view, path] of views) {
		get(`policy-${name}/${view}`, path, {
			tenant: "invalidate",
			coldOnly: true,
			before: async (_redis, database) =>
				await database.query(
					`update "organization" set provider_compliance_policy = $1, plan = 'enterprise' where id = $2`,
					[
						JSON.stringify(columns.provider_compliance_policy),
						orgId("invalidate"),
					],
				),
			after: async (_redis, database) =>
				await database.query(
					`update "organization" set provider_compliance_policy = null, plan = 'free' where id = $1`,
					[orgId("invalidate")],
				),
		});
	}
}

// The EU --------------------------------------------------------------------------------------------

for (const tenant of ["t01", "hybridbyok"]) {
	for (const [name, path] of views) {
		inEurope(`listing/eu/${tenant}-${name}`, {
			method: "GET",
			path,
			tenant,
			coldOnly: true,
		});
	}
}

// Pages ---------------------------------------------------------------------------------------------

for (const [name, path] of [
	["json", "/json"],
	["openapi", "/openapi.json"],
	["docs", "/docs"],
	["robots", "/robots.txt"],
	["security", "/.well-known/security.txt"],
]) {
	get(`page/${name}`, path, { ...nobody, coldOnly: true });
	call(`listing/page/${name}-head`, {
		method: "HEAD",
		path,
		...nobody,
		coldOnly: true,
	});
}
