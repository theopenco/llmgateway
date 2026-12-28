// Records what the compiled TypeScript sends to Anthropic: bodies, beta headers and the numbers derived
// from them. `node bodies.mjs <output folder> [random requests per mapping]` writes
// anthropic-bodies.json, anthropic-catalogue.json and, when asked for random requests, everything
// untrimmed to anthropic-bodies-all.json.
import { readFileSync, writeFileSync } from "node:fs";

import {
	SAFETY_IDENTIFIER,
	bodyOf,
	kindOf,
	transportOf,
} from "../../scripts/export/anthropic.mjs";
import { bare } from "../bare.mjs";
import { named as loads, random as randomLoads } from "../tool-loads.mjs";
import { randomRequest, requests } from "./requests.mjs";

const root = new URL("../../../../", import.meta.url).href;
const { models, expandAllProviderRegions } = await import(
	`${root}packages/models/dist/index.js`
);
const { getAppliedReasoningEffort } = await import(
	`${root}packages/actions/dist/applied-reasoning-effort.js`
);
const tools = `${root}apps/gateway/dist/chat/tools`;
const {
	anthropicRequestNeedsEffortBeta,
	anthropicThinkingBetas,
	anthropicToolBetas,
	appendAnthropicBeta,
} = await import(`${tools}/anthropic-effort-beta.js`);
const { clampTemperature } = await import(`${tools}/clamp-temperature.js`);
const { completionsRequestSchema } = await import(
	`${root}apps/gateway/dist/chat/schemas/completions.js`
);

const [out, randomCount = "0"] = process.argv.slice(2);
const catalogue = JSON.parse(
	readFileSync(new URL("../../catalogue.json", import.meta.url), "utf8"),
);

/** The sampling `chat.ts` leaves in a request before it builds the body. */
function sampled(request, mapping) {
	const next = { ...request };
	const supported = mapping.supportedParameters ?? [];
	for (const name of [
		"temperature",
		"top_p",
		"frequency_penalty",
		"presence_penalty",
		"max_tokens",
	]) {
		if (supported.length > 0 && !supported.includes(name)) {
			delete next[name];
		}
	}
	if (next.temperature !== undefined) {
		delete next.top_p;
	}
	next.temperature = clampTemperature(
		next.temperature,
		mapping.providerId,
		mapping,
	);
	next.reasoning_effort = request.reasoning?.effort ?? request.reasoning_effort;
	return next;
}

/** The `anthropic-beta` header, put together in the order of `chat.ts`. */
function betas(transport, request, body) {
	const headers = {};
	if (anthropicRequestNeedsEffortBeta(transport, body)) {
		appendAnthropicBeta(headers, "effort-2025-11-24");
	}
	if (
		transport === "anthropic" &&
		request.response_format?.type === "json_schema"
	) {
		appendAnthropicBeta(headers, "structured-outputs-2025-11-13");
	}
	for (const beta of [
		...anthropicToolBetas(transport, body),
		...anthropicThinkingBetas(transport, body),
	]) {
		appendAnthropicBeta(headers, beta);
	}
	return headers["anthropic-beta"];
}

const exported = catalogue.models.flatMap((model) =>
	model.providers
		// A retired one is described too, but the gateway refuses it.
		.filter(
			({ native, wireTraits, deactivatedAtMs }) =>
				native && wireTraits?.signer && !(deactivatedAtMs <= Date.now()),
		)
		.map((mapping) => ({ model, mapping })),
);
const kinds = new Map();
for (const { model, mapping } of exported) {
	const source = models.find(({ id }) => id === model.id);
	const own = expandAllProviderRegions(source.providers).find(
		(entry) =>
			entry.providerId === mapping.providerId &&
			entry.region === mapping.region,
	);
	const kind = kindOf(own, mapping.wireTraits);
	if (!kinds.has(kind)) {
		kinds.set(kind, {
			model: source,
			mapping: own,
			traits: mapping.wireTraits,
		});
	}
}
const labelOf = ({ model, mapping }) => `${mapping.providerId}/${model.id}`;

async function record(entry, [name, given, project = {}]) {
	const { model, mapping } = entry;
	const label = labelOf(entry);
	const client = JSON.stringify({
		model: label,
		messages: [{ role: "user", content: "Hi" }],
		...given,
	});
	const request = completionsRequestSchema.parse(JSON.parse(client));
	const asked = JSON.parse(JSON.stringify(sampled(request, mapping)));
	const body = await bodyOf(model, mapping, asked, project);
	return {
		name,
		label,
		client,
		...project,
		body: JSON.stringify(body),
		betas: betas(transportOf(mapping), request, body),
		maxTokens: body.max_tokens,
		appliedEffort: getAppliedReasoningEffort(body, asked.reasoning_effort),
		temperature: asked.temperature,
		topP: asked.top_p,
	};
}

/** Whether chat.ts gets as far as a body: it answers 400 for what the mapping does not have. */
const accepts = ({ mapping, traits }, request) =>
	!(
		(request.response_format?.type === "json_object" && !mapping.jsonOutput) ||
		(request.reasoning?.max_tokens !== undefined && !traits.takesBudget) ||
		(request.effort !== undefined && !traits.takesEffort)
	);

// Every named request on the mapping of each provider that has the most traits, and on the other
// mappings the ones about something the traits decide.
const weight = ({ traits, mapping }) =>
	Object.values(traits).filter((value) => value === true).length +
	(mapping.jsonOutput ? 3 : 0) +
	(traits.takesBudget ? 3 : 0);
