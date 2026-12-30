// search-loop/*: chats with a web search their provider cannot do, so that the gateway searches: between the calls of a model
// that has functions, before the call of one that has none.
import { gzipSync } from "node:zlib";

import { cut, reply } from "../lib/answers.mjs";
import { casesWith, HELLO, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { searching } from "../lib/engines.mjs";
import { fail, failInside, REASONING, speak } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";
import { setting } from "./safety.mjs";

const { call: request, chat, both } = casesWith({ env: "all", coldOnly: true });

const SEARCH = { type: "web_search" };
const ASK = {
	messages: [SYSTEM, { role: "user", content: "Weather in Zürich? 😀" }],
};
const call = (query, id = "s1") => ({
	id,
	name: "web_search",
	input: { query },
});
const calls = (...tools) => speak({ text: ["Let me look. "], tools });
const LOOK = calls(call("weather zürich"));
const LOOKS = searching([LOOK, speak()]);

// Every way a model is asked ---------------------------------------------------------------------

const isPlain = ({ stability, free, output }) => !stability && !free && !output;
const routes = textRoutes.filter(
	({ model, mapping }) =>
		mapping.webSearch !== true && !mapping.regions && isPlain(model),
);
/** The first route of each provider that fits. */
function kindsOf(fits) {
	const kinds = new Map();
	for (const { provider, model, mapping } of routes.filter(fits)) {
		const kind = [provider, mapping.apiFormat].filter(Boolean).join("-");
		if (!kinds.has(kind)) {
			kinds.set(kind, `${provider}/${model.id}`);
		}
	}
	return kinds;
}
const callers = kindsOf(({ mapping }) => mapping.tools);
const others = kindsOf(({ mapping }) => !mapping.tools);
for (const [kind, model] of callers) {
	both(
		`search-loop/caller/${kind}`,
		{ model, ...ASK, tools: [SEARCH] },
		{ upstream: LOOKS },
	);
}
for (const [kind, model] of others) {
	both(
		`search-loop/other/${kind}`,
		{ model, ...ASK, tools: [SEARCH] },
		{ upstream: searching([speak()]) },
	);
}

const firstOf = (provider, kinds) =>
	[...kinds].find(([kind]) => kind.startsWith(provider))?.[1] ??
	[...kinds.values()][0];
const CALLER = firstOf("groq", callers);
const OTHER = firstOf("groq", others);
const base = { model: CALLER, ...ASK };
const plain = { model: OTHER, ...ASK };

// Conversations -----------------------------------------------------------------------------------

const TALKS = {
	"answers-at-once": [speak()],
	"thinks-first": [
		speak({ reasoning: REASONING, tools: [call("weather zürich")] }),
		speak({ reasoning: REASONING }),
	],
	"two-at-once": [calls(call("one"), call("two", "s2")), speak()],
	"one-after-another": [LOOK, calls(call("more", "s2")), speak()],
	"never-stops": [LOOK],
	"finds-nothing": [calls(call("nothing")), speak()],
	"empty-query": [calls(call("  ")), speak()],
	"engine-500": [calls(call("fail:500")), speak()],
	"engine-500-once": [calls(call("fail:500-once")), speak()],
	"engine-429": [calls(call("fail:429")), speak()],
	"engine-401": [calls(call("fail:401")), speak()],
	"engine-reset": [calls(call("fail:reset")), speak()],
	"engine-reset-once": [calls(call("fail:reset-once")), speak()],
	"engine-garbled": [calls(call("fail:garbled")), speak()],
	"engine-odd": [calls(call("fail:odd")), speak()],
	"engine-broken": [calls(call("fail:broken")), speak()],
	"fails-later": [LOOK, fail(400, "Bad turn")],
	"fails-later-500": [LOOK, fail(500), speak()],
	"fails-inside-later": [LOOK, failInside(500)],
	"refused-at-once": [fail(400, "Bad request")],
	"filtered-later": [LOOK, speak({ finish: "filter" })],
	"too-long": [LOOK, speak({ finish: "length" })],
	"says-nothing": [LOOK, speak({ text: [] })],
};
for (const [name, rounds] of Object.entries(TALKS)) {
	both(
		`search-loop/talk/${name}`,
		{ ...base, tools: [SEARCH] },
		{ upstream: searching(rounds), poisons: name.includes("fail") },
	);
}
both(
	"search-loop/talk/first-round-fails",
	{ ...base, tools: [SEARCH] },
	{ upstream: searching([fail(500)]), poisons: true },
);
both(
	"search-loop/talk/first-round-fails-once",
	{ ...base, tools: [SEARCH] },
	{
		upstream: searching([fail(500), fail(500), fail(500), speak()]),
		poisons: true,
	},
);

// With functions of the caller's ------------------------------------------------------------------

const weather = { id: "w1", name: "get_weather", input: { city: "Bern" } };
const withFunctions = {
	...base,
	tools: [WEATHER, SEARCH],
	parallel_tool_calls: true,
};
both("search-loop/functions/search", withFunctions, { upstream: LOOKS });
both("search-loop/functions/own", withFunctions, {
	upstream: searching([calls(weather)]),
});
both("search-loop/functions/both", withFunctions, {
	upstream: searching([calls(call("one"), weather, call("two", "s2"))]),
});
both("search-loop/functions/own-later", withFunctions, {
	upstream: searching([LOOK, calls(weather)]),
});
both(
	"search-loop/functions/same-name",
	{
		...base,
		tools: [
			{ ...WEATHER, function: { ...WEATHER.function, name: "web_search" } },
			SEARCH,
		],
	},
	{ upstream: searching([speak()]) },
);

// How it is asked for -----------------------------------------------------------------------------

const place = { city: "Zürich", country: "ch", timezone: "Europe/Zurich" };
const ASKED = {
	flag: { web_search: true },
	options: {
		web_search_options: {
			search_context_size: "low",
			user_location: { type: "approximate", approximate: place },
		},
	},
	high: {
		tools: [{ ...SEARCH, search_context_size: "high", user_location: place }],
	},
	allowed: {
		tools: [{ ...SEARCH, allowed_domains: ["example.net", " .example.com"] }],
	},
	blocked: { tools: [{ ...SEARCH, blocked_domains: ["example.com"] }] },
	"one-use": { tools: [{ ...SEARCH, max_uses: 1 }] },
	twice: { tools: [SEARCH, { ...SEARCH, max_uses: 7 }] },
	none: { tools: [SEARCH], tool_choice: "none" },
	required: { tools: [SEARCH], tool_choice: "required" },
	auto: { tools: [SEARCH], tool_choice: "auto" },
	"required-with-functions": {
		tools: [SEARCH, WEATHER],
		tool_choice: "required",
	},
	demanded: { tools: [SEARCH], tool_choice: SEARCH },
	usage: { web_search: true, stream_options: { include_usage: true } },
	params: {
		web_search: true,
		temperature: 0.5,
		max_tokens: 300,
		user: "u1",
		metadata: { a: 1 },
	},
	json: { tools: [SEARCH], response_format: { type: "json_object" } },
	"two-answers": { tools: [SEARCH], n: 2 },
	"one-answer": { tools: [SEARCH], n: 1 },
};
for (const [name, asked] of Object.entries(ASKED)) {
	both(
		`search-loop/asked/${name}/caller`,
		{ ...base, ...asked },
		{ upstream: LOOKS },
	);
	if (!name.includes("functions")) {
		both(
			`search-loop/asked/${name}/other`,
			{ ...plain, ...asked },
			{ upstream: searching([speak()]) },
		);
	}
}
for (const [name, rounds] of Object.entries({
	skipped: [speak()],
	failed: [calls(call("fail:500")), speak()],
	"found-nothing": [calls(call("nothing")), speak()],
	"found-halves": [calls(call("in two")), speak()],
})) {
	both(
		`search-loop/demanded/${name}`,
		{ ...base, tools: [SEARCH], tool_choice: SEARCH },
		{ upstream: searching(rounds) },
	);
}

// A search before the model is asked --------------------------------------------------------------

const PLANS = {
	"three-queries": {
		search: true,
		queries: ["one", "two", "two", "three", "four"],
	},
	unneeded: { search: false, queries: [] },
	empty: { search: true, queries: [] },
	"no-plan": { text: "I would search for the weather." },
	"fails-500": fail(500),
	"fails-429": fail(429),
	redirects: reply("", { status: 302, headers: { location: "/elsewhere" } }),
	resets: ({ record, res }) => cut(record, res),
	"resets-once": {
		once: ({ record, res }) => cut(record, res),
		text: '{"search":true,"queries":["weather"]}',
	},
	"engine-fails": { search: true, queries: ["fail:500"] },
	"finds-nothing": { search: true, queries: ["nothing"] },
	"finds-halves": { search: true, queries: ["in two"] },
};
for (const [name, plan] of Object.entries(PLANS)) {
	for (const [way, choice] of [
		["offered", {}],
		["demanded", { tool_choice: SEARCH }],
	]) {
		both(
			`search-loop/ahead/${name}/${way}`,
			{ ...plain, tools: [SEARCH], ...choice },
			{ upstream: searching([speak()], plan) },
		);
	}
}
const LONG = `${"Some context. ".repeat(400)}What is new in Zürich?`;
for (const [name, messages] of Object.entries({
	turns: [
		SYSTEM,
		HELLO,
		{ role: "assistant", content: "Hello." },
		{
			role: "user",
			content: [
				{ type: "text", text: "And who\n won?" },
				{ type: "text", text: "Tell me." },
			],
		},
	],
	long: [{ role: "user", content: LONG }],
	"ends-with-assistant": [HELLO, { role: "assistant", content: "Hel" }],
	halves: '[{"role":"user","content":"Half \\ud83d here"}]',
})) {
	both(
		`search-loop/ahead/messages/${name}`,
		{
			...plain,
			web_search: true,
			messages: typeof messages === "string" ? JSON.parse(messages) : messages,
		},
		{ upstream: searching([speak()]) },
	);
}
for (const [name, rounds] of Object.entries({
	"fails-400": [fail(400)],
	"fails-500": [fail(500)],
	"fails-500-once": [fail(500), speak()],
	"fails-inside": [failInside(500)],
	filtered: [speak({ finish: "filter" })],
	"says-nothing": [speak({ text: [] })],
	"no-usage": [speak({ usage: null })],
})) {
	both(
		`search-loop/ahead/provider/${name}`,
		{ ...plain, web_search: true },
		{ upstream: searching(rounds), poisons: true },
	);
}

// Engines and money --------------------------------------------------------------------------------

const organization = (tenant, columns) => ({
	tenant,
	before: async (_, database) => {
		for (const [name, value] of Object.entries(columns)) {
			await database.query(
				`update organization set ${name} = $1 where id = $2`,
				[value, orgId(tenant)],
			);
		}
	},
	after: async (_, database) => {
		await database.query(
			"update organization set web_search_engine = null, credits = '100', provider_compliance_policy = null where id = $1",
			[orgId(tenant)],
		);
	},
});
const exa = organization("unicode", { web_search_engine: "exa" });
both(
	"search-loop/exa/caller",
	{ ...base, tools: [SEARCH] },
	{ ...exa, upstream: LOOKS },
);
both(
	"search-loop/exa/other",
	{
		...plain,
		tools: [
			{ ...SEARCH, blocked_domains: ["example.org"], user_location: place },
		],
	},
	{ ...exa, upstream: searching([speak()]) },
);
both(
	"search-loop/exa/unknown",
	{ ...plain, tools: [SEARCH] },
	{
		...organization("unicode", { web_search_engine: "bing" }),
		upstream: searching([speak()]),
	},
);

// Policies judge the engine and the one who writes the queries like providers.
for (const [name, rules, engine] of [
	["engine", { blockedProviders: ["perplexity"] }],
	["other-engine", { blockedProviders: ["exa"] }, "exa"],
	["training", { blockApiTraining: true }, "exa"],
	["certified", { requireSoc2: true }],
	["planner", { blockedProviders: ["google-ai-studio"] }],
	["unconcerned", { blockedProviders: ["cerebras"] }],
]) {
	const policed = organization("unicode", {
		web_search_engine: engine ?? null,
		provider_compliance_policy: JSON.stringify({ enabled: true, ...rules }),
	});
	for (const [way, choice] of [
		["offered", {}],
		["demanded", { tool_choice: SEARCH }],
	]) {
		both(
			`search-loop/policy/${name}/${way}/caller`,
			{ ...base, tools: [SEARCH], ...choice },
			{ ...policed, upstream: LOOKS },
		);
		both(
			`search-loop/policy/${name}/${way}/other`,
			{ ...plain, tools: [SEARCH], ...choice },
			{ ...policed, upstream: searching([speak()]) },
		);
	}
}

// This tenant has a key of its own for the provider of `base`.
for (const [credits, columns] of [
	["with-credits", { credits: "100" }],
	["without-credits", { credits: "0" }],
]) {
	for (const [way, choice] of [
		["offered", {}],
		["demanded", { tool_choice: SEARCH }],
	]) {
		both(
			`search-loop/own-key/${credits}/${way}`,
			{ ...base, tools: [SEARCH], ...choice },
			{ ...organization("byok_foreign", columns), upstream: LOOKS },
		);
	}
}

// The client leaves --------------------------------------------------------------------------------

const slow = (options) => speak(options, { gapMs: 500, size: 300 });
for (const [name, rounds, hangUpAfter] of [
	[
		"before-the-search",
		[slow({ tools: [call("one")] }), speak()],
		{ events: 1 },
	],
	["in-the-search", [calls(call("slow")), speak()], { ms: 2500 }],
	[
		"in-the-answer",
		[LOOK, slow({ text: Array(12).fill("Sunny again. ") })],
		{ events: 10 },
	],
]) {
	chat(
		`search-loop/leaves/${name}`,
		{ ...base, tools: [SEARCH], stream: true },
		{
			upstream: searching(rounds),
			hangUpAfter,
			settleMs: 4000,
		},
	);
}
chat(
	"search-loop/leaves/ahead",
	{ ...plain, tools: [SEARCH], stream: true },
	{
		upstream: searching([slow({})]),
		hangUpAfter: { events: 2 },
		settleMs: 1000,
	},
);

// The content filter reads what the caller wrote, once.
for (const [name, text] of [
	["harmless", "Weather in Zürich?"],
	["harmful", "classify:harmful"],
]) {
	for (const [kind, model, rounds] of [
		["caller", CALLER, [LOOK, speak()]],
		["other", OTHER, [speak()]],
	]) {
		both(
			`search-loop/filter/${name}/${kind}`,
			{ model, messages: [{ role: "user", content: text }], tools: [SEARCH] },
			{
				...setting({
					classifier: "internal",
					internalScope: "latest_turn",
					enforceProviderIds: [model.slice(0, model.indexOf("/"))],
				}),
				tenant: "pinnedtier",
				upstream: searching(rounds),
			},
		);
	}
}

// Who asks -----------------------------------------------------------------------------------------

// End users pay from a wallet, which holds the most a chat can cost.
for (const tenant of [
	"guest_paying",
	"guest_poor",
	"guest_hybrid",
	"guest_old",
]) {
	for (const [name, body, rounds] of [
		["caller", base, [LOOK, speak()]],
		["caller-at-once", base, [speak()]],
		["caller-refused-later", base, [LOOK, fail(400)]],
		["other", plain, [speak()]],
	]) {
		both(
			`search-loop/guest/${tenant}/${name}`,
			{ ...body, tools: [SEARCH] },
			{ tenant, leavesHeld: true, upstream: searching(rounds) },
		);
	}
}

for (const [kind, model, rounds] of [
	["caller", CALLER, [LOOK, speak()]],
	["other", OTHER, [speak()]],
]) {
	for (const [way, more] of [
		["offered", {}],
		["demanded", { tool_choice: { type: "tool", name: "web_search" } }],
	]) {
		for (const stream of [false, true]) {
			request(`search-loop/messages/${kind}/${way}${stream ? "-stream" : ""}`, {
				path: "/v1/messages",
				body: {
					model,
					stream,
					max_tokens: 500,
					messages: [HELLO],
					tools: [
						{ type: "web_search_20250305", name: "web_search", max_uses: 2 },
					],
					...more,
				},
				upstream: searching(rounds),
			});
		}
	}
	for (const stream of [false, true]) {
		request(`search-loop/responses/${kind}${stream ? "-stream" : ""}`, {
			path: "/v1/responses",
			body: { model, stream, input: "Weather in Zürich?", tools: [SEARCH] },
			upstream: searching([speak()]),
		});
	}
}

request("search-loop/compressed", {
	path: "/v1/chat/completions",
	body: gzipSync(JSON.stringify({ ...base, tools: [SEARCH] })),
	headers: { "content-encoding": "gzip", "x-source": "example.com" },
	upstream: LOOKS,
});

// Routing ------------------------------------------------------------------------------------------

both(
	"search-loop/routing/no-provider",
	{ ...base, model: CALLER.slice(CALLER.indexOf("/") + 1), tools: [SEARCH] },
	{ upstream: LOOKS },
);
both(
	"search-loop/headers",
	{ ...base, tools: [SEARCH] },
	{
		upstream: LOOKS,
		headers: {
			"x-request-id": "parity-search",
			"x-source": "example.com",
			"x-session-id": "s-1",
			"x-llmgateway-kind": "zürich",
			"x-no-fallback": "true",
		},
	},
);
