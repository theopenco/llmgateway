// rival/*: models of an organization's own providers among the providers the catalogue has for the same model.
import { dropBeforeHeaders } from "../lib/answers.mjs";
import {
	casesWith,
	CHAT,
	headersFor,
	HELLO,
	say,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS } from "../lib/providers.mjs";
import { RIVAL_TENANTS } from "../lib/rivals-seed.mjs";

const { add, both, chat } = casesWith({
	env: "licensed",
	model: FOUR.id,
	tenant: "rival_cheap",
	upstream: speak(),
});

const FAILING = [
	"rival_failing",
	"rival_failing_keyed",
	"rival_refused_keyed",
	"rival_three_failing",
	"rival_three_alone",
];
for (const tenant of Object.keys(RIVAL_TENANTS)) {
	if (!FAILING.includes(tenant) && !tenant.startsWith("rival_auto_")) {
		both(`rival/who/${tenant}`, {}, { tenant });
	}
}

// What the request asks for ---------------------------------------------------------------------

const PICTURE = {
	type: "image_url",
	image_url: {
		url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	},
};
const ASKS = {
	tools: { tools: [WEATHER] },
	"forced-tools": { tools: [WEATHER], tool_choice: "required" },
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
	"many-tokens": { max_tokens: 60_000 },
	"two-answers": { n: 2 },
	flex: { service_tier: "flex" },
	"max-price": { max_price: { prompt: 0.05, completion: 0.1 } },
	prefill: { messages: [HELLO, { role: "assistant", content: "Hello" }] },
	picture: say([{ type: "text", text: "What is this?" }, PICTURE]),
	alias: { model: `llmgateway/${FOUR.id}` },
	cheapest: { routing: "price" },
	fastest: { routing: "latency" },
	session: { prompt_cache_key: "rival-session" },
	"long-prompt": say("Tell me about ".repeat(3000)),
	mixed: {
		messages: [SYSTEM, HELLO],
		tools: [WEATHER],
		tool_choice: "none",
		temperature: 0.4,
		top_p: 0.8,
		seed: 3,
		user: "someone",
	},
};
for (const [what, body] of Object.entries(ASKS)) {
	for (const tenant of ["cheap", "unsure", "picky", "dear", "two_unlike"]) {
		both(`rival/ask/${what}/${tenant}`, body, { tenant: `rival_${tenant}` });
	}
}
for (const tenant of ["cheap", "dear", "only_own", "two"]) {
	both(
		`rival/session/${tenant}`,
		{},
		{ tenant: `rival_${tenant}`, headers: { "x-session-id": "one-session" } },
	);
	both(
		`rival/no-fallback/${tenant}`,
		{},
		{ tenant: `rival_${tenant}`, headers: { "x-no-fallback": "true" } },
	);
}
for (const model of [
	"gpt-5-nano",
	"gpt-4o-mini",
	"claude-sonnet-4-5",
	`acme/${FOUR.id}`,
	`${FOUR_PROVIDERS[0]}/${FOUR.id}`,
	"acme/gpt-4o-mini",
]) {
	both(`rival/model/${model}`, { model }, { tenant: "rival_several_models" });
}
both(
	"rival/model/gpt-4o-mini-twice",
	{ model: "gpt-4o-mini" },
	{ tenant: "rival_two" },
);

// Failures --------------------------------------------------------------------------------------

for (const status of [400, 401, 429, 500]) {
	for (const tenant of [
		"cheap_own",
		"cheap",
		"dear",
		"dear_keyed",
		"dear_among",
		"dear_baseless",
		"dear_capped",
	]) {
		both(
			`rival/fails/${status}/${tenant}`,
			{},
			{
				tenant: `rival_${tenant}`,
				upstream: [fail(status), speak()],
				poisons: status === 401,
			},
		);
	}
}
for (const [what, body] of Object.entries({
	effort: { reasoning_effort: "high" },
	tools: { tools: [WEATHER], tool_choice: "required" },
	mixed: ASKS.mixed,
})) {
	both(`rival/fails/asked/${what}`, body, {
		tenant: "rival_dear_keyed",
		upstream: [fail(500), speak()],
	});
}
for (const tenant of ["dear", "dear_keyed", "dear_among", "cheap"]) {
	both(
		`rival/fails/everyone/${tenant}`,
		{},
		{ tenant: `rival_${tenant}`, upstream: fail(500) },
	);
}
chat("rival/fails/drops", {}, { upstream: [dropBeforeHeaders, speak()] });

// A retry only goes where the price limit allows it.
for (const [what, max_price] of Object.entries({
	"above-all": { prompt: 0.05, completion: 0.1 },
	"own-too-dear": { prompt: 0.001, completion: 0.002 },
	"others-too-dear": { prompt: 0.00000002, completion: 0.00000004 },
})) {
	for (const tenant of ["cheap", "dear", "dear_keyed", "dear_among"]) {
		both(
			`rival/fails/max-price/${what}/${tenant}`,
			{ max_price },
			{ tenant: `rival_${tenant}`, upstream: [fail(500), speak()] },
		);
	}
}

/** Requests that fail at the organization's own provider, then two that see how it has been doing. */
function outage(name, tenant, status, headers = {}, failures = 6) {
	const body = JSON.stringify({ model: FOUR.id, messages: [SYSTEM, HELLO] });
	const write = encodeRequest({
		method: "POST",
		path: CHAT,
		headers: headersFor(tenant, body, headers),
		body,
	});
	add(`rival/outage/${name}`, {
		env: "licensed",
		tenant,
		fresh: true,
		poisons: true,
		methods: Array.from({ length: failures + 2 }, () => "POST"),
		upstream: [
			...Array.from({ length: failures }, () => fail(status)),
			speak(),
		],
		steps: Array.from({ length: failures + 2 }, (_, index) => [
			{ write },
			{ expect: index + 1 },
		]).flat(),
	});
}
outage("alone", "rival_failing", 500);
outage("others-left", "rival_failing_keyed", 500);
outage("refused", "rival_refused_keyed", 401);
// The first two one after the other, then the dear one as well.
outage("three", "rival_three_failing", 500, {}, 20);
outage("three-alone", "rival_three_alone", 500, {}, 18);
outage("in-session", "rival_failing_keyed", 500, {
	"x-session-id": "an-outage",
});
