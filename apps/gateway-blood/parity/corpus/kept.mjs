// Answers a project keeps for a while. The first run of a case fills the cache, `warm` takes the answer out of it, and
// `cross` takes the one the other gateway has put there, under the name the first one looks for.
import { chunks, completion, events, reply, stream } from "../lib/answers.mjs";
import { casesWith, CLOCK, HELLO, WEATHER } from "../lib/cases.mjs";
import {
	fail,
	failInside,
	REASONING,
	speak,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";

const TENANT = { tenant: "caching", cross: true };
const alone = casesWith({ env: "openai", model: "gpt-4o-mini", ...TENANT });
const among = (model) => casesWith({ env: "all", model, ...TENANT });
/** A model of the provider that thinks, calls tools and has `more`. */
const able = (provider, ...more) => {
	const { model } = textRoutes.find(
		(route) =>
			route.provider === provider &&
			["tools", "reasoning", ...more].every((name) => route.mapping[name]),
	);
	return `${provider}/${model.id}`;
};
const THINKER = able("openai", "supportsResponsesApi", "webSearch");

alone.both("kept/plain");
alone.both("kept/no-retention", {}, { tenant: "cachingnone" });
alone.both("kept/for-long", {}, { tenant: "cachinglong" });
alone.both("kept/no-duration", {}, { tenant: "cachingzero" });
among("claude-haiku-4-5").both(
	"kept/on-a-plan",
	{ tools: [WEATHER] },
	{ tenant: "dev_caching", upstream: speak() },
);

// What the name goes by ------------------------------------------------------------------------
alone.both("kept/settings", {
	temperature: 0.25,
	max_tokens: 50,
	top_p: 1e-7,
	frequency_penalty: 0,
	presence_penalty: -0.5,
	stop: ["END", "\u00e9"],
	seed: 0,
	parallel_tool_calls: false,
	prompt_cache_key: 'a "key"',
	safety_identifier: "someone",
	user: "somebody",
	service_tier: "default",
	n: 1,
	unknown: true,
});
alone.both("kept/tools", {
	tools: [WEATHER, { ...CLOCK, extra: 1 }],
	tool_choice: { type: "function", function: { name: "get_time" } },
});
alone.both("kept/no-tools", { tools: [], tool_choice: "auto" });
alone.both("kept/format", {
	response_format: {
		type: "json_schema",
		json_schema: {
			name: "answer",
			strict: true,
			schema: { type: "object", properties: { 2: {}, b: {}, 1: {} } },
		},
	},
	plugins: [{ id: "response-healing" }],
});
alone.both("kept/history", {
	messages: [
		{ role: "system", content: "Be kind.", name: "x" },
		{ role: "user", content: [{ type: "text", text: "One \u2028" }] },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "get_time", arguments: "{}" },
				},
			],
		},
		{ role: "tool", tool_call_id: "call_1", content: "noon" },
		{ role: "assistant", content: "It is noon.", refusal: "No." },
		HELLO,
	],
});
alone.both("kept/halves", {
	messages: [{ role: "user", content: "half \ud83d of it" }],
});
for (const [name, tool] of Object.entries({
	search: { type: "web_search" },
	"search-near": {
		type: "web_search",
		user_location: { city: "Oslo", country: "NO" },
		search_context_size: "low",
		max_uses: 2,
		allowed_domains: ["example.com"],
		blocked_domains: [],
	},
	"search-stored": { type: "web_search", external_web_access: false },
})) {
	among(THINKER).both(
		`kept/${name}`,
		{ tools: [tool, WEATHER] },
		{ upstream: speak() },
	);
}
among(THINKER).both(
	"kept/reasoning",
	{
		reasoning: { effort: "low", context: "auto" },
		include_reasoning: true,
	},
	{ upstream: speak({ reasoning: REASONING }) },
);

// What is given again --------------------------------------------------------------------------
alone.both(
	"kept/calls",
	{ tools: [WEATHER, CLOCK] },
	{ upstream: speak({ tools: TOOL_CALLS }) },
);
const [plain] = completion().choices;
const saying = (...messages) =>
	reply(
		completion({
			extra: {
				choices: messages.map((message, index) => ({
					...plain,
					index,
					message: { ...plain.message, ...message },
				})),
			},
		}),
	);
alone.chat(
	"kept/refusal",
	{},
	{ upstream: saying({ content: "Well.", refusal: "I will not." }) },
);
alone.chat(
	"kept/two",
	{ n: 2 },
	{ upstream: saying({ content: "One" }, { content: "Two", refusal: "No" }) },
);
alone.chat(
	"kept/half-answer",
	{},
	{ upstream: saying({ content: "half \udc00 \u{1f600}" }) },
);
alone.chat(
	"kept/slow-stream",
	{ stream: true },
	{ upstream: stream(events(chunks()), { size: 200, gapMs: 60 }) },
);
for (const provider of ["anthropic", "google-ai-studio", "aws-bedrock"]) {
	const model = able(provider);
	among(model).both(
		`kept/of/${provider}`,
		{ tools: [WEATHER] },
		{ upstream: speak({ reasoning: REASONING }) },
	);
	among(model).both(
		`kept/calls-of/${provider}`,
		{ tools: [WEATHER, CLOCK] },
		{ upstream: speak({ tools: TOOL_CALLS }) },
	);
}
alone.both(
	"kept/cut-short",
	{ max_tokens: 3 },
	{ upstream: speak({ finish: "length" }) },
);

// What is not kept -----------------------------------------------------------------------------
alone.both("kept/not-wanted", {}, { headers: { "x-no-cache": "true" } });
alone.both("kept/not-quite-unwanted", {}, { headers: { "x-no-cache": "1" } });
alone.both("kept/price-limit", { max_price: { input: 1, output: 1 } });
alone.chat("kept/refused", {}, { upstream: fail(400), expect: 400 });
alone.chat("kept/refused-stream", { stream: true }, { upstream: fail(400) });
alone.chat(
	"kept/broken-stream",
	{ stream: true },
	{ upstream: failInside(500) },
);
alone.chat(
	"kept/unended-stream",
	{ stream: true },
	{ upstream: stream(events(chunks().slice(0, 3))) },
);
