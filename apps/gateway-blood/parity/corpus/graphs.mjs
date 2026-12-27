// graph/*: dynamic routes, `dynamic/<name>`, of organizations that have them.
import { gzipSync } from "node:zlib";

import { reply } from "../lib/answers.mjs";
import { casesWith, fill, HELLO, WEATHER } from "../lib/cases.mjs";
import { byHost, fail, speak } from "../lib/formats.mjs";
import { GRAPH_TENANTS } from "../lib/routes-seed.mjs";
import { orgId } from "../lib/seed.mjs";
import { judged, PNG, rated, turns, WISHES } from "./smart.mjs";

const { call, chat, both } = casesWith({
	env: "licensed",
	tenant: "graphs",
	upstream: judged(rated(2)),
});
const go = (name, route, body = {}, options = {}) =>
	chat(`graph/${name}`, { model: `dynamic/${route}`, ...body }, options);

// Where a route ends -----------------------------------------------------------------------------

for (const route of [
	"plain",
	"by-order",
	"one-provider",
	"nobody-there",
	"no-such-model",
	"a-voice",
	"thinks",
	"retired",
	"own-priced",
	"own-unpriced",
	"own-auto",
	"own-missing",
	"unstable",
	"ends",
	"astray",
	"circles",
	"switched-off",
	"draft",
	"missing",
]) {
	both(`graph/end/${route}`, { model: `dynamic/${route}` });
}
for (const route of [
	"own-priced",
	"own-unpriced",
	"own-missing",
	"own-auto",
	"plain",
]) {
	both(
		`graph/own/${route}`,
		{ model: `dynamic/${route}` },
		{ tenant: "graphs_hybrid" },
	);
}
go(
	"own/fails",
	"own-priced",
	{},
	{ tenant: "graphs_hybrid", upstream: fail(500), poisons: true },
);

// Conditions -------------------------------------------------------------------------------------

const headers = (list) => ({ headers: list });
for (const [name, body, options] of [
	["header-eq", {}, headers({ "X-Team": "red" })],
	["header-eq", {}, headers({ "x-team": "Red" })],
	["header-eq", {}, {}],
	["header-neq", {}, headers({ "x-team": "red" })],
	["header-neq", {}, {}],
	["header-in", {}, headers({ "x-team": "red" })],
	["header-in", {}, headers({ "x-team": "green" })],
	["header-contains", {}, headers({ "x-team": "red" })],
	["header-contains", {}, headers({ "x-team": "" })],
	["header-gt", {}, headers({ "x-size": "0x10" })],
	["header-gt", {}, headers({ "x-size": "10" })],
	["header-gt", {}, headers({ "x-size": "many" })],
	["header-exists", {}, headers({ "x-team": "" })],
	["header-exists", {}, {}],
	["body-eq", { metadata: { tier: "gold" } }, {}],
	["body-eq", { metadata: { tier: "silver" } }, {}],
	["body-eq", {}, {}],
	["body-number", { max_tokens: 101 }, {}],
	["body-number", { max_tokens: 100 }, {}],
	["body-small", { max_tokens: 99 }, {}],
	["body-small", {}, {}],
	["body-bool", { stream: true }, {}],
	["body-bool", { stream: false }, {}],
	["body-deep", {}, {}],
	["body-object", {}, {}],
	["body-exists", { metadata: { tier: "" } }, {}],
	["body-exists", { metadata: {} }, {}],
	["meta-plan", {}, {}],
	["meta-ids", {}, {}],
]
	.map((entry, index) => [...entry, index])
	.map(([route, body, options, index]) => [
		`${route}/${index}`,
		{ model: `dynamic/${route}`, ...body },
		options,
	])) {
	chat(`graph/when/${name}`, body, { ...options, coldOnly: true });
}
// A body that is compressed is read once the caller is known, and the head is still asked then.
for (const [route, headers] of [
	["header-eq", { "X-Team": "red" }],
	["body-eq", {}],
]) {
	call(`graph/when/packed-${route}`, {
		headers: { "Content-Encoding": "gzip", ...headers },
		body: gzipSync(
			JSON.stringify({
				model: `dynamic/${route}`,
				messages: [HELLO],
				metadata: { tier: "gold" },
			}),
		),
		coldOnly: true,
	});
}

// The classifier ---------------------------------------------------------------------------------

for (const route of ["by-difficulty", "by-task", "by-output"]) {
	for (const score of [0, 2]) {
		go(
			`rated/${route}-${score}`,
			route,
			{},
			{ upstream: judged(rated(score)) },
		);
	}
}
both("graph/rated/stream", { model: "dynamic/by-difficulty" });
go("rated/tools", "by-task", { tools: [WEATHER] });
go(
	"rated/busy",
	"by-task",
	{},
	{
		upstream: judged(reply({ error: "busy" }, { status: 429 })),
		poisons: true,
	},
);
go(
	"rated/unclear",
	"by-task",
	{},
	{ upstream: judged(reply({ answers: {}, usage: { input_tokens: 5 } })) },
);
go("rated/no-credits", "by-difficulty", {}, { tenant: "graphs_broke" });

