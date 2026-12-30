// strays/*: a provider named with a region the model only has at others. TypeScript asks it all the same, without its mapping.
import { dropBeforeHeaders } from "../lib/answers.mjs";
import { casesWith, HELLO, say, WEATHER } from "../lib/cases.mjs";
import { fail, failInside, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { imported, owned, withRows } from "../lib/listings.mjs";
import { measured } from "../lib/metrics.mjs";
import {
	expandAllProviderRegions,
	FOUR,
	FOUR_PROVIDERS,
	models,
	providers,
} from "../lib/providers.mjs";

const { both, call, chat } = casesWith({
	env: "all",
	tenant: "t02",
	upstream: speak(),
});

const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || deactivatedAt > new Date();
const isZoned = (id) =>
	providers.some((one) => one.id === id && one.regionConfig);
/** Each provider with the regions only others have a model in, by the provider and how it is asked. */
const byKind = new Map();
const zoned = [];
for (const model of models) {
	const all = expandAllProviderRegions(model.providers).filter(isActive);
	const regions = [...new Set(all.map(({ region }) => region).filter(Boolean))];
	for (const id of new Set(all.map(({ providerId }) => providerId))) {
		const own = all.filter(({ providerId }) => providerId === id);
		const strange = regions.filter((region) =>
			own.every((one) => one.region !== region),
		);
		if (strange.length === 0) {
			continue;
		}
		const kind = `${id}/${own[0].apiFormat ?? "own"}`;
		byKind.set(kind, [...(byKind.get(kind) ?? []), { id, model, strange }]);
		if (isZoned(id)) {
			zoned.push(...strange.map((region) => `${id}/${model.id}:${region}`));
		}
	}
}
for (const pairs of byKind.values()) {
	for (const { id, model, strange } of new Set([pairs[0], pairs.at(-1)])) {
		both(`strays/each/${id}/${model.id}`, {
			model: `${id}/${model.id}:${strange[0]}`,
		});
	}
}
for (const model of zoned) {
	chat(`strays/zoned/${model}`, { model });
}

/** One of every way to be asked. */
const pick = (id, format) => {
	const [first] = byKind.get(`${id}/${format ?? "own"}`) ?? [];
	return first && `${id}/${first.model.id}:${first.strange[0]}`;
};
const KINDS = Object.fromEntries(
	Object.entries({
		anthropic: pick("anthropic"),
		azure: pick("azure"),
		bedrock: pick("aws-bedrock", "anthropic-messages"),
		chats: pick("novita"),
		google: pick("google-ai-studio"),
		kimi: pick("aws-bedrock", "openai-chat-completions"),
		openai: pick("openai"),
		vertex: pick("vertex-anthropic"),
	}).filter(([, model]) => model),
);
const PICTURE = {
	type: "image_url",
	image_url: {
		url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	},
};
const ASKS = {
	sampled: {
		temperature: 0.7,
		top_p: 0.4,
		frequency_penalty: 0.1,
		presence_penalty: 0.2,
		stop: ["x"],
		seed: 5,
		max_tokens: 50,
	},
	effort: { reasoning_effort: "high" },
	"no-effort": { reasoning_effort: "none" },
	budget: { reasoning: { max_tokens: 2000 } },
	tools: {
		tools: [WEATHER],
		tool_choice: "required",
		parallel_tool_calls: false,
	},
	search: { web_search: true },
	json: { response_format: { type: "json_object" } },
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: { name: "s", schema: { type: "object", properties: {} } },
		},
	},
	picture: say([{ type: "text", text: "What is this?" }, PICTURE]),
	cached: { prompt_cache_key: "k", prompt_cache_retention: "24h" },
	marked: say([
		{
			type: "text",
			text: "A",
			cache_control: { type: "ephemeral", ttl: "1h" },
		},
		{ type: "text", text: "B", cache_control: { type: "ephemeral" } },
	]),
	two: { n: 2 },
	flex: { service_tier: "flex" },
	"max-price": { max_price: { input: 1, output: 1 } },
	prefill: { messages: [HELLO, { role: "assistant", content: "I" }] },
	long: say("word ".repeat(3000)),
	roles: {
		messages: [
			{ role: "developer", content: "Be brief." },
			HELLO,
			{ role: "assistant", content: "Hi.", reasoning: "They greet." },
			HELLO,
		],
	},
};
for (const [kind, model] of Object.entries(KINDS)) {
	for (const [name, body] of Object.entries(ASKS)) {
		chat(`strays/asks/${kind}/${name}`, { ...body, model });
	}
	both(
		`strays/answers-tools/${kind}`,
		{ model, tools: [WEATHER] },
		{
			upstream: speak({ toolCalls: TOOL_CALLS }),
		},
	);
	for (const [name, upstream] of Object.entries({
		400: fail(400),
		401: [fail(401), speak()],
		429: [fail(429), speak()],
		500: [fail(500), speak()],
		dropped: [dropBeforeHeaders(), speak()],
	})) {
		chat(`strays/fails/${kind}/${name}`, { model }, { upstream });
	}
	chat(
		`strays/fails/${kind}/inside`,
		{ model, stream: true },
		{ upstream: failInside(500) },
	);
	for (const tenant of [
		...["apikeysmode", "hybrid", "t03", "iamprovider", "iamdeny", "enterprise"],
		...["dev_hybrid", "noretention", "policy_gdpr", "policy_own_keys"],
	]) {
		chat(`strays/tenant/${tenant}/${kind}`, { model }, { tenant });
	}
	const [provider] = model.split("/");
	for (const tenant of ["hybrid", "apikeysmode"]) {
		const given = withRows([await owned(tenant, provider)]);
		both(`strays/own-key/${tenant}/${kind}`, { model }, { tenant, ...given });
	}
	both(`strays/in-the-eu/${kind}`, { model }, { env: "europe" });
	for (const streams of [false, true]) {
		const end = streams ? "-stream" : "";
		call(`strays/messages/${kind}${end}`, {
			path: "/v1/messages",
			body: { max_tokens: 100, messages: [HELLO], model, stream: streams },
		});
		call(`strays/responses/${kind}${end}`, {
			path: "/v1/responses",
			body: { input: "Hello", model, stream: streams },
		});
	}
	both(
		`strays/chain/${kind}`,
		{ model: undefined, models: [model, FOUR.id] },
		{
			upstream: [fail(500), speak()],
		},
	);
}
for (const model of zoned) {
	chat(`strays/zoned-in-the-eu/${model}`, { model }, { env: "europe" });
}

