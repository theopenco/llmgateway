// Goldens for src/listing*.blood: what the compiled gateway lists for whom, over rows made up here instead of a database.
// The Redis of generate.sh is emptied for each case. testdata/listing.json has some models only, so that the test does not
// change with every new one; the generator compares nothing itself.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mock } from "node:test";

// As on the hosted gateway, which takes no address of customers for a provider of the catalogue.
process.env.ALLOW_PROVIDER_BASE_URL_OVERRIDE = "false";

import { listing } from "../../scripts/export/listing.mjs";
import { describe as describePlans } from "../../scripts/export/plans.mjs";
import { describeProvider } from "../../scripts/export/rules.mjs";

/** LISTING_FULL: a folder for the whole answers, to look at when a digest differs. */
const { WT, TESTDATA, LISTING_FULL } = process.env;
process.env.LOG_LEVEL = "fatal";
process.env.HOSTED = "true";
process.env.CLIENT_IP_HEADER = "x-forwarded-for";
const dist = async (path) => await import(`${WT}/${path}`);
const { pool } = await dist("packages/db/dist/db.js");
const { app } = await dist("apps/gateway/dist/app.js");
const { redisClient } = await dist("packages/cache/dist/index.js");
const { models, providers } = await dist("packages/models/dist/index.js");
const schema = await dist("packages/db/dist/schema.js");
const { getTableConfig } = createRequire(`${WT}/packages/db/package.json`)(
	"drizzle-orm/pg-core",
);

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const STAMP = "2026-01-02 03:04:05.678901";

// The database: rows by table, answered in the order of the columns of a statement.
const tables = new Map(
	Object.values(schema)
		.filter(
			(value) =>
				value &&
				typeof value === "object" &&
				Symbol.for("drizzle:IsDrizzleTable") in value,
		)
		.map((table) => [getTableConfig(table).name, getTableConfig(table)]),
);
/** A row with every column, made of its defaults. */
function row(table, values) {
	const found = {};
	for (const column of tables.get(table).columns) {
		found[column.name] =
			Array.isArray(column.default) ||
			(column.default !== undefined && typeof column.default !== "object")
				? column.default
				: column.notNull && column.columnType.includes("Timestamp")
					? STAMP
					: null;
	}
	for (const name of Object.keys(values)) {
		if (!(name in found)) {
			throw new Error(`${table} has no ${name}`);
		}
	}
	return { ...found, ...values };
}
let world = {};
let asked = new Map();
pool.query = async (config, values) => {
	const text = config.text ?? config;
	const [, columns, table] = text.match(/^select (.*?) from "(\w+)"/s) ?? [];
	if (!table) {
		throw new Error(`unexpected statement ${text}`);
	}
	const names = [...columns.matchAll(/(?:"(\w+)"\.)?"(\w+)"(?:,|$)/g)].map(
		([, owner, name]) => [owner ?? table, name],
	);
	const joined = [...text.matchAll(/ inner join "(\w+)"/g)].map(
		([, name]) => name,
	);
	const rows = (world[table] ?? [])
		.filter((item) => joined.every((name) => item[name]))
		.map((item) =>
			names.map(([owner, name]) => {
				const from = owner === table && !item[table] ? item : item[owner];
				return from ? (from[name] ?? null) : null;
			}),
		);
	asked.set([table, ...joined.slice(0, 1)].join("+"), rows);
	return {
		rows: structuredClone(rows),
		fields: [],
		rowCount: rows.length,
		values,
	};
};

// Carriers, keys, models of organizations.
const listed = (
	model,
	provider,
	{ region = null, carrier, ...mapping } = {},
	own = {},
) => ({
	model: row("model", {
		...{ id: model, name: `Listed ${model}`, family: "listed" },
		...{ description: 'A "listed" one', released_at: "2025-05-06 07:08:09" },
		...{ aliases: [], output: ["text"], ...own },
	}),
	model_provider_mapping: row("model_provider_mapping", {
		...{ id: `${model}-${provider}`, model_id: model, provider_id: provider },
		...{ external_id: `x-${model}`, source: "airside", region, ...mapping },
	}),
	provider_claim: carrier ?? {
		status: null,
		kind: null,
		custom_base_url: null,
	},
});
const DOOR = {
	status: "active",
	kind: "custom",
	custom_base_url: "https://carrier.example/v1",
};
const priced = {
	input_price: "0.0000011",
	output_price: "2.5e-6",
	streaming: true,
};
const byId = (id) => models.find((model) => model.id === id);
const active = ({ deactivatedAt, deprecatedAt }) =>
	!deactivatedAt && !deprecatedAt;
