// Gives every case of cases.mjs to the TypeScript gateway once per way it has of reading a provider, and
// records what the client got and what was logged: testdata/answer-whole.json and answer-streams.json.
// Also what V8 says about broken JSON and what healJsonResponse makes of it: answer-json.json.
// Run through generate.sh. SHOW=<text> prints the matching cases instead of writing files.
import { readFileSync, writeFileSync } from "node:fs";

import { ask, load, redis, sent, without } from "../route/gateway.mjs";
import { answers, streams } from "./cases.mjs";
import { jsonTexts } from "./json-texts.mjs";

const NOW = 1_798_000_000_123;
const { GOLDEN_OUT, SHOW } = process.env;

// Every made-up id and time is this one.
const RealDate = Date;
globalThis.Date = class extends RealDate {
	constructor(...args) {
		super(...(args.length > 0 ? args : [NOW]));
	}
	static now() {
		return NOW;
	}
};

let body = "";
let streaming = false;
const others = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	if (String(input?.url ?? input).startsWith("https://oauth2.")) {
		return await others(input, init);
	}
	sent.push({});
	return new Response(
		new ReadableStream({
			start(controller) {
				const bytes = Buffer.from(body);
				if (bytes.length > 0) {
					controller.enqueue(new Uint8Array(bytes));
				}
				controller.close();
			},
		}),
		{
			headers: {
				"content-type": streaming ? "text/event-stream" : "application/json",
			},
		},
	);
};

// ---------------------------------------------------------------------------
// Ways of reading
// ---------------------------------------------------------------------------

const catalogue = JSON.parse(
	readFileSync(new URL("../../catalogue.json", import.meta.url), "utf8"),
);
const { models, providers, expandAllProviderRegions } = await load(
	"packages/models/dist/index.js",
);
// The routing cases want some providers without a key. These want all of them.
for (const { env } of providers.filter(({ id }) => without.includes(id))) {
	process.env[env.required.apiKey] = "made-up";
}
process.env.LLM_CLOUDFLARE_ACCOUNT_ID = "0".repeat(32);
const { describe } = await import("../../scripts/export/answers.mjs");
const { encodeChatMessages } = await load(
	"apps/gateway/dist/chat/tools/tokenizer.js",
);
const { healJsonResponse } = await load(
	"apps/gateway/dist/chat/tools/heal-json-response.js",
);

const ways = new Map();
for (const model of catalogue.models) {
	const source = models.find(({ id }) => id === model.id);
	for (const mapping of model.providers) {
		if (
			mapping.wire !== "openai" ||
			mapping.deactivatedAtMs < NOW ||
			!mapping.streaming ||
			["perplexity", "llmgateway"].includes(mapping.providerId)
		) {
			continue;
		}
		const original = expandAllProviderRegions(source.providers).find(
			(entry) =>
				entry.providerId === mapping.providerId &&
				entry.region === mapping.region,
		);
		const found = describe(source, original);
		const key = JSON.stringify([found, mapping.providerId]);
		const known = ways.get(key);
		// One that takes JSON formats can show more.
		if (!known || (!known.json && mapping.jsonOutput)) {
			ways.set(key, {
				provider: mapping.providerId,
				model: `${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""}`,
				externalId: original.externalId,
				json: mapping.jsonOutput,
				answers: found,
			});
		}
	}
}
const list = [...ways.values()];

// ---------------------------------------------------------------------------
// What does not depend on how an answer is read
// ---------------------------------------------------------------------------

const PRICES = {
	input_cost: 1,
	output_cost: 2,
	cached_input_cost: 0.5,
	cache_write_input_cost: 0.25,
	request_cost: 0.125,
	web_search_cost: 4,
	content_filter_cost: 8,
	data_storage_cost: 0.0625,
	total_cost: 16,
};

/** Replaces every price by one of ours, so that answers for models of different prices are alike. */
function level(json, costs, label) {
	// The answer names the region even where the caller did not.
	if (json.model?.split(":")[0] === label.split(":")[0]) {
		json.model = "p/m";
	}
	const { usage, metadata } = json;
	const priced = usage?.cost_details;
	if (priced && "total_cost" in priced) {
		for (const [key, price] of Object.entries(PRICES)) {
			if (priced[key]) {
				priced[key] = price;
			}
			if (key in priced) {
				costs[key] = priced[key];
			}
		}
		const prompt =
			(priced.input_cost ?? 0) +
			(priced.cached_input_cost ?? 0) +
			(priced.cache_write_input_cost ?? 0);
		priced.upstream_inference_cost = prompt + (priced.output_cost ?? 0);
		priced.upstream_inference_prompt_cost = prompt;
		priced.upstream_inference_completions_cost = priced.output_cost ?? 0;
		costs.waived = priced.image_input_cost === 0;
		if (usage.cost) {
			usage.cost = PRICES.total_cost;
		}
	}
	if (metadata?.log_id) {
		Object.assign(metadata, {
			requested_model: "m",
			requested_provider: "p",
			used_model: "m",
			used_provider: "p",
			underlying_used_model: "m",
			routing: [],
			log_id: "l",
			organization_id: "o",
			project_id: "j",
			discount: null,
		});
		delete metadata.used_region;
	}
	return JSON.stringify(json);
}

const levelled = (text, stream, label) => {
	const costs = {};
	if (!stream) {
		return { client: level(JSON.parse(text), costs, label), costs };
	}
	const client = text.replaceAll(/^data: (\{.*\})$/gm, (_, data) => {
		return `data: ${level(JSON.parse(data), costs, label)}`;
	});
	return { client, costs };
};

