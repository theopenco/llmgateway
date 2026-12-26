// prompt/*: chats made of a managed prompt. chain/*: `models`, one after the other until one answers.
import {
	completion,
	dropBeforeHeaders,
	ordinary,
	reply,
	silence,
	stream,
} from "../lib/answers.mjs";
import { casesWith, HELLO, say, WEATHER } from "../lib/cases.mjs";
import {
	byHost,
	fail,
	failInside,
	sayNothing,
	speak,
} from "../lib/formats.mjs";
const THINKS = textRoutes.find(
	({ provider, mapping }) =>
		provider === "openai" &&
		mapping.reasoning &&
		mapping.reasoningEfforts?.includes("medium"),
).model.id;

import {
	FOUR,
	FOUR_PROVIDERS,
	textModels,
	textRoutes,
} from "../lib/providers.mjs";
import { SPONSOR_SECRET } from "../lib/seed.mjs";
import { BLOCKS, LOGS, setting } from "./safety.mjs";
import { rated } from "./smart.mjs";

const { chat, both, call } = casesWith({
	env: "openai",
	model: undefined,
});

// Managed prompts -----------------------------------------------------------------------------

const prompt = (name, body, options = {}) =>
	chat(
		`prompt/${name}`,
		{ messages: undefined, ...body },
		{ tenant: "prompts", expect: 200, ...options },
	);
const NAMES = { name: "Ada", n: 1.5 };

for (const stream of [undefined, true]) {
	const more = { stream, ...(stream && { temperature: 0.7 }) };
	const suffix = stream ? "-stream" : "";
	prompt(`production${suffix}`, {
		prompt: { id: "greeting", variables: NAMES },
		...more,
	});
	prompt(`model${suffix}`, { model: "@prompt/plain", ...more, ...say("Go.") });
}
prompt("by-id", {
	prompt: { id: "parity-prompt-prompts-greeting", variables: NAMES },
});
prompt("version", {
	prompt: { id: "greeting", version: 2, variables: { topic: "tea" } },
	model: "gpt-4o",
	messages: [HELLO],
});
prompt("label", {
	prompt: { id: "greeting", label: "staging", variables: { topic: "é 🚀" } },
	model: "gpt-4o",
});
prompt("latest", { model: "@prompt/greeting@latest" });
prompt("model-version", { model: "@prompt/greeting@3", max_tokens: 9 });
prompt("effort-of-caller", {
	prompt: { id: "thinking" },
	messages: [HELLO],
	model: `openai/${THINKS}`,
	reasoning: { effort: "medium" },
});
prompt("effort-of-prompt", {
	prompt: { id: "thinking" },
	model: `openai/${THINKS}`,
});
prompt("session", {
	model: "@prompt/greeting@3",
	session_id: "prompted",
});
prompt("half", {
	prompt: { id: "greeting", variables: { name: "\ud800", n: true } },
});
prompt(
	"not-retained",
	{ prompt: { id: "bare" }, model: "gpt-4o-mini" },
	{
		tenant: "prompts_quiet",
	},
);
for (const [name, body, status, options] of [
	["both", { model: "@prompt/plain", prompt: { id: "plain" } }, 400],
	["missing-variables", { prompt: { id: "greeting" } }, 400],
	["no-default-model", { model: "@prompt/bare" }, 400],
	["no-model-at-all", { prompt: { id: "bare" } }, 400],
	["unknown", { prompt: { id: "nobody" } }, 404],
	["unknown-model", { model: "@prompt/nobody@3" }, 404],
	["unknown-label", { model: "@prompt/greeting@canary" }, 404],
	["unknown-version", { model: "@prompt/greeting@9" }, 404],
	["unlabelled", { model: "@prompt/unlabelled" }, 404],
	["without-versions", { model: "@prompt/empty@latest" }, 404],
	["wrong-parameters", { prompt: { id: "wrong" } }, 400],
	["wrong-model", { model: "@prompt/wrong@2" }, 400],
	["another", { model: "@prompt/another" }, 400],
	["another-by-field", { prompt: { id: "another" } }, 400],
	...[
		"@",
		"@prompt",
		"@prompt/",
		"@nobody",
		"@nobody/m",
		"@prompt/plain@",
		"@prompt/a@0",
		"@gpt-4o-mini",
	].map((model) => [`at/${model}`, { model }, 400]),
	["without-messages", { model: "@prompt/wrong@3" }],
	["id-of-many", { prompt: { id: "x".repeat(101) } }, 400],
	["label-and-version", { prompt: { id: "a", label: "b", version: 1 } }, 400],
	["empty-id", { prompt: { id: "" } }, 400],
	["odd-label", { prompt: { id: "a", label: "1b" } }, 400],
	["not-an-object", { prompt: "greeting" }, 400],
	["large-version", { model: "@prompt/greeting@4000000000" }],
	["huge-version", { model: "@prompt/greeting@99999999999999999999" }, 400],
	[
		"expired",
		{ model: "@prompt/greeting@3" },
		401,
		{ tenant: "prompts_expired" },
	],
	["key-off", { model: "@prompt/greeting@3" }, 401, { tenant: "prompts_off" }],
	["other-project", { model: "@prompt/plain" }, 404, { tenant: "t01" }],
	["guest", { model: "@prompt/plain" }, 404, { tenant: "guest_paying" }],
	[
		"no-key",
		{ model: "@prompt/plain" },
		401,
		{ headers: { Authorization: null } },
	],
	[
		"no-key-and-both",
		{ model: "@prompt/plain", prompt: { id: "plain" } },
		400,
		{ headers: { Authorization: null } },
	],
	[
		"bad-source",
		{ prompt: { id: "nobody" } },
		404,
		{ headers: { "x-source": "not a source!" } },
	],
	[
		"bad-source-late",
		{ model: "@prompt/plain" },
		400,
		{ headers: { "x-source": "not a source!" } },
	],
]) {
	prompt(`refused/${name}`, body, { expect: status, ...options });
}
prompt(
	"provider-refuses",
	{ model: "@prompt/plain" },
	{
		upstream: fail(400, "No."),
		expect: 400,
	},
);
prompt(
	"provider-fails-stream",
	{ model: "@prompt/plain", stream: true },
	{
		upstream: fail(500),
	},
);

