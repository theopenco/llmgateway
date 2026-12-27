// name/* and auto/*: how a model name becomes a provider and a model.
import {
	casesWith,
	CLOCK,
	HELLO,
	say,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";
import { measured } from "../lib/metrics.mjs";
import {
	aliases,
	deadModels,
	FOUR,
	MANY,
	models,
	textModels,
	textRoutes,
} from "../lib/providers.mjs";

const { chat, both } = casesWith({ env: "all", upstream: speak() });

// Bare names: one model for every number of providers there is, from 2 to 11 --------------------

const bySize = new Map();
for (const model of textModels) {
	const { size } = new Set(model.providers.map(({ providerId }) => providerId));
	if (size > 1) {
		bySize.set(size, [...(bySize.get(size) ?? []), model]);
	}
}
for (const [size, models] of [...bySize].sort(([a], [b]) => a - b)) {
	// The most common sizes twice, with models from both ends of the catalogue.
	const picked = models.length > 3 ? [models[0], models.at(-1)] : [models[0]];
	for (const { id } of picked) {
		both(`name/${size}-providers/${id}`, { model: id }, { expect: 200 });
	}
}
for (const { id } of [FOUR, MANY]) {
	// What a long prompt costs depends on how much of it is cached, which is more for a coding agent.
	chat(
		`name/long-prompt-of-an-agent/${id}`,
		{ model: id, ...say("word ".repeat(3000)) },
		{ headers: { "User-Agent": "opencode/1.0.0" } },
	);
	chat(
		`name/long-prompt/${id}`,
		{ model: id, ...say("word ".repeat(3000)) },
		{ expect: 200 },
	);
	chat(
		`name/session/${id}`,
		{ model: id },
		{ headers: { "x-session-id": "s1" } },
	);
	chat(`name/tools/${id}`, { model: id, tools: [WEATHER, CLOCK] });
	chat(`name/priority-tier/${id}`, { model: id, service_tier: "priority" });
	for (const routing of ["auto", "price", "throughput", "latency"]) {
		chat(`name/routing=${routing}/${id}`, { model: id, routing });
	}
	chat(`name/max-price/${id}`, {
		model: id,
		max_price: { input: 0.000001, output: 0.000002 },
	});
	// Rows in the metrics table decide between providers by uptime, latency and throughput.
	both(
		`name/measured/${id}`,
		{ model: id },
		{
			expect: 200,
			...measured(id, [
				{ uptime: 100, latencyMs: 900, tokensPerSecond: 40 },
				{ uptime: 60, latencyMs: 200, tokensPerSecond: 90 },
				{ uptime: 99, latencyMs: 300, tokensPerSecond: 200 },
			]),
		},
	);
	chat(
		`name/measured-all-poor/${id}`,
		{ model: id },
		{
			expect: 200,
			...measured(
				id,
				Array.from({ length: 11 }, (_, index) => ({
					uptime: 30 + index,
					latencyMs: 1500,
					tokensPerSecond: 12,
				})),
			),
		},
	);
}

// Some aliases only exist where a listing carries them, and are refused here.
for (const { alias, model } of aliases) {
	const { providers } = textModels.find(({ id }) => id === model);
	both(`name/alias/${alias}`, { model: alias });
	chat(`name/alias/${alias}/pinned`, {
		model: `${providers[0].providerId}/${alias}`,
	});
}
for (const { id } of textModels.filter((model) => /latest/.test(model.id))) {
	chat(`name/latest/${id}`, { model: id }, { expect: 200 });
}

// Models that write neither text nor pictures ---------------------------------------------------

const others = new Map();
for (const model of models) {
	const active = model.providers.filter(
		({ deactivatedAt }) => !deactivatedAt || deactivatedAt > new Date(),
	);
	const [first] = active;
	const isLive = first?.realtime || first?.realtimeTranscription;
	const kind = isLive
		? `live-${first.realtimeProtocol ?? "none"}`
		: (model.output ?? ["text"]).join("-");
	const writes = model.output?.some((each) => /^(text|image)$/.test(each));
	if (first && (isLive || (model.output && !writes)) && !others.has(kind)) {
		others.set(kind, `${first.providerId}/${model.id}`);
	}
}
for (const [kind, name] of others) {
	const bare = name.slice(name.indexOf("/") + 1);
	for (const [how, model] of [
		["named", name],
		["bare", bare],
	]) {
		chat(`name/other-output/${kind}/${how}`, { model });
		chat(`name/other-output/${kind}/${how}-stream`, { model, stream: true });
	}
}

// Regions --------------------------------------------------------------------------------------

const regional = new Map();
for (const { provider, model, mapping } of textRoutes) {
	if (mapping.regions && !regional.has(provider)) {
		regional.set(provider, { model: model.id, regions: mapping.regions });
	}
}
for (const [provider, { model, regions }] of regional) {
	for (const { id } of regions) {
		chat(`name/region/${provider}/${model}:${id}`, {
			model: `${provider}/${model}:${id}`,
		});
	}
	chat(`name/region/${provider}/${model}:nowhere`, {
		model: `${provider}/${model}:nowhere`,
	});
}
chat("name/region/bare-model", {
	model: `${MANY.id}:${regional.get("alibaba").regions[0].id}`,
});
// Other providers of this model can answer in JSON, but the one in this region cannot.
chat("name/region/bare-model-cannot", {
	model: "gpt-oss-120b:us-east-1",
	response_format: { type: "json_object" },
});
chat("name/region/provider-without-regions", {
	model: `${FOUR.providers[0].providerId}/${FOUR.id}:eu`,
});

// Names that lead nowhere ----------------------------------------------------------------------

const [first] = FOUR.providers;
const [dead] = deadModels;
const partlyDead = textRoutes[0].model.id;
for (const [name, model] of Object.entries({
	unknown: "gpt-nope-9",
	"unknown-with-provider": `${first.providerId}/gpt-nope-9`,
	"wrong-provider": `groq/${FOUR.id}`,
	"unknown-provider": `nope/${FOUR.id}`,
	deactivated: dead.id,
	"deactivated-with-provider": `${dead.providers[0].providerId}/${dead.id}`,
	"wrong-case": FOUR.id.toUpperCase(),
	"wrong-case-provider": `${first.providerId.toUpperCase()}/${FOUR.id}`,
	"external-id": first.externalId,
	"provider-only": first.providerId,
	"trailing-slash": `${first.providerId}/`,
	"leading-slash": `/${FOUR.id}`,
	"trailing-colon": `${FOUR.id}:`,
	"spaces-around": ` ${FOUR.id} `,
	"three-parts": `${first.providerId}/${FOUR.id}/x`,
	free: `${FOUR.id}:free`,
	unicode: "modèle-😀",
	custom: "custom",
	smart: "smart",
	partly: partlyDead,
	image: "gpt-image-1",
	embedding: "text-embedding-3-small",
})) {
	chat(`name/odd/${name}`, { model });
}

// auto -----------------------------------------------------------------------------------------

const AUTO = {
	plain: {},
	"with-provider": { model: "llmgateway/auto" },
	tools: { tools: [WEATHER, CLOCK] },
	"tool-choice": { tools: [WEATHER], tool_choice: "required" },
	json: {
		...say("Answer in JSON."),
		response_format: { type: "json_object" },
	},
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "a",
				schema: { type: "object", properties: { a: { type: "string" } } },
			},
		},
	},
	"reasoning-low": { reasoning_effort: "low" },
	"reasoning-high": { reasoning_effort: "high" },
	"no-reasoning": { no_reasoning: true },
	"free-only": { free_models_only: true },
	"free-only-and-tools": { free_models_only: true, tools: [WEATHER] },
	"routing-price": { routing: "price" },
	"routing-latency": { routing: "latency" },
	"max-price": { max_price: { input: 0.0000001, output: 0.0000004 } },
	"max-price-zero": { max_price: { input: 0, output: 0 } },
	code: say("Write a quicksort in Rust and prove that it terminates."),
	"long-prompt": say("word ".repeat(9000)),
	"longer-than-most-windows": say("word ".repeat(250_000)),
	"many-tokens-wanted": { max_tokens: 100_000 },
	"service-tier": { service_tier: "flex" },
	conversation: {
		messages: [
			SYSTEM,
			HELLO,
			{ role: "assistant", content: "Hello!" },
			{ role: "user", content: "Prove that √2 is irrational." },
		],
	},
};
for (const [name, body] of Object.entries(AUTO)) {
	chat(`auto/${name}`, { model: "auto", ...body });
}
for (const name of ["plain", "tools", "reasoning-high"]) {
	chat(`auto/${name}-stream`, { model: "auto", ...AUTO[name], stream: true });
}
chat(
	"auto/session",
	{ model: "auto" },
	{ headers: { "x-session-id": "auto-session" } },
);
