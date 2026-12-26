// custom/*: providers an organization added itself, called as `<its name>/<model>`.
import {
	chunks,
	completion,
	dropBeforeHeaders,
	events,
	reply,
	stream,
	usageOf,
} from "../lib/answers.mjs";
import { casesWith, CLOCK, fill, say, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { CUSTOM_TENANTS } from "../lib/routes-seed.mjs";

const { both, chat } = casesWith({
	env: "openai",
	model: "acme/m",
	tenant: "custom_own",
	upstream: speak(),
});

// Names -----------------------------------------------------------------------------------------

for (const model of [
	"acme/m",
	"acme/priced",
	"acme/llama3:8b",
	"acme/org/model",
	"acme/a:b:c",
	"acme/x:",
	"acme/:x",
	"acme/",
	"acme/off",
	"acme/custom",
	"acme/auto",
	"acme/smart",
	"acme/Ünï",
	"Acme/m",
	"acme-2/priced",
	"strict/m",
	"slashes/m",
	"deep/m",
	"whole/m",
	"whole-slash/m",
	"whole-query/m",
	"listed/m",
	"spent/m",
	"off/m",
	"baseless/m",
	"nobody/m",
	"auto/m",
	"custom/acme/m",
	"custom/m",
	"/m",
]) {
	both(`custom/name/${model}`, { model });
}

// `fetch` names its mode to machines elsewhere only over TLS. Only where every provider is played do such names lead anywhere.
for (const provider of ["plain", "plain-port", "secure"]) {
	both(
		`custom/elsewhere/${provider}`,
		{ model: `${provider}/m` },
		{ env: "all", expect: 200 },
	);
}

// What the organization says --------------------------------------------------------------------

for (const name of [
	"input-only",
	"cached-only",
	"unpriced",
	"zero",
	"small",
	"tiny",
	"unable",
	"streams",
	"picky",
	"picks_nothing",
	"thinks",
]) {
	both(`custom/entry/${name}`, { model: `acme/${name}` });
}
for (const [what, body] of Object.entries({
	tools: { tools: [WEATHER] },
	json: { response_format: { type: "json_object" } },
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: { name: "s", schema: { type: "object", properties: {} } },
		},
	},
	effort: { reasoning_effort: "high" },
	"effort-none": { reasoning_effort: "none" },
	budget: { reasoning: { max_tokens: 2000 } },
	verbosity: { verbosity: "low" },
	"anthropic-effort": { effort: "low" },
	mode: { reasoning: { mode: "pro" } },
	picture: {
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "What is it?" },
					{
						type: "image_url",
						image_url: {
							url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
						},
					},
				],
			},
		],
	},
	limit: { max_tokens: 40 },
	"limit-above": { max_tokens: 51 },
	sampling: {
		temperature: 0.3,
		top_p: 0.4,
		frequency_penalty: 0.1,
		presence_penalty: 0.2,
		max_tokens: 30,
	},
	routing: { routing: "price" },
})) {
	for (const name of ["m", "priced", "unable", "thinks", "small", "picky"]) {
		chat(`custom/ask/${what}/${name}`, { model: `acme/${name}`, ...body });
	}
}
both("custom/ask/anthropic-effort/takes_effort", {
	model: "acme/takes_effort",
	effort: "high",
});
chat("custom/ask/long/small", {
	model: "acme/small",
	...say("word ".repeat(3000)),
});
chat("custom/ask/long/m", { model: "acme/m", ...say("word ".repeat(3000)) });

// Bodies go by the name of the model ------------------------------------------------------------

const TURNS = [
	{ role: "system", content: "Be brief." },
	{ role: "developer", content: "Be kind." },
	{ role: "user", content: [{ type: "text", text: "Weather?" }] },
	{
		role: "assistant",
		content: null,
		reasoning: "Tools.",
		tool_calls: [
			{
				id: "c1",
				type: "function",
				function: { name: "get_weather", arguments: '{"city":"Bern"}' },
			},
		],
	},
	{ role: "tool", tool_call_id: "c1", content: "Rain" },
];
for (const name of [
	"m",
	"gpt-4o-mini",
	"gpt-5.5",
	"gpt-5-custom",
	"o1-mini",
	"deepseek-v4-x",
	"beam-x",
	"claude-sonnet-4-5",
	"gemini-3-pro-preview",
]) {
	both(`custom/body/${name}`, {
		model: `acme/${name}`,
		messages: TURNS,
		tools: [WEATHER, CLOCK],
		tool_choice: "required",
		parallel_tool_calls: false,
		reasoning_effort: "high",
		temperature: 0.5,
		top_p: 0.9,
		max_tokens: 100,
		seed: 7,
		stop: ["END"],
		user: "someone",
	});
}
for (const model of ["acme/m", "markers/m"]) {
	both(`custom/markers/${model}`, {
		model,
		messages: [
			{
				role: "system",
				content: [
					{
						type: "text",
						text: "Long rules.",
						cache_control: { type: "ephemeral", ttl: "1h" },
					},
				],
			},
			{ role: "user", content: "Hi" },
		],
	});
}