// Chains --------------------------------------------------------------------------------------

const MINI = "openai/gpt-4o-mini";
const MAIN = "openai/gpt-4o";
const LARGE = "openai/gpt-4.1";
const PAIR = { models: [MINI, MAIN] };
const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
const sse = (text) => stream(text, {});
const CREATED = event({ type: "response.created" });
// A model at work. The client gets its head, and no other model a turn.
const THINKING =
	CREATED +
	event({
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "rs_1", type: "reasoning", summary: [] },
	});

both("chain/first-answers", PAIR, { expect: 200 });
both("chain/model-goes-first", { model: ` ${MAIN} `, models: [MINI] });
both(
	"chain/second-answers",
	{ ...PAIR, temperature: 0.4, tools: [WEATHER] },
	{ upstream: [fail(503), speak()], expect: 200 },
);
both(
	"chain/third-answers",
	{ models: [MINI, MAIN, LARGE] },
	{ upstream: [fail(500), fail(502), speak()], expect: 200 },
);
both("chain/all-fail", { models: [MAIN, MINI] }, { upstream: fail(500) });
both("chain/session", PAIR, {
	upstream: [fail(503), speak()],
	headers: { "x-session-id": "chained", "x-llmgateway-team": "a" },
});
for (const status of [400, 401, 402, 403, 404, 408, 429, 501, 504, 529]) {
	both(`chain/status/${status}`, PAIR, {
		upstream: [fail(status), speak()],
		poisons: status === 401 || status === 403,
	});
}
for (const words of [
	"content_filter",
	"insufficient_quota",
	"invalid_api_key",
	"safety_identifier_blocked",
	"Rate limit reached",
	"Context length exceeded",
	'{"usage" : 1}',
]) {
	const name = words.replaceAll(/\W+/g, "-");
	both(`chain/words/${name}`, PAIR, {
		upstream: [fail(500, words), speak()],
		poisons: words === "invalid_api_key",
	});
}
for (const [name, answer] of Object.entries({
	reset: dropBeforeHeaders(),
	timeout: silence(),
	"empty-answer": sayNothing(),
	"empty-body": reply(""),
	"no-content": reply("", { status: 204 }),
	"not-json": reply("<html>"),
	"cut-before-the-body": reply(completion(), { cutAt: 0 }),
	"cut-in-the-body": reply(completion(), { cutAt: 5 }),
	"error-in-200": failInside(500, "Internal error"),
	"limit-in-200": failInside(429, "Too many requests"),
	redirect: reply("", { status: 302, headers: { location: "/elsewhere" } }),
})) {
	both(`chain/broken/${name}`, PAIR, { upstream: [answer, speak()] });
}
for (const [name, answer] of Object.entries({
	nothing: sse(""),
	done: sse("data: [DONE]\n\n"),
	"greeting-done": sse(`${CREATED}data: [DONE]\n\n`),
	greeting: sse(`event: response.created\n${CREATED}`),
	ping: sse(": ping\n\n"),
	"unfinished-event": sse("event: response.created\n"),
	stray: sse("hello\n\n"),
	"stray-done": sse("hello\n\ndata: [DONE]\n\n"),
	"broken-json": sse("data: {\n\n"),
	"error-event": sse(
		event({ error: { type: "server_error", message: "unavailable" } }),
	),
	"error-code": sse(
		event({ error: { code: "strange", message: "unavailable" } }),
	),
	"greeting-policy": sse(
		CREATED +
			event({
				error: { type: "server_error", message: "Content policy violation" },
			}),
	),
	"greeting-thinks-error": sse(
		THINKING +
			event({ error: { type: "server_error", message: "unavailable" } }),
	),
	"greeting-thinks-policy": sse(
		THINKING +
			event({
				error: { type: "server_error", message: "Content policy violation" },
			}),
	),
	"greeting-thinks-ends": sse(THINKING),
	"greeting-thinks-cut": stream(THINKING, { cutAfter: THINKING.length }),
	// The same where nobody expects them.
	"stray-greeting-done": sse(`${CREATED}data: [DONE]\n\n`),
	"stray-greeting": sse(`event: response.created\n${CREATED}`),
	"stray-greeting-error": sse(
		CREATED +
			event({ error: { type: "server_error", message: "unavailable" } }),
	),
	"stray-thinks-ends": sse(THINKING),
	"late-error": speak({}, { breakWith: { after: 3, status: 500 } }),
	"late-cut": speak({}, { cutAt: 700 }),
})) {
	// These greetings belong to the Responses API.
	const models = name.startsWith("greeting")
		? [`openai/${THINKS}`, MAIN]
		: PAIR.models;
	chat(
		`chain/stream/${name}`,
		{ models, stream: true },
		{
			upstream: [answer, speak()],
		},
	);
}
// A provider that answers in the events of an API it was not asked in.
chat(
	"chain/stream/stray-whole",
	{ ...PAIR, stream: true },
	{
		upstream: (call) => {
			call.req.url = "/v1/responses";
			return ordinary(call);
		},
	},
);
both("chain/refused-connection", PAIR, { refuseUpstream: true });
both("chain/no-fallback", PAIR, {
	upstream: fail(500),
	headers: { "x-no-fallback": "true" },
});
for (const [name, ms] of [
	["at-once", 0],
	["while-one-works", 1200],
]) {
	both(`chain/client-leaves/${name}`, PAIR, {
		upstream: [silence(), speak()],
		hangUpAfter: { ms },
		settleMs: 1500,
	});
}