/** The first mapping like this, with its model. */
function find(test) {
	for (const model of models) {
		const mapping = model.providers.find(
			(one) => active(one) && test(one, model),
		);
		if (mapping) {
			return [model.id, mapping.providerId];
		}
	}
	throw new Error("no such mapping");
}
const bedrock = find(
	({ providerId, regions }) =>
		providerId === "aws-bedrock" && regions?.some(({ id }) => id === "global"),
);
const tiered = find(({ pricingTiers, maxOutput }) => pricingTiers && maxOutput);
const forced = find(({ webSearchForcedOnly }) => webSearchForcedOnly);
const cached = find(({ cachedInputPrice, tools }) => cachedInputPrice && tools);
const aliased = models.find(
	({ aliases, aliasesAreVirtual }) => aliases?.length && !aliasesAreVirtual,
);
const virtual = models.find(({ aliasesAreVirtual }) => aliasesAreVirtual);
const own = find(
	({ providerId }) =>
		providers.find(({ id }) => id === providerId).ownKeyDataPolicy
			?.apiTraining === true,
);
const carriers = [
	listed("carrier-only", "acme", {
		...priced,
		carrier: DOOR,
		context_size: 1000,
		max_output: 5000,
		max_temperature: 1.5,
	}),
	listed("carrier-only", "beta", {
		...priced,
		carrier: DOOR,
		deprecated_at: "2026-12-01 00:00:00",
		deactivated_at: "2026-12-24 01:02:03.4567",
	}),
	listed("carrier-gone", "acme", { carrier: DOOR, status: "inactive" }),
	listed("carrier-shut", "nobody", {}),
	listed(...bedrock, {
		...priced,
		cached_input_price: "3E-7",
		context_size: 90000,
	}),
	listed(...bedrock, { region: "global", input_price: "0.000001" }),
	listed(...bedrock, {
		region: "eu",
		input_price: "0.000001",
		output_price: "7.0",
	}),
	listed(...bedrock, {
		region: "us",
		output_price: "1e-6",
		deactivated_at: "2026-12-19 00:00:00",
	}),
	listed(...bedrock, { region: "", input_price: "5" }),
	listed(...tiered, {
		...priced,
		supported_parameters: ["temperature"],
		quantization: "fp8",
		vision: true,
		reasoning: false,
		reasoning_efforts: ["low", "high"],
		supported_tool_choices: [],
		json_output: true,
	}),
	listed(...forced, {
		...priced,
		web_search: true,
		web_search_format: "web_search_tool",
		decisions: true,
	}),
	listed(cached[0], cached[1], { status: "inactive" }),
	listed(
		aliased.aliases[0],
		"acme",
		{ ...priced, carrier: DOOR },
		{
			aliases: ["another"],
			output: ["text", "image"],
			free: true,
			image_input_required: true,
			stability: "beta",
		},
	),
];
const claims = [
	row("provider_claim", {
		provider_id: "acme",
		kind: "custom",
		status: "active",
		custom_name: 'Acme "Cloud"',
		custom_base_url: "https://carrier.example/v1",
		api_training: false,
		prompt_logging: false,
		retention_period: "0 days",
		soc2: 2,
		headquarters: "US",
	}),
	row("provider_claim", {
		provider_id: "beta",
		kind: "custom",
		status: "active",
		custom_base_url: "https://beta.example/v1",
		api_training: true,
	}),
	row("provider_claim", {
		provider_id: bedrock[1],
		kind: "catalogue",
		status: "active",
		gdpr: false,
		soc2: 0,
	}),
];
const key = (id, provider, values = {}) =>
	row("provider_key", {
		id,
		provider,
		organization_id: "org",
		token_ciphertext: "c",
		token_masked: "m",
		status: "active",
		...values,
	});
const custom = (id, provider_key_id, values = {}) =>
	row("custom_model", {
		id,
		provider_key_id,
		organization_id: "org",
		model_name: id,
		status: "active",
		...values,
	});
