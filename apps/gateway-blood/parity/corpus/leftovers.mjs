// ownhost/*: provider keys whose base URL an organization chose. odd/*: rows as nobody writes them. agent/* and whole/*:
// providers that speak in a way of their own.
import { chunks, completion, events, reply, stream } from "../lib/answers.mjs";
import {
	casesWith,
	HELLO,
	nextTenant,
	say,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import { fail, failInside, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { measured } from "../lib/metrics.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { ODD_ROWS, orgId, OWN_HOSTS, upsert } from "../lib/seed.mjs";

const guarded = casesWith({ env: "guarded", model: "gpt-4o-mini" });
const { both, chat } = casesWith({ env: "bounded", model: "gpt-4o-mini" });
const MEGABYTE = 1024 * 1024;
/** More than a gateway of this environment holds of one answer. */
const LONG = "word ".repeat(MEGABYTE / 4);

for (const tenant of Object.keys(OWN_HOSTS)) {
	guarded.both(`ownhost/${tenant}`, {}, { tenant });
}
both("ownhost/called", {}, { tenant: "byok" });
chat(
	"ownhost/large",
	{},
	{
		tenant: "byok",
		upstream: stream(JSON.stringify(completion({ content: LONG })), {
			headers: {
				"content-type": "application/json",
				"content-length": JSON.stringify(completion({ content: LONG })).length,
			},
			size: 100_000,
			gapMs: 50,
		}),
	},
);
chat(
	"ownhost/large-in-pieces",
	{},
	{
		tenant: "byok",
		upstream: stream(JSON.stringify(completion({ content: LONG })), {
			headers: { "content-type": "application/json" },
			size: 100_000,
			gapMs: 50,
		}),
	},
);
chat(
	"ownhost/long-but-platform",
	{},
	{ upstream: reply(completion({ content: LONG })) },
);
both(
	"ownhost/large-error",
	{},
	{
		tenant: "byok",
		upstream: stream(LONG, { status: 400, size: 100_000, gapMs: 50 }),
	},
);

// Perplexity's Agent API -----------------------------------------------------------------------

const agent = casesWith({ env: "all", model: "perplexity/sonar" });
const AGENT_ANSWER = {
	id: "resp_agent0001",
	object: "response",
	created_at: 1_700_000_000,
	status: "completed",
	output: [
		{
			type: "message",
			content: [{ type: "output_text", text: "Hello." }],
		},
	],
	usage: {
		input_tokens: 900,
		output_tokens: 20,
		total_tokens: 920,
		input_tokens_details: { cache_creation_input_tokens: 700 },
		tool_calls_details: { search_web: { invocation: 2 } },
	},
};

agent.both("agent/search", {
	tools: [
		{
			type: "web_search",
			max_uses: 3,
			search_context_size: "high",
			user_location: { city: "Zürich", country: "CH" },
			blocked_domains: ["example.net"],
		},
	],
});
agent.both("agent/history", {
	messages: [
		SYSTEM,
		{ role: "user", content: " \n" },
		{
			role: "user",
			content: [
				{ type: "text", text: "" },
				{ type: "text", text: "Hi", cache_control: { type: "ephemeral" } },
			],
		},
		{ role: "assistant", content: "Hello." },
		HELLO,
	],
	temperature: 0.2,
	top_p: 0.5,
	max_tokens: 50,
	stop: ["x"],
	response_format: {
		type: "json_schema",
		json_schema: { name: "said", schema: { type: "object" }, strict: true },
	},
});
agent.chat("agent/bills-searches", {}, { upstream: reply(AGENT_ANSWER) });
agent.chat(
	"agent/cut-off",
	{},
	{
		upstream: reply({
			...AGENT_ANSWER,
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
		}),
	},
);
agent.chat(
	"agent/silent",
	{},
	{ upstream: reply({ ...AGENT_ANSWER, output: [] }) },
);
agent.both("agent/refused", {}, { upstream: fail(400) });
agent.both("agent/down", {}, { upstream: fail(500) });
agent.both("agent/fails-inside", {}, { upstream: failInside(500) });
agent.both("agent/tools", { tools: [WEATHER] });
agent.both("agent/effort", {
	model: "perplexity/glm-5.3-flash",
	reasoning_effort: "high",
	...say([
		{ type: "text", text: "What is this?" },
		{ type: "image_url", image_url: { url: "https://example.com/a.png" } },
	]),
});

// Whole answers over the Responses API, streams over chat completions ----------------------------

const split = casesWith({ env: "all", model: "sakana/fugu-ultra" });

split.both(
	"whole/tools",
	{ tools: [WEATHER], tool_choice: "required", max_tokens: 9, stop: ["x"] },
	{ upstream: speak({ tools: TOOL_CALLS }) },
);
split.both("whole/effort", { reasoning_effort: "low", temperature: 0.1 });
split.both("whole/cut-off", {}, { upstream: speak({ finish: "length" }) });
split.both("whole/no-usage", {}, { upstream: speak({ usage: null }) });
split.both("whole/down", {}, { upstream: fail(500) });

// A named region whose provider is down or switched off ------------------------------------------

const seen = new Set();
for (const { provider, model, mapping } of textRoutes) {
	if (!mapping.regions || seen.has(provider) || model.providers.length < 2) {
		continue;
	}
	seen.add(provider);
	const region = mapping.regions.at(-1).id;
	const named = casesWith({
		env: "all",
		model: `${provider}/${model.id}:${region}`,
		upstream: speak(),
	});
	const poor = measured(
		model.id,
		model.providers.map(({ providerId }) => ({
			uptime: providerId === provider ? 20 : 100,
			latencyMs: 400,
			tokensPerSecond: 80,
		})),
	);
	named.both(`region/poor/${provider}`, {}, poor);
	named.chat(
		`region/poor-and-fails/${provider}`,
		{},
		{ ...poor, upstream: [fail(500), fail(500), speak()], poisons: true },
	);
	const tenant = nextTenant();
	const switchedOff = {
		tenant,
		before: async (_redis, database) =>
			await database.query(
				upsert("rate_limit", {
					id: "parity-limit-region",
					organization_id: orgId(tenant),
					provider,
					model: null,
					max_rpm: 0,
					created_at: "2026-01-02 03:00:00",
					updated_at: "2026-01-02 03:00:00",
				}),
			),
		after: async (_redis, database) =>
			await database.query(
				"delete from rate_limit where id = 'parity-limit-region'",
			),
	};
	named.chat(`region/off/${provider}`, {}, switchedOff);
	named.chat(
		`region/off-and-fails/${provider}`,
		{},
		{ ...switchedOff, upstream: [fail(500), speak()], poisons: true },
	);
}

// A named region the platform's only key, a variable, is not known to reach ----------------------

const INSISTS = {
	plain: {},
	system: { messages: [SYSTEM, HELLO] },
	"max-tokens": { max_tokens: 100_000_000 },
	"some-tokens": { max_tokens: 50 },
	sampling: {
		temperature: 1.9,
		top_p: 0.5,
		frequency_penalty: 0.1,
		presence_penalty: 0.2,
	},
	"stop-and-seed": { stop: ["END"], seed: 7 },
	effort: { effort: "low" },
	reasoning: { reasoning_effort: "low" },
	budget: { reasoning: { max_tokens: 1024 } },
	json: { response_format: { type: "json_object" } },
	tools: { tools: [WEATHER] },
	search: { web_search: true },
	two: { n: 2 },
	"too-dear": { max_price: { input: 1e-12, output: 1e-12 } },
	cached: { prompt_cache_key: "parity" },
	user: { user: "somebody" },
};
for (const [kind, model] of [
	["renamed", "alibaba/deepseek-v4-pro:cn-beijing"],
	["thinks", "alibaba/qwen3.7-plus:us-virginia"],
]) {
	const insists = casesWith({ env: "all", model, upstream: speak() });
	for (const [name, body] of Object.entries(INSISTS)) {
		insists.both(`region/uncovered/${kind}/${name}`, body);
	}
	insists.both(
		`region/uncovered/${kind}/fails`,
		{},
		{ upstream: [fail(500), fail(500), speak()], poisons: true },
	);
	insists.both(`region/uncovered/${kind}/refused`, {}, { upstream: fail(400) });
	insists.both(
		`region/uncovered/${kind}/calls`,
		{},
		{ upstream: speak({ tools: TOOL_CALLS }) },
	);
	insists.chat(
		`region/uncovered/${kind}/leaves`,
		{ stream: true },
		{
			upstream: stream(events(chunks()), {
				headers: { "content-type": "text/event-stream" },
				size: 200,
				gapMs: 60,
			}),
			hangUpAfter: { events: 4 },
			settleMs: 2000,
		},
	);
}

// Rows as nobody writes them -------------------------------------------------------------------

const openai = casesWith({ env: "openai", model: "gpt-4o-mini" });

for (const tenant of Object.keys(ODD_ROWS)) {
	openai.chat(
		`odd/${tenant}`,
		{},
		{ tenant, headers: { "x-forwarded-for": "203.0.113.7" } },
	);
}

chat(
	"ownhost/announces-too-much",
	{ stream: true },
	{
		tenant: "byok",
		upstream: stream(events(chunks()), {
			headers: { "content-length": 129 * MEGABYTE },
			holdMs: 200,
		}),
	},
);