// What a later model is refused for.
for (const tenant of ["chain_iam", "chain_cap", "chain_soft", "chain_quiet"]) {
	both(
		`chain/${tenant}`,
		{ models: [MINI, MAIN, LARGE] },
		{
			tenant,
			upstream: [fail(503), speak()],
		},
	);
	both(`chain/${tenant}/first`, { models: [MAIN, MINI] }, { tenant });
}
both("chain/caching", PAIR, { tenant: "chain_caching", warmUp: 1 });
both("chain/unknown-first", { models: ["no-such-model", MINI] });
both("chain/at-first", { models: ["@nobody", MINI] });
both(
	"chain/at-second",
	{ models: [MINI, "@nobody/m"] },
	{ upstream: fail(500) },
);
both(
	"chain/unknown-second",
	{ models: [MINI, "no-such-model", MAIN] },
	{
		upstream: [fail(503), speak()],
	},
);
both(
	"chain/second-lacks-it",
	{ models: [MINI, "openai/gpt-3.5-turbo"], max_tokens: 9000 },
	{ upstream: [fail(503), speak()] },
);
for (const [name, body] of Object.entries({
	none: { models: [] },
	blank: { models: [" "] },
	twice: { models: [MINI, MINI] },
	"twice-with-model": { model: ` ${MINI}`, models: [MINI] },
	number: { models: [MINI, 7] },
	four: { models: [MINI, MAIN, LARGE, "d"] },
	"four-with-model": { model: "d", models: [MINI, MAIN, LARGE] },
	prompt: { models: ["@prompt/a", MINI] },
	"prompt-beside": { ...PAIR, prompt: { id: "a" } },
	search: { ...PAIR, web_search: true },
	"no-messages": { ...PAIR, messages: undefined },
})) {
	chat(`chain/refused/${name}`, body, { expect: 400 });
}
chat("chain/no-key", PAIR, { headers: { Authorization: null }, expect: 401 });
chat("chain/unknown-key", PAIR, {
	headers: { Authorization: "Bearer nobody" },
	expect: 401,
});
chat("chain/sponsored", PAIR, {
	env: "free",
	headers: { "x-onboarding-sponsor": SPONSOR_SECRET },
	expect: 400,
});
chat("chain/no-credits", PAIR, { tenant: "nocredits" });
chat("chain/bad-source", PAIR, { headers: { "x-source": "not a source!" } });
chat(
	"chain/signed-reasoning",
	{
		...PAIR,
		messages: [
			{
				role: "assistant",
				content: "Earlier",
				reasoning_details: [
					{
						type: "reasoning.text",
						format: "google-gemini-v1",
						signature: "signed",
					},
				],
			},
			HELLO,
		],
	},
	{ upstream: [fail(500), speak()] },
);
call("chain/odd-numbers", {
	body: `{"models":["${MINI}","${MAIN}"],"temperature":1.0e0,"messages":[{"role":"user","content":"\\u0041 \\ud83d\\ude00 \\ud800"}],"top_p":0.50,"top_p":0.25}`,
	upstream: [fail(503), speak()],
});

