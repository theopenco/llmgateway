// loads/*: tools that are added in the middle of a chat, and Gemini asked over Google's Interactions API.
import {
	cut,
	dropBeforeHeaders,
	events as chatEvents,
	reply,
	silence,
	stream,
} from "../lib/answers.mjs";
import {
	casesWith,
	CHAT,
	CLOCK,
	HELLO,
	nextTenant,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import { searching } from "../lib/engines.mjs";
import {
	byHost,
	fail,
	failInside,
	halt,
	REASONING,
	sayNothing,
	speak,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import {
	CLAUDE,
	FIXED,
	GEMINI,
	GPT,
	LOADS_KEY_SETS,
	LOADS_LIMITS,
	LOADS_ROUTES,
} from "../lib/loads-seed.mjs";
import { measured } from "../lib/metrics.mjs";
import { textModels } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";
import { judged, PNG, rated } from "./smart.mjs";

const HEADER = "x-google-interactions";
const ASKS = { [HEADER]: "true" };
const { call, chat, both } = casesWith({
	env: "all",
	model: CLAUDE,
	headers: ASKS,
	upstream: speak({ reasoning: REASONING, tools: TOOL_CALLS }),
	coldOnly: true,
});

// Conversations ------------------------------------------------------------------------------------

const NOTES = {
	type: "function",
	function: {
		name: "take_note",
		description: "Keeps é 🚀",
		strict: true,
		parameters: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
			additionalProperties: false,
		},
	},
};
const PLAIN = { type: "function", function: { name: "ping" } };
const ALL = [WEATHER, CLOCK, NOTES, PLAIN];
const [W, C, N, P] = ALL.map((tool) => tool.function.name);

const user = (content, ...loads) => said("user", content, loads);
const assistant = (content, ...loads) => said("assistant", content, loads);
const said = (role, content, loads) => ({
	role,
	content,
	...(loads.length && { loads_tools: loads }),
});
const calls = (...named) => ({
	role: "assistant",
	content: null,
	tool_calls: named.map(([id, name]) => ({
		id: `call_${id}`,
		type: "function",
		function: { name, arguments: '{"city":"Zürich"}' },
	})),
});
/** A call whose arguments are just this text. */
const called = (args) => ({
	role: "assistant",
	content: null,
	tool_calls: [
		{ id: "call_1", type: "function", function: { name: W, arguments: args } },
	],
});
const result = (id, content, ...loads) => ({
	role: "tool",
	tool_call_id: `call_${id}`,
	content,
	...(loads.length && { loads_tools: loads }),
});
const picture = {
	type: "image_url",
	image_url: { url: `data:image/png;base64,${PNG}` },
};

const TALKS = {
	"on-user": [SYSTEM, user("Is it warm?", C)],
	"on-result": [
		SYSTEM,
		HELLO,
		calls([1, W]),
		result(1, "Sunny.", C, N),
		user("And the time?"),
	],
	"on-last-result": [HELLO, calls([1, W]), result(1, "Sunny.", N)],
	"on-parallel-results": [
		HELLO,
		calls([1, W], [2, P]),
		result(1, "Sunny.", N),
		result(2, "pong", C),
		assistant("Both are done."),
		HELLO,
	],
	"on-answer": [HELLO, assistant("Hello.", C, N), user("Go on.")],
	"on-last-answer": [HELLO, assistant("Hello", C)],
	"on-system": [
		{ ...SYSTEM, loads_tools: [W] },
		HELLO,
		{ role: "system", content: "Be brief.", loads_tools: [C] },
		HELLO,
	],
	"on-developer": [
		{ role: "developer", content: "Be kind.", loads_tools: [N] },
		HELLO,
	],
	"on-call": [
		HELLO,
		{ ...calls([1, W]), loads_tools: [C] },
		result(1, "Sunny."),
		HELLO,
	],
	"after-its-call": [HELLO, calls([1, W]), result(1, "Sunny.", W, C), HELLO],
	"called-later": [
		user("Hi.", N),
		calls([1, N]),
		result(1, "Noted."),
		user("Again.", C),
		calls([2, C], [3, N]),
		result(2, "12:00"),
		result(3, "Noted."),
	],
	twice: [user("Hi.", C, C, N), assistant("Yes?"), user("Well.", N, C, P)],
	unknown: [user("Hi.", "nobody", C, ""), assistant("Yes?", "nothing")],
	everything: [user("Hi.", W, C, N, P)],
	"on-empty-answer": [HELLO, assistant("", C), user("Go on.", N)],
	"on-first-empty": [assistant("", C), HELLO],
	"half-arguments": [
		HELLO,
		called('{"city":"\\ud800","more":["\\ude00 \\ud83d\\ude00"]}'),
		{ role: "user", content: [] },
		result(1, "Sunny.", C),
		HELLO,
	],
	"half-characters": [
		user("Half \ud83d", C),
		calls([1, W]),
		result(1, "\ude00"),
	],
	"half-parts": [
		user("Hi.", C),
		calls([1, W]),
		result(1, [{ type: "text", text: "Cut \ud83d" }]),
	],
	// In Blood these stand in for halves of others.
	"private-characters": [
		user("Private \u{10d800}", C),
		called('{"city":"\u{10d83d}\u{10de00}"}'),
		result(1, [{ type: "text", text: "\u{10dfff}" }]),
	],
	"private-and-half": [
		user("Private \u{10d800}\ud83d", C),
		called('{"\u{10d800}":["\\ud800"]}'),
		result(1, [{ type: "text", text: "\ude00\u{10dfff}" }]),
	],
	"marked-result": [
		HELLO,
		assistant("", C),
		calls([1, W]),
		{
			...result(1, "Sunny."),
			tool_result_cache_control: { type: "ephemeral" },
		},
		HELLO,
	],
	pictures: [
		HELLO,
		calls([1, W]),
		result(1, [{ type: "text", text: "Look" }, picture], C),
		user([picture, { type: "text", text: "And this?" }], N),
	],
	cached: [
		HELLO,
		assistant("Hello."),
		user(
			[
				{
					type: "text",
					text: "Remember this. ".repeat(900),
					cache_control: { type: "ephemeral" },
				},
			],
			C,
		),
	],
	thought: [
		HELLO,
		{
			...assistant("Hello.", C),
			reasoning_content: "It greets.",
			reasoning_details: [
				{
					type: "reasoning.text",
					text: "It greets.",
					signature: "c2lnbmVk",
					format: "google-gemini-v1",
					index: 0,
				},
			],
		},
		HELLO,
	],
};
/** Who is asked: the first four add tools in place, the others are given all of them at the top. */
const WIRES = {
	anthropic: `anthropic/${CLAUDE}`,
	interactions: `google-ai-studio/${GEMINI}`,
	openai: `openai/${GPT}`,
	azure: `azure/${GPT}`,
	bedrock: `aws-bedrock/${CLAUDE}`,
	vertex: `google-vertex/${GEMINI}`,
	"vertex-anthropic": `vertex-anthropic/${CLAUDE}`,
	"azure-anthropic": `azure-anthropic/${CLAUDE}`,
};
for (const [wire, model] of Object.entries(WIRES)) {
	for (const [name, messages] of Object.entries(TALKS)) {
		both(`loads/talk/${wire}/${name}`, { model, messages, tools: ALL });
	}
	chat(
		`loads/filled/${wire}`,
		{ model, messages: TALKS["on-result"], tools: ALL },
		{ coldOnly: false },
	);
	both(`loads/wire/${wire}/said`, { model }, { upstream: speak() });
	both(
		`loads/wire/${wire}/not-asked`,
		{ model, messages: TALKS["on-user"], tools: ALL },
		{ headers: {} },
	);
}
for (const name of [
	...["on-result", "on-first-empty", "on-empty-answer", "marked-result"],
]) {
	for (const model of ["acme/m", "markers/m"]) {
		both(
			`loads/custom/${name}/${model}`,
			{ model, messages: TALKS[name], tools: ALL },
			{ env: "openai", tenant: "custom_own" },
		);
	}
}
const LOADS = { messages: TALKS["on-result"], tools: ALL };
const NOTHING = reply("", { status: 204 });

/** Conversations by chance, the same in every run. */
function random(seed) {
	let state = seed * 2654435761 + 1;
	const below = (count) => {
		state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
		return (state >>> 8) % count;
	};
	const pick = (list) => list[below(list.length)];
	const loads = () =>
		below(3)
			? []
			: Array.from({ length: 1 + below(3) }, () => pick([W, C, N, P, "x"]));
	const messages = [];
	let id = seed * 100;
	for (let turn = 0; turn < 3 + below(5); turn++) {
		const kind = below(7);
		if (kind < 2) {
			messages.push(user(pick(["Hi.", "", [picture], "Go on."]), ...loads()));
		} else if (kind < 4) {
			const asked = Array.from({ length: 1 + below(3) }, () => [
				++id,
				pick([W, C, N, P]),
			]);
			messages.push({ ...calls(...asked), content: pick([null, "Wait."]) });
			for (const [called] of asked) {
				messages.push(result(called, pick(["Done.", "", "{}"]), ...loads()));
			}
		} else if (kind === 4) {
			messages.push({ ...SYSTEM, ...user(SYSTEM.content, ...loads()) });
			messages.at(-1).role = "system";
		} else {
			messages.push(assistant(pick(["Well.", "", null]), ...loads()));
		}
	}
	messages.push(user("Now?", ...loads()));
	return {
		messages,
		tools: ALL.filter(() => below(5)),
		stream: below(2) === 1,
		tool_choice: pick([undefined, undefined, undefined, "auto", "none"]),
		parallel_tool_calls: pick([undefined, undefined, false, true]),
		model: pick([...Object.values(WIRES), CLAUDE, GEMINI, GPT, "auto"]),
	};
}
for (let seed = 1; seed <= 120; seed++) {
	const body = random(seed);
	chat(`loads/random/${seed}`, {
		...body,
		tools: body.tools.length ? body.tools : undefined,
	});
}

// What else a request says --------------------------------------------------------------------------

const choose = (name) => ({ type: "function", function: { name } });
const SCHEMA = {
	type: "json_schema",
	json_schema: { name: "s", strict: true, schema: NOTES.function.parameters },
};
const WISHES = {
	sampled: { temperature: 0.4, top_p: 0.5, max_tokens: 700, stop: ["END"] },
	seeded: { seed: 7, max_completion_tokens: 900 },
	json: { response_format: { type: "json_object" } },
	schema: { response_format: SCHEMA },
	low: { reasoning_effort: "low" },
	high: { reasoning_effort: "high" },
	none: { reasoning_effort: "none" },
	thinks: { reasoning: { effort: "medium" } },
	budget: { reasoning: { max_tokens: 2048 } },
	auto: { tool_choice: "auto" },
	"no-choice": { tool_choice: "none" },
	required: { tool_choice: "required" },
	forced: { tool_choice: choose(W) },
	"forced-added": { tool_choice: choose(C) },
	"one-by-one": { parallel_tool_calls: false },
	"side-by-side": { parallel_tool_calls: true },
	one: { n: 1 },
	two: { n: 2 },
	flex: { service_tier: "flex" },
	priority: { service_tier: "priority" },
	drawn: { image_config: { aspect_ratio: "1:1" } },
	search: { tools: [...ALL, { type: "web_search" }] },
	usage: { stream_options: { include_usage: true } },
	safe: { safety_settings: [] },
	key: { prompt_cache_key: "mine", user: "ada" },
	bare: { tools: undefined },
	dear: { max_price: { input: 1e-12, output: 1e-12 } },
	fast: { provider: { sort: "throughput" } },
	too_much: { max_tokens: 9_000_000 },
};
for (const [name, wish] of Object.entries(WISHES)) {
	for (const model of [`google-ai-studio/${GEMINI}`, `anthropic/${CLAUDE}`]) {
		both(`loads/wish/${name}/${model}`, { ...LOADS, model, ...wish });
	}
	for (const model of [`openai/${GPT}`, GEMINI, CLAUDE]) {
		chat(`loads/wish/${name}/${model}`, { ...LOADS, model, ...wish });
	}
	chat(`loads/wish/${name}/without`, { model: GEMINI, ...wish });
	if (name.startsWith("forced") || name === "required") {
		chat(`loads/wish/${name}/only`, {
			model: CLAUDE,
			messages: TALKS["on-user"],
			tools: [CLOCK],
			...wish,
		});
	}
}

const HEADERS = {
	upper: "TRUE",
	one: "1",
	empty: "",
	no: "false",
	list: "true, true",
	spaces: "  true  ",
};
for (const [name, value] of Object.entries(HEADERS)) {
	for (const model of [GEMINI, `google-ai-studio/${GEMINI}`]) {
		chat(
			`loads/header/${name}/${model}`,
			{ ...LOADS, model },
			{ headers: { [HEADER]: value } },
		);
	}
}
for (const model of [
	"google-ai-studio/gemini-3.6-flash",
	"gemini-3.6-flash",
	"google-ai-studio/gemini-2.5-flash",
	"gemini-2.5-flash-image",
	`anthropic/${FIXED}`,
	FIXED,
	"gpt-4o-mini",
	"no-such-model",
]) {
	both(`loads/other/${model}`, { ...LOADS, model });
	both(`loads/other/${model}/said`, { model }, { upstream: speak() });
}
for (const { id } of textModels.filter(
	({ id, providers }) =>
		id !== CLAUDE &&
		id !== GEMINI &&
		providers.some(({ midConversationTools }) => midConversationTools),
)) {
	both(`loads/model/${id}`, { ...LOADS, model: id });
}

const ODD = {
	text: C,
	nothing: null,
	object: { 0: C },
	number: 5,
	yes: true,
	numbers: [1],
	nulls: [null],
	lists: [[C]],
	empty: [],
	blank: [""],
	mixed: [C, 2],
};
for (const [name, loads_tools] of Object.entries(ODD)) {
	for (const [role, index] of [
		["user", 1],
		["result", 3],
	]) {
		const messages = TALKS["on-result"].map((message, at) =>
			at === index ? { ...message, loads_tools } : message,
		);
		chat(`loads/odd/${name}/${role}`, { messages, tools: ALL });
	}
}
call("loads/odd/key-twice", {
	body: `{"model":"${CLAUDE}","messages":[{"loads_tools":["x"],"role":"user","loads_tools":["get_time"],"content":"Hi"}],"tools":${JSON.stringify(ALL)}}`,
});

// Whose key pays, who may call what -----------------------------------------------------------------

const ASKED = [
	CLAUDE,
	`anthropic/${CLAUDE}`,
	`aws-bedrock/${CLAUDE}`,
	GEMINI,
	`google-ai-studio/${GEMINI}`,
	GPT,
];
for (const [mode, sets] of [
	["byok", LOADS_KEY_SETS],
	["hybrid", LOADS_KEY_SETS],
]) {
	for (const set of sets) {
		const tenant = `loads_${mode}_${set}`;
		const isGoogle = /google|vertex|hosted/.test(set);
		for (const [index, model] of ASKED.entries()) {
			const fits = model.includes("gemini")
				? isGoogle
				: model === GPT
					? set === "openai"
					: !isGoogle && set !== "openai";
			if (fits) {
				chat(
					`loads/keys/${mode}-${set}/${model}`,
					{ ...LOADS, model, stream: index % 2 === 1 },
					{ tenant, ...(set === "capped" && { warmUp: 1 }) },
				);
				chat(
					`loads/keys/${mode}-${set}/${model}/fails`,
					{ ...LOADS, model, stream: index % 2 === 0 },
					{ tenant, upstream: [fail(500), speak()], poisons: true },
				);
			}
		}
		chat(`loads/keys/${mode}-${set}/auto-said`, { model: "auto" }, { tenant });
		chat(
			`loads/keys/${mode}-${set}/auto`,
			{ ...LOADS, model: "auto" },
			{ tenant },
		);
	}
}
for (const tenant of [
	"loads_barred",
	"loads_only",
	"loads_denied",
	"loads_quiet",
	"nocredits",
]) {
	for (const model of [CLAUDE, `anthropic/${CLAUDE}`, GEMINI, "auto"]) {
		both(`loads/rules/${tenant}/${model}`, { ...LOADS, model }, { tenant });
	}
}
for (const model of [CLAUDE, `google-ai-studio/${GEMINI}`]) {
	for (const stream of [false, true]) {
		chat(
			`loads/kept/${model}${stream ? "-stream" : ""}`,
			{ ...LOADS, model, stream },
			{ tenant: "loads_caching", warmUp: 1 },
		);
	}
}

// Caps ----------------------------------------------------------------------------------------------

for (const limit of LOADS_LIMITS) {
	const tenant = `loads_limit_${limit}`;
	const models = /google/.test(limit)
		? [GEMINI, `google-ai-studio/${GEMINI}`]
		: limit === "openai"
			? [GPT, `openai/${GPT}`]
			: [CLAUDE, `anthropic/${CLAUDE}`, `aws-bedrock/${CLAUDE}`];
	for (const model of [...models, "auto"]) {
		both(
			`loads/caps/${limit}/${model}`,
			{ ...LOADS, model },
			{
				tenant,
				warmUp: 1,
			},
		);
	}
	chat(
		`loads/caps/${limit}/no-fallback`,
		{ ...LOADS, model: models[1] },
		{ tenant, warmUp: 1, headers: { ...ASKS, "x-no-fallback": "true" } },
	);
}

// Choices -------------------------------------------------------------------------------------------

/** Every provider has done well, but for those named. */
const history = (id, poor, uptime = 20) =>
	measured(
		id,
		textModels
			.find((model) => model.id === id)
			.providers.map(({ providerId }, index) => ({
				uptime: poor.includes(providerId) ? uptime : 100,
				latencyMs: 900 - 200 * index,
				tokensPerSecond: 40 + 50 * index,
			})),
	);
for (const [name, model, id, poor] of [
	["all-well", CLAUDE, CLAUDE, []],
	["first-poor", CLAUDE, CLAUDE, ["anthropic"]],
	["claudes-poor", CLAUDE, CLAUDE, ["anthropic", "azure-anthropic"]],
	["others-poor", CLAUDE, CLAUDE, ["aws-bedrock", "vertex-anthropic"]],
	["pinned-poor", `anthropic/${CLAUDE}`, CLAUDE, ["anthropic"]],
	[
		"pinned-both-poor",
		`anthropic/${CLAUDE}`,
		CLAUDE,
		["anthropic", "azure-anthropic"],
	],
	["bedrock-poor", `aws-bedrock/${CLAUDE}`, CLAUDE, ["aws-bedrock"]],
	["gemini-well", GEMINI, GEMINI, []],
	["studio-poor", GEMINI, GEMINI, ["google-ai-studio"]],
	["vertex-poor", GEMINI, GEMINI, ["google-vertex"]],
	[
		"pinned-studio-poor",
		`google-ai-studio/${GEMINI}`,
		GEMINI,
		["google-ai-studio"],
	],
	["pinned-vertex-poor", `google-vertex/${GEMINI}`, GEMINI, ["google-vertex"]],
	["auto", "auto", CLAUDE, ["anthropic"]],
]) {
	for (const [kind, body] of [
		["loads", LOADS],
		["plain", {}],
	]) {
		both(
			`loads/history/${name}/${kind}`,
			{ ...body, model },
			history(id, poor),
		);
	}
}
for (const sort of ["price", "throughput", "latency"]) {
	for (const model of [CLAUDE, GEMINI, "auto"]) {
		chat(`loads/sorted/${sort}/${model}`, {
			...LOADS,
			model,
			provider: { sort },
		});
	}
}
for (const [name, routing] of Object.entries({
	only: { only: ["aws-bedrock", "vertex-anthropic"] },
	ignore: { ignore: ["anthropic"] },
	order: { order: ["aws-bedrock", "anthropic"] },
	stays: { order: ["aws-bedrock"], allow_fallbacks: false },
})) {
	both(`loads/preferred/${name}`, { ...LOADS, provider: routing });
}

const AUTO = {
	loads: LOADS,
	"loads-user": { messages: TALKS["on-user"], tools: ALL },
	none: {},
	tools: { tools: ALL },
	unknown: { messages: TALKS.unknown, tools: ALL },
	thinks: { ...LOADS, reasoning_effort: "high" },
	quick: { ...LOADS, no_reasoning: true },
	free: { ...LOADS, free_models_only: true },
	pictures: { messages: TALKS.pictures, tools: ALL },
	searches: { ...LOADS, tools: [...ALL, { type: "web_search" }] },
	schema: { ...LOADS, response_format: SCHEMA },
	forced: { ...LOADS, tool_choice: choose(C) },
	room: { ...LOADS, max_tokens: 40_000 },
};
const SESSION = { ...ASKS, "x-session-id": "loads-session" };
for (const [name, body] of Object.entries(AUTO)) {
	both(`loads/auto/${name}`, { ...body, model: "auto" });
	chat(
		`loads/auto/${name}/not-asked`,
		{ ...body, model: "auto" },
		{ headers: {} },
	);
	for (const tenant of [
		"loads_smart",
		"loads_smart_none",
		"loads_smart_google",
		"loads_smart_fixed",
	]) {
		chat(
			`loads/smart/${tenant}/${name}`,
			{ ...body, model: "smart", stream: name.length % 2 === 1 },
			{ tenant, upstream: judged(rated(1)) },
		);
	}
}
for (const score of [0, 1, 2]) {
	both(
		`loads/smart/rated/${score}`,
		{ ...LOADS, model: "smart" },
		{ tenant: "loads_smart", upstream: judged(rated(score)) },
	);
}
for (const model of ["auto", "smart"]) {
	const tenant = "loads_smart";
	both(
		`loads/${model}/fails-over`,
		{ ...LOADS, model },
		{
			tenant,
			upstream: judged(
				rated(1),
				byHost({ "anthropic.com": fail(500), googleapis: fail(503) }, speak()),
			),
			poisons: true,
		},
	);
	chat(
		`loads/${model}/session`,
		{ ...LOADS, model },
		{ tenant, headers: SESSION, warmUp: 1, upstream: judged(rated(1)) },
	);
}
/** Conversations that have been with a provider so far, which can add tools in place or not. */
for (const [model, provider] of [
	[CLAUDE, "aws-bedrock"],
	[CLAUDE, "azure-anthropic"],
	[GEMINI, "google-vertex"],
	[GPT, "azure"],
]) {
	const tenant = nextTenant();
	const key = `session_provider:${orgId(tenant)}:${model}:loads-session`;
	const before = async (redis) =>
		await redis.set(key, JSON.stringify({ providerId: provider }), "EX", 3000);
	for (const [kind, body] of Object.entries({ loads: LOADS, plain: {} })) {
		both(
			`loads/session/${provider}/${kind}`,
			{ ...body, model },
			{ tenant, headers: SESSION, before },
		);
	}
}
for (const route of LOADS_ROUTES) {
	const routed = { tenant: "loads_routes", env: "licensed" };
	both(`loads/route/${route}`, { ...LOADS, model: `dynamic/${route}` }, routed);
	chat(`loads/route/${route}/plain`, { model: `dynamic/${route}` }, routed);
	chat(
		`loads/route/${route}/fails`,
		{ ...LOADS, model: `dynamic/${route}` },
		{ ...routed, upstream: [fail(500), speak()], poisons: true },
	);
}
for (const [name, models, upstream] of [
	["first", [CLAUDE, GEMINI, GPT], undefined],
	[
		"second",
		[`anthropic/${CLAUDE}`, `google-ai-studio/${GEMINI}`],
		[fail(400)],
	],
	[
		"fixed-first",
		[FIXED, `google-ai-studio/${GEMINI}`],
		[fail(503), fail(500)],
	],
	["gemini-first", [`google-ai-studio/${GEMINI}`, GPT], [fail(500)]],
	["broken-off", [`google-ai-studio/${GEMINI}`, GPT], [halt({}, 0)]],
	["empty", [`google-ai-studio/${GEMINI}`, GPT], [reply("")]],
	["empty-once", [GEMINI, GPT], [reply("")]],
	["torn", [`google-ai-studio/${GEMINI}`, GPT], [reply("{")]],
	["no-body", [`google-ai-studio/${GEMINI}`, GPT], [NOTHING]],
]) {
	both(
		`loads/chain/${name}`,
		{ ...LOADS, model: undefined, models },
		upstream && { upstream: [...upstream, speak()], poisons: true },
	);
}

// Providers that fail -------------------------------------------------------------------------------

const INTERACTS = `google-ai-studio/${GEMINI}`;
const NEXT = [GEMINI, CLAUDE, GPT, INTERACTS, `anthropic/${CLAUDE}`];
for (const status of [400, 401, 403, 404, 408, 413, 429, 500, 503]) {
	for (const model of NEXT) {
		both(
			`loads/fails/${status}/${model}`,
			{ ...LOADS, model },
			{ upstream: [fail(status), speak()], poisons: true },
		);
	}
	chat(
		`loads/fails/${status}/for-good`,
		{ ...LOADS, model: INTERACTS },
		{
			upstream: fail(status),
			headers: { ...ASKS, "x-debug": "true" },
			poisons: true,
		},
	);
}
for (const model of [INTERACTS, `anthropic/${CLAUDE}`, `openai/${GPT}`]) {
	for (const status of [401, 429, 500]) {
		both(
			`loads/next-key/${status}/${model}`,
			{ ...LOADS, model },
			{ env: "keys", upstream: [fail(status), speak()], poisons: true },
		);
	}
}

const DATA = (...events) =>
	events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const TYPED = (text) => ({
	event_type: "step.delta",
	delta: { type: "text", text },
});
const DONE = (interaction = {}) => ({
	event_type: "interaction.completed",
	interaction: { status: "completed", model: GEMINI, ...interaction },
});
const CALLED = [
	{ event_type: "step.start", step: { type: "function_call", name: C } },
	{
		event_type: "step.delta",
		delta: { type: "arguments_delta", arguments: '{"a":' },
	},
	{ event_type: "step.stop" },
];
const asStream = (text, more) => stream(text, more);
const whole = (more) => reply({ status: "completed", model: GEMINI, ...more });
const OUTPUT = {
	type: "model_output",
	content: [{ type: "text", text: "Fine." }],
};
const SPOKEN = {
	reasoning: REASONING,
	tools: TOOL_CALLS,
};
/** Answers of the Interactions API, good and bad. Another provider, when one is asked, speaks as always. */
const ANSWERS = {
	length: speak({ finish: "length" }),
	filter: speak({ finish: "filter" }),
	silent: sayNothing(),
	"no-usage": speak({ usage: null }),
	audio: speak({ usage: { audio: 400, cachedAudio: 100 } }),
	tier: speak({ usage: { tier: "flex" } }),
	"small-pieces": speak(SPOKEN, { size: 5 }),
	inside: failInside(503),
	"inside-400": failInside(400),
	garbage: asStream(`${DATA(TYPED("a"))}data: {x\n\n${DATA(TYPED("b"))}`),
	"garbage-first": asStream(`data: {x\n\n${DATA(TYPED("b"))}`),
	"garbage-line": asStream(
		`${DATA(TYPED("a"))}: hm\nevent: x\ndata: 5\n\n${DATA(TYPED("b"), DONE())}`,
	),
	unfinished: asStream(DATA(TYPED("a"), TYPED("b"))),
	"unfinished-line": asStream(DATA(TYPED("a"), DONE()).slice(0, -30)),
	failed: asStream(DATA(TYPED("a"), DONE({ status: "failed" }))),
	"failed-why": asStream(
		DATA(
			TYPED("a"),
			DONE({ status: "failed", errors: [{ message: "No.", code: "safety" }] }),
		),
	),
	"failed-first": asStream(DATA(DONE({ status: "cancelled" }))),
	continues: asStream(
		DATA(TYPED("a"), DONE({ status: "requires_continuation" })),
	),
	"call-cut": asStream(DATA(...CALLED, DONE({ status: "incomplete" }))),
	"call-open": asStream(DATA(...CALLED.slice(0, 2), DONE())),
	"null-delta": asStream(
		DATA(
			{ event_type: "step.delta" },
			{ event_type: "step.delta", delta: { type: "text", text: null } },
			DONE(),
		),
	),
	carriage: asStream(DATA(TYPED("é 🚀"), DONE()).replaceAll("\n", "\r\n"), {
		size: 3,
	}),
	"chat-stream": asStream(chatEvents([{ choices: [] }])),
	empty: asStream(""),
	"empty-json": reply(""),
	null: reply("null"),
	"no-json": reply("oops"),
	torn: reply('{"status":"comp', {}),
	html: reply("<html>", { headers: { "content-type": "text/html" } }),
	"whole-good": whole({ steps: [OUTPUT] }),
	"whole-odd-steps": whole({
		steps: [
			{ type: "thought" },
			{ type: "thought", signature: "c2ln" },
			{ type: "x" },
			OUTPUT,
			{ type: "function_call", name: C },
		],
	}),
	"whole-no-steps": whole({}),
	"whole-null-step": whole({ steps: [null] }),
	"whole-failed": whole({ status: "failed", steps: [OUTPUT] }),
	"whole-error": reply({ error: { message: "Busy", code: "unavailable" } }),
	"status-201": reply(
		{ status: "completed", steps: [OUTPUT] },
		{ status: 201 },
	),
	"status-204": NOTHING,
	"status-205": reply("", { status: 205 }),
	"status-302": reply("", {
		status: 302,
		headers: { location: "https://x.test/" },
	}),
	dropped: dropBeforeHeaders(),
	"cut-json": reply({ status: "completed", steps: [OUTPUT] }, { cutAt: 20 }),
	"cut-stream": speak(SPOKEN, { cutAfter: 700 }),
	"cut-early": speak(SPOKEN, { cutAfter: 60 }),
	...Object.fromEntries(
		[0, 1, 2, 4, 7, 11].flatMap((after) => [
			[`halt-${after}`, halt(SPOKEN, after)],
			[
				`breaks-${after}`,
				speak(SPOKEN, {
					breakWith: { after, status: 503, message: "It broke" },
				}),
			],
		]),
	),
	"hangs-up": ({ record, res }) => cut(record, res),
	never: silence(),
};
const elsewhere = (answer) =>
	byHost({ "generativelanguage.googleapis.com": answer }, speak());
for (const [name, answer] of Object.entries(ANSWERS)) {
	for (const [kind, model, headers] of [
		["pinned", INTERACTS, ASKS],
		["debugged", INTERACTS, { ...ASKS, "x-debug": "true" }],
		["free", GEMINI, ASKS],
	]) {
		both(
			`loads/answer/${name}/${kind}`,
			{ ...LOADS, model },
			{ upstream: elsewhere(answer), headers, poisons: true },
		);
	}
}
const LETTERS = "x".repeat(100_000);
/** More than the gateway holds of them. */
for (const [name, events] of Object.entries({
	event: `${DATA(TYPED("a"))}data: ${LETTERS.repeat(12)}`,
	"first-event": `data: ${LETTERS.repeat(12)}`,
	arguments:
		DATA(CALLED[0]) +
		DATA({
			event_type: "step.delta",
			delta: { type: "arguments_delta", arguments: LETTERS },
		}).repeat(12),
	"many-events": `${DATA(TYPED(LETTERS)).repeat(12)}${DATA(DONE())}`,
})) {
	for (const model of [INTERACTS, GEMINI]) {
		for (const stream of [false, true]) {
			// Whoever has had enough of a stream hangs up long before the provider does.
			const holdMs = stream ? 3000 : 0;
			chat(
				`loads/endless/${name}/${model}${stream ? "-stream" : ""}`,
				{ ...LOADS, model, stream },
				{
					env: "confined",
					upstream: elsewhere(asStream(events, { size: 60_000, holdMs })),
					poisons: true,
				},
			);
		}
	}
}
for (const [name, options, delivery] of [
	["halts", SPOKEN, undefined],
	["breaks", SPOKEN, { breakWith: { after: 6, status: 500, message: "Oh" } }],
	["cut", SPOKEN, { cutAfter: 700 }],
	["length", { finish: "length" }, undefined],
]) {
	for (const model of [`anthropic/${CLAUDE}`, `openai/${GPT}`, CLAUDE]) {
		both(
			`loads/answer/${name}/${model}`,
			{ ...LOADS, model },
			{
				upstream:
					name === "halts" ? halt(options, 5) : speak(options, delivery),
				headers: { ...ASKS, "x-debug": "true" },
				poisons: true,
			},
		);
	}
}
for (const [wire, model] of Object.entries(WIRES)) {
	both(
		`loads/debugged/${wire}`,
		{ ...LOADS, model },
		{ headers: { ...ASKS, "x-debug": "true" } },
	);
}

// Clients that leave --------------------------------------------------------------------------------

for (const model of [INTERACTS, `anthropic/${CLAUDE}`, `openai/${GPT}`]) {
	const leaving = (name, stream, upstream, hangUpAfter, headers = ASKS) =>
		chat(
			`loads/leaves/${name}/${model}`,
			{ ...LOADS, model, stream },
			{ upstream, hangUpAfter, headers, settleMs: 3000 },
		);
	const late = speak(SPOKEN, { delayMs: 1800 });
	leaving("whole", false, late, { ms: 1200 });
	leaving("before", true, late, { ms: 1200 });
	leaving("never-heard", true, silence(), { ms: 1200 });
	const halting = halt(SPOKEN, 5);
	leaving("within", true, halting, { events: 2 });
	leaving(
		"within-debugged",
		true,
		halting,
		{ events: 2 },
		{
			...ASKS,
			"x-debug": "true",
		},
	);
}

// Reasoning that is bound to a key ------------------------------------------------------------------

const BOUND = {
	tools: ALL,
	messages: [
		HELLO,
		{
			...calls([1, W]),
			reasoning_details: [
				{
					type: "reasoning.encrypted",
					data: "c2lnbmVk",
					id: "call_1",
					format: "google-gemini-v1",
					index: 0,
				},
			],
		},
		result(1, "Sunny.", C),
		HELLO,
	],
};
for (const model of [GEMINI, INTERACTS, `google-vertex/${GEMINI}`, CLAUDE]) {
	both(
		`loads/bound/${model}`,
		{ ...BOUND, model },
		// A call of the first answer would leave a key made of an id nobody can know.
		{ warmUp: 1, upstream: speak({ reasoning: REASONING }) },
	);
}
/** The turn of a model and the one after it, by the same organization. */
for (const env of ["all", "keys"]) {
	both(
		`loads/bound/kept-${env}`,
		{ ...BOUND, model: GEMINI },
		{ env, headers: SESSION, warmUp: 1 },
	);
}

// /v1/messages --------------------------------------------------------------------------------------

const claudeTool = ({ function: { name, description, parameters } }, more) => ({
	name,
	description,
	input_schema: parameters ?? { type: "object" },
	...more,
});
const MESSAGE = {
	max_tokens: 900,
	system: SYSTEM.content,
	messages: [HELLO],
	tools: ALL.map((tool) => claudeTool(tool)),
};
const REFERS = {
	...MESSAGE,
	tools: [
		claudeTool(WEATHER),
		claudeTool(CLOCK, { defer_loading: true, eager_input_streaming: true }),
		{ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
	],
	messages: [
		HELLO,
		{
			role: "assistant",
			content: [{ type: "tool_use", id: "toolu_1", name: W, input: {} }],
		},
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "toolu_1",
					content: [{ type: "tool_reference", tool_name: C }],
				},
			],
		},
	],
};
const ADDS = {
	...MESSAGE,
	messages: [
		HELLO,
		{
			role: "system",
			content: [
				{
					type: "tool_addition",
					tool: { type: "tool_reference", name: C },
				},
			],
		},
		{ role: "assistant", content: "Hello." },
		HELLO,
		{ role: "system", content: "Be brief." },
	],
};
const DOORS = { said: MESSAGE, refers: REFERS, adds: ADDS };
for (const model of [
	GEMINI,
	INTERACTS,
	CLAUDE,
	`anthropic/${CLAUDE}`,
	`aws-bedrock/${CLAUDE}`,
	`openai/${GPT}`,
	"auto",
]) {
	for (const [name, body] of Object.entries(DOORS)) {
		for (const stream of [undefined, true]) {
			call(`loads/messages/${name}/${model}${stream ? "-stream" : ""}`, {
				path: "/v1/messages",
				body: { model, stream, ...body },
			});
		}
	}
}
const doors = (path, body, prefix) => {
	const refused = (name, more) =>
		call(`${prefix}/${name}`, { path, body, poisons: true, ...more });
	refused("not-asked", { headers: {} });
	refused("header-one", { headers: { [HEADER]: "1" } });
	refused("header-empty", { headers: { [HEADER]: "" } });
	refused("header-list", { headers: { [HEADER]: "true, true" } });
	refused("debugged", { headers: { ...ASKS, "x-debug": "true" } });
	for (const [name, answer] of [
		["next", [fail(500), speak()]],
		["refused", fail(400)],
		["nobody", fail(503)],
		["inside", failInside(503)],
		["breaks", elsewhere(ANSWERS["breaks-4"])],
		["cut", elsewhere(ANSWERS["cut-stream"])],
		["cut-json", elsewhere(ANSWERS["cut-json"])],
		["garbage", elsewhere(ANSWERS.garbage)],
		["failed", elsewhere(ANSWERS["failed-why"])],
		["length", speak({ finish: "length" })],
	]) {
		refused(name, { upstream: answer });
		refused(`${name}-stream`, {
			upstream: answer,
			body: { ...body, stream: true },
		});
	}
	refused("leaves", {
		upstream: speak(SPOKEN, { delayMs: 1800 }),
		hangUpAfter: { ms: 1200 },
		settleMs: 3000,
	});
	refused("byok", { tenant: "loads_byok_google" });
	refused("hybrid", { tenant: "loads_hybrid_googles" });
	refused("capped", { tenant: "loads_limit_google", warmUp: 1 });
	// Two calls of the first answer would be stored in the order of their ids, which are random.
	refused("kept", {
		tenant: "loads_caching",
		warmUp: 1,
		upstream: speak({ reasoning: REASONING, tools: TOOL_CALLS.slice(0, 1) }),
	});
};
doors("/v1/messages", { model: GEMINI, ...MESSAGE }, "loads/messages");

