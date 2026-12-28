/**
 * Records what the compiled `prepareRequestBody` makes of requests few clients send: fields only another provider of
 * the model has, schemas JavaScript turns into something else, calls and results that do not match. One mapping of each
 * kind in the catalogue writes all of them; of a body its hash is kept.
 *   TESTDATA=<folder> CATALOGUE=<catalogue.json> node golden/leftovers/odd.mjs      FULL=<file> keeps the bodies too
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { transportOf } from "../../scripts/export/search.mjs";
import { bare } from "../bare.mjs";
import { REQUESTS } from "./odd-requests.mjs";

const dist = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const { models, expandAllProviderRegions } = await dist(
	"packages/models/dist/index.js",
);
const { getAppliedReasoningEffort, prepareRequestBody } = await dist(
	"packages/actions/dist/index.js",
);
const { completionsRequestSchema } = await dist(
	"apps/gateway/dist/chat/schemas/completions.js",
);
const { foldAssistantRefusals } = await dist(
	"apps/gateway/dist/chat/tools/fold-assistant-refusals.js",
);
const { clampTemperature } = await dist(
	"apps/gateway/dist/chat/tools/clamp-temperature.js",
);
const { logger } = await dist("packages/logger/dist/index.js");
logger.warn = () => {};
logger.debug = () => {};

const catalogue = JSON.parse(readFileSync(process.env.CATALOGUE, "utf8"));

/** The body `chat.ts` has written for a request, over the Responses API or as the mapping's own transport has it. */
async function bodyOf(model, mapping, asked, overResponses, dropped) {
	const request = completionsRequestSchema.parse({ model: model.id, ...asked });
	return await prepareRequestBody(
		transportOf(mapping, false),
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		foldAssistantRefusals(request.messages),
		request.stream === true,
		...[
			clampTemperature(undefined, mapping.providerId, mapping),
			dropped.includes("max_tokens") ? undefined : request.max_tokens,
			...[undefined, undefined, undefined],
		],
		request.response_format,
		request.tools,
		request.tool_choice,
		request.reasoning_effort ?? request.reasoning?.effort,
		mapping.reasoning === true,
		...[true, 20, null, undefined, undefined], // isProd, image size, plan, word check, image_config
		request.effort,
		...[false, undefined], // imageGenerations, webSearchTool
		request.reasoning?.max_tokens,
		overResponses,
		...[undefined, undefined, "auto", undefined, undefined], // cache key, retention, mode, n, tier
		request.verbosity,
		...[undefined, undefined], // prompt_cache_options, session_id
		request.reasoning?.context,
		undefined, // safety_identifier
		mapping,
		...[undefined, "5m", request.parallel_tool_calls], // reasoning_mode, cache ttl
		mapping.webSearchFormat,
		...[false, false], // forwardCacheControl, keepUnsetToolStrict
		request.stop,
		request.seed,
	);
}

/** What sets the bodies for two mappings apart, but for their names. */
function kindOf(mapping, way) {
	const {
		model: _model,
		modelPrefix: _prefix,
		tails,
		...traits
	} = way.wireTraits ?? {};
	const endings =
		tails &&
		Object.entries(tails).map(([key, { refusal, ...tail }]) => [
			...[key, tail, refusal !== undefined],
		]);
	return JSON.stringify([
		...[way.wire, traits, endings, way.reasoning, way.whole !== undefined],
		way.wire === "openai" ? undefined : mapping.maxOutput,
	]);
}

const chosen = new Map();
for (const model of catalogue.models) {
	for (const mapping of model.providers) {
		// Nobody is sent to one that is retired.
		if (mapping.deactivatedAtMs <= Date.now()) {
			continue;
		}
		for (const name of ["plain", "elsewhere"]) {
			const way = name === "plain" ? mapping : mapping[name];
			if (!mapping.native || !way?.native || !way.wireTraits) {
				continue;
			}
			const kind = kindOf(mapping, way);
			if (!chosen.has(kind)) {
				chosen.set(kind, { model, mapping, way, name });
			}
		}
	}
}