const SESSION = { "x-session-id": "graph-session" };
const project = orgId("graphs").replace("org", "project");
const keep = (value) => (redis) =>
	redis.set(
		`session_route_classifier:${orgId("graphs")}:${project}:graph-session`,
		value,
	);
for (const [name, before] of [
	["new", undefined],
	[
		"known",
		keep(
			JSON.stringify({
				classification: {
					difficulty: "low",
					difficultyScore: 0.1,
					task: "coding",
					outputType: "prose",
				},
			}),
		),
	],
	["empty", keep("{}")],
	["odd", keep("no json")],
	["null", keep("null")],
]) {
	go(`session/${name}`, "by-difficulty", {}, { headers: SESSION, before });
}
// The first verdict stays, whatever the later turns are like.
turns(
	"graph/session/turns",
	"graphs",
	"dynamic/by-difficulty",
	["rate:2", "rate:0", "more"],
	SESSION,
	{ env: "licensed" },
);
for (const [path, body] of [
	["/v1/messages", { max_tokens: 50, messages: [HELLO] }],
	["/v1/responses", { input: "Say hello." }],
]) {
	for (const route of ["header-eq", "body-number", "by-task", "ends"]) {
		call(`graph/through${path}/${route}`, {
			path,
			headers: { "X-Team": "red" },
			body: { model: `dynamic/${route}`, ...body },
			coldOnly: true,
		});
	}
}
for (const id of ["a", "b", "c", "d", "\u00e9", "conversation-7"]) {
	go(`split/${id}`, "split", { user: id }, { coldOnly: true });
}

// Who may serve it -------------------------------------------------------------------------------

for (const tenant of ["graphs_denied", "graphs_denied_models"]) {
	for (const route of ["plain", "by-order", "one-provider"]) {
		go(`rules/${tenant}/${route}`, route, {}, { tenant });
	}
}
for (const tenant of Object.keys(GRAPH_TENANTS).filter((name) =>
	name.includes("_policy_"),
)) {
	for (const route of ["by-task", "by-order", "own-priced"]) {
		go(`rules/${tenant}/${route}`, route, {}, { tenant, coldOnly: true });
	}
}
const spent = (tenant, provider, model) =>
	fill(
		`rate_limit:provider_cap:rpm:${orgId(tenant)}:${provider}:${model}`,
		1,
		5000,
	);
go("limits/free", "by-order", {}, { tenant: "graphs_limited" });
go(
	"limits/first-is-full",
	"by-order",
	{},
	{
		tenant: "graphs_limited",
		before: spent("graphs_limited", "aws-bedrock", "claude-haiku-4-5"),
	},
);
go(
	"limits/all-are-full",
	"plain",
	{},
	{
		tenant: "graphs_limited",
		before: async (redis) => {
			await spent("graphs_limited", "openai", "gpt-4o-mini")(redis);
			await spent("graphs_limited", "azure", "gpt-4o-mini")(redis);
		},
	},
);

// What requests want -----------------------------------------------------------------------------

go("wants/tool", "by-order", { tools: [WEATHER], tool_choice: "required" });
go("wants/no-tool", "plain", { tools: [WEATHER], tool_choice: "none" });
go("wants/effort", "thinks", { reasoning_effort: "high" });
go("wants/effort-nobody-has", "plain", { reasoning_effort: "high" });
go("wants/room", "plain", { max_tokens: 9_000_000 });
go("wants/latency", "by-order", { routing: "latency" });
for (const [name, body] of Object.entries(WISHES)) {
	for (const route of ["plain", "free", "by-order"]) {
		go(`wants/${name}-${route}`, route, body);
	}
}
go(
	"wants/free-of-its-own",
	"own-priced",
	{ free_models_only: true },
	{ tenant: "graphs_hybrid" },
);
go("wants/search", "one-provider", { tools: [{ type: "web_search" }] });
go("wants/search-nobody-has", "plain", { tools: [{ type: "web_search" }] });
go("wants/json", "by-order", { response_format: { type: "json_object" } });
go("wants/a-look", "by-task", {
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "What is this?" },
				{ type: "image_url", image_url: { url: PNG } },
			],
		},
	],
});
for (const [name, judge] of [
	["", rated(0)],
	["-unrated", reply({ error: "busy" }, { status: 429 })],
]) {
	go(
		`rated/then-refused${name}`,
		"rated-end",
		{},
		{ upstream: judged(judge), poisons: name !== "" },
	);
}
go(
	"rated/client-leaves",
	"by-task",
	{ stream: true },
	{
		upstream: judged(reply({ answers: {} }, { delayMs: 3000 })),
		hangUpAfter: { ms: 800 },
		coldOnly: true,
	},
);
both(
	"graph/fails-over",
	{ model: "dynamic/by-order" },
	{
		upstream: judged(rated(0), byHost({ "amazonaws.com": fail(500) }, speak())),
		poisons: true,
	},
);
both(
	"graph/fails",
	{ model: "dynamic/by-order" },
	{ upstream: judged(rated(0), fail(500)), poisons: true },
);