// Answers ---------------------------------------------------------------------------------------

for (const [what, options] of Object.entries({
	reasoning: { reasoning: ["Let me ", "think."] },
	tools: { tools: [{ id: "a", name: "get_time", input: {} }] },
	"no-usage": { usage: false },
	length: { finish: "length" },
	filter: { finish: "filter" },
})) {
	for (const name of ["m", "priced", "gpt-4o-mini", "unpriced"]) {
		both(
			`custom/answer/${what}/${name}`,
			{ model: `acme/${name}` },
			{ upstream: speak(options) },
		);
	}
}
both("custom/answer/other-model", {}, { upstream: reply(completion({})) });
// Nobody has checked what a provider of an organization's own sends.
for (const [what, finish_reason] of Object.entries({
	object: { type: "x".repeat(600) },
	list: ["stop"],
	number: 5,
	false: false,
	long: "r".repeat(600),
})) {
	chat(
		`custom/finish/${what}`,
		{},
		{ upstream: reply(completion({ choice: { finish_reason } })) },
	);
	chat(
		`custom/finish/${what}/stream`,
		{ stream: true },
		{
			upstream: stream(
				events([
					...chunks({ finish: null, usage: null }),
					{
						...chunks()[0],
						choices: [{ index: 0, delta: {}, finish_reason }],
						usage: usageOf(),
					},
				]),
			),
		},
	);
}
chat("custom/long-name", { model: `acme/${"m".repeat(100_000)}` });
for (const status of [400, 401, 402, 403, 404, 422, 429, 500, 503]) {
	both(`custom/fails/${status}`, {}, { upstream: fail(status) });
}
chat("custom/fails/then-well", {}, { upstream: [fail(500), speak()] });
chat("custom/fails/drops", {}, { upstream: dropBeforeHeaders });
both("custom/fails/nobody-there", { model: "gone/m" });

// Limits of the provider's key ------------------------------------------------------------------

const KEY = "parity-provider-key-custom_own";
for (const [name, index] of [
	["few", 10],
	["few-softly", 11],
	["few-per-model", 12],
]) {
	chat(`custom/limits/${name}`, { model: `${name}/m` });
	chat(
		`custom/limits/${name}-used`,
		{ model: `${name}/m` },
		{ before: fill(`rate_limit:provider_key:rpm:${KEY}${index}`, 1, 5000) },
	);
}

// Tenants ---------------------------------------------------------------------------------------

// Names of the gateway's own behind the name of a provider.
for (const model of ["acme/auto", "acme/smart", "acme/custom"]) {
	for (const tenant of [
		"custom_hybrid",
		"custom_credits",
		"custom_none",
		"custom_deny",
		"custom_allow_name",
		"custom_projectspent",
	]) {
		chat(`custom/meaning/${tenant}/${model}`, { model }, { tenant });
	}
	both(`custom/meaning/strict/${model}`, {
		model: model.replace("acme", "strict"),
	});
	both(
		`custom/meaning/session/${model}`,
		{ model },
		{ headers: { "x-session-id": "a-session" }, tenant: "custom_hybrid" },
	);
	chat(
		`custom/meaning/max-price/${model}`,
		{ model, max_price: { input: 0.000001, output: 0.000001 } },
		{ tenant: "custom_hybrid" },
	);
}
for (const model of ["custom", "llmgateway/custom"]) {
	for (const tenant of [
		"custom_own",
		"custom_none",
		"custom_hybrid",
		"custom_hybrid_broke",
		"custom_credits",
		"custom_deny_custom",
		"custom_allow_other",
	]) {
		both(`custom/placeholder/${tenant}/${model}`, { model }, { tenant });
	}
	chat(
		`custom/placeholder/session/${model}`,
		{ model },
		{ headers: { "x-session-id": "parity-session" } },
	);
}
for (const tenant of Object.keys(CUSTOM_TENANTS)) {
	if (tenant !== "custom_own") {
		for (const name of ["m", "priced", "zero"]) {
			chat(`custom/${tenant}/${name}`, { model: `acme/${name}` }, { tenant });
		}
		chat(`custom/${tenant}/nobody`, { model: "nobody/m" }, { tenant });
	}
}
chat("custom/session", {}, { headers: { "x-session-id": "parity-session" } });
chat("custom/no-fallback", {}, { headers: { "x-no-fallback": "true" } });