// Every provider of a model before the next model.
const every = { env: "all" };
both(
	"chain/providers/all",
	{ models: [FOUR.id, MAIN] },
	{
		...every,
		upstream: [fail(500), fail(503), dropBeforeHeaders(), fail(502), speak()],
		expect: 200,
	},
);
both(
	"chain/providers/last-says-no",
	{ models: [FOUR.id, MAIN] },
	{
		...every,
		upstream: [fail(500), fail(503), fail(502), fail(429), speak()],
	},
);
both(
	"chain/providers/nobody",
	{ models: [FOUR.id, MAIN, MINI] },
	{
		...every,
		upstream: fail(500),
	},
);
both(
	"chain/providers/pinned",
	{
		models: [`${FOUR_PROVIDERS[0]}/${FOUR.id}`, FOUR.id],
	},
	{ ...every, upstream: [fail(500), fail(500), speak()] },
);
// Two of the four providers cost more than this.
const AFFORDABLE = {
	input: FOUR.providers
		.map(({ inputPrice }) => Number(inputPrice))
		.toSorted((a, b) => a - b)[1],
};
for (const [name, models] of Object.entries({
	first: [FOUR.id, MINI],
	second: [MINI, FOUR.id],
	"too-dear": [FOUR.id, MAIN],
})) {
	both(
		`chain/price/${name}`,
		{ models, max_price: AFFORDABLE },
		{
			...every,
			upstream: [fail(500), fail(503), speak()],
		},
	);
}
both(
	"chain/providers/session",
	{ models: [MAIN, FOUR.id] },
	{
		...every,
		upstream: [fail(500), speak()],
		headers: { "x-session-id": "chained" },
	},
);

