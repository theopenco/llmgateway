// Random requests through the whole TypeScript gateway (gateway.mjs) for gateway.names, iam, caps, scores
// and choose: route-models.json holds the models, route-flows.json what each request met (rows, pins,
// caps) and what the log says about its routing. COUNT and SEED choose how many and which.
// It imports the ranking, which gateway.mjs has to have patched by then.
const { describe } = await import("../../scripts/export/routing.mjs");

import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
	account,
	answerWith,
	ask,
	countDraws,
	load,
	moveClock,
	patches,
	platform,
	redis,
	seedDraws,
	sent,
	tables,
} from "./gateway.mjs";

const COUNT = Number(process.env.COUNT ?? 6000);
const TOKEN = "parity-token-t01";
const ORGANIZATION = "parity-org-t01";
const { models, expandAllProviderRegions, getRequestedModelAlias, providers } =
	await load("packages/models/dist/index.js");
const { parseModelInput } = await load(
	"apps/gateway/dist/chat/tools/parse-model-input.js",
);
const { resolveModelInfo } = await load(
	"apps/gateway/dist/chat/tools/resolve-model-info.js",
);
const { encodeChatMessages } = await load(
	"apps/gateway/dist/chat/tools/tokenizer.js",
);
const { preferInPlaceToolProviders } = await load(
	"apps/gateway/dist/chat/tools/provider-filter-reasons.js",
);
const { encryptProviderKey } = await load(
	"packages/shared/dist/provider-key-crypto.js",
);

// --- randomness of the cases themselves
let state = Number(process.env.SEED ?? 1);
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let z = Math.imul(state ^ (state >>> 15), 1 | state);
	z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
	return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
};
const chance = (p) => random() < p;
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (list, p) => list.filter(() => chance(p));
const whole = (from, to) => from + Math.floor(random() * (to - from + 1));

// --- models: every feature routing looks at is there a few times
// Nobody adds tools in place to a model `auto` may choose. Here some do, one of them not everywhere.
for (const [id, providerId] of [
	["claude-sonnet-4-6", "anthropic"],
	["claude-opus-4-6", "azure-anthropic"],
]) {
	const mapping = models
		.find((model) => model.id === id)
		.providers.find((entry) => entry.providerId === providerId);
	mapping.midConversationTools = true;
}
const now = new Date();
const isActive = (mapping) =>
	!mapping.deactivatedAt || mapping.deactivatedAt > now;
const expanded = new Map(
	models.map((model) => [model.id, expandAllProviderRegions(model.providers)]),
);
const featuresOf = (model) => {
	const list = expanded.get(model.id).filter(isActive);
	const facts = list.map((mapping) => describe(model, mapping));
	const roots = list.filter((mapping) => !mapping.region);
	const count = Math.min(6, new Set(list.map((m) => m.providerId)).size);
	return [
		`providers ${count}`,
		...new Set(
			list.flatMap((mapping, i) => [
				mapping.region && `region ${mapping.providerId}`,
				facts[i].peakRates && `peak ${count > 1}`,
				facts[i].rates.tiers.length > 0 && `tiers ${count > 1}`,
				facts[i].encryptedReasoning && `encrypted ${count > 1}`,
				facts[i].addsTools && `adds tools ${mapping.providerId} ${count > 1}`,
				facts[i].takesInteractions && `interactions ${count > 1}`,
				!facts[i].scored && `unscored ${count > 1}`,
				!facts[i].caches && "no cache price",
				!mapping.tools && "no tools",
				facts[i].toolChoices.length < 3 && `choices ${facts[i].toolChoices}`,
				!facts[i].assistantPrefill && "no prefill",
				!mapping.jsonOutput && "no json",
				!mapping.jsonOutputSchema && "no schema",
				mapping.reasoning && `efforts ${mapping.reasoningEfforts}`,
				facts[i].unitPrice > 0 && "unit price",
				mapping.deprecatedAt && "deprecated",
			]),
		),
		model.free && "free",
		model.aliases && "alias",
		model.stability && `stability ${model.stability}`,
		list.length < expanded.get(model.id).length && `retired ${count}`,
		new Set(roots.map((m) => m.contextSize)).size > 1 && "windows",
		new Set(roots.map((m) => m.maxOutput)).size > 1 && "outputs",
		new Set(roots.map((m) => m.reasoning)).size > 1 && "mixed thinking",
	].filter(Boolean);
};
/** All but those the catalogue names without anybody who serves them. */
const served = models.filter((model) => model.providers.length > 0);
const routable = served.filter(
	(model) =>
		describe(model, model.providers[0]) && model.providers.some(isActive),
);
const seen = new Map();
const chosen = routable.filter((model) => {
	const fresh = featuresOf(model).filter((name) => (seen.get(name) ?? 0) < 2);
	for (const name of fresh) {
		seen.set(name, (seen.get(name) ?? 0) + 1);
	}
	return fresh.length > 0 || describe(model, model.providers[0]).auto;
});
const retired = served.filter(
	(model) =>
		describe(model, model.providers[0]) &&
		!model.providers.some(isActive) &&
		(models.some(({ aliases }) => aliases?.includes(`${model.id}-latest`)) ||
			chance(0.02)),
);
const virtual = served.filter(
	(model) => model.aliasesAreVirtual && describe(model, model.providers[0]),
);
const listed = [
	...new Set([
		...models.filter(({ id }) => ["auto", "smart", "custom"].includes(id)),
		...models.filter((model) =>
			[...chosen, ...retired, ...virtual].includes(model),
		),
	]),
];
const exported = {
	providers: providers.map(({ id }) => id),
	aliases: listed.flatMap((model) =>
		(model.aliases ?? []).map((name) => ({
			name,
			virtual: model.aliasesAreVirtual === true,
			model: model.id,
		})),
	),
	platform,
	models: listed.map((model) => ({
		id: model.id,
		free: model.free === true,
		emitsImages: model.output?.includes("image") === true,
		providers: expanded.get(model.id).map((mapping) => ({
			providerId: mapping.providerId,
			region: mapping.region,
			contextSize: mapping.contextSize,
			maxOutput: mapping.maxOutput,
			reasoning: mapping.reasoning === true,
			tools: mapping.tools === true,
			jsonOutput: mapping.jsonOutput === true,
			jsonOutputSchema: mapping.jsonOutputSchema === true,
			inputPrice: mapping.inputPrice,
			outputPrice: mapping.outputPrice,
			deactivatedAtMs: mapping.deactivatedAt?.getTime(),
			routing: describe(model, mapping),
		})),
	})),
};

