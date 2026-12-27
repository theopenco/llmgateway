// smart/*: the model an organization's own list and a classifier choose.
import { casesWith, CHAT, headersFor, WEATHER } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { dropBeforeHeaders, reply } from "../lib/answers.mjs";
import { byHost, fail, speak } from "../lib/formats.mjs";
import { SMART_TENANTS } from "../lib/routes-seed.mjs";
import { orgId } from "../lib/seed.mjs";

/** The classifier's answer: how hard the request is, and what else is given. */
export const rated = (score, answers = {}, usage = { input_tokens: 812 }) =>
	reply({
		model: "jev",
		answers: {
			difficulty: {
				type: "score",
				score,
				confidence: 0.8,
				probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 },
			},
			task: { type: "choice", choice: "coding" },
			output_type: { type: "choice", choice: "code" },
			effort: {
				type: "choice",
				choice: ["low", "medium", "high"][Math.round(score)],
			},
			...answers,
		},
		usage,
	});
export const judged = (judge, other = speak()) =>
	byHost({ "api.typesafe.ai": judge }, other);

const { add, chat, both } = casesWith({
	env: "all",
	model: "smart",
	tenant: "smart_jev",
	upstream: judged(rated(0)),
});

for (const tenant of Object.keys(SMART_TENANTS)) {
	both(`smart/tenant/${tenant}`, {}, { tenant });
}
both("smart/tenant/with-provider", { model: "llmgateway/smart" });
for (const score of [0, 1, 2]) {
	both(`smart/rated/${score}`, {}, { upstream: judged(rated(score)) });
}
both(
	"smart/rated/favourite",
	{ max_tokens: 9000 },
	{
		upstream: judged(
			rated(2, {
				best_model: {
					type: "choice",
					choice: "claude-sonnet-4-6",
					confidence: 0.9,
					probabilities: { "claude-sonnet-4-6": 0.9, "gpt-5-mini": 0.1 },
				},
			}),
		),
	},
);
chat(
	"smart/rated/little-room",
	{ max_tokens: 100 },
	{ upstream: judged(rated(2)) },
);
chat("smart/rated/no-usage", {}, { upstream: judged(rated(1, {}, undefined)) });
for (const [name, count] of Object.entries({
	zero: 0,
	negative: -7,
	fraction: 1.5,
	text: "12",
	nothing: null,
	list: [3],
	huge: 1e21,
	tiny: 1e-9,
})) {
	chat(
		`smart/rated/counts-${name}`,
		{},
		{
			upstream: judged(
				rated(1, {}, { input_tokens: count, output_tokens: count }),
			),
		},
	);
}
chat(
	"smart/rated/callers-effort",
	{ reasoning_effort: "low" },
	{ upstream: judged(rated(2)) },
);
chat("smart/rated/tools", { tools: [WEATHER] }, { upstream: judged(rated(1)) });
chat(
	"smart/rated/talk",
	{
		messages: [
			{ role: "system", content: "x".repeat(1200) },
			{ role: "user", content: "é 😀 ".repeat(3000) },
			{ role: "assistant", content: "Fine." },
			{ role: "user", content: [{ type: "text", text: "Go on" }] },
		],
	},
	{ upstream: judged(rated(1)) },
);
for (const [name, judge] of Object.entries({
	busy: reply({ error: "busy" }, { status: 429 }),
	broken: reply("oops", { status: 500 }),
	unclear: reply({
		answers: { task: { choice: "coding" } },
		usage: { input_tokens: 5 },
	}),
	text: reply("fine"),
	gone: dropBeforeHeaders(),
})) {
	for (const tenant of ["smart_jev", "smart_fallback"]) {
		chat(
			`smart/silent/${name}-${tenant}`,
			{},
			{ tenant, upstream: judged(judge), poisons: true },
		);
	}
}
chat("smart/refused/max-tokens", { max_tokens: 9_000_000 });
both("smart/fails", {}, { upstream: judged(rated(0), fail(400)) });
both(
	"smart/fails-over",
	{},
	{
		upstream: judged(rated(2), byHost({ "anthropic.com": fail(500) }, speak())),
		poisons: true,
	},
);

// Dynamic routes, for organizations that do not have them ------------------------------------------

for (const model of [
	"dynamic/support",
	"dynamic/a-1",
	"dynamic/",
	"dynamic/A",
	"dynamic/a--b",
]) {
	both(
		`smart/route/${model.slice(8) || "nameless"}`,
		{ model },
		{ tenant: "smart_unset" },
	);
}
chat(
	"smart/route/two-slashes",
	{ model: "dynamic/a/b" },
	{ tenant: "smart_unset" },
);
chat(
	"smart/route/no-credits",
	{ model: "dynamic/support" },
	{ tenant: "smart_byok_broke" },
);