const chosen = new Set();
for (const provider of [
	"anthropic",
	"aws-bedrock",
	"azure-anthropic",
	"vertex-anthropic",
]) {
	const [best] = [...kinds.values()]
		.filter(({ mapping }) => mapping.providerId === provider)
		.sort((a, b) => weight(b) - weight(a));
	chosen.add(best);
}
const DECIDED =
	/^(both|stops|top p|effort|budget|off with|late|last|system|reminder|choice (req|func)|thinking|long (conv|for)|schema and|extended)/;

const all = [];
for (const [nth, entry] of [...kinds.values()].entries()) {
	const signer = entry.mapping.providerId;
	for (const item of requests(signer)) {
		if (accepts(entry, item[1])) {
			all.push(await record(entry, item));
		}
	}
	for (let index = 0; index < Number(randomCount); index++) {
		all.push(await record(entry, randomRequest(nth * 10_000 + index, signer)));
	}
}
const kept = [];
const labels = new Set([...chosen].map(labelOf));
const seen = new Set();
for (const item of all) {
	if (item.name.startsWith("random")) {
		continue;
	}
	// The same request with the same body, but for names and versions, shows nothing new.
	const body = item.body
		.replace(/"model":"[^"]*",/, "")
		.replace(/,"anthropic_version":"[^"]*"/, "")
		.replace(/"metadata":\{"user_id":"[^"]*"\},/, "")
		.replace(/"signature":"[^"]*"/g, "");
	const shape = `${item.name} ${item.betas} ${body}`;
	if (
		labels.has(item.label)
			? !(!item.label.startsWith("anthropic/") && seen.has(shape))
			: DECIDED.test(item.name) && !seen.has(shape)
	) {
		kept.push(item);
	}
	seen.add(shape);
}
for (const entry of chosen) {
	for (let index = 0; index < 25; index++) {
		kept.push(
			await record(
				entry,
				randomRequest(1000 + index, entry.mapping.providerId),
			),
		);
	}
}
// Tools added on the way, where the provider is told of them there. LOADS says how many of those by chance.
const PROJECTS = [
	{},
	{ cacheTtl: "1h" },
	{ cacheMode: "passthrough" },
	{ cacheMode: "off" },
];
for (const provider of ["anthropic", "azure-anthropic"]) {
	const adder = [...kinds.values()].find(
		({ mapping, traits }) =>
			mapping.providerId === provider && traits.addsTools,
	);
	const some = [
		...loads,
		...Array.from({ length: Number(process.env.LOADS ?? 40) }, (_, index) => [
			`random loads ${index}`,
			randomLoads(5000 + index, provider),
			PROJECTS[index % PROJECTS.length],
		]),
	];
	for (const item of some.filter(([, request]) => accepts(adder, request))) {
		kept.push(await record(adder, item));
	}
}

/** Long runs are written once. */
const FILLERS = [
	["<<long>>", "Long text. ".repeat(1800)],
	["<<s>>", "s".repeat(2100)],
	["<<e>>", "é".repeat(4100)],
];
const short = (value) =>
	FILLERS.reduce((text, [key, long]) => text.replaceAll(long, key), value);
/** Lists every text once and tells where it is. */
function register() {
	const at = new Map();
	return {
		texts: () => [...at.keys()],
		place(text) {
			if (!at.has(text)) {
				at.set(text, at.size);
			}
			return at.get(text);
		},
	};
}
/** Mappings that get the same request, or send the same body but for the model's name, share it. */
function file(cases) {
	const clients = register();
	const bodies = register();
	const listed = cases.map(({ client, body, label, ...item }) => ({
		...item,
		label,
		client: clients.place(
			short(client)
				.replace(`"model":"${label}"`, '"model":"<<label>>"')
				.replaceAll(`"${label.split("/")[0]}:`, '"<<signer>>:'),
		),
		model: JSON.parse(body).model,
		body: bodies.place(
			short(body).replace(/^{"model":"[^"]*"/, '{"model":"<<model>>"'),
		),
	}));
	return {
		safetyIdentifier: SAFETY_IDENTIFIER,
		fillers: Object.fromEntries(FILLERS),
		clients: clients.texts(),
		bodies: bodies.texts(),
		cases: listed,
	};
}
const write = (name, value) =>
	writeFileSync(`${out}/${name}.json`, `${JSON.stringify(value)}\n`);
write("anthropic-bodies", file(kept));
if (Number(randomCount) > 0) {
	write("anthropic-bodies-all", file(all));
}
const labelled = new Set([...kinds.values()].map(labelOf));
write("anthropic-catalogue", {
	...bare(catalogue),
	aliases: [],
	providers: catalogue.providers.filter(({ id }) =>
		exported.some(({ mapping }) => mapping.providerId === id),
	),
	models: catalogue.models
		.map((model) => ({
			...model,
			providers: model.providers.filter(
				(mapping) =>
					mapping.region === undefined &&
					labelled.has(`${mapping.providerId}/${model.id}`),
			),
		}))
		.filter((model) => model.providers.length > 0),
});
console.log(
	`${kinds.size} kinds of mapping, ${all.length} bodies, ${kept.length} kept for ${[...labels].join(", ")}`,
);
process.exit(0);