// --- what a request meets
const METRICS = 11;
function metricsRow(modelId, providerId, fails = false) {
	const logs = fails ? 400 : pick([0, 3, 40, 400, 5000]);
	const errors = Math.floor(
		logs * (fails ? 0.9 : pick([0, 0, 0.03, 0.08, 0.12, 0.3, 0.9, 1])),
	);
	const streamed = Math.floor(logs * random());
	const thinking = chance(0.3) ? Math.floor(streamed * random()) : 0;
	const total = [
		logs,
		logs * whole(1, 10),
		Math.floor(logs * pick([0, 0, 0.1, 1])),
		Math.floor(errors / 3),
		errors,
		logs * whole(0, 900),
		logs * whole(0, 9000),
		streamed * whole(50, 5000),
		thinking * whole(50, 9000),
		streamed,
		thinking,
	];
	const slice = (share) => total.map((value) => Math.floor(value * share));
	const [flex, priority] = chance(0.2)
		? [slice(0.2), slice(0.3)]
		: [slice(0), slice(0)];
	// Postgres sends bigint as text.
	return [modelId, providerId, null, ...total, ...flex, ...priority].map(
		(value, i) => (i > 2 ? String(value) : value),
	);
}

const WINDOWS = ["rpm", "rpd", "tpm", "tpd"];
/** Rules, and how full their windows are. */
function capsFor(modelId, ids) {
	const rules = some(ids, 0.4).flatMap((provider) => {
		const rule = {
			id: `r-${provider}`,
			organization_id: chance(0.5) ? ORGANIZATION : null,
			provider: chance(0.9) ? provider : null,
			model: chance(0.7) ? modelId : null,
			enforcement: chance(0.5) ? "global" : "per_org",
			mode: pick(["strict", "strict", "soft", "lax"]),
		};
		for (const window of some(WINDOWS, 0.5)) {
			rule[`max_${window}`] = pick([0, 1, 2, 5, 5, 5]);
		}
		return rule.provider || rule.model ? [rule] : [];
	});
	const drafts = Object.fromEntries(
		some(ids, 0.1).map((provider) => [
			provider,
			{
				max_rpm: pick([null, 0, 2]),
				max_rpd: pick([null, 1, 5]),
				rate_limit_scope: pick(["global", "per_org"]),
				rate_limit_mode: pick(["strict", "soft", "lax"]),
			},
		]),
	);
	return { rules, drafts };
}