// Sessions ---------------------------------------------------------------------------------------

const SESSION = { "x-session-id": "smart-session" };
const keyOf = (tenant, kind = "") =>
	`session_auto_routing${kind}:${orgId(tenant)}:${orgId(tenant).replace("org", "project")}:smart-session`;
/** The session as an earlier turn left it. */
const earlier =
	(entry = {}, activity = {}) =>
	async (redis) => {
		await redis.set(
			keyOf("smart_jev"),
			JSON.stringify({
				version: 3,
				classification: {
					difficulty: "low",
					difficultyScore: 0,
					task: "coding",
					effort: "low",
				},
				selectedModel: "gpt-4o-mini",
				effort: "low",
				turnCount: 4,
				turnsSinceCheck: 3,
				turnsSinceSwitch: 3,
				lastCheckAt: 1_700_000_000_000,
				...entry,
			}),
		);
		await redis.hset(keyOf("smart_jev", "_activity"), {
			lastActivityAt: Date.now() - 30_000,
			lastFinishReason: "completed",
			lastProvider: "openai",
			lastPromptTokens: 9000,
			requests: 8,
			promptTokens: 60_000,
			cachedTokens: 40_000,
			outputTokens: 5000,
			...activity,
		});
	};
const change = (choice, confidence = 0.9) => ({
	work_change: { type: "choice", choice, confidence },
});
both(
	"smart/session/first",
	{},
	{ headers: SESSION, upstream: judged(rated(1)) },
);
for (const [name, before, judge] of [
	["reused", earlier({ turnsSinceCheck: 0 }), rated(0)],
	["mid-turn", earlier({}, { lastFinishReason: "tool_calls" }), rated(0)],
	["scan-same", earlier(), rated(0, change("same"))],
	["scan-harder", earlier(), rated(2, change("harder"))],
	["scan-unclear", earlier(), rated(2, change("unclear"))],
	[
		"scan-cheaper",
		earlier({
			selectedModel: "claude-sonnet-4-6",
			effort: "high",
			classification: { difficulty: "high" },
		}),
		rated(0, change("easier")),
	],
	["scan-silent", earlier(), reply("oops", { status: 500 })],
	[
		"cache-expired",
		earlier(
			{ turnsSinceCheck: 0 },
			{ lastProvider: "anthropic", lastActivityAt: 1_700_000_000_000 },
		),
		rated(2, change("harder")),
	],
	[
		"model-gone",
		earlier({ selectedModel: "gpt-3", turnsSinceCheck: 0 }),
		rated(0),
	],
	[
		"no-activity",
		async (redis) => {
			await earlier()(redis);
			await redis.del(keyOf("smart_jev", "_activity"));
		},
		rated(0, change("easier")),
	],
	["odd-entry", (redis) => redis.set(keyOf("smart_jev"), "no json"), rated(1)],
]) {
	chat(
		`smart/session/${name}`,
		{},
		{
			headers: SESSION,
			before,
			upstream: judged(judge),
			poisons: name === "scan-silent",
		},
	);
}
chat(
	"smart/session/broken",
	{},
	{
		headers: SESSION,
		before: (redis) => redis.hset(keyOf("smart_jev"), "a", "b"),
	},
);
chat(
	"smart/session/fails",
	{},
	{
		headers: SESSION,
		before: earlier(),
		upstream: judged(rated(0), fail(400)),
	},
);
chat(
	"smart/session/client-leaves",
	{ stream: true },
	{
		headers: SESSION,
		before: earlier({ turnsSinceCheck: 0 }),
		upstream: judged(rated(0), speak({}, { size: 200, gapMs: 40 })),
		hangUpAfter: { events: 2 },
	},
);
chat(
	"smart/session/without-classifier",
	{},
	{ tenant: "smart_none", headers: SESSION },
);