const customs = {
	provider_key: [
		key("k1", "custom", {
			name: "acme-own",
			base_url: "https://own.example",
			compliance_attestation: {
				apiTraining: false,
				soc2: 2,
				headquarters: "DE",
			},
		}),
		key("k2", "custom", { name: "plain", base_url: "https://own.example" }),
		key("k3", cached[1]),
		key("k4", own[1], { allowed_models: [own[0]] }),
		key("k5", tiered[1], { base_url: "https://elsewhere.example" }),
	],
	custom_model: [
		custom("own-model", "k1", {
			display_name: "Own <Model>",
			input_price: "0.1",
			output_price: "0.2",
			context_size: 5,
			max_output: 9,
			vision: true,
			tools: false,
			json_output: true,
			streaming: "only",
			supported_parameters: ["top_p"],
			request_price: "0",
		}),
		custom("bare", "k2"),
		custom("gpt-5-of-ours", "k2", { streaming: "false", display_name: "" }),
		custom(cached[0], "k1", {
			cached_input_price: "0",
			tools: true,
			reasoning: true,
			audio: true,
			audio_input_price: "1",
			web_search_price: "2",
		}),
		custom("orphan", "k3"),
		custom("lost", "nowhere"),
	],
};
const discount = (id, values) =>
	row("discount", { id, discount_percent: "0.1", ...values });
const discounts = {
	discount: [
		discount("d1", { discount_percent: "0.300", provider: cached[1] }),
		discount("d2", {
			discount_percent: "0.5",
			organization_id: "org",
			model: tiered[0],
		}),
		discount("d3", {
			discount_percent: "0.9",
			expires_at: "2026-12-20 11:59:59",
		}),
		discount("d4", {
			discount_percent: "1",
			model: bedrock[0],
			provider: bedrock[1],
		}),
	],
	provider_routing_settings: [
		row("provider_routing_settings", {
			id: "s1",
			provider_id: "acme",
			discount_percent: "0.25",
		}),
		row("provider_routing_settings", {
			id: "s2",
			provider_id: "acme",
			model_id: "carrier-only",
			discount_percent: "0.45",
		}),
	],
};
const rule = (id, rule_type, rule_value) =>
	row("api_key_iam_rule", {
		id,
		api_key_id: "key",
		rule_type,
		rule_value,
		status: "active",
	});
const policy = (values) => ({ enabled: true, ...values });

/** What the tables hold when `values` differ from an ordinary customer. */
function customer({ key: ofKey = {}, project = {}, org = {}, ...more } = {}) {
	return {
		api_key: [
			row("api_key", {
				id: "key",
				token_hash: "h",
				token_masked: "m",
				description: 'Key "one"',
				project_id: "project",
				created_by: "user",
				status: "active",
				key_type: "user",
				...ofKey,
			}),
		],
		project: [
			row("project", {
				id: "project",
				name: "P",
				organization_id: "org",
				status: "active",
				mode: "hybrid",
				...project,
			}),
		],
		organization: [
			row("organization", {
				id: "org",
				name: "O",
				safety_identifier: "s",
				billing_email: "b",
				status: "active",
				credits: "12.5",
				plan: "enterprise",
				...org,
			}),
		],
		user_organization: [
			row("user_organization", {
				id: "uo",
				user_id: "user",
				organization_id: "org",
				role: "owner",
			}),
		],
		...more,
	};
}
const session = (wallet, scope = null, project = {}) => {
	const joined = customer({ project: { end_user_enabled: true, ...project } });
	return {
		...joined,
		api_key: [],
		end_user_session: [
			{
				end_user_session: row("end_user_session", {
					id: "session",
					token_hash: "h",
					status: "active",
					expires_at: "2027-01-01 00:00:00",
					organization_id: "org",
					project_id: "project",
					end_customer_id: "end",
					wallet_id: "wallet",
					created_by: "user",
					scope,
				}),
				api_key: row("api_key", {
					id: "key",
					token_hash: "k",
					token_masked: "m",
					description: "Sessions",
					project_id: "project",
					created_by: "user",
					key_type: "end_user_customer",
				}),
				wallet: wallet,
				end_customer: row("end_customer", {
					id: "end",
					organization_id: "org",
					project_id: "project",
					external_id: "e",
					status: "active",
				}),
				project: joined.project[0],
			},
		],
		wallet: [wallet],
	};
};
const wallet = (mode) =>
	row("wallet", {
		id: "wallet",
		end_customer_id: "end",
		project_id: "project",
		organization_id: "org",
		mode,
		balance: "5",
		status: "active",
	});

const nothing = {};
const KEY = { authorization: "Bearer some-key" };
const flags = [
	"include_deactivated",
	"exclude_deprecated",
	"no_training",
	"mapped",
	"include_restricted",
];
const every = (names) =>
	names.reduce(
		(lists, name) => [...lists, ...lists.map((list) => [...list, name])],
		[[]],
	);
