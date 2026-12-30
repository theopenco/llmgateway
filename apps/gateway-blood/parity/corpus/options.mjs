// options/*: several answers, processing tiers, price limits and the other rare settings of a chat.
import { chunks, completion, events, reply, stream } from "../lib/answers.mjs";
import { casesWith, CLOCK, HELLO, say, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { measured } from "../lib/metrics.mjs";
import { tierRoutes } from "../lib/providers.mjs";

const alone = casesWith({ env: "openai", model: "gpt-4o-mini" });
const among = casesWith({ env: "all", model: "gpt-4o-mini" });

// Several answers ------------------------------------------------------------------------------

const [plain] = completion().choices;
/** Whole answers, one for each message or choice given. */
const answers = (...list) =>
	completion({
		extra: {
			choices: list.map(({ message, ...choice }, index) => ({
				...plain,
				index,
				...choice,
				message: { ...plain.message, ...message },
			})),
		},
	});
const TWO = answers(
	{ message: { content: "Hello there." } },
	{ message: { content: "Good day!" } },
);
/** The same as a stream, the pieces of all answers mixed. */
function mixed(texts, reasons = texts.map(() => "stop"), usage = undefined) {
	const [first, ...rest] = chunks(usage === undefined ? {} : { usage });
	const at = (index, delta, finish_reason = null) => ({
		...first,
		choices: [{ index, delta, logprobs: null, finish_reason }],
	});
	const words = texts.map((text) => text.split(/(?<= )/));
	const longest = Math.max(...words.map((list) => list.length));
	return events([
		...texts.map((_, index) => at(index, { role: "assistant", content: "" })),
		...Array.from({ length: longest }, (_, turn) =>
			words.flatMap((list, index) =>
				list[turn] === undefined ? [] : [at(index, { content: list[turn] })],
			),
		).flat(),
		...reasons.map((reason, index) => at(index, {}, reason)),
		...rest.filter(({ choices }) => choices.length === 0),
	]);
}
const SPOKEN = ["Hello there, how are you?", "Good day! What can I do?"];

for (const [kind, { chat }] of Object.entries({ alone, among })) {
	chat(`options/n/${kind}/two`, { n: 2 }, { upstream: reply(TWO) });
	chat(
		`options/n/${kind}/two-streamed`,
		{ n: 2, stream: true },
		{ upstream: stream(mixed(SPOKEN)) },
	);
}
alone.chat("options/n/one", { n: 1 });
alone.chat(
	"options/n/most",
	{ n: 128, max_tokens: 50 },
	{ upstream: reply(TWO) },
);
alone.both("options/n/ignored", {
	n: 3,
	temperature: 0.5,
	max_tokens: 100,
	stop: ["x"],
	seed: 7,
});
alone.chat(
	"options/n/without-counts",
	{ n: 2 },
	{ upstream: reply({ ...TWO, usage: undefined }) },
);
alone.chat(
	"options/n/without-counts-streamed",
	{ n: 2, stream: true },
	{ upstream: stream(mixed(SPOKEN, ["stop", "length"], null)) },
);
for (const [name, list] of Object.entries({
	"other-reasons": [
		{ message: { content: "Hello" }, finish_reason: "length" },
		{ message: { content: "Good day." } },
	],
	"one-filtered": [
		{ message: { content: "Hello." } },
		{ message: { content: "" }, finish_reason: "content_filter" },
	],
	"one-refused": [
		{ message: { content: null, refusal: "I cannot." } },
		{ message: { content: "Good day." } },
	],
	"one-empty": [
		{ message: { content: "" } },
		{ message: { content: "Good day." } },
	],
	"one-failed": [
		{ message: { content: "Hello" }, finish_reason: "error" },
		{ message: { content: "Good day." } },
	],
})) {
	alone.chat(
		`options/n/${name}`,
		{ n: 2 },
		{ upstream: reply(answers(...list)) },
	);
	alone.chat(
		`options/n/${name}-streamed`,
		{ n: 2, stream: true },
		{
			upstream: stream(
				mixed(
					list.map(({ message }) => message.content ?? ""),
					list.map(({ finish_reason = "stop" }) => finish_reason),
				),
			),
		},
	);
}
alone.chat(
	"options/n/calls",
	{ n: 2, tools: [WEATHER, CLOCK] },
	{
		upstream: reply(
			answers(
				...["Paris", "Rome"].map((city, index) => ({
					message: {
						content: null,
						tool_calls: [
							{
								id: `call_${index}`,
								type: "function",
								function: {
									name: "get_weather",
									arguments: JSON.stringify({ city }),
								},
							},
						],
					},
					finish_reason: "tool_calls",
				})),
			),
		),
	},
);
for (const response_format of [
	{ type: "json_object" },
	{
		type: "json_schema",
		json_schema: { name: "a", schema: { type: "object", properties: {} } },
	},
]) {
	const asked = { ...say("Answer in JSON."), n: 2, response_format };
	const texts = ['{"a":1}', '{"b":2}'];
	alone.chat(`options/n/${response_format.type}`, asked, {
		upstream: reply(
			answers(...texts.map((content) => ({ message: { content } }))),
		),
	});
	alone.chat(
		`options/n/${response_format.type}-streamed`,
		{ ...asked, stream: true },
		{ upstream: stream(mixed(texts)) },
	);
}
alone.chat(
	"options/n/cut",
	{ n: 2, stream: true },
	{ upstream: stream(mixed(SPOKEN), { cutAfter: 900 }) },
);
alone.chat(
	"options/n/left",
	{ n: 2, stream: true },
	{
		upstream: stream(mixed(SPOKEN), { gapMs: 30, size: 200 }),
		hangUpAfter: { events: 5 },
	},
);
among.both("options/n/failing", { n: 2 }, { upstream: [fail(500), fail(503)] });
alone.chat("options/n/calls-streamed", { n: 2, stream: true, tools: [CLOCK] });
alone.chat("options/n/calls-streamed-odd-source", {
	n: 2,
	stream: true,
	tools: [CLOCK],
	model: "nothing",
});
among.both("options/n/pinned-without", { n: 2, model: "azure/gpt-4o-mini" });
among.both("options/n/nobody", { n: 2, model: "gpt-5.1" });
among.both("options/n/auto", { n: 2, model: "auto", messages: [HELLO] });

// Processing tiers -----------------------------------------------------------------------------

const tiered = casesWith({ env: "all", upstream: speak(), coldOnly: true });
/** What providers say when they serve the tier they were asked for. */
const at = (tier, traffic = `ON_DEMAND_${tier.toUpperCase()}`) =>
	speak({ usage: { tier, traffic } });
const nameOf = ({ provider, model, region }) =>
	`${provider}/${model.id}${region ? `:${region}` : ""}`;

for (const route of tierRoutes) {
	for (const service_tier of route.tiers) {
		tiered.both(
			`options/tier/route/${service_tier}/${nameOf(route)}`,
			{ model: nameOf(route), service_tier },
			{ upstream: at(service_tier) },
		);
	}
}

const routesOf = (provider, tier) =>
	tierRoutes.filter(
		(route) => route.provider === provider && route.tiers.includes(tier),
	);
/** Served by several providers at this tier, and by others only without one. */
const SHARED = routesOf("google-vertex", "flex").find(
	({ model, region }) =>
		!region &&
		model.providers.length > 2 &&
		routesOf("google-ai-studio", "flex").some((other) => other.model === model),
).model.id;
/** Served by one provider at `flex` and by several at `priority`. */
const HALF = routesOf("openai", "flex").find(({ model }) =>
	routesOf("azure", "priority").some((other) => other.model === model),
).model.id;
const SILENT = nameOf(routesOf("fireworks", "priority")[0]);
const VERTEX = `google-vertex/${SHARED}`;
const STUDIO = `google-ai-studio/${SHARED}`;

for (const service_tier of ["flex", "priority", "auto", "default"]) {
	for (const model of [SHARED, HALF]) {
		tiered.both(
			`options/tier/bare/${service_tier}/${model}`,
			{ model, service_tier },
			{ upstream: at(service_tier), coldOnly: false },
		);
	}
}
for (const [name, model, answer] of [
	["vertex-downgrades", VERTEX, at(undefined, "ON_DEMAND")],
	["vertex-says-nothing", VERTEX, speak()],
	["studio-downgrades", STUDIO, at("standard", undefined)],
	["studio-says-nothing", STUDIO, speak()],
	[
		"studio-in-header",
		STUDIO,
		speak({}, { headers: { "x-gemini-service-tier": "priority" } }),
	],
	[
		"studio-in-both",
		STUDIO,
		speak(
			{ usage: { tier: "priority" } },
			{ headers: { "x-gemini-service-tier": "standard" } },
		),
	],
	["openai-downgrades", `openai/${HALF}`, at("default")],
	["openai-fast", `openai/${HALF}`, at("fast")],
	["openai-says-nothing", `openai/${HALF}`, speak()],
	["azure-downgrades", `azure/${HALF}`, at("default")],
	["silent-provider", SILENT, speak()],
	["silent-provider-speaks", SILENT, at("default")],
]) {
	tiered.both(
		`options/tier/served/${name}`,
		{ model, service_tier: "priority" },
		{ upstream: answer },
	);
}
for (const [name, model, service_tier] of [
	["named", "openai/gpt-4o-mini", "flex"],
	["bare", "gpt-4o-mini", "flex"],
	["other-tier", `azure/${HALF}`, "flex"],
	["auto", "auto", "flex"],
	["auto-named", "llmgateway/auto", "priority"],
	["custom", "mine/some-model", "flex"],
	["unknown", "no-such-model", "flex"],
]) {
	tiered.both(
		`options/tier/refused/${name}`,
		{ model, service_tier, temperature: 0.5, tools: [CLOCK] },
		{ expect: 400, coldOnly: false },
	);
}
tiered.chat("options/tier/refused/before-routing", {
	model: "openai/gpt-4o-mini",
	service_tier: "flex",
	routing: "price",
});
tiered.chat("options/tier/refused/before-abilities", {
	model: "openai/gpt-4o-mini",
	service_tier: "flex",
	reasoning_effort: "high",
});

// Failures, sessions, history
for (const status of [429, 500, 503, 400]) {
	tiered.both(
		`options/tier/fails/${status}`,
		{ model: SHARED, service_tier: "flex" },
		{ upstream: [fail(status), at("flex")] },
	);
	tiered.both(
		`options/tier/fails-named/${status}`,
		{ model: STUDIO, service_tier: "flex" },
		{ upstream: [fail(status), at("flex")] },
	);
}
tiered.both(
	"options/tier/fails-silent",
	{ model: SILENT, service_tier: "priority" },
	{ upstream: fail(503) },
);
const full = fail(429, "Flex processing is temporarily unavailable.", {
	code: "flex_unavailable",
});
tiered.both(
	"options/tier/full",
	{ model: `openai/${HALF}`, service_tier: "flex" },
	{ upstream: [full, speak()] },
);
tiered.both(
	"options/tier/session",
	{ model: SHARED, service_tier: "flex" },
	{
		headers: { "x-session-id": "session-tier" },
		upstream: at("flex"),
		coldOnly: false,
	},
);
const DOING = [
	{ uptime: 70, latencyMs: 4000, tokensPerSecond: 20 },
	{ uptime: 100, latencyMs: 300, tokensPerSecond: 200 },
	{ uptime: 95, latencyMs: 900, tokensPerSecond: 90 },
];
for (const tier of ["flex", "priority"]) {
	for (const [name, model] of [
		["bare", SHARED],
		["named", STUDIO],
		["vertex", VERTEX],
	]) {
		tiered.chat(
			`options/tier/history/${tier}/${name}`,
			{ model, service_tier: tier },
			{ upstream: at(tier), ...measured(SHARED, DOING, "flex") },
		);
	}
}

// Keys of a region without tiers
for (const env of ["zoned", "away"]) {
	const placed = casesWith({ env, upstream: speak(), coldOnly: true });
	for (const [name, model] of [
		["bare", SHARED],
		["vertex", VERTEX],
		["only-vertex", "gemini-3.5-flash"],
		["region", "google-vertex/gemini-3.5-flash:global"],
	]) {
		placed.both(
			`options/tier/${env}/${name}`,
			{ model, service_tier: "flex" },
			{ upstream: at("flex") },
		);
		placed.chat(
			`options/tier/${env}/${name}-fails`,
			{ model, service_tier: "flex" },
			{ upstream: [fail(500), at("flex")] },
		);
	}
}
for (const mode of ["byok", "hybrid"]) {
	for (const keys of ["vertex", "vertexaway", "none"]) {
		for (const [name, model] of [
			["bare", SHARED],
			["vertex", VERTEX],
			["studio", STUDIO],
		]) {
			tiered.chat(
				`options/tier/${mode}/${keys}/${name}`,
				{ model, service_tier: "flex" },
				{ tenant: `${mode}_${keys}`, upstream: at("flex") },
			);
		}
	}
}

// A plan whose requests ask for `flex` by themselves
for (const tenant of ["dev_flex", "dev_flex_hybrid"]) {
	const planned = casesWith({ env: "all", tenant, coldOnly: true });
	for (const [name, model] of [
		["bare", SHARED],
		["half", HALF],
		["without", "deepseek-v3.2"],
		["named", `openai/${HALF}`],
		["auto", "auto"],
	]) {
		planned.both(
			`options/tier/${tenant}/${name}`,
			{ model },
			{ upstream: at("flex") },
		);
	}
	for (const service_tier of ["default", "flex", "priority"]) {
		planned.chat(
			`options/tier/${tenant}/${service_tier}`,
			{ model: HALF, service_tier },
			{ upstream: at(service_tier) },
		);
	}
	planned.both(
		`options/tier/${tenant}/full`,
		{ model: HALF },
		{ upstream: [full, at("default")] },
	);
	planned.both(
		`options/tier/${tenant}/full-then-fails`,
		{ model: HALF },
		{ upstream: [full, fail(500), speak()] },
	);
	planned.both(
		`options/tier/${tenant}/fails`,
		{ model: SHARED },
		{ upstream: [fail(500), at("flex")] },
	);
}