/** Rates by what the last message asks for: `rate:2` is hard, `rate:2:harder` also says how the work has changed. */
const listening = (call) => {
	const [, score, now] =
		[...call.record.body.toString().matchAll(/rate:(\d)(?::(\w+))?/g)].at(-1) ??
		[];
	return rated(Number(score ?? 1), now ? change(now) : {})(call);
};
/** Several turns of one session on one connection, each with all that was said before. */
export function turns(name, tenant, model, said, headers = SESSION, more = {}) {
	const messages = [{ role: "system", content: "You are concise." }];
	const steps = [];
	for (const [index, content] of said.entries()) {
		messages.push({ role: "user", content });
		const body = JSON.stringify({ model, messages, stream: index % 2 === 1 });
		steps.push(
			{
				write: encodeRequest({
					method: "POST",
					path: CHAT,
					headers: headersFor(tenant, body, headers),
					body,
				}),
			},
			{ expect: index + 1 },
			// What a response leaves for the next turn is written after it.
			{ sleep: 300 },
		);
		messages.push({ role: "assistant", content: `Answer ${index}.` });
	}
	add(name, {
		tenant,
		methods: said.map(() => "POST"),
		steps,
		upstream: judged(listening),
		coldOnly: true,
		...more,
	});
}
turns("smart/turns/grows", "smart_jev", "smart", [
	"rate:0",
	"more",
	"more",
	"rate:2:harder",
	"more",
	"more",
	"more",
	"rate:0:easier",
	"more",
]);
turns("smart/turns/stays", "smart_jev", "smart", [
	"rate:1",
	"more",
	"rate:1:same",
	"more",
	"rate:1:same",
]);
turns(
	"smart/turns/without-session",
	"smart_jev",
	"smart",
	["rate:0", "rate:2"],
	{},
);
turns("smart/turns/project", "smart_project", "smart", [
	"rate:2",
	"more",
	"rate:0:easier",
	"more",
]);

// What requests bring along ------------------------------------------------------------------------

export const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SEEN = {
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "What is this?" },
				{ type: "image_url", image_url: { url: PNG } },
			],
		},
	],
};
const SEARCH = { type: "web_search" };
/** Wishes that keep some models out, or all of them. */
export const WISHES = {
	"free-only": { free_models_only: true },
	"price-of-one": { max_price: { input: 0.000_000_3 } },
	"price-of-none": { max_price: { input: 0.000_000_000_01 } },
	"no-thinking": { no_reasoning: true },
	flex: { service_tier: "flex" },
	choices: { n: 2 },
};
for (const tenant of ["smart_jev", "smart_none"]) {
	for (const [name, body] of Object.entries({
		picture: SEEN,
		"picture-and-tool": { ...SEEN, tools: [WEATHER] },
		search: { tools: [SEARCH] },
		"search-and-tool": { tools: [SEARCH, WEATHER] },
		// The cheapest model has no search of its own, and the gateway's would look at the picture a second time.
		...(tenant === "smart_jev" && {
			"search-of-picture": { ...SEEN, tools: [SEARCH] },
		}),
		"tool-required": { tools: [WEATHER], tool_choice: "required" },
		"tool-named": {
			tools: [WEATHER],
			tool_choice: { type: "function", function: { name: "get_weather" } },
		},
		"tool-forbidden": { tools: [WEATHER], tool_choice: "none" },
		json: { response_format: { type: "json_object" } },
		"json-schema": {
			response_format: {
				type: "json_schema",
				json_schema: { name: "a", schema: { type: "object", properties: {} } },
			},
		},
		thinks: { reasoning_effort: "high", max_tokens: 8000 },
		"thinks-not": { reasoning_effort: "none" },
		latency: { routing: "latency" },
		...WISHES,
	})) {
		chat(`smart/brings/${name}-${tenant}`, body, {
			tenant,
			upstream: judged(rated(2)),
			coldOnly: true,
		});
	}
}
chat("smart/brings/free-only-smart_free", WISHES["free-only"], {
	tenant: "smart_free",
	coldOnly: true,
});
for (const [name, body] of Object.entries({
	picture: SEEN,
	search: { tools: [SEARCH] },
	tool: { tools: [WEATHER] },
})) {
	chat(`smart/brings/${name}-devpass`, body, {
		tenant: "smart_devpass",
		coldOnly: true,
	});
}

// A classifier that takes its time -----------------------------------------------------------------

const slowly = (delayMs) => reply({ answers: {} }, { delayMs });
for (const tenant of ["smart_jev", "smart_fallback"]) {
	chat(
		`smart/slow/too-slow-${tenant}`,
		{},
		{ tenant, upstream: judged(slowly(7000)), coldOnly: true, poisons: true },
	);
}
chat(
	"smart/slow/in-time",
	{},
	{
		upstream: judged(async (call) => {
			await new Promise((done) => setTimeout(done, 1500));
			return await rated(2)(call);
		}),
		coldOnly: true,
	},
);
chat(
	"smart/slow/in-a-session",
	{},
	{
		headers: SESSION,
		before: earlier(),
		upstream: judged(slowly(7000)),
		coldOnly: true,
		poisons: true,
	},
);
chat(
	"smart/slow/client-leaves",
	{ stream: true },
	{
		upstream: judged(slowly(3000)),
		hangUpAfter: { ms: 800 },
		coldOnly: true,
	},
);