/** Fills windows of every key the rules can lead to, and says how full each is. */
async function fill(at, modelId, ids) {
	const windows = {};
	const scopes = [
		...ids.map((provider) => `${ORGANIZATION}:${provider}:${modelId}`),
		...ids.flatMap((provider) => [
			`__global__:${provider}:${modelId}`,
			`__global__:${provider}:__all_models__`,
		]),
		`__global__:__all_providers__:${modelId}`,
	];
	for (const scope of scopes) {
		for (const window of WINDOWS) {
			if (chance(0.5)) {
				continue;
			}
			const key = `rate_limit:provider_cap:${window}:${scope}`;
			const length = window.endsWith("m") ? 60_000 : 86_400_000;
			// Until the gateway looks at its clock a few milliseconds go by, which must not change
			// how many whole seconds are left.
			const entries = Array.from({ length: whole(1, 6) }, () => {
				const time = Math.floor(at - 2000 - random() * (length - 9000));
				return time % 1000 < 100 ? time + 100 : time;
			}).sort((a, b) => a - b);
			windows[key] = entries;
			if (window.startsWith("r")) {
				await redis.zadd(
					key,
					...entries.flatMap((time) => [time, `${time}:x`]),
				);
			} else {
				for (const time of entries) {
					const bucket = length / 60;
					await redis.hincrby(
						key,
						String(Math.floor(time / bucket) * bucket),
						1,
					);
				}
			}
		}
	}
	return windows;
}

const RULE_KINDS = [
	(ids, modelId) => [
		"allow_models",
		{ models: chance(0.7) ? [modelId, "x"] : ["x"] },
	],
	(ids, modelId) => [
		"deny_models",
		{ models: chance(0.3) ? [modelId] : ["x"] },
	],
	(ids) => ["allow_providers", { providers: some(ids, 0.6) }],
	(ids) => ["deny_providers", { providers: some(ids, 0.3) }],
	() => [
		"allow_pricing",
		pick([
			{ pricingType: "paid" },
			{ pricingType: "free" },
			{},
			{ maxInputPrice: 0.000003 },
			{ maxOutputPrice: 0.00001, maxInputPrice: 1 },
		]),
	],
	() => ["deny_pricing", { pricingType: pick(["free", "paid", "free"]) }],
	() => [
		"allow_ip_cidrs",
		{
			ipCidrs: pick([["203.0.113.0/24"], ["10.0.0.0/8", "2001:db8::/32"], []]),
		},
	],
	() => [
		"deny_ip_cidrs",
		{
			ipCidrs: pick([
				["203.0.113.7/32"],
				["2001:db8::/33"],
				["198.51.100.0/24"],
			]),
		},
	],
];
const iamRules = (ids, modelId, scope) =>
	Array.from({ length: whole(1, 3) }, (_, i) => {
		const [rule_type, rule_value] = pick(RULE_KINDS)(ids, modelId);
		return { id: `${scope}-${i}`, rule_type, rule_value, status: "active" };
	});

const IPS = [
	"203.0.113.7",
	"10.1.2.3",
	"2001:db8:8000::1",
	"::ffff:203.0.113.9",
];
const optionsKey = new Map(
	providers.map((entry) => [entry.id, entry.regionConfig?.optionsKey]),
);

const pg = createRequire(
	new URL("../../../../packages/db/package.json", import.meta.url),
)("pg");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const template = (
	await client.query({
		text: `/* */ select * from "provider_key" where id like 'parity-%' order by id limit 1`,
	})
).rows[0];
await client.end();
const ownKey = ({ provider, region, allows }, modelId, index) => {
	const id = `routing-key-${index}`;
	return {
		...template,
		id,
		provider,
		name: null,
		base_url: null,
		organization_id: ORGANIZATION,
		token_ciphertext: encryptProviderKey(
			provider.startsWith("vertex-") ? account : `sk-own-${index}`,
			id,
			ORGANIZATION,
		),
		options: {
			...(region && { [optionsKey.get(provider)]: region }),
			...(provider.startsWith("azure") && { azure_resource: "routing" }),
		},
		allowed_models: allows ? null : ["other"],
		status: "active",
		managed: false,
	};
};
const isManaged = (text) => /"managed" = |"traffic_scope" <>/.test(text);

const TOOLS = [
	{
		type: "function",
		function: { name: "f", parameters: { type: "object", properties: {} } },
	},
];
const LATER = ["g", "h"].map((name) => ({
	type: "function",
	function: { name, parameters: { type: "object", properties: {} } },
}));