/** Bodies so far, without what every mapping has of its own. */
const known = new Set();
const shapeOf = (json, index) =>
	`${index} ${json
		.replace(/"model":"[^"]*"/, "")
		.replace(/"\w*(tokens|Tokens|budget|Budget)":\d+/g, "")
		.replace(/Model \S+ on \S+/, "")}`;

const full = {};
const cases = [];
const refusals = [];
for (const { model, mapping, way, name } of chosen.values()) {
	const source = models.find(({ id }) => id === model.id);
	const own = expandAllProviderRegions(source.providers).find(
		(found) =>
			found.providerId === mapping.providerId &&
			found.region === mapping.region &&
			found.externalId === mapping.externalId,
	);
	if (!own || way.wire === "image") {
		continue;
	}
	const label = `${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""} ${name}`;
	const bodies = [];
	const efforts = [];
	const sent = [];
	let news = 0;
	for (const text of REQUESTS) {
		const asked = JSON.parse(text);
		try {
			const body = await bodyOf(
				...[source, own, asked, way.wire === "responses"],
				mapping.droppedParameters,
			);
			const json = JSON.stringify(body);
			sent.push(json);
			bodies.push(createHash("sha256").update(json).digest("hex").slice(0, 6));
			const effort = asked.reasoning_effort;
			if (effort) {
				efforts.push(getAppliedReasoningEffort(body, effort));
			}
		} catch (error) {
			if (error.name === "ZodError") {
				throw error;
			}
			// Whatever TypeScript did not expect is a 500 without a word.
			const said = error.name === "RequestError" ? error.message : "";
			sent.push(`! ${error.name}: ${error.message}`);
			if (!refusals.includes(said)) {
				refusals.push(said);
			}
			bodies.push(`!${String(refusals.indexOf(said)).padStart(5, "0")}`);
			if (asked.reasoning_effort) {
				efforts.push(null);
			}
		}
		const shape = shapeOf(sent.at(-1), sent.length);
		news += known.has(shape) ? 0 : 1;
		known.add(shape);
	}
	full[label] = sent;
	// A mapping that writes hardly anything new is not worth its place, but with all bodies at hand it is looked at too.
	if (news < 4 && !process.env.FULL) {
		continue;
	}
	cases.push({
		...{ provider: mapping.providerId, model: model.id, way: name },
		at: model.providers.indexOf(mapping),
		label,
		bodies: bodies.join(""),
		efforts,
	});
}

const names = new Set(cases.map(({ model }) => model));
const usedRefusals = new Set(
	cases.flatMap(({ bodies }) =>
		[...bodies.matchAll(/!(\d{5})/g)].map(([, at]) => Number(at)),
	),
);
const kept = {
	...bare(catalogue),
	models: catalogue.models
		.filter(({ id }) => names.has(id))
		.map((model) => ({
			...model,
			providers: model.providers.filter((mapping, at) =>
				cases.some((found) => found.model === model.id && found.at === at),
			),
		})),
};
for (const found of cases) {
	const { providers } = catalogue.models.find(({ id }) => id === found.model);
	found.at = kept.models
		.find(({ id }) => id === found.model)
		.providers.indexOf(providers[found.at]);
}
const { TESTDATA, FULL } = process.env;
writeFileSync(join(TESTDATA, "odd-catalogue.json"), JSON.stringify(kept));
writeFileSync(
	join(TESTDATA, "odd-bodies.json"),
	`${JSON.stringify({
		requests: REQUESTS,
		refusals: refusals.map((said, at) => (usedRefusals.has(at) ? said : null)),
		cases,
	})}\n`,
);
if (FULL) {
	writeFileSync(FULL, JSON.stringify(full));
}
process.stdout.write(
	`${cases.length} mappings, ${REQUESTS.length} requests, ${refusals.length} refusals\n`,
);
process.exit(0);
