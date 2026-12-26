// options/price, options/targets, options/mode, options/cache, options/healing and options/auto: what a caller may ask
// of the deployments that are chosen from, and of the answer.
import { reply, stream, chunks, completion, events } from "../lib/answers.mjs";
import { casesWith, CLOCK, HELLO, say, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { measured } from "../lib/metrics.mjs";
import {
	FOUR,
	MANY,
	regionalRoutes,
	textModels,
	tierRoutes,
} from "../lib/providers.mjs";

const wide = casesWith({ env: "all", upstream: speak() });
const cold = casesWith({ env: "all", upstream: speak(), coldOnly: true });

// Highest prices -------------------------------------------------------------------------------

const rate = (text) => Number(text ?? 0);
/** What lets the cheapest deployments of a model through and not the others, once by input and once by output. */
function between({ providers }) {
	const of = (key) =>
		providers.map((mapping) => rate(mapping[key])).toSorted((a, b) => a - b);
	const [input, output] = ["inputPrice", "outputPrice"].map(of);
	const middle = (list) => list[Math.floor((list.length - 1) / 2)];
	return { input: middle(input), output: middle(output) };
}

for (const model of [FOUR, MANY]) {
	const { input, output } = between(model);
	for (const [name, max_price] of Object.entries({
		both: { input, output },
		input: { input },
		output: { output },
		plenty: { input: 1, output: 1 },
		nothing: { input: 0, output: 0 },
		"no-output": { input: 1, output: 0 },
		empty: {},
	})) {
		cold.both(`options/price/${name}/${model.id}`, {
			model: model.id,
			max_price,
		});
		cold.chat(`options/price/${name}/named/${model.id}`, {
			model: `${model.providers[0].providerId}/${model.id}`,
			max_price,
		});
		cold.chat(`options/price/${name}/named-last/${model.id}`, {
			model: `${model.providers.at(-1).providerId}/${model.id}`,
			max_price,
		});
	}
	const asked = { model: model.id, max_price: { input, output } };
	wide.both(`options/price/again/${model.id}`, asked, {
		headers: { "x-session-id": "session-price" },
	});
	wide.chat(`options/price/conversation/${model.id}`, {
		...asked,
		...say("word ".repeat(3000)),
	});
	for (const status of [429, 500, 401]) {
		cold.both(`options/price/fails/${status}/${model.id}`, asked, {
			upstream: [fail(status), speak()],
		});
	}
	cold.chat(`options/price/all-fail/${model.id}`, asked, {
		upstream: fail(500),
	});
	cold.chat(`options/price/measured/${model.id}`, asked, {
		...measured(model.id, [
			{ uptime: 60, latencyMs: 900, tokensPerSecond: 40 },
			{ uptime: 100, latencyMs: 200, tokensPerSecond: 90 },
			{ uptime: 99, latencyMs: 300, tokensPerSecond: 200 },
		]),
	});
	for (const routing of ["price", "throughput", "latency"]) {
		cold.chat(`options/price/routing=${routing}/${model.id}`, {
			...asked,
			routing,
		});
	}
	for (const tenant of ["hybrid_several", "byok_several", "dev_fresh"]) {
		cold.chat(`options/price/${tenant}/${model.id}`, asked, { tenant });
	}
	// Refused for what it lacks, not for its price.
	cold.chat(`options/price/and-n/${model.id}`, { ...asked, n: 2 });
	cold.chat(`options/price/and-window/${model.id}`, {
		...asked,
		max_tokens: 3_000_000,
	});
}
const having = (test) =>
	textModels.find(
		({ providers }) => providers.some(test) && !providers[0].regions,
	);
for (const [name, model] of Object.entries({
	"by-length": having(({ pricingTiers }) => pricingTiers?.length),
	"by-hour": having(({ peakPricing }) => peakPricing),
	unpriced: having(({ inputPrice }) => inputPrice === undefined),
	free: textModels.find(({ free }) => free),
})) {
	if (model) {
		cold.chat(`options/price/${name}`, {
			model: model.id,
			max_price: { input: 1, output: 1 },
		});
		cold.chat(`options/price/${name}-nothing`, {
			model: model.id,
			max_price: { input: 0, output: 0 },
		});
	}
}
const placed = new Set();
for (const { provider, model, regions } of regionalRoutes) {
	if (placed.has(provider)) {
		continue;
	}
	placed.add(provider);
	const prices = regions
		.map(({ inputPrice }) => rate(inputPrice))
		.toSorted((a, b) => a - b);
	for (const [name, max_price] of Object.entries({
		cheapest: { input: prices[0] },
		plenty: { input: 1 },
		nothing: { input: 0 },
	})) {
		const named = `${provider}/${model.id}`;
		cold.both(`options/price/region/${name}/${provider}`, {
			model: named,
			max_price,
		});
		cold.chat(`options/price/region/${name}/${provider}/bare`, {
			model: model.id,
			max_price,
		});
		cold.chat(`options/price/region/${name}/${provider}/last`, {
			model: `${named}:${regions.at(-1).region}`,
			max_price,
		});
	}
}
for (const service_tier of ["flex", "priority", "default"]) {
	const { model, provider } =
		tierRoutes.find(({ tiers }) => tiers.includes(service_tier)) ??
		tierRoutes[0];
	const mapping = model.providers.find(
		({ providerId }) => providerId === provider,
	);
	for (const [name, factor] of [
		["at-base", 1],
		["at-double", 2],
		["at-half", 0.5],
	]) {
		cold.chat(`options/price/tier/${service_tier}/${name}`, {
			model: `${provider}/${model.id}`,
			service_tier,
			max_price: { input: rate(mapping.inputPrice) * factor },
		});
	}
}
cold.chat("options/price/custom", {
	model: "mine/some-model",
	max_price: { input: 0 },
});

// Targets for latency and throughput -----------------------------------------------------------

const DOING = [
	{ uptime: 100, latencyMs: 4000, tokensPerSecond: 20 },
	{ uptime: 100, latencyMs: 300, tokensPerSecond: 200 },
	{ uptime: 95, latencyMs: 900, tokensPerSecond: 90 },
];
for (const model of [FOUR, MANY]) {
	for (const [name, wanted] of Object.entries({
		latency: { preferred_max_latency: 1 },
		throughput: { preferred_min_throughput: 100 },
		both: { preferred_max_latency: 1, preferred_min_throughput: 50 },
		unmet: { preferred_max_latency: 0.001 },
		edge: { preferred_max_latency: 0.3, preferred_min_throughput: 200 },
	})) {
		const asked = { model: model.id, ...wanted };
		cold.both(`options/targets/${name}/${model.id}`, asked, {
			...measured(model.id, DOING),
		});
		cold.chat(`options/targets/${name}/unmeasured/${model.id}`, asked);
		cold.chat(
			`options/targets/${name}/price/${model.id}`,
			{ ...asked, max_price: between(model) },
			{ ...measured(model.id, DOING) },
		);
		cold.chat(`options/targets/${name}/fails/${model.id}`, asked, {
			...measured(model.id, DOING),
			upstream: [fail(500), speak()],
		});
	}
}
for (const tenant of ["dev_fresh", "chat_plus"]) {
	wide.both(
		`options/targets/${tenant}`,
		{ model: FOUR.id, preferred_max_latency: 1 },
		{ tenant },
	);
	cold.chat(
		`options/targets/${tenant}/auto`,
		{ model: "auto", preferred_min_throughput: 10 },
		{ tenant },
	);
}

// `auto` ---------------------------------------------------------------------------------------

const FREE = textModels.find(
	({ free, providers }) => free && providers.some(({ tools }) => tools),
);
for (const [name, asked] of Object.entries({
	free: { free_models_only: true },
	"free-with-tools": { free_models_only: true, tools: [WEATHER, CLOCK] },
	"free-and-json": {
		free_models_only: true,
		response_format: { type: "json_object" },
		...say("Answer in JSON."),
	},
	"free-and-schema": {
		free_models_only: true,
		response_format: {
			type: "json_schema",
			json_schema: { name: "a", schema: { type: "object", properties: {} } },
		},
		...say("Answer in JSON."),
	},
	"free-and-effort": { free_models_only: true, reasoning_effort: "high" },
	"free-and-long": { free_models_only: true, ...say("word ".repeat(190_000)) },
	"free-and-nobody": { free_models_only: true, max_tokens: 5_000_000 },
	"free-and-priced": { free_models_only: true, max_price: { input: 0 } },
	"free-and-unreasoning": { free_models_only: true, no_reasoning: true },
	"free-not": { free_models_only: false, no_reasoning: false },
	unreasoning: { no_reasoning: true },
	"unreasoning-with-effort": { no_reasoning: true, reasoning_effort: "high" },
	"unreasoning-with-none": { no_reasoning: true, reasoning_effort: "none" },
	"unreasoning-with-budget": {
		no_reasoning: true,
		reasoning: { max_tokens: 2000 },
	},
	"unreasoning-and-nobody": { no_reasoning: true, max_tokens: 5_000_000 },
	"unreasoning-with-tools": { no_reasoning: true, tools: [WEATHER] },
	priced: { max_price: { input: 0.0000005, output: 0.000003 } },
	"priced-and-nobody": { max_price: { input: 1 }, max_tokens: 5_000_000 },
	"priced-and-measured": {
		max_price: { input: 0.000001 },
		preferred_max_latency: 1,
	},
	pro: { reasoning: { mode: "pro" } },
	standard: { reasoning: { mode: "standard" } },
	"pro-and-unreasoning": { reasoning: { mode: "pro" }, no_reasoning: true },
})) {
	wide.both(`options/auto/${name}`, {
		model: "auto",
		messages: [HELLO],
		...asked,
	});
}
for (const [name, asked] of Object.entries({
	free: { free_models_only: true },
	unreasoning: { no_reasoning: true },
	priced: { max_price: { input: 0.0000005, output: 0.000003 } },
})) {
	for (const tenant of [
		"dev_fresh",
		"chat_starter",
		"hybrid_several",
		"byok_several",
	]) {
		cold.chat(
			`options/auto/${name}/${tenant}`,
			{ model: "auto", messages: [HELLO], ...asked },
			{ tenant },
		);
	}
	cold.both(
		`options/auto/${name}/fails`,
		{ model: "auto", messages: [HELLO], ...asked },
		{ upstream: [fail(500), speak()] },
	);
	cold.chat(
		`options/auto/${name}/all-fail`,
		{ model: "auto", messages: [HELLO], ...asked },
		{ upstream: fail(503) },
	);
	// Said of a model by its name, both mean nothing.
	cold.chat(`options/auto/${name}/named`, { model: FOUR.id, ...asked });
	if (FREE) {
		cold.chat(`options/auto/${name}/named-free`, { model: FREE.id, ...asked });
	}
}

// `reasoning.mode` -----------------------------------------------------------------------------

const moded = textModels.filter(({ providers }) =>
	providers.some(({ reasoningModes }) => reasoningModes),
);
const openai = ({ id }) => `openai/${id}`;
for (const model of moded) {
	for (const mode of ["standard", "pro"]) {
		cold.both(`options/mode/${mode}/${model.id}`, {
			model: openai(model),
			reasoning: { mode },
		});
	}
}
const [MODED] = moded;
for (const [name, asked] of Object.entries({
	bare: { model: MODED.id },
	effort: { reasoning: { mode: "pro", effort: "high" } },
	context: { reasoning: { mode: "pro", context: "all_turns" } },
	budget: { reasoning: { mode: "pro", max_tokens: 4000 } },
	summary: { reasoning: { mode: "pro", summary: "auto" } },
	none: { reasoning: { mode: "pro", effort: "none" } },
	tools: { tools: [WEATHER] },
	azure: { model: `azure/${MODED.id}` },
	another: { model: FOUR.id },
	unreasoning: { model: "gpt-4o-mini" },
	named: { model: "openai/gpt-4o-mini" },
	unknown: { reasoning: { mode: "max" } },
	null: { reasoning: { mode: null } },
	custom: { model: "mine/some-model" },
})) {
	wide.both(`options/mode/with/${name}`, {
		model: openai(MODED),
		reasoning: { mode: "pro" },
		...asked,
	});
}
const reasoned = {
	model: MODED.id,
	reasoning: { mode: "standard", context: "all_turns", effort: "low" },
};
for (const status of [429, 500, 401]) {
	cold.both(`options/mode/fails/${status}`, reasoned, {
		upstream: [fail(status), speak()],
	});
	cold.both(
		`options/mode/fails-named/${status}`,
		{ ...reasoned, model: openai(MODED) },
		{ upstream: [fail(status), speak()] },
	);
}
const keyed = casesWith({ env: "keys", upstream: speak(), coldOnly: true });
for (const status of [429, 401]) {
	keyed.both(
		`options/mode/other-key/${status}`,
		{ ...reasoned, model: openai(MODED) },
		{ upstream: [fail(status), speak()] },
	);
}

// `prompt_cache_options` -----------------------------------------------------------------------

const marked = {
	messages: [
		{
			role: "user",
			content: [
				{
					type: "text",
					text: "A long text.",
					prompt_cache_breakpoint: { mode: "explicit" },
				},
				{ type: "text", text: "Say hello." },
			],
		},
	],
};
const noted = {
	messages: [
		{
			role: "user",
			content: [
				{
					type: "text",
					text: "A long text.",
					cache_control: { type: "ephemeral" },
				},
				{ type: "text", text: "Say hello." },
			],
		},
	],
};
const CACHED = {
	explicit: { mode: "explicit" },
	implicit: { mode: "implicit" },
	ttl: { mode: "explicit", ttl: "30m" },
	"ttl-only": { ttl: "30m" },
	empty: {},
	unknown: { mode: "none" },
	more: { mode: "explicit", more: 1 },
};
for (const [name, prompt_cache_options] of Object.entries(CACHED)) {
	for (const [who, model] of Object.entries({
		openai: openai(MODED),
		azure: `azure/${MODED.id}`,
		old: "openai/gpt-4o-mini",
		bare: MODED.id,
		four: FOUR.id,
		claude: "claude-haiku-4-5",
		auto: "auto",
	})) {
		cold.chat(`options/cache/${name}/${who}`, { model, prompt_cache_options });
		if (["explicit", "implicit"].includes(name) && who !== "auto") {
			cold.chat(`options/cache/${name}/${who}/noted`, {
				model,
				prompt_cache_options,
				...noted,
			});
			cold.chat(`options/cache/${name}/${who}/marked`, {
				model,
				prompt_cache_options,
				...marked,
			});
		}
	}
}
cold.both(
	"options/cache/fails",
	{
		model: openai(MODED),
		prompt_cache_options: CACHED.ttl,
		prompt_cache_key: "k",
	},
	{ upstream: [fail(500), speak()] },
);
keyed.chat(
	"options/cache/other-key",
	{
		model: openai(MODED),
		prompt_cache_options: CACHED.ttl,
		prompt_cache_retention: "24h",
	},
	{ upstream: [fail(429), speak()] },
);

// Plugins --------------------------------------------------------------------------------------

const BROKEN = {
	good: '{"a": 1}',
	fenced: 'Here you are:\n```json\n{"a": 1}\n```\nBye.',
	trailing: '{"a": 1, "b": [1, 2,],}',
	cut: '{"a": 1, "b": ["x", "y',
	quotes: "{'a': 'it', b: True}",
	text: "I cannot answer in JSON.",
	empty: "",
};
const healing = [{ id: "response-healing" }];
const FORMATS = {
	object: { type: "json_object" },
	schema: {
		type: "json_schema",
		json_schema: { name: "a", schema: { type: "object", properties: {} } },
	},
	text: { type: "text" },
};
const alone = casesWith({
	env: "openai",
	model: "gpt-4o-mini",
	coldOnly: true,
});
const typed = (text) => text.match(/[\s\S]{1,5}/g) ?? [""];
const streamed = (text) => {
	const [first, ...rest] = chunks();
	const at = (delta, finish_reason = null) => ({
		...first,
		choices: [{ index: 0, delta, logprobs: null, finish_reason }],
	});
	return stream(
		events([
			at({ role: "assistant", content: "" }),
			...typed(text).map((content) => at({ content })),
			at({}, "stop"),
			...rest.filter(({ choices }) => choices.length === 0),
		]),
	);
};
const whole = (content) => {
	const answer = completion();
	answer.choices[0].message.content = content;
	return reply(answer);
};
for (const [kind, response_format] of Object.entries(FORMATS)) {
	for (const [name, text] of Object.entries(BROKEN)) {
		const asked = {
			...say("Answer in JSON."),
			response_format,
			plugins: healing,
		};
		alone.chat(`options/healing/${kind}/${name}`, asked, {
			upstream: whole(text),
		});
		alone.chat(
			`options/healing/${kind}/${name}-stream`,
			{ ...asked, stream: true },
			{ upstream: streamed(text) },
		);
	}
}

// `prompt_cache_breakpoint`, which only OpenAI's newest models get, wherever it stands --------

const DOT =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const mark = { prompt_cache_breakpoint: { mode: "explicit" } };
const text = (value, more = mark) => ({ type: "text", text: value, ...more });
const CALL = {
	role: "assistant",
	content: [text("I look \u00e9 it up.")],
	tool_calls: [
		{
			id: "call_1",
			type: "function",
			function: { name: "get_weather", arguments: '{"city":"Paris"}' },
		},
	],
};
const answered = (content) => [
	{ role: "user", content: "How is the weather?" },
	CALL,
	{ role: "tool", tool_call_id: "call_1", content },
];
const MARKED = {
	system: [{ role: "system", content: [text("Be brief.")] }, HELLO],
	developer: [{ role: "developer", content: [text("Be brief.")] }, HELLO],
	empty: [
		{
			role: "user",
			content: [text("Hello.", { prompt_cache_breakpoint: {} })],
		},
	],
	assistant: [
		HELLO,
		{ role: "assistant", content: [text("Hi."), text("How are you?", {})] },
		{ role: "user", content: [text("Fine.")] },
	],
	picture: [
		{
			role: "user",
			content: [
				text("What is this?", {}),
				{ type: "image_url", image_url: { url: DOT, detail: "low" }, ...mark },
			],
		},
	],
	noted: [
		{
			role: "user",
			content: [
				text("Hello.", { cache_control: { type: "ephemeral" }, ...mark }),
			],
		},
	],
	result: answered([text("Sunny."), text("22 degrees", {})]),
	"result-picture": answered([
		text("Sunny."),
		{ type: "image_url", image_url: { url: DOT }, ...mark },
	]),
	reasoned: [
		HELLO,
		{ role: "assistant", content: [text("Hi.")], reasoning: "Greet." },
		HELLO,
	],
};
for (const [name, messages] of Object.entries(MARKED)) {
	for (const model of [
		openai(MODED),
		"openai/gpt-4o-mini",
		`azure/${MODED.id}`,
		"anthropic/claude-haiku-4-5",
		"aws-bedrock/mistral-large-2512",
		"google-ai-studio/gemini-2.5-flash",
		FOUR.id,
		"deepseek-v3.2",
	]) {
		cold.both(`options/marks/${name}/${model}`, {
			model,
			messages,
			...(name.startsWith("result") ? { tools: [WEATHER] } : {}),
		});
	}
	for (const tenant of ["cache_off", "cache_passthrough"]) {
		cold.chat(
			`options/marks/${name}/${tenant}`,
			{
				model: openai(MODED),
				messages,
				...(name.startsWith("result") ? { tools: [WEATHER] } : {}),
			},
			{ tenant },
		);
	}
}
for (const tenant of ["cache_off", "cache_passthrough"]) {
	for (const [name, prompt_cache_options] of Object.entries({
		none: undefined,
		explicit: CACHED.explicit,
		implicit: CACHED.implicit,
		ttl: CACHED.ttl,
	})) {
		for (const [who, model] of Object.entries({
			openai: openai(MODED),
			azure: `azure/${MODED.id}`,
			old: "openai/gpt-4o-mini",
			claude: "anthropic/claude-haiku-4-5",
		})) {
			cold.chat(
				`options/cache/${tenant}/${name}/${who}`,
				{
					model,
					prompt_cache_options,
					prompt_cache_retention: "24h",
					...noted,
				},
				{ tenant },
			);
		}
	}
}
// Another provider after one that takes the marks, and one that takes them after another.
cold.both(
	"options/marks/moves-on",
	{
		model: MODED.id,
		messages: MARKED.assistant,
		prompt_cache_options: CACHED.ttl,
	},
	{ upstream: [fail(500), fail(500), speak()] },
);

for (const [name, plugins] of Object.entries({
	none: [],
	twice: [...healing, ...healing],
	unknown: [{ id: "web" }],
	more: [{ id: "response-healing", enabled: false }],
	"no-id": [{}],
	null: null,
})) {
	alone.both(`options/healing/plugins/${name}`, { plugins });
}
// The same asked of providers an organization added itself, and by end users --------------------

const own = casesWith({
	env: "openai",
	tenant: "custom_own",
	upstream: speak(),
	coldOnly: true,
});
for (const model of ["acme/m", "acme/priced", "acme/zero", "acme/thinks"]) {
	for (const [name, asked] of Object.entries({
		n: { n: 2 },
		flex: { service_tier: "flex" },
		priority: { service_tier: "priority" },
		"price-plenty": { max_price: { input: 1, output: 1 } },
		"price-nothing": { max_price: { input: 0, output: 0 } },
		"price-input": { max_price: { input: 0 } },
		targets: { preferred_max_latency: 1, preferred_min_throughput: 5 },
		free: { free_models_only: true },
		unreasoning: { no_reasoning: true },
		pro: { reasoning: { mode: "pro" } },
		context: { reasoning: { effort: "low", context: "all_turns" } },
		cache: { prompt_cache_options: CACHED.ttl },
		marks: { messages: MARKED.assistant },
		healing: {
			...say("Answer in JSON."),
			response_format: FORMATS.object,
			plugins: healing,
		},
	})) {
		own.both(
			`options/own/${name}/${model}`,
			{ model, ...asked },
			name === "healing"
				? { upstream: speak({ text: typed(BROKEN.fenced) }) }
				: {},
		);
	}
}
for (const model of [
	"custom",
	"custom/custom",
	"custom/m",
	"custom/acme/priced",
]) {
	for (const max_price of [undefined, { input: 1 }]) {
		own.chat(`options/own/stand-in/${max_price ? "priced" : "free"}/${model}`, {
			model,
			max_price,
		});
	}
}
for (const [name, asked] of Object.entries({
	auto: { model: "auto", max_price: { input: 0.000001 } },
	"auto-unreasoning": { model: "auto", no_reasoning: true },
	priced: { model: FOUR.id, max_price: between(FOUR) },
	flex: { model: tierRoutes[0].model.id, service_tier: tierRoutes[0].tiers[0] },
	n: { model: FOUR.id, n: 2 },
})) {
	for (const tenant of ["guest_paying", "guest_test", "guest_devpass"]) {
		cold.chat(`options/guests/${tenant}/${name}`, asked, {
			tenant,
			leavesHeld: true,
		});
	}
}

// Healing when the provider fails or the client leaves -------------------------------------------

const json = {
	...say("Answer in JSON."),
	response_format: FORMATS.object,
	plugins: healing,
};
for (const status of [400, 429, 500]) {
	alone.both(`options/healing/fails/${status}`, json, {
		upstream: fail(status),
	});
}
alone.chat(
	"options/healing/left",
	{ ...json, stream: true },
	{
		upstream: stream(events(chunks()), { gapMs: 30, size: 200 }),
		hangUpAfter: { events: 1 },
	},
);
alone.chat(
	"options/healing/cut",
	{ ...json, stream: true },
	{ upstream: stream(events(chunks()), { cutAfter: 700 }) },
);
alone.chat("options/healing/tools", { ...json, tools: [CLOCK] });
alone.chat("options/healing/refused", { ...json, model: "no-such-model" });
for (const model of [
	"claude-haiku-4-5",
	"gemini-2.5-flash",
	openai(MODED),
	FOUR.id,
]) {
	cold.both(
		`options/healing/of/${model}`,
		{ ...json, model },
		{ upstream: speak({ text: typed(BROKEN.fenced) }) },
	);
	cold.both(
		`options/healing/retried/${model}`,
		{ ...json, model },
		{ upstream: [fail(500), speak({ text: typed(BROKEN.trailing) })] },
	);
}