// All models together get 24 attempts. The first two of these have more providers than that.
const CROWDED = textModels
	.toSorted((a, b) => b.providers.length - a.providers.length)
	.slice(0, 3)
	.map(({ id }) => id);
const failures = (count) => Array.from({ length: count }, () => fail(500));
for (const [name, upstream] of Object.entries({
	"all-used": fail(500),
	"last-answers": [...failures(23), speak()],
	"one-too-many": [...failures(24), speak()],
})) {
	both(
		`chain/attempts/${name}`,
		{ models: CROWDED },
		{
			...every,
			upstream,
			coldOnly: true,
			timeoutMs: 60_000,
		},
	);
}

// All models together get the time one request may take.
const hurried = { env: "hurried", coldOnly: true };
const STUCK = speak({}, { at: [400], gapMs: 20_000 });
for (const [name, models, upstream] of [
	// First, as a gateway that has just started is slow and this one has time to spare.
	["in-time", PAIR.models, [silence(), speak()]],
	["nobody", [MINI, MAIN, LARGE], silence()],
	["providers", [FOUR.id, MAIN], silence()],
]) {
	both(`chain/deadline/${name}`, { models }, { ...hurried, upstream });
}
chat(
	"chain/deadline/after-the-head",
	{ ...PAIR, stream: true },
	{
		...hurried,
		upstream: [silence(), STUCK],
	},
);

// Models the gateway chooses. A route sees only the headers that go along from model to model.
const BY_ROUTE = {
	env: "licensed",
	tenant: "graphs",
	upstream: byHost({ "api.typesafe.ai": rated(2) }, speak()),
	headers: { "X-Team": "red", "X-Title": "Red" },
};
both("chain/routes/first", { models: ["dynamic/plain", MINI] }, BY_ROUTE);
both("chain/routes/header", { models: ["dynamic/header-eq", MINI] }, BY_ROUTE);
both(
	"chain/routes/second",
	{ models: [MAIN, "dynamic/header-eq"] },
	{
		...BY_ROUTE,
		upstream: [fail(500), speak()],
	},
);
both("chain/routes/missing", { models: ["dynamic/missing", MINI] }, BY_ROUTE);
both(
	"chain/smart/first",
	{ models: ["smart", MINI] },
	{
		...every,
		tenant: "smart_jev",
		upstream: byHost({ "api.typesafe.ai": rated(0) }, speak()),
	},
);
both(
	"chain/smart/second",
	{ models: [MAIN, "smart"] },
	{
		...every,
		tenant: "smart_jev",
		upstream: byHost(
			{ "api.typesafe.ai": rated(2), "api.openai.com": fail(503) },
			speak(),
		),
	},
);
const GEMINI = textModels.find(({ providers }) =>
	providers.some(
		({ providerId, vision }) => providerId === "google-ai-studio" && vision,
	),
).id;
chat(
	"chain/providers/picture-nobody-gives",
	{
		models: [`google-ai-studio/${GEMINI}`, MINI],
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "What is it?" },
					{
						type: "image_url",
						image_url: { url: "https://127.0.0.1/x.png" },
					},
				],
			},
		],
	},
	{ ...every, tenant: "pinnedtier" },
);
for (const [name, settings] of Object.entries({ logs: LOGS, blocks: BLOCKS })) {
	both(
		`chain/safety/${name}`,
		{
			models: [`${FOUR_PROVIDERS[0]}/${FOUR.id}`, MAIN],
			...say("classify:harmful"),
		},
		{
			...every,
			...setting(settings),
			tenant: "pinnedtier",
			coldOnly: true,
			upstream: [fail(500), speak()],
		},
	);
}
for (const tenant of ["guest_paying", "guest_enterprise"]) {
	both(
		`chain/${tenant}`,
		{ models: [MINI, MAIN, "no-such-model"] },
		{
			...every,
			tenant,
			leavesHeld: true,
			upstream: [fail(500), speak()],
		},
	);
}
both("chain/keys", PAIR, {
	env: "keys",
	upstream: [fail(500), fail(500), speak()],
});
