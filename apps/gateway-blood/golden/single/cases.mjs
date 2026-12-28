// Whole requests to the compiled /v1/rerank, /v1/ocr and /v1/search with a provider that answers what this file makes up:
// what is refused, what the provider is sent, and what becomes of its answer for the client and for the log row. Writes
// single-cases.json and src/single_rules.blood.
import { writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";
import { gateway, load, pick, random, stage } from "../audio/load.mjs";

const { rerank, rerankRequestSchema } = await gateway("rerank/rerank");
const { ocr, ocrRequestSchema } = await gateway("ocr/ocr");
const { search, searchRequestSchema } = await gateway("search/search");
const { models } = await load("packages/models/dist/index.js");

writeFileSync(
	new URL("../../src/single_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.single_rules",
		by: "golden/single/cases.mjs",
		schemas: {
			RERANK: rerankRequestSchema,
			OCR: ocrRequestSchema,
			SEARCH: searchRequestSchema,
		},
	}),
);

let asked;
let reply;
globalThis.fetch = async (url, init) => {
	asked = [String(url), JSON.parse(init.body)];
	return new Response(reply.text, { status: reply.status });
};
Object.assign(stage, {
	key: { id: "key", status: "active", projectId: "project", createdBy: "u" },
	project: {
		...{ id: "project", organizationId: "org", status: "active" },
		mode: "credits",
	},
	organization: {
		...{ id: "org", kind: "default", status: "active", plan: "free" },
		...{ devPlan: "none", chatPlan: "none", credits: "10" },
	},
});

const maybe = (chance, make) => (random(100) < chance ? make() : undefined);
const cases = [];

/** Sends a request and keeps what it leaves behind, as far as that does not depend on keys. */
async function run(api, route, body, [status, answer]) {
	asked = undefined;
	stage.rows.length = 0;
	reply = {
		status,
		text: typeof answer === "string" ? answer : JSON.stringify(answer),
	};
	const text = JSON.stringify(body);
	const response = await route.request("/", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer k",
			"x-request-id": "request-1",
		},
		body: text,
	});
	const row = stage.rows.at(-1);
	cases.push({
		api,
		body: text,
		reply: asked && [reply.status, reply.text],
		status: response.status,
		answer: await response.text(),
		asked,
		row: row && {
			messages: row.messages,
			content: row.content,
			finishReason: row.finishReason,
			promptTokens: row.promptTokens,
			totalTokens: row.totalTokens,
			inputCost: row.inputCost,
			requestCost: row.requestCost,
			cost: row.cost,
			estimatedCost: row.estimatedCost,
			requestedProvider: row.requestedProvider,
			routing: [
				row.routingMetadata.availableProviders,
				row.routingMetadata.selectionReason,
			],
		},
	});
}

const FAILURES = [
	[200, ""],
	[200, "not json"],
	[200, "[1]"],
	[200, "null"],
	[200, "{}"],
	[200, '{"error":{"message":"no","code":429}}'],
	[200, '{"error":{"type":"invalid_request_error"}}'],
	[400, '{"message":"Too many documents"}'],
	[400, "Too many documents"],
	[404, ""],
	[413, "[1,2]"],
	[422, '"te\\ud83dxt"'],
	[422, "5"],
];

// Rerank -------------------------------------------------------------------------------------------

const TEXTS = [
	...["Paris", "Zoë 😀", "a\ud83d", 'line\n"two"', "", "x".repeat(9)],
	// In Blood it stands in for a half.
	"\u{10d800}",
];
const LONG = [
	"x".repeat(2045),
	"é".repeat(2044),
	"😀".repeat(1030),
	"y".repeat(4100),
];
const SCORES = [0.1, 1, 0, -0, 1e-7, 0.30000001192092896, 0.99999994, 1e21];
const LOGITS = [
	...[-5.0625, 3.21875, 0, -0, 1, -1, 0.3, -0.34657, 0.34658, 1e-10, 12.4375],
	...[
		36.9, -36.9, 700, -710.5, 745.3, -746, -20.000001, 1.0397, -1.0398, 5e-324,
	],
];
const reranks = models.flatMap((model) =>
	model.providers
		.filter((mapping) => mapping.rerank)
		.map((mapping) => ({ model, mapping, provider: mapping.providerId })),
);