const rowOf = (row) => ({
	content: row.content,
	reasoning: row.reasoningContent,
	finishReason: row.finishReason,
	unified: row.unifiedFinishReason,
	size: row.responseSize,
	hasError: row.hasError,
	errorDetails: row.errorDetails,
	prompt: row.promptTokens,
	completion: row.completionTokens,
	total: row.totalTokens === null ? null : String(row.totalTokens),
	reasoningTokens: row.reasoningTokens,
	cached: row.cachedTokens,
	cacheWrite: row.cacheWriteTokens,
	cacheWrite5m: row.cacheWrite5mTokens,
	tier: row.usedServiceTier,
	calls: row.toolResults ? JSON.stringify(row.toolResults) : null,
	healing: row.pluginResults?.responseHealing ?? null,
});

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

const QUESTION = [{ role: "user", content: "Say hello in one sentence 😀." }];
const AFTER_TOOL = [
	...QUESTION,
	{
		role: "assistant",
		content: null,
		tool_calls: [
			{
				id: "call_0",
				type: "function",
				function: { name: "add", arguments: "{}" },
			},
		],
	},
	{ role: "tool", tool_call_id: "call_0", content: "3" },
];

async function run(stream, [name, upstream, options = {}], way) {
	// Where a trait is asked for by name, the answer names the model it belongs to.
	body = options.only
		? upstream.replace("upstream/model", way.externalId)
		: upstream;
	streaming = stream;
	await redis.flushall();
	const messages = options.afterTool ? AFTER_TOOL : QUESTION;
	const answer = await ask(
		{
			model: way.model,
			messages,
			stream,
			...(options.json && { response_format: { type: "json_object" } }),
			...(options.json && {
				messages: [{ role: "user", content: "Say hello as JSON 😀." }],
			}),
		},
		{
			authorization: "Bearer parity-token-t01",
			"x-forwarded-for": "203.0.113.7",
			"x-request-id": "r",
			"x-no-fallback": "true",
		},
	);
	const row = answer.rows.at(-1);
	if (!row || sent.length === 0) {
		throw new Error(
			`${name} of ${way.model}: ${answer.status} ${answer.text.slice(0, 300)}`,
		);
	}
	const isStream = answer.headers
		.get("content-type")
		?.startsWith("text/event-stream");
	const { client, costs } = levelled(answer.text, isStream, way.model);
	return {
		status: answer.status,
		attempts: sent.length,
		client: client
			.replaceAll(`"usedProvider":"${way.provider}"`, '"usedProvider":"p"')
			.replaceAll(
				`"requestedProvider":"${way.provider}"`,
				'"requestedProvider":"p"',
			),
		costs,
		row: rowOf(row),
	};
}

const record = async (stream, cases) => {
	const recorded = [];
	for (const item of cases) {
		const [name, upstream, options = {}] = item;
		if (SHOW && !name.includes(SHOW)) {
			continue;
		}
		const results = new Map();
		for (const [index, way] of list.entries()) {
			if (
				(options.json && !way.json) ||
				way.answers[options.except] === true ||
				(options.only && !way.answers[options.only])
			) {
				continue;
			}
			const result = await run(stream, item, way);
			// Models are named in some error texts.
			const text = JSON.stringify(result)
				.replaceAll(way.model.split(/[/:]/)[1], "m")
				.replaceAll(
					`\\"provider\\":\\"${way.provider}\\"`,
					'\\"provider\\":\\"p\\"',
				);
			if (SHOW) {
				console.log(`--- ${name} ${way.model}\n${text}`);
			}
			results.set(text, [...(results.get(text) ?? []), index]);
		}
		const isText = typeof upstream === "string";
		recorded.push({
			name,
			...options,
			...(isText ? { upstream } : { bytes: [...upstream] }),
			results: [...results].map(([text, indexes]) => ({
				ways: indexes,
				...JSON.parse(text),
			})),
		});
	}
	return recorded;
};

const write = (name, value) => {
	if (!SHOW) {
		writeFileSync(
			`${GOLDEN_OUT}/answer-${name}.json`,
			`${JSON.stringify(value, null, "\t")}\n`,
		);
	}
};
const shared = {
	now: NOW,
	estimate: encodeChatMessages(QUESTION),
	jsonEstimate: encodeChatMessages([
		{ role: "user", content: "Say hello as JSON 😀." },
	]),
	toolEstimate: encodeChatMessages(AFTER_TOOL),
	ways: list.map(({ provider, externalId, answers: found }) => ({
		provider,
		externalId,
		answers: found,
	})),
};
const whole = await record(false, answers);
const streamed = await record(true, streams);
write("whole", { ...shared, cases: whole });
write("streams", { ...shared, cases: streamed });
write("json", {
	texts: jsonTexts.map((text) => {
		let error = null;
		try {
			JSON.parse(text);
		} catch ({ message }) {
			error = message;
		}
		const { healed, healingMethod, content } = healJsonResponse(text);
		return { text, error, healed, method: healingMethod ?? "", content };
	}),
});
const count = (cases) =>
	cases.reduce((sum, { results }) => sum + results.length, 0);
console.log(
	`${list.length} ways to read; ${whole.length} answers with ${count(whole)} outcomes, ${streamed.length} streams with ${count(streamed)}, ${jsonTexts.length} texts`,
);
process.exit(0);