// /v1/responses -------------------------------------------------------------------------------------

const given = ({ function: tool }, more) => ({
	type: "function",
	...tool,
	...more,
});
const adds = (...tools) => ({
	type: "additional_tools",
	role: "developer",
	tools: tools.map((tool) => (tool.function ? given(tool) : tool)),
});
const heard = (text, role = "user") => ({
	type: "message",
	role,
	content: [
		{ type: role === "assistant" ? "output_text" : "input_text", text },
	],
});
const asked = (id, name) => ({
	type: "function_call",
	call_id: `call_${id}`,
	name,
	arguments: "{}",
});
const answered = (id, output = "Sunny.") => ({
	type: "function_call_output",
	call_id: `call_${id}`,
	output,
});
const NESTED = {
	type: "namespace",
	name: "desk",
	description: "The desk",
	tools: [given(CLOCK), given(NOTES)],
};
const CUSTOM = {
	type: "custom",
	name: "patch",
	description: "Patches",
	format: { type: "text" },
};
const INPUTS = {
	first: [adds(WEATHER, CLOCK), heard("Hi.")],
	between: [heard("Hi."), adds(CLOCK), heard("Go on.")],
	last: [heard("Hi."), adds(CLOCK, NOTES)],
	"after-answer": [
		heard("Hi."),
		heard("Hello.", "assistant"),
		adds(CLOCK),
		heard("Go on."),
	],
	"after-result": [
		heard("Hi."),
		asked(1, W),
		answered(1),
		adds(CLOCK),
		heard("Go on."),
	],
	"between-calls": [
		heard("Hi."),
		asked(1, W),
		adds(CLOCK),
		asked(2, W),
		answered(1),
		adds(NOTES),
		answered(2),
	],
	"between-call-and-result": [
		heard("Hi."),
		asked(1, W),
		adds(NOTES),
		answered(1),
	],
	"called-after": [
		heard("Hi."),
		adds(CLOCK),
		asked(1, C),
		answered(1, "12:00"),
	],
	"behind-system": [
		heard("Be kind.", "system"),
		adds(NOTES),
		heard("Hi."),
		heard("Be brief.", "developer"),
		adds(CLOCK),
	],
	known: [heard("Hi."), adds(WEATHER, CLOCK), adds(CLOCK), heard("Go on.")],
	nested: [heard("Hi."), adds(NESTED, CUSTOM), heard("Go on.")],
	reasoned: [
		heard("Hi."),
		{
			type: "reasoning",
			id: "rs_1",
			summary: [{ type: "summary_text", text: "Hm" }],
			encrypted_content: "gAAAAABparity==",
		},
		heard("Hello.", "assistant"),
		adds(CLOCK),
		asked(1, W),
		answered(1),
	],
	"no-tools": [heard("Hi."), adds(), heard("Go on.")],
	"odd-tools": [heard("Hi."), { type: "additional_tools", tools: "x" }],
	"odd-tool": [
		heard("Hi."),
		{ type: "additional_tools", tools: [{ type: "function" }, 5] },
	],
	"no-list": [heard("Hi."), { type: "additional_tools" }],
};
const KNOWS = { instructions: SYSTEM.content, tools: [given(WEATHER)] };
const RESPONSES = "/v1/responses";
for (const model of [INTERACTS, `anthropic/${CLAUDE}`, `openai/${GPT}`]) {
	for (const [name, input] of Object.entries(INPUTS)) {
		for (const stream of [undefined, true]) {
			call(`loads/responses/${name}/${model}${stream ? "-stream" : ""}`, {
				path: RESPONSES,
				body: { model, ...KNOWS, input, stream },
			});
		}
	}
	call(`loads/responses/all-added/${model}`, {
		path: RESPONSES,
		body: { model, input: INPUTS.between },
	});
	call(`loads/responses/calls-added/${model}`, {
		path: RESPONSES,
		body: { model, input: INPUTS.nested, ...KNOWS },
		upstream: speak({
			tools: [
				{ id: "1", name: "desk__get_time", input: {} },
				{ id: "2", name: "patch", input: { input: "x" } },
				{ id: "3", name: C, input: {} },
			],
		}),
	});
}
for (const model of [CLAUDE, `aws-bedrock/${CLAUDE}`, "auto", GEMINI]) {
	for (const name of ["between", "after-result", "nested"]) {
		call(`loads/responses/${name}/${model}`, {
			path: RESPONSES,
			body: { model, ...KNOWS, input: INPUTS[name] },
		});
	}
}
doors(
	RESPONSES,
	{ model: GEMINI, ...KNOWS, input: INPUTS["after-result"] },
	"loads/responses",
);