/** An answer of the provider to `documents`, good or nearly. */
function ranking(provider, documents, isLogit) {
	const count = maybe(94, () => documents.length) ?? random(4);
	if (provider === "deepinfra") {
		return {
			scores: Array.from({ length: count }, () =>
				isLogit
					? (maybe(60, () => pick(LOGITS)) ?? (random(4e6) - 2e6) / 1e5)
					: (maybe(98, () => pick(SCORES)) ?? pick([null, "1"])),
			),
			input_tokens: maybe(90, () => pick([5, 1234567, 0, 1.5, "5", null])),
			request_id: "r",
		};
	}
	return {
		id: maybe(60, () => pick(["rr-1", "", null, 0, 7])),
		results: Array.from({ length: count }, (_, index) => ({
			index: maybe(98, () => index) ?? pick([1.5, 99, -1, "0", null]),
			relevance_score: maybe(98, () => pick(SCORES)) ?? pick([null, "1"]),
			document: maybe(40, () =>
				pick([{ text: "a\ud83d", more: 1 }, "Paris", { text: 5 }, null, ["b"]]),
			),
			extra: maybe(10, () => ({ 2: "b", 1: "a" })),
		})),
		meta: maybe(50, () =>
			pick([
				{ billed_units: { input_tokens: 41, search_units: 1 } },
				{ billed_units: { input_tokens: null } },
				{ billed_units: { input_tokens: "41" } },
				{ billed_units: null },
				...["none", null, [], { api_version: { version: "2" } }],
			]),
		),
		usage: maybe(50, () =>
			pick([{ total_tokens: 17, cost: 9 }, { total_tokens: "17" }, null, []]),
		),
		model: maybe(50, () => "upstream-name"),
	};
}

for (const { model, mapping, provider } of reranks) {
	for (let n = 0; n < 12; n++) {
		const documents = Array.from({ length: 1 + random(8) }, () =>
			pick(provider === "aws-bedrock" && random(20) === 0 ? LONG : TEXTS),
		);
		const named = pick(["", `${provider}/`, `${provider}/`]) + model.id;
		const region = mapping.regions?.[0]?.id;
		await run(
			"rerank",
			rerank,
			{
				query: pick(["Hello", "Zoë 😀", "a\ud83d"]),
				model: region && random(2) ? `${named}:${region}` : named,
				documents,
				top_n: maybe(40, () => 1 + random(5)),
				return_documents: maybe(60, () => random(4) > 0),
				max_chunks_per_doc: maybe(20, () => 3),
				user: maybe(20, () => "somebody"),
				extra: maybe(20, () => 1),
			},
			random(8)
				? [200, ranking(provider, documents, mapping.rerankScoreType)]
				: pick(FAILURES),
		);
	}
	if (mapping.rerankScoreType === "logit") {
		// `Math.exp` to the last bit.
		await run(
			"rerank",
			rerank,
			{ query: "a", model: model.id, documents: Array(600).fill("") },
			[
				200,
				{
					scores: Array.from({ length: 600 }, () => (random(8e6) - 4e6) / 2e5),
				},
			],
		);
	}
	// Many search units, or none.
	await run(
		"rerank",
		rerank,
		{
			query: "a",
			model: `${provider}/${model.id}`,
			documents: Array.from({ length: 101 + random(99) }, () => "b"),
		},
		[200, { results: [{ index: 0, relevance_score: 1 }], scores: [] }],
	);
}
const [{ model: some, provider: someProvider }] = reranks;
const RERANK = { model: some.id, query: "a", documents: ["b"] };
const ranked = [200, ranking(someProvider, ["b"])];
for (const change of [
	{ model: "nobody" },
	{ model: "" },
	{ model: `/${some.id}` },
	{ model: `nobody/${some.id}` },
	{ model: `${some.id}:us-east-1` },
	{ model: "no\ud83dne" },
	...[{ query: "" }, { query: 5 }, { documents: [] }, { documents: [1] }],
	...[{ documents: "b" }, { top_n: 0 }, { top_n: 1.5 }, { top_n: "1" }],
	...[{ return_documents: 1 }, { max_chunks_per_doc: -1 }, { user: null }],
	...[{ model: undefined }, { safety_identifier: "x".repeat(129) }],
]) {
	await run("rerank", rerank, { ...RERANK, ...change }, ranked);
}
for (const body of [{}, [], null, 5]) {
	await run("rerank", rerank, body, ranked);
}

// OCR ----------------------------------------------------------------------------------------------