// Who is doing badly is left for others in the region.
for (const [kind, model] of Object.entries(KINDS)) {
	const [provider, rest] = model.split("/");
	const poor = (headers) => ({
		headers,
		...measured(rest.slice(0, rest.lastIndexOf(":")), [
			{ provider, uptime: 40, latencyMs: 900, tokensPerSecond: 20 },
		]),
	});
	chat(`strays/poor/${kind}`, { model }, poor());
	chat(
		`strays/poor/${kind}/no-fallback`,
		{ model },
		poor({ "x-no-fallback": "true" }),
	);
	chat(
		`strays/capped/${kind}`,
		{ model },
		withRows([
			[
				"rate_limit",
				{
					id: "parity-stray-limit",
					provider,
					model: rest.slice(0, rest.lastIndexOf(":")),
					max_rpm: 0,
				},
			],
		]),
	);
}

// Regions that only a carrier's listing has ------------------------------------------------------

const [CHEAPEST, SECOND] = FOUR_PROVIDERS;
const at = (model, provider, region, columns = {}) => {
	const [table, row] = imported(model, provider, { region, ...columns });
	return [table, row];
};
for (const region of ["mars", "eu", "us-east-1"]) {
	both(
		`strays/listed/${region}`,
		{ model: `${CHEAPEST}/${FOUR.id}:${region}` },
		withRows([imported(FOUR, SECOND), at(FOUR, SECOND, region)]),
	);
}
chat(
	"strays/listed/nowhere",
	{ model: `${CHEAPEST}/${FOUR.id}:venus` },
	withRows([imported(FOUR, SECOND), at(FOUR, SECOND, "mars")]),
);
// A carrier's own listing in a region none of the platform's keys reaches.
for (const id of [
	"alibaba",
	"aws-bedrock",
	"aws-mantle",
	"vertex-anthropic",
	"google-vertex",
	"vertex-openai",
]) {
	const model = models.find(
		(one) =>
			(one.output ?? ["text"]).join() === "text" &&
			one.providers.some(
				(other) =>
					other.providerId === id &&
					isActive(other) &&
					!other.webSearchApiFormat,
			),
	);
	const places = providers
		.find((one) => one.id === id)
		.regionConfig.regions.map((one) => one.id);
	for (const region of new Set([
		places[1] ?? places[0],
		places.at(-1),
		"mars",
	])) {
		const given = withRows([
			imported(model, id, { external_id: "told-by-the-carrier" }),
			at(model, id, region, { external_id: "told-by-the-carrier" }),
		]);
		const asked = { model: `${id}/${model.id}:${region}` };
		both(`strays/own-listing/${id}/${region}`, asked, given);
		chat(
			`strays/own-listing/${id}/${region}/sampled`,
			{ ...ASKS.sampled, ...asked },
			given,
		);
		chat(
			`strays/own-listing/${id}/${region}/effort`,
			{ ...ASKS.effort, ...asked },
			given,
		);
		chat(`strays/own-listing/${id}/${region}/own-key`, asked, {
			...given,
			tenant: "hybrid",
		});
	}
}
// Somebody else's listing takes the only region there is.
for (const id of [
	"vertex-anthropic",
	"vertex-openai",
	"alibaba",
	"aws-bedrock",
	"aws-mantle",
	"google-vertex",
]) {
	const model = models.find(
		(one) =>
			(one.output ?? ["text"]).join() === "text" &&
			one.providers.some(
				(other) => other.providerId === id && isActive(other),
			) &&
			one.providers.some(
				(other) =>
					other.providerId !== id &&
					isActive(other) &&
					!isZoned(other.providerId) &&
					!other.webSearchApiFormat,
			),
	);
	if (!model) {
		continue;
	}
	const other = model.providers.find(
		(one) =>
			one.providerId !== id &&
			isActive(one) &&
			!isZoned(one.providerId) &&
			!one.webSearchApiFormat,
	).providerId;
	for (const region of ["mars", "us-east-2", "eu"]) {
		both(
			`strays/listed/${id}/${region}`,
			{ model: `${id}/${model.id}:${region}` },
			withRows([imported(model, other), at(model, other, region)]),
		);
	}
}
// Every provider with a model nobody has by region, which only a listing of a stranger to the model has in one.
const lonely = new Map();
for (const model of models) {
	const active = model.providers.filter(isActive);
	if (
		(model.output ?? ["text"]).join() === "text" &&
		active.every((one) => one.providerId !== "llmgateway")
	) {
		for (const { providerId, usesPerplexityAgentApi } of active) {
			const kind = `${providerId}${usesPerplexityAgentApi ? "/agent" : ""}`;
			if (!lonely.has(kind) && active.every((one) => !one.webSearchApiFormat)) {
				lonely.set(kind, { id: providerId, model });
			}
		}
	}
}
/** What another carrier lists of a model that `id` has: a deployment, and one in a region nobody else has. */
const listedByOthers = (model, id) => {
	const listing = (region) => {
		const [table, row] = imported(model, id, { region });
		const provider_id = id === CHEAPEST ? SECOND : CHEAPEST;
		return [table, { ...row, id: `parity-lonely-${row.id}`, provider_id }];
	};
	return withRows([listing(null), listing("mars")]);
};
for (const [kind, { id, model }] of lonely) {
	const given = listedByOthers(model, id);
	const asked = { model: `${id}/${model.id}:mars` };
	both(`strays/lonely/${kind}`, asked, given);
	for (const name of [
		"sampled",
		"effort",
		"tools",
		"search",
		"schema",
		"roles",
	]) {
		chat(`strays/lonely/${kind}/${name}`, { ...ASKS[name], ...asked }, given);
	}
}
// Models that take no chats, and the names that stand for others.
for (const kind of [
	...[
		"embeddings",
		"speechGenerations",
		"transcriptions",
		"realtime",
		"ocr",
		"rerank",
	],
	...[
		"decisions",
		"search",
		"videoGenerations",
		"musicGenerations",
		"imageGenerations",
	],
]) {
	const model = models.find(({ providers: list }) =>
		list.some((one) => one[kind] && isActive(one)),
	);
	if (!model) {
		continue;
	}
	const id = model.providers.find(
		(one) => one[kind] && isActive(one),
	).providerId;
	const given = listedByOthers(model, id);
	chat(`strays/no-chat/${kind}/nowhere`, {
		model: `${id}/${model.id}:nowhere`,
	});
	chat(
		`strays/no-chat/${kind}/not-listed`,
		{ model: `${id}/${model.id}:nowhere` },
		given,
	);
	chat(
		`strays/no-chat/${kind}/listed`,
		{ model: `${id}/${model.id}:mars` },
		given,
	);
}
// A model that draws, asked for words by a provider of every kind.
const drawn = new Set();
for (const model of models.filter(({ output }) => output?.includes("image"))) {
	for (const { providerId: id } of model.providers.filter(isActive)) {
		if (!drawn.has(id)) {
			drawn.add(id);
			chat(
				`strays/draws/${id}`,
				{ model: `${id}/${model.id}:mars` },
				listedByOthers(model, id),
			);
		}
	}
}
for (const name of ["auto", "smart", "custom"]) {
	const model = models.find((one) => one.id === name);
	if (model) {
		const given = listedByOthers(model, "llmgateway");
		chat(
			`strays/stand-in/${name}/nowhere`,
			{ model: `llmgateway/${name}:nowhere` },
			given,
		);
		chat(
			`strays/stand-in/${name}/listed`,
			{ model: `llmgateway/${name}:mars` },
			given,
		);
		chat(
			`strays/stand-in/${name}/named`,
			{ model: `${CHEAPEST}/${name}:mars` },
			given,
		);
		chat(`strays/stand-in/${name}/bare`, { model: name }, given);
	}
}