const PROJECT = "parity-project-loads_kept";
const LOADED = Math.floor(Date.now() / 60_000) * 60;
const STORED = [
	["h_hi", heard("Hi.")],
	["h_added", adds(CLOCK)],
	["h_more", heard("Go on.")],
	["h_call", asked(1, W)],
	["h_result", answered(1)],
];
/** A response and a conversation that added a tool. */
const keep = (order) => async (_redis, _database, _port, storage) => {
	const put = (key, value) =>
		storage.set(key, JSON.stringify(value), "EX", 30 * 86_400);
	for (const [ref, item] of STORED) {
		await put(`responses:item:${PROJECT}:${ref}`, item);
	}
	await put(`responses:gen-item:${PROJECT}:msg_1`, {
		id: "msg_1",
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "Hello.", annotations: [] }],
	});
	await put(`responses:tools:${PROJECT}:t_1`, [given(WEATHER)]);
	await put(`responses:resp:${PROJECT}:resp_loads`, {
		model: GEMINI,
		instructions: "Be brief.",
		status: "completed",
		incomplete_details: null,
		reasoning: { effort: null, summary: null },
		usage: { input_tokens: 27, output_tokens: 16, total_tokens: 43 },
		created_at: LOADED,
		inputRefs: order,
		outputRefs: ["gen:msg_1"],
		refVersion: 2,
		response: {
			id: "resp_loads",
			object: "response",
			created_at: LOADED,
			status: "completed",
			background: false,
			model: GEMINI,
			error: null,
		},
		toolsRef: "t_1",
	});
	await put(`responses:conv:${PROJECT}:conv_loads`, {
		created_at: LOADED,
		metadata: {},
	});
	await storage.rpush(
		`responses:conv-items:${PROJECT}:conv_loads`,
		...[...order, "gen:msg_1"].map((ref, n) =>
			JSON.stringify({ id: `it_${n}`, ref }),
		),
	);
};
const ORDERS = {
	early: ["h_added", "h_hi"],
	later: ["h_hi", "h_added", "h_more"],
	called: ["h_hi", "h_call", "h_added", "h_result"],
	last: ["h_hi", "h_added"],
};
const NEXTS = {
	text: "Go on.",
	adds: [adds(NOTES), heard("Go on.")],
	again: [adds(CLOCK, NOTES), heard("Go on.")],
};
for (const [order, refs] of Object.entries(ORDERS)) {
	for (const [next, input] of Object.entries(NEXTS)) {
		for (const [index, model] of [
			INTERACTS,
			`anthropic/${CLAUDE}`,
			`openai/${GPT}`,
		].entries()) {
			for (const [way, link] of [
				["previous", { previous_response_id: "resp_loads" }],
				["conversation", { conversation: "conv_loads" }],
			]) {
				call(`loads/${way}/${order}/${next}/${model}`, {
					path: RESPONSES,
					tenant: "loads_kept",
					before: keep(refs),
					body: {
						model,
						input,
						...link,
						stream: index === 1,
						tools: next === "text" ? undefined : KNOWS.tools,
					},
				});
			}
		}
	}
	for (const [name, body] of Object.entries({
		"compact-previous": { previous_response_id: "resp_loads" },
		compact: {
			input: STORED.map(([, item]) => item),
			instructions: "Keep it.",
		},
	})) {
		call(`loads/${name}/${order}`, {
			path: `${RESPONSES}/compact`,
			tenant: "loads_kept",
			before: keep(refs),
			body: { model: INTERACTS, ...body },
		});
	}
	for (const [name, path] of [
		["items", "/v1/responses/resp_loads/input_items"],
		["conversation-items", "/v1/conversations/conv_loads/items"],
	]) {
		call(`loads/listed/${name}/${order}`, {
			method: "GET",
			path,
			tenant: "loads_kept",
			before: keep(refs),
		});
	}
}
for (const model of [INTERACTS, `anthropic/${CLAUDE}`, GEMINI]) {
	for (const [name, more] of Object.entries({
		alone: {},
		conversation: { conversation: "conv_loads" },
		previous: { previous_response_id: "resp_loads" },
	})) {
		call(`loads/background/${name}/${model}`, {
			path: RESPONSES,
			tenant: "loads_kept",
			before: keep(ORDERS.later),
			body: {
				model,
				...KNOWS,
				input: INPUTS.between,
				background: true,
				...more,
			},
			settleMs: 1500,
		});
	}
	call(`loads/background/failed/${model}`, {
		path: RESPONSES,
		tenant: "loads_kept",
		body: { model, ...KNOWS, input: INPUTS.between, background: true },
		upstream: fail(400),
		settleMs: 1500,
	});
}