// Models some deployments of which add tools in the middle of a conversation, or are asked over the Interactions API.
const adding = chosen.filter((model) =>
	expanded.get(model.id).some((mapping) => {
		const facts = isActive(mapping) && describe(model, mapping);
		return facts && (facts.addsTools || facts.takesInteractions);
	}),
);
// `zz` is no tool of the request.
const names = () => some(["g", "h", "f", "zz"], 0.45);
/** Turns that add tools, with calls of tools before, in and behind them. */
function talk() {
	const turns = [];
	for (let i = whole(1, 3); i > 0; i--) {
		const id = `call_${turns.length}`;
		if (chance(0.6)) {
			turns.push(
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id,
							type: "function",
							function: { name: pick(["f", "f", "g"]), arguments: "{}" },
						},
					],
				},
				{ role: "tool", tool_call_id: id, content: "done" },
			);
		} else {
			turns.push(
				{ role: "assistant", content: chance(0.8) ? "yes" : "" },
				{ role: "user", content: "more" },
			);
		}
		if (chance(0.7)) {
			pick(turns.slice(-2)).loads_tools = names();
		}
	}
	return turns;
}

const ROUTING_ERRORS =
	/^(Access denied: |Rate limit exceeded: maximum |No (available )?provider |Provider \S+ (is currently unavailable|no longer serves|does not support model)|Region |Model \S+ has been deactivated|Requested model )/;