const paper = {
	type: "document_url",
	document_url: "https://example.com/a.pdf",
};
const scan = {
	type: "image_url",
	image_url: "https://example.com/a\ud83d.png",
};
const inline = {
	type: "image_url",
	image_url: { url: "data:image/png;base64,AA", detail: "low" },
};
const OCR = {
	model: models.find((model) => model.providers.some((mapping) => mapping.ocr))
		.id,
	document: paper,
};
const pages = [
	{ index: 0, markdown: "# Zoë 😀\ud83d", images: [], dimensions: null },
];
for (const answer of [
	[
		200,
		{
			pages,
			model: "upstream-name",
			usage_info: { pages_processed: 3, doc_size_bytes: 9 },
		},
	],
	[
		200,
		{ usage_info: { pages_processed: 7 }, usage: { tokens: 5 }, pages: "none" },
	],
	[200, { pages, usage_info: { pages_processed: "3" } }],
	[200, { usage_info: null, model: { a: 1 }, 2: "b", 1: "a" }],
	[200, { usage_info: "none", usage: "none" }],
	[200, { usage_info: { pages_processed: 0 }, error: "not looked at" }],
	[200, '"te\\ud83dxt 😀"'],
	[200, "5"],
	[200, "false"],
	[200, '[{"usage_info":1},2]'],
	...FAILURES,
]) {
	await run("ocr", ocr, OCR, answer);
}
const read = [200, { pages, usage_info: { pages_processed: 1 } }];
for (const change of [
	{ document: scan },
	{ document: inline, id: "x", pages: [0, 2], include_image_base64: true },
	{ document: { ...paper, document_name: "a", more: { a: 1 } }, pages: "0-5" },
	{
		image_limit: 1,
		image_min_size: 2,
		extra: 1,
		user: "me",
		safety_identifier: "y",
	},
	{ bbox_annotation_format: { type: "text", 2: "b", 1: "a" } },
	{ document_annotation_format: { type: "json_schema", json_schema: null } },
	{
		document: {
			type: "image_url",
			image_url: { url: "https://example.com/b" },
		},
	},
	...[{ model: "nobody" }, { model: `mistral/${OCR.model}` }, { model: "" }],
	...[{ model: `openai/${OCR.model}` }, { model: `${OCR.model}:eu` }],
	...[{ document: undefined }, { document: { type: "file" } }, { document: 5 }],
	...[
		{ document: { type: "document_url" } },
		{ document: { type: "image_url", image_url: {} } },
	],
	...[
		{ pages: [1.5] },
		{ pages: 5 },
		{ image_limit: "1" },
		{ bbox_annotation_format: [] },
	],
	...[{ include_image_base64: null }, { model: 5, pages: null }],
]) {
	await run("ocr", ocr, { ...OCR, ...change }, read);
}

// Search -------------------------------------------------------------------------------------------

const results = [
	{
		title: "Zoë 😀",
		url: "https://example.com",
		snippet: "a\ud83d",
		date: null,
	},
];
const many = Array.from({ length: 40 }, () => ({
	...results[0],
	snippet: "😀b".repeat(9),
}));
const SEARCH = { query: "Hello" };
for (const answer of [
	[200, { results, id: "s-1", server_time: null }],
	[
		200,
		{
			results,
			id: "",
			model: "upstream-name",
			usage: { cost: 9, searches: 1 },
		},
	],
	[200, { results: many }],
	[200, { results: many, id: "xy" }],
	[200, { results: [], usage: [] }],
	[200, { results: [{ url: "a" }] }],
	[200, { results: [{ url: "a", title: 5 }] }],
	[200, { results: [null] }],
	[200, { results: "none" }],
	...FAILURES,
]) {
	await run("search", search, SEARCH, answer);
}
const byKind = models.filter((model) =>
	model.providers.some((mapping) => mapping.search),
);
const good = [200, { results, id: "s-1" }];
for (const change of [
	...byKind.map(({ id }) => ({ model: id })),
	...byKind.map(({ id, providers: [{ providerId }] }) => ({
		model: `${providerId}/${id}`,
	})),
	...byKind.map(({ id }) => ({ model: id, search_type: "fast" })),
	...["auto", "llmgateway/auto"].map((model) => ({ model })),
	...["web", "fast", "people"].flatMap((type) => [
		{ search_type: type },
		{ search_type: type, model: "auto" },
	]),
	...[{ model: "nobody" }, { model: "" }, { model: "llmgateway/nobody" }],
	{ query: ["a\ud83d", "b", "😀"], max_results: 5, max_tokens: 9, extra: 1 },
	{
		...{ max_tokens_per_page: 7, search_context_size: "low", country: "US" },
		...{ search_language_filter: ["en"], search_domain_filter: ["-a.com"] },
		...{ search_recency_filter: "week", user: "me", safety_identifier: "x" },
		...{
			search_after_date_filter: "1/2/2026",
			last_updated_before_filter: "12/31/2026",
		},
	},
	...[{ query: "" }, { query: [] }, { query: ["a", ""] }, { query: 5 }],
	...[{ query: Array(6).fill("a") }, { max_results: 51 }, { max_results: 0 }],
	...[{ country: "USA" }, { country: "😀" }, { search_type: "deep" }],
	...[{ search_after_date_filter: "2026-01-02" }, { max_tokens: 1000001 }],
	...[{ search_domain_filter: Array(21).fill("a") }, { model: null }],
]) {
	await run("search", search, { ...SEARCH, ...change }, good);
}

writeFileSync(
	`${process.env.TESTDATA}/single-cases.json`,
	`[\n${cases.map((one) => JSON.stringify(one)).join(",\n")}\n]\n`,
);
process.stdout.write(
	`${cases.length} cases, ${cases.filter(({ status }) => status === 200).length} good\n`,
);
process.exit(0);
