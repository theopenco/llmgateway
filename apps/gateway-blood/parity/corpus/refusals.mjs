// refusal/*: requests nobody may or can answer, with every provider configured. What the OpenAI-only
// cases in refuse/* cover (keys, HTTP, credits, limits of the organization) is not repeated here.
import { casesWith, HELLO, say, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";
import {
	FOUR,
	FOUR_PROVIDERS,
	textModels,
	textRoutes,
} from "../lib/providers.mjs";
import { effortOf } from "./routes.mjs";

const { chat, both } = casesWith({
	env: "all",
	model: FOUR.id,
	upstream: speak(),
});

/** Asks for something a mapping lacks, by its bare name and by provider: the texts differ. */
function lacking(name, matches, body, options) {
	const model = textModels.find(({ providers }) => providers.every(matches));
	const route = textRoutes.find(({ mapping }) => matches(mapping));
	if (model) {
		chat(`refusal/${name}/bare`, { model: model.id, ...body }, options);
	}
	const pinned = `${route.provider}/${route.model.id}`;
	chat(`refusal/${name}/pinned`, { model: pinned, ...body }, options);
	chat(
		`refusal/${name}/pinned-stream`,
		{ model: pinned, ...body, stream: true },
		options,
	);
	chat(
		`refusal/${name}/no-fallback`,
		{ model: pinned, ...body },
		{ ...options, headers: { "x-no-fallback": "true" } },
	);
}
const refused = { expect: 400 };
chat("refusal/half-a-character", { model: "nobody-\ud83d" }, refused);
lacking("tools", ({ tools }) => !tools, { tools: [WEATHER] }, refused);
lacking(
	"tool-choice",
	({ tools }) => !tools,
	{ tools: [WEATHER], tool_choice: "required" },
	refused,
);
lacking("json", ({ jsonOutput }) => !jsonOutput, {
	...say("Answer in JSON."),
	response_format: { type: "json_object" },
});
lacking("json-schema", (mapping) => !mapping.jsonOutputSchema, {
	response_format: {
		type: "json_schema",
		json_schema: { name: "a", schema: { type: "object", properties: {} } },
	},
});
lacking(
	"reasoning",
	({ reasoning }) => !reasoning,
	{ reasoning_effort: "high" },
	refused,
);
lacking("reasoning-off", ({ reasoning }) => !reasoning, {
	reasoning_effort: "none",
});
lacking(
	"reasoning-effort",
	({ reasoningEfforts }) =>
		reasoningEfforts && !reasoningEfforts.includes("minimal"),
	{ reasoning_effort: "minimal" },
);
lacking("reasoning-max-tokens", (mapping) => !mapping.reasoningMaxTokens, {
	reasoning: { max_tokens: 1024 },
});
lacking("reasoning-mode", (mapping) => !mapping.reasoningModes, {
	reasoning: { effort: "high", mode: "pro" },
});
lacking("verbosity", ({ verbosity }) => !verbosity, { verbosity: "low" });
lacking(
	"assistant-last",
	(mapping) => mapping.supportsAssistantPrefill === false,
	{ messages: [HELLO, { role: "assistant", content: "Hel" }] },
);
lacking("choices", ({ supportsN }) => !supportsN, { n: 2 });
lacking("service-tier", ({ serviceTiers }) => !serviceTiers, {
	service_tier: "priority",
});
lacking("search", ({ webSearch }) => !webSearch, { web_search: true });

// Too much -------------------------------------------------------------------------------------

const [smallest] = textRoutes.toSorted(
	(a, b) => a.mapping.contextSize - b.mapping.contextSize,
);
const { contextSize, maxOutput } = smallest.mapping;
const small = [
	["bare", smallest.model.id],
	["pinned", `${smallest.provider}/${smallest.model.id}`],
];
for (const [kind, model] of small) {
	both(`refusal/context-too-long/${kind}`, {
		model,
		...say("word ".repeat(contextSize * 2)),
	});
	chat(`refusal/context-just-too-long/${kind}`, {
		model,
		...say("word ".repeat(contextSize - 100)),
		max_tokens: maxOutput,
	});
	chat(`refusal/too-many-tokens/${kind}`, { model, max_tokens: maxOutput + 1 });
	chat(`refusal/too-many-completion-tokens/${kind}`, {
		model,
		max_completion_tokens: maxOutput * 50,
	});
	chat(`refusal/most-tokens-allowed/${kind}`, { model, max_tokens: maxOutput });
}
const priced = `${FOUR_PROVIDERS[0]}/${FOUR.id}`;
for (const model of [FOUR.id, priced]) {
	chat(`refusal/max-price/${model}`, {
		model,
		max_price: { input: 0.00000000001, output: 0.00000000001 },
	});
	chat(`refusal/latency-target/${model}`, {
		model,
		preferred_max_latency: 0.001,
	});
}
chat("refusal/routing-with-provider/price", {
	model: priced,
	routing: "price",
});

// Money ----------------------------------------------------------------------------------------

for (const [tenant, expect] of Object.entries({
	projectspent: 401,
	projectperiod: 401,
	projectperiodok: 200,
	memberspent: 403,
	memberperiod: 403,
	memberperiodok: 200,
	teamspent: 403,
	developerspent: 403,
	keylimit: 401,
	keyperiod: 401,
	nocredits: 402,
	negative: 402,
	lowcredits: undefined,
})) {
	for (const model of [FOUR.id, priced, "auto"]) {
		chat(`refusal/${tenant}/${model}`, { model }, { tenant, expect });
	}
}

// Members who only reach some projects ----------------------------------------------------------

for (const [tenant, expect] of Object.entries({
	developer: 200,
	developerout: 403,
	projectadmin: 200,
	teamin: 200,
	teamout: 403,
	outsider: 403,
})) {
	chat(`refusal/${tenant}`, {}, { tenant, expect });
}

// Mistakes in the body -------------------------------------------------------------------------

const MISTAKES = {
	"effort-unknown": { reasoning_effort: "extreme" },
	"effort-twice": { reasoning_effort: "low", reasoning: { effort: "high" } },
	"effort-and-budget": { reasoning: { effort: "low", max_tokens: 100 } },
	"budget-negative": { reasoning: { max_tokens: -5 } },
	"format-unknown": { response_format: { type: "yaml" } },
	"format-without-schema": { response_format: { type: "json_schema" } },
	"json-without-the-word": { response_format: { type: "json_object" } },
	"stop-too-many": { stop: ["1", "2", "3", "4", "5"] },
	"stop-number": { stop: 5 },
	"seed-fraction": { seed: 1.5 },
	"seed-string": { seed: "7" },
	"temperature-string": { temperature: "warm" },
	"max-tokens-string": { max_tokens: "100" },
	"max-tokens-zero": { max_tokens: 0 },
	"n-zero": { n: 0 },
	"n-too-many": { n: 100 },
	"verbosity-unknown": { verbosity: "chatty" },
	"tier-unknown": { service_tier: "platinum" },
	"routing-unknown": { routing: "luck" },
	"tools-empty": { tools: [] },
	"tools-object": { tools: {} },
	"tool-without-name": { tools: [{ type: "function", function: {} }] },
	"tool-type-unknown": { tools: [{ type: "spell", name: "x" }] },
	"tool-choice-unknown": { tools: [WEATHER], tool_choice: "maybe" },
	"tool-choice-missing-tool": {
		tools: [WEATHER],
		tool_choice: { type: "function", function: { name: "nope" } },
	},
	"tool-choice-without-tools": { tool_choice: "required" },
	"tool-message-without-id": {
		messages: [HELLO, { role: "tool", content: "21" }],
	},
	"tool-call-without-function": {
		messages: [
			HELLO,
			{ role: "assistant", tool_calls: [{ id: "1", type: "function" }] },
		],
	},
	"assistant-without-content": {
		messages: [HELLO, { role: "assistant" }, HELLO],
	},
	"only-system": { messages: [SYSTEM] },
	"content-number": { messages: [{ role: "user", content: 5 }] },
	"user-too-long": { user: "u".repeat(600) },
	"stream-options-number": { stream: true, stream_options: 1 },
	"max-price-negative": { max_price: { input: -1 } },
	"three-at-once": { temperature: "x", top_p: "y", tools: 3 },
};
for (const [name, body] of Object.entries(MISTAKES)) {
	chat(`refusal/mistake/${name}`, body);
}
const reasoner = textRoutes.find(({ mapping }) => mapping.reasoning);
chat("refusal/none-of-these/plain-reasoning", {
	model: `${reasoner.provider}/${reasoner.model.id}`,
	reasoning_effort: effortOf(reasoner.mapping),
});