const query = (names) =>
	names.length ? `?${names.map((name) => `${name}=true`).join("&")}` : "";
const shared = {
	model_provider_mapping: carriers,
	provider_claim: claims,
	...discounts,
};
const views = [
	[],
	["mapped"],
	["no_training"],
	["mapped", "no_training", "exclude_deprecated"],
	["include_deactivated"],
];

const cases = [
	...every(flags.slice(0, 4)).map((names) => ({
		name: "public",
		world: nothing,
		names,
	})),
	...every(flags.slice(0, 4)).map((names) => ({
		name: "carriers",
		world: shared,
		names,
	})),
	...views.map((names) => ({ name: "eu", world: shared, names, eu: true })),
];
const people = {
	plain: customer(),
	own: customer({ ...shared, ...customs }),
	"own keys only": customer({
		...shared,
		...customs,
		project: { mode: "api-keys" },
	}),
	"credits only": customer({
		...shared,
		...customs,
		project: { mode: "credits" },
	}),
	devpass: customer({
		...shared,
		...customs,
		org: { kind: "devpass", dev_plan: "pro", plan: "free" },
	}),
	starter: customer({
		...shared,
		...customs,
		org: { kind: "chat", chat_plan: "starter", plan: "free" },
	}),
	policy: customer({
		...shared,
		...customs,
		org: {
			provider_compliance_policy: policy({
				requireSoc2: true,
				blockApiTraining: true,
				blockedModels: ["own-model", aliased.aliases[0]],
				blockedProviders: ["beta"],
			}),
		},
	}),
	"key policy": customer({
		...shared,
		...customs,
		key: {
			provider_compliance_policy: policy({
				blockPromptLogging: true,
				allowedCountries: ["US", "DE"],
			}),
		},
	}),
	"model list": customer({
		...shared,
		...customs,
		org: {
			provider_compliance_policy: policy({
				allowedModels: [cached[0], "acme-own/own-model", virtual.id],
			}),
		},
	}),
	restricted: customer({
		...shared,
		...customs,
		org: {
			provider_access_restriction: {
				mode: "allow",
				providers: [cached[1], "aws-bedrock"],
				models: [virtual.id],
				mappings: [tiered.toReversed().join("/")],
			},
		},
	}),
	models: customer({
		...shared,
		...customs,
		api_key_iam_rule: [
			rule("r1", "allow_models", {
				models: [cached[0], "acme-own/own-model", ...virtual.aliases],
			}),
		],
	}),
	providers: customer({
		...shared,
		...customs,
		api_key_iam_rule: [
			rule("r1", "deny_providers", { providers: [cached[1], "custom:plain"] }),
			rule("r2", "allow_pricing", { maxInputPrice: 2 }),
		],
	}),
	free: customer({
		...shared,
		...customs,
		api_key_iam_rule: [rule("r1", "allow_pricing", { pricingType: "free" })],
	}),
	"end user": session(wallet("live")),
	"end user of a list": session(wallet("live"), {
		models: [cached[0], tiered[0]],
	}),
	"end user who tries": session(wallet("test")),
	"no such key": { ...customer(), api_key: [] },
	"key switched off": customer({ key: { status: "inactive" } }),
	"platform key": customer({ key: { key_type: "platform_secret" } }),
	expired: customer({ key: { expires_at: "2026-12-20 12:00:00" } }),
	"no project": { ...customer(), project: [] },
	archived: customer({ project: { status: "deleted" } }),
	"no organization": { ...customer(), organization: [] },
	closed: customer({ org: { status: "deleted" } }),
};
for (const [name, tables] of Object.entries(people)) {
	const token = name.startsWith("end user")
		? { authorization: "Bearer es_session" }
		: KEY;
	for (const names of tables.model_provider_mapping || tables.end_user_session
		? views
		: [[]]) {
		cases.push({
			name,
			world: { ...shared, ...tables },
			names,
			headers: token,
		});
	}
	cases.push({
		name,
		world: { ...shared, ...tables },
		path: "/v4/ai/config",
		names: [],
		headers: token,
	});
}
cases.push(
	{
		name: "own",
		world: people.own,
		names: ["include_restricted", "mapped"],
		headers: KEY,
	},
	{ name: "own", world: people.own, names: ["mapped"], headers: KEY, eu: true },
	{
		name: "own",
		world: people.own,
		path: "/v4/ai/config",
		names: [],
		headers: KEY,
		eu: true,
	},
	{ name: "nobody", world: nothing, path: "/v4/ai/config", names: [] },
	{
		name: "nobody",
		world: nothing,
		names: [],
		headers: { authorization: "Basic x" },
	},
);