async function flow(index) {
	const kind = random();
	const adds = chance(0.35);
	const model = pick(adds && chance(0.85) ? adding : chosen);
	const active = expanded.get(model.id).filter(isActive);
	let name = model.id;
	let target = [model];
	if (kind > 0.9) {
		name = "auto";
		target = served.filter((m) => describe(m, m.providers[0])?.auto);
	} else if (kind > 0.55) {
		const mapping = pick(expanded.get(model.id));
		name = `${mapping.providerId}/${model.id}${mapping.region && chance(0.5) ? `:${mapping.region}` : ""}`;
	}
	const ids = [
		...new Set(target.flatMap((m) => m.providers.map((p) => p.providerId))),
	];
	const mode = pick(["credits", "credits", "hybrid", "hybrid", "api-keys"]);
	const own =
		mode === "credits"
			? []
			: some(ids, mode === "hybrid" ? 0.35 : 0.8).map((provider) => ({
					provider,
					region:
						optionsKey.get(provider) && chance(0.4)
							? pick(
									active.filter((m) => m.providerId === provider && m.region),
								)?.region
							: undefined,
					allows: chance(0.85),
				}));

	// The request.
	const long = !adds && chance(0.15);
	const messages = [
		{
			role: "user",
			content: long ? "word ".repeat(whole(4200, 14000)) : `hi ${index}`,
		},
	];
	const needs = {};
	if (adds && chance(0.85)) {
		messages.push(...talk());
	}
	if (chance(0.08)) {
		needs.prefill = true;
		messages.push({ role: "assistant", content: "And" });
	}
	const body = { model: name, messages };
	if (chance(0.3)) {
		body.stream = true;
	}
	if (chance(adds ? 0.9 : 0.25)) {
		body.tools = adds ? [...TOOLS, ...LATER] : TOOLS;
		const choice = pick([
			undefined,
			"auto",
			"none",
			"required",
			{ type: "function", function: { name: adds ? "g" : "f" } },
		]);
		if (choice) {
			body.tool_choice = choice;
			needs.toolChoice = choice.type ?? choice;
		}
		needs.tools = true;
	}
	if (chance(0.15)) {
		body.response_format = pick([
			{ type: "json_object" },
			{
				type: "json_schema",
				json_schema: { name: "s", schema: { type: "object", properties: {} } },
			},
		]);
		needs.format = body.response_format.type;
		messages[0].content += " JSON";
	}
	if (chance(active.some(({ reasoning }) => reasoning) ? 0.3 : 0.02)) {
		body.reasoning_effort = pick([
			"none",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		needs.effort = body.reasoning_effort;
	}
	if (chance(0.15)) {
		body.max_tokens = pick([100, 9000, 40_000, 130_000]);
		needs.maxTokens = body.max_tokens;
	}
	const strategy = pick([
		"auto",
		"auto",
		"auto",
		"price",
		"throughput",
		"latency",
	]);
	if (chance(0.5) && !name.includes("/")) {
		body.routing = strategy;
	}
	const targets = {};
	if (chance(0.08)) {
		body.preferred_max_latency = targets.maxLatency = pick([0.5, 2, 5]);
	}
	if (chance(0.08)) {
		body.preferred_min_throughput = targets.minThroughput = pick([10, 60, 200]);
	}
	const headers = {
		authorization: `Bearer ${TOKEN}`,
		"x-forwarded-for": pick(IPS),
	};
	if (adds) {
		if (chance(0.55)) {
			headers["x-google-interactions"] = pick(["true", "true", "true", "TRUE"]);
		}
		// Some of what the Interactions API cannot say.
		if (chance(0.08) && !body.reasoning_effort) {
			body.reasoning = { max_tokens: 2000 };
		}
		if (chance(0.05)) {
			body.image_config = { aspect_ratio: "1:1" };
		}
		if (chance(0.1)) {
			body.n = 1;
		}
		// Only looked up in a cache: a search of its own would make other requests of this one.
		if (chance(0.1)) {
			const search = { type: "web_search", external_web_access: false };
			body.tools = [...(body.tools ?? []), search];
		}
	}
	const noFallback = pick([
		undefined,
		undefined,
		undefined,
		undefined,
		"true",
		"false",
	]);
	if (noFallback) {
		headers["x-no-fallback"] = noFallback;
	}
	const session = chance(0.12) ? `s${index}` : undefined;
	if (session) {
		headers["x-session-id"] = session;
	}

	// The database.
	const metrics = chance(0.3)
		? []
		: target.flatMap((m) => some(ids, 0.75).map((id) => metricsRow(m.id, id)));
	// A provider that is named and in trouble, so that others are looked at.
	const named = adds && name.includes("/") ? name.split("/")[0] : undefined;
	const trouble = named && pick(["fails", "capped", undefined]);
	if (trouble === "fails") {
		metrics.splice(
			0,
			metrics.length,
			...metrics.filter((row) => row[1] !== named),
			metricsRow(model.id, named, true),
		);
	}
	const discounts = Object.fromEntries(
		some(ids, 0.25).map((id) => [
			id,
			pick(["0.1", "0.05", "0.3", "1", "0.123456"]),
		]),
	);
	const multipliers = some(ids, 0.12)
		.flatMap((id, i) => [
			{
				id: `m${i}`,
				provider: chance(0.8) ? id : null,
				model: chance(0.5) ? model.id : null,
				score_multiplier: pick(["-0.3", "0.25", "-0.05", "1", "-2"]),
				expires_at: pick([
					null,
					null,
					"2026-01-01 00:00:00",
					"2030-01-01 00:00:00",
				]),
			},
		])
		.filter((row) => row.provider || row.model);
	const margins = Object.fromEntries(
		some(ids, 0.1).map((id) => [id, pick(["0.2", "0.35", "0.05", "0.5"])]),
	);
	const usage =
		long || session
			? some(ids, 0.6).flatMap((id) =>
					target.map((m) => {
						const input = pick([100, 9000, 30_000, 900_000]);
						return {
							model_id: m.id,
							used_provider: id,
							values: [
								String(whole(1, 60)),
								String(input),
								String(Math.floor(input * random())),
								String(Math.floor(input * random() * 0.5)),
							],
						};
					}),
				)
			: [];
	const iam = {
		team: chance(0.07) ? iamRules(ids, model.id, "team") : [],
		member: chance(0.07) ? iamRules(ids, model.id, "member") : [],
		key: chance(0.12) ? iamRules(ids, model.id, "key") : [],
	};
	const restriction = chance(0.06)
		? {
				mode: pick(["allow", "deny"]),
				providers: some(ids, 0.3),
				models: chance(0.1) ? [model.id] : [],
				mappings: some(ids, 0.2).map((id) => `${id}/${model.id}`),
			}
		: null;
	const { rules, drafts } = chance(0.2)
		? capsFor(target[0].id, ids)
		: { rules: [], drafts: {} };
	if (trouble === "capped") {
		rules.push({
			id: "r-named",
			organization_id: ORGANIZATION,
			provider: named,
			model: model.id,
			max_rpm: 0,
			enforcement: "per_org",
			mode: "strict",
		});
	}

	await redis.flushall();
	// Mondays to Sundays, at any hour, for prices that change with the time.
	const nowMs = Date.UTC(
		2026,
		11,
		whole(20, 27),
		whole(0, 23),
		whole(0, 59),
		30,
	);
	moveClock(nowMs);
	Object.assign(patches, {
		project: {
			mode,
			default_routing_strategy: body.routing ? "auto" : strategy,
		},
		organization: { provider_access_restriction: restriction },
	});
	const keys = own.map((entry, i) => ownKey(entry, model.id, i));
	Object.assign(tables, {
		provider_key: (params, text) =>
			isManaged(text)
				? []
				: keys
						.filter(
							(row) =>
								!/"provider_key"."provider" (=|in)/.test(text) ||
								params.includes(row.provider),
						)
						.filter(
							(row) =>
								!/"provider_key"."id" (=|in)/.test(text) ||
								params.includes(row.id),
						),
		model_provider_mapping: [],
		model_provider_mapping_history: (params) =>
			metrics.filter(([modelId]) => params.includes(modelId)),
		project_hourly_model_stats: (params) =>
			usage
				.filter((row) => params.includes(row.model_id))
				.map((row) => [row.model_id, row.used_provider, ...row.values]),
		discount: ([, provider]) =>
			provider in discounts
				? [
						{
							id: "d",
							organization_id: null,
							provider,
							model: null,
							discount_percent: discounts[provider],
							excluded_cost_types: null,
							expires_at: null,
						},
					]
				: [],
		provider_routing_settings: ([provider], text) =>
			provider in margins && text.includes("margin_percent")
				? [
						{
							model_id: null,
							discount_percent: "0",
							margin_percent: margins[provider],
						},
					]
				: [],
		routing_score_multiplier: ([provider, modelId]) =>
			multipliers.filter(
				(row) =>
					(row.provider === null || row.provider === provider) &&
					(row.model === null || row.model === modelId),
			),
		rate_limit: ([organization, provider, modelId]) =>
			rules.filter(
				(row) =>
					(row.organization_id === null ||
						row.organization_id === organization) &&
					(row.provider === null || row.provider === provider) &&
					(row.model === null || row.model === modelId),
			),
		provider_draft_model: (params) => {
			const id = ids.find((provider) => params.includes(provider));
			return id && drafts[id] && params.includes(target[0].id)
				? [drafts[id]]
				: [];
		},
		api_key_iam_rule: iam.key,
		user_iam_rule: iam.member,
		organization_team_iam_rule: iam.team,
	});
	const windows =
		rules.length > 0 || Object.keys(drafts).length > 0
			? await fill(nowMs, target[0].id, ids)
			: {};
	const pinOf = () => {
		const mapping = pick(active);
		return JSON.stringify({
			providerId: mapping.providerId,
			region: mapping.region,
		});
	};
	const pins = {
		preferred: chance(0.35) ? pinOf() : undefined,
		session: session && chance(0.6) ? pinOf() : undefined,
	};
	const preferredKey = `preferred_provider:${ORGANIZATION}:${model.id}`;
	const sessionKey = `session_provider:${ORGANIZATION}:${model.id}:${session}`;
	if (pins.preferred) {
		await redis.set(preferredKey, pins.preferred);
	}
	if (pins.session) {
		await redis.set(sessionKey, pins.session);
	}

	// Streams get an error the gateway does not retry; some requests fail once or twice first.
	// A retry skips providers at their caps, which is told elsewhere.
	const failures =
		!body.stream && active.length > 1 && rules.length === 0 && chance(0.1)
			? whole(1, 2)
			: 0;
	answerWith((n) => (body.stream ? 400 : n <= failures ? 500 : 200));
	const seed = index + 1;
	// Regions of several providers draw in an order nobody can tell.
	const explores =
		name !== "auto" && !active.some(({ region }) => region) && chance(0.08);
	process.env.EXPLORATION_RATE = explores ? "1" : "0";
	seedDraws(seed);
	const answer = await ask(body, headers);
	const row =
		answer.rows.findLast((entry) => entry.routingMetadata) ??
		answer.rows.at(-1);
	const conversations = await redis.keys("session_provider:*:conversation:*");
	const message = answer.text.startsWith("{")
		? JSON.parse(answer.text).error?.message
		: undefined;
	const result = {
		status: answer.status,
		message,
		// Refused after the routing, or by a check that is not part of it.
		beyond:
			message !== undefined &&
			!row?.routingMetadata &&
			!ROUTING_ERRORS.test(message)
				? true
				: undefined,
		retryAfter: answer.headers.get("retry-after") ?? undefined,
		metadata: row?.routingMetadata
			? JSON.stringify(row.routingMetadata)
			: undefined,
		effort: name === "auto" ? (row?.reasoningEffort ?? undefined) : undefined,
		preferred:
			name === "auto"
				? undefined
				: ((await redis.get(preferredKey)) ?? undefined),
		session:
			session && name !== "auto"
				? ((await redis.get(sessionKey)) ?? undefined)
				: undefined,
		conversation:
			conversations.length > 0 ? await redis.get(conversations[0]) : undefined,
	};
	moveClock();
	const functions = (body.tools ?? []).filter(
		({ type }) => type === "function",
	);
	return {
		// Work left over from the request before can draw a number of its own.
		stray: explores && countDraws() > 2 ? true : undefined,
		name,
		nowMs,
		seed,
		explores: explores ? true : undefined,
		mode,
		own: own.length > 0 ? own : undefined,
		stream: body.stream,
		promptTokens:
			encodeChatMessages(messages) +
			(functions.length > 0
				? Math.round(JSON.stringify(functions).length / 4)
				: 0),
		needs,
		body: adds ? body : undefined,
		interactions: headers["x-google-interactions"],
		strategy: strategy === "auto" ? undefined : strategy,
		targets: Object.keys(targets).length > 0 ? targets : undefined,
		noFallback,
		ip:
			iam.key.length + iam.member.length + iam.team.length > 0
				? headers["x-forwarded-for"]
				: undefined,
		sticky: session ? true : undefined,
		pins:
			pins.preferred || pins.session ? { ...pins, model: model.id } : undefined,
		metrics:
			metrics.length > 0
				? metrics.map((cells) => cells.slice(0, 3 + 3 * METRICS))
				: undefined,
		usage:
			usage.length > 0
				? usage.map((entry) => [
						entry.model_id,
						entry.used_provider,
						...entry.values,
					])
				: undefined,
		discounts: Object.keys(discounts).length > 0 ? discounts : undefined,
		multipliers:
			multipliers.length > 0
				? multipliers.map((entry) => Object.values(entry))
				: undefined,
		margins: Object.keys(margins).length > 0 ? margins : undefined,
		rules:
			rules.length > 0
				? rules.map((entry) =>
						[
							"id",
							"organization_id",
							"provider",
							"model",
							"max_rpm",
							"max_rpd",
							"max_tpm",
							"max_tpd",
							"enforcement",
							"mode",
						].map((column) => entry[column] ?? null),
					)
				: undefined,
		drafts:
			Object.keys(drafts).length > 0
				? Object.fromEntries(
						Object.entries(drafts).map(([id, entry]) => [
							id,
							Object.values(entry),
						]),
					)
				: undefined,
		windows: Object.keys(windows).length > 0 ? windows : undefined,
		iam:
			iam.key.length + iam.member.length + iam.team.length > 0
				? Object.fromEntries(
						Object.entries(iam).map(([scope, list]) => [
							scope,
							list.map((entry) => [
								entry.id,
								null,
								null,
								null,
								entry.rule_type,
								entry.rule_value,
								entry.status,
							]),
						]),
					)
				: undefined,
		restriction: restriction ?? undefined,
		upstream: sent.map(({ url }) => new URL(url).host).join(" "),
		...result,
	};
}

/** Keeps the first few cases that show something, up to the size a file in testdata may have. */
function thin(all) {
	const counts = new Map();
	let size = 0;
	return all.filter((entry) => {
		if (entry.beyond || entry.stray) {
			return false;
		}
		const metadata = JSON.parse(entry.metadata ?? "{}");
		const kind =
			entry.name === "auto"
				? "auto"
				: entry.name.includes("/")
					? "pinned"
					: "bare";
		const features = [
			`${kind} ${entry.mode} ${metadata.selectionReason ?? entry.message?.replace(/[\w.:/-]*[\d/][\w.:/-]*/g, "#")}`,
			...(metadata.filteredProviders ?? []).flatMap(({ codes }) =>
				codes.map((code) => `${kind} ${code}`),
			),
			...[
				"strategy",
				"targets",
				"sticky",
				"restriction",
				"iam",
				"usage",
				"drafts",
				"windows",
				"explores",
				"multipliers",
				"margins",
				"conversation",
			]
				.filter((key) => entry[key] !== undefined)
				.map((key) => `${kind} ${key}`),
			...(metadata.providerScores ?? []).flatMap((score) =>
				Object.keys(score).map((key) => `${kind} score ${key}`),
			),
			`${kind} effort ${entry.effort}`,
			entry.body && `${kind} adds ${entry.mode} ${metadata.selectionReason}`,
			entry.metadata?.includes('"mid_conversation_tools"') &&
				`${kind} in place ${entry.mode} ${metadata.selectionReason}`,
			entry.interactions && `${kind} header ${metadata.selectionReason}`,
			(metadata.routing?.length ?? 0) > 1 && `${kind} attempts`,
			metadata.usedCredentialSource === "byok" && `${kind} own key`,
		].filter(Boolean);
		const fresh = features.filter((name) => (counts.get(name) ?? 0) < 3);
		const length = JSON.stringify(entry).length;
		if (fresh.length === 0 || size + length > 520_000) {
			return false;
		}
		size += length;
		for (const name of features) {
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		return true;
	});
}

const flows = [];
for (let index = 0; index < COUNT; index++) {
	flows.push(await flow(index));
	if (index % 500 === 499) {
		process.stdout.write(`${index + 1} flows\n`);
	}
}

// --- which of some deployments add tools in place, and which of those a retry may turn to, also when signatures bind
// the conversation to a provider
const placeCases = Array.from({ length: 1200 }, () => {
	const model = pick(adding);
	const all = expanded.get(model.id);
	const list = some(all, 0.7);
	const demoted = some(all, 0.5).filter((mapping) => !list.includes(mapping));
	const options = {
		loadsTools: chance(0.6),
		googleInteractions: chance(0.6),
		reasoningPinnedProvider: chance(0.5)
			? pick([
					"google-vertex",
					"google-ai-studio",
					...all.map((m) => m.providerId),
				])
			: undefined,
	};
	const filtered = [];
	const kept = preferInPlaceToolProviders(list, options, filtered);
	// What chat.ts makes of the others.
	const rest =
		kept === list
			? demoted
			: preferInPlaceToolProviders([...kept, ...demoted], options).filter(
					(mapping) => !kept.includes(mapping),
				);
	const places = (mappings) => mappings.map((mapping) => all.indexOf(mapping));
	return {
		model: model.id,
		list: places(list),
		demoted: places(demoted),
		loadsTools: options.loadsTools,
		interactions: options.googleInteractions,
		boundTo: options.reasoningPinnedProvider,
		kept: places(kept),
		rest: places(rest),
		filtered: filtered.map(({ providerId, reasons, codes }) =>
			[providerId, ...reasons, ...codes].join(" | "),
		),
	};
});

// --- names alone
const NAMES = [
	"auto",
	"smart",
	"custom",
	"dynamic/x",
	"dynamic/!",
	"nope",
	"nope/x",
	"/x",
	"custom/a/b",
	"custom/a",
	"openai/nope",
	"openai/nope:eu",
	"llmgateway/auto",
	"llmgateway/smart",
	"llmgateway/auto:eu",
	"openai/",
	"openai/:",
	"",
	"gpt-4o-mini:eu",
	...exported.aliases.flatMap(({ name }) => [
		name,
		`openai/${name}`,
		`anthropic/${name}`,
	]),
	...exported.models.flatMap(({ id, providers: list }) => [
		id,
		`${id}-latest`,
		`openai/${id}`,
		...list.flatMap(({ providerId, region }) => [
			`${providerId}/${id}${region ? `:${region}` : ""}`,
			...(region
				? [`openai/${id}:${region}`]
				: [`${providerId}/${id}:nowhere`, `${providerId}/${id}:`]),
		]),
	]),
];
const nameCases = [...new Set(NAMES)].map((input) => ({
	nowMs: now.getTime(),
	...nameCase(input),
}));
function nameCase(input) {
	try {
		const parsed = parseModelInput(input);
		if (parsed.dynamicRouteName || parsed.customProviderName) {
			return { input, defers: true };
		}
		const resolved = resolveModelInfo(
			parsed.requestedModel,
			parsed.requestedProvider,
		);
		const region = parsed.requestedRegion;
		const inRegion = expandAllProviderRegions(
			resolved.modelInfo.providers,
		).filter((mapping) => mapping.region === region);
		// The check chat.ts makes next.
		if (region && inRegion.length === 0) {
			return {
				input,
				status: 400,
				message: `Region '${region}' is not available for model ${parsed.requestedModel}`,
			};
		}
		return {
			input,
			model: resolved.modelInfo.id,
			provider: parsed.requestedProvider,
			region: region || undefined,
			alias: getRequestedModelAlias(input, resolved.modelInfo.id),
			elsewhere:
				region &&
				!inRegion.some(
					({ providerId }) => providerId === parsed.requestedProvider,
				)
					? true
					: undefined,
		};
	} catch (error) {
		return { input, status: error.status, message: error.message };
	}
}

const out = process.env.GOLDEN_OUT;
writeFileSync(
	`${out}/route-names.json`,
	`[\n${nameCases.map((entry) => JSON.stringify(entry)).join(",\n")}\n]\n`,
);
writeFileSync(
	`${out}/route-places.json`,
	`[\n${placeCases.map((entry) => JSON.stringify(entry)).join(",\n")}\n]\n`,
);
writeFileSync(`${out}/route-models.json`, `${JSON.stringify(exported)}\n`);
writeFileSync(
	`${out}/route-flows.json`,
	`[\n${(process.env.ALL ? flows : thin(flows)).map((entry) => JSON.stringify(entry)).join(",\n")}\n]\n`,
);
const statuses = {};
for (const { status, message } of flows) {
	const key = `${status} ${message?.replace(/[\w./-]*\d[\w./-]*/g, "#").slice(0, 60) ?? ""}`;
	statuses[key] = (statuses[key] ?? 0) + 1;
}
process.stdout.write(
	`${listed.length} models\n${JSON.stringify(statuses, null, 1)}\n`,
);
process.exit(0);