// Searches the gateway runs itself, other endpoints, browsers --------------------------------------

const LOOK = speak({
	text: ["Let me look. "],
	tools: [{ id: "s1", name: "web_search", input: { query: "weather" } }],
});
for (const model of [
	`aws-bedrock/${CLAUDE}`,
	`aws-bedrock/${FIXED}`,
	"auto",
	GEMINI,
	`google-ai-studio/gemini-3.6-flash`,
	CLAUDE,
	`openai/${GPT}`,
]) {
	both(
		`loads/searches/${model}`,
		{ ...LOADS, model, tools: [...ALL, { type: "web_search" }] },
		{ upstream: searching([LOOK, speak()]) },
	);
}
call("loads/elsewhere/images", {
	path: "/v1/images/generations",
	body: { model: "gemini-2.5-flash-image", prompt: "A tree" },
	upstream: speak({ text: [], images: [{ data: PNG }] }),
});
call("loads/elsewhere/ai-sdk", {
	path: "/v4/ai/language-model",
	body: { prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] },
	headers: {
		"ai-language-model-specification-version": "4",
		"ai-language-model-id": INTERACTS,
		"ai-language-model-streaming": "false",
	},
});
call("loads/elsewhere/embeddings", {
	path: "/v1/embeddings",
	body: { model: "text-embedding-3-small", input: "hi" },
});
for (const [name, more] of Object.entries({
	asks: { "Access-Control-Request-Headers": HEADER },
	among: {
		"Access-Control-Request-Headers":
			"authorization, x-no-fallback, X-Google-Interactions, x-debug",
	},
	"asks-nothing": {},
	"asks-other": { "Access-Control-Request-Headers": `${HEADER}-2` },
})) {
	for (const [env, origin] of [
		["openai", "https://anywhere.test"],
		["browsers", "https://app.parity.test"],
	]) {
		for (const path of [CHAT, "/v1/messages", RESPONSES]) {
			call(`loads/preflight/${name}/${env}${path.replaceAll("/", "-")}`, {
				method: "OPTIONS",
				path,
				env,
				headers: {
					[HEADER]: null,
					Authorization: null,
					Origin: origin,
					"Access-Control-Request-Method": "POST",
					...more,
				},
			});
		}
	}
}