// The models of the test: those above, and one for each property and each provider.
const chosen = new Set(
	[bedrock, tiered, forced, cached, own]
		.map(([id]) => id)
		.concat(aliased.id, virtual.id),
);
for (const model of models.filter(
	({ aliasesAreVirtual, free }) => aliasesAreVirtual || free,
)) {
	chosen.add(model.id);
}
const seen = new Set();
const signs = (model) => [
	...Object.keys(model).map((name) => `model ${name}`),
	...(model.output ?? []).map((name) => `output ${name}`),
	...model.providers.flatMap((mapping) => [
		...Object.keys(mapping).map((name) =>
			active(mapping) ? name : `${name} once`,
		),
		`streaming ${mapping.streaming}`,
	]),
];
for (const id of chosen) {
	signs(byId(id)).forEach((sign) => seen.add(sign));
}
for (const model of models) {
	if (signs(model).some((sign) => !seen.has(sign))) {
		chosen.add(model.id);
		signs(model).forEach((sign) => seen.add(sign));
	}
}

const known = new Set(models.map(({ id }) => id));
/** Whether an entry belongs to a chosen model, or to none of the catalogue. */
function counts(entry) {
	const id = entry.virtual_model_target ?? entry.id;
	const bare = known.has(id) ? id : id.slice(id.indexOf("/") + 1);
	return chosen.has(bare) || !known.has(bare);
}
const digest = (text) => createHash("sha256").update(text).digest("hex");

mock.timers.enable({ apis: ["Date"], now: NOW });
/** Every set of rows once; the people have positions in it. */
const rowsets = [];
const placeOf = (rows) => {
	const text = JSON.stringify(rows);
	const at = rowsets.indexOf(text);
	return at < 0 ? rowsets.push(text) - 1 : at;
};
const texts = [];
const recorded = [];
for (const {
	name,
	world: rows,
	names,
	path = "/v1/models",
	headers = {},
	eu = false,
} of cases) {
	world = rows;
	asked = new Map();
	process.env.GATEWAY_REGION = eu ? "eu" : "";
	await redisClient.flushall();
	const response = await app.request(`${path}${query(names)}`, {
		headers: { ...headers, "x-forwarded-for": "203.0.113.7" },
	});
	const text = await response.text();
	const body = JSON.parse(text);
	const entries = (body.data ?? body.models ?? []).filter(counts);
	const place = texts.findIndex((one) => one.name === name);
	const at = place < 0 ? texts.push({ name, rows: {} }) - 1 : place;
	for (const [table, rows] of asked) {
		texts[at].rows[table] = placeOf(rows);
	}
	const wanted = JSON.stringify({ [body.models ? "models" : "data"]: entries });
	if (LISTING_FULL && response.status === 200) {
		writeFileSync(`${LISTING_FULL}/${recorded.length}.json`, wanted);
	}
	recorded.push({
		who: at,
		eu,
		path,
		wish: names,
		status: response.status,
		...(response.status === 200
			? { entries: entries.length, digest: digest(wanted) }
			: { error: text }),
	});
}
mock.timers.reset();

const golden = {
	now: NOW,
	catalogue: {
		schemaCacheVersion: "test",
		models: models
			.filter(({ id }) => chosen.has(id))
			.map((model) => ({
				id: model.id,
				name: model.name,
				family: model.family,
				free: model.free === true,
				native: false,
				plans: describePlans(model),
				providers: [],
			})),
		providers: providers.map((provider) => ({
			id: provider.id,
			name: provider.name,
			forwardsSafetyIdentifier: false,
			rules: describeProvider(provider),
		})),
		aliases: models
			.filter(({ id }) => chosen.has(id))
			.flatMap(({ id, aliases = [], aliasesAreVirtual }) =>
				aliases.map((name) => ({
					name,
					model: id,
					virtual: aliasesAreVirtual === true,
				})),
			),
		listing: {
			...listing,
			models: listing.models.filter(({ id }) => chosen.has(id)),
		},
	},
	rowsets: rowsets.map((text) => JSON.parse(text)),
	people: texts,
	cases: recorded,
};
const out = `${JSON.stringify(golden)}\n`;
writeFileSync(`${TESTDATA}/listing.json`, out);
console.log(
	`listing: ${out.length} bytes, ${chosen.size} models, ${recorded.length} cases, answered ${[...new Set(recorded.map(({ status }) => status))].join(" ")}`,
);
process.exit(0);
