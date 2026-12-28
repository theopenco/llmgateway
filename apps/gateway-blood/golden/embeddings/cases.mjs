// Whole requests to the compiled /v1/embeddings and /v1/moderations with a provider that answers what this file makes up:
// what is refused, what the provider is sent, and what becomes of its answer for the client and for the log row. Writes
// embeddings-cases.json and src/embeddings_rules.blood.
process.env.LLM_AZURE_RESOURCE = "our-resource";

import { writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";
import { gateway, load, pick, random, stage } from "../audio/load.mjs";

const { embeddings, embeddingRequestSchema } = await gateway(
	"embeddings/embeddings",
);
const { moderations, moderationRequestSchema } = await gateway(
	"moderations/moderations",
);
const { models } = await load("packages/models/dist/index.js");

writeFileSync(
	new URL("../../src/embeddings_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.embeddings_rules",
		by: "golden/embeddings/cases.mjs",
		schemas: {
			BODY: embeddingRequestSchema,
			MODERATION: moderationRequestSchema,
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
		safetyIdentifier: "org-identifier",
	},
});

const maybe = (chance, make) => (random(100) < chance ? make() : undefined);
const TEXTS = [
	...["Hello", "Zoë 😀", "a\ud83d", 'line\n"two"', "", "x".repeat(9)],
	// In Blood it stands in for a half.
	"\u{10d800}",
];
const INPUTS = [
	() => pick(TEXTS),
	() => pick(TEXTS),
	() => [pick(TEXTS)],
	() => [pick(TEXTS), pick(TEXTS)],
	() => [pick(TEXTS), "", pick(TEXTS)],
	() => [],
	() => [1, 2, 3],
	() => [[1, 2], [3]],
	() => [[]],
];
const FLOATS = [0.1, -1, 1e-7, 3, 0.30000001192092896, -0, 1e21, 5e-324];
const vector = (n) => Array.from({ length: n }, () => pick(FLOATS));
const packed = (values) =>
	Buffer.from(new Float32Array(values).buffer).toString("base64");
const int8 = (n) =>
	Buffer.from(Array.from({ length: n }, () => random(256))).toString("base64");
const odd = () =>
	pick([null, 5, "x", "", {}, [], [1, "2"], [null], "AAAA", "AACAfw==", "%%"]);

/** An answer of the provider to `count` inputs, good or nearly. */
function answerOf(provider, count, dimensions) {
	const n = maybe(90, () => dimensions) ?? 1 + random(3);
	const items = maybe(92, () => count) ?? random(4);
	const one = (good) => maybe(94, good) ?? odd();
	const many = (make) => Array.from({ length: items }, make);
	if (provider === "google-ai-studio") {
		const values = () => ({ values: one(() => vector(n)) });
		return {
			...(count === 1 && random(4)
				? { embedding: values() }
				: { embeddings: many(values) }),
			usageMetadata: maybe(60, () =>
				pick([{ promptTokenCount: 12 }, { promptTokenCount: "7" }, null]),
			),
		};
	}
	if (provider === "google-vertex") {
		return {
			predictions: many(() => ({
				embeddings: {
					values: one(() => vector(n)),
					statistics: maybe(80, () => ({ token_count: 1 + random(9) })),
				},
			})),
			metadata: { billableCharacterCount: 4 },
		};
	}
	if (provider === "aws-bedrock") {
		return {
			embedding: one(() => vector(n)),
			inputTextTokenCount: maybe(70, () => pick([3, 1.5, "3", null])),
		};
	}
	const isInt8 = provider === "perplexity";
	const usage = maybe(80, () =>
		pick([
			{ prompt_tokens: 8, total_tokens: 8 },
			{ prompt_tokens: 8, total_tokens: 9, prompt_tokens_details: null },
			{ prompt_tokens: 11 },
			{ total_tokens: 4 },
			{ prompt_tokens: "3" },
			{ prompt_tokens: 1.5, cost: { total_cost: 1 }, total_cost: 5 },
			[],
			"none",
			null,
		]),
	);
	return {
		id: maybe(40, () => "e-1"),
		object: "list",
		data: many((_, index) => ({
			object: "embedding",
			index: maybe(90, () => index),
			embedding: one(() =>
				isInt8 ? int8(n) : random(3) ? vector(n) : packed(vector(n)),
			),
		})),
		model: maybe(80, () => "upstream-name"),
		usage,
	};
}

const FAILURES = [
	[200, ""],
	[200, "not json"],
	[200, "[1]"],
	[200, '{"error":{"message":"no","code":429}}'],
	[200, '{"error":{"type":"invalid_request_error"}}'],
	[200, "null"],
	[400, '{"error":{"message":"Input is too long"}}'],
	[400, "Input is too long"],
	[404, ""],
	[413, "[1,2]"],
	[422, '"text"'],
];

/** What a request leaves behind, as far as it does not depend on keys. */
async function run(route, body) {
	asked = undefined;
	stage.rows.length = 0;
	const response = await route.request("/", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer k" },
		body,
	});
	const row = stage.rows.at(-1);
	return {
		body,
		reply: asked && [reply.status, reply.text],
		status: response.status,
		answer: await response.text(),
		asked,
		row: row && {
			messages: row.messages,
			content: row.content,
			promptTokens: row.promptTokens,
			totalTokens: row.totalTokens,
			inputCost: row.inputCost,
			requestCost: row.requestCost,
			cost: row.cost,
			estimatedCost: row.estimatedCost,
		},
	};
}

const cases = [];
const embed = async (body, answer) => {
	reply = answer;
	cases.push(await run(embeddings, JSON.stringify(body)));
};

const embedding = models.flatMap((model) =>
	model.providers
		.filter((mapping) => mapping.embeddings)
		.map((mapping) => ({ model, mapping, provider: mapping.providerId })),
);
for (const { model, mapping, provider } of embedding) {
	for (let n = 0; n < 12; n++) {
		const input = pick(INPUTS)();
		const dimensions = maybe(50, () =>
			provider === "aws-bedrock" ? pick([256, 512, 7]) : 1 + random(4),
		);
		const isMany = Array.isArray(input) && typeof input[0] !== "number";
		const named = pick(["", `${provider}/`, `${provider}/`]) + model.id;
		const region = mapping.regions?.[0]?.id;
		const answer = random(9)
			? [
					200,
					JSON.stringify(
						answerOf(provider, isMany ? input.length : 1, dimensions),
					),
				]
			: pick(FAILURES);
		await embed(
			{
				input,
				model: region && random(2) ? `${named}:${region}` : named,
				encoding_format: maybe(50, () => pick(["float", "base64"])),
				dimensions,
				input_type: maybe(30, () => pick(["query", "document"])),
				user: maybe(30, () => "somebody"),
				extra: maybe(20, () => 1),
			},
			{ status: answer[0], text: answer[1] },
		);
	}
}

const good = { status: 200, text: '{"data":[{"embedding":[1]}],"usage":{}}' };
const MODEL = "text-embedding-3-small";
for (const body of [
	...[[], {}, null, "text", 5],
	...[{ input: "a" }, { model: MODEL }, { input: null, model: 5 }],
	...[
		{ input: ["a", 1], model: MODEL },
		{ input: [1.5], model: MODEL },
		{ input: [[1, "a"]], model: MODEL },
		{ input: { a: 1 }, model: MODEL, dimensions: 0 },
		{ input: "a", model: MODEL, dimensions: 1.5, encoding_format: "hex" },
		{ input: "a", model: MODEL, dimensions: null, user: 5, input_type: "x" },
		{ input: "a", model: "gpt-4o-mini" },
		{ input: "a", model: "" },
		{ input: "a", model: `/${MODEL}` },
		{ input: "a", model: `openai/${MODEL}` },
		{ input: "a", model: `nobody/${MODEL}` },
		{ input: "a", model: `openai/openai/${MODEL}` },
		{ input: "a", model: `${MODEL}:us-east-1` },
		{ input: "a", model: "no\ud83dne" },
		{ input: [], model: MODEL },
	],
]) {
	await embed(body, good);
}

// Moderations ------------------------------------------------------------------------------------

const verdict = {
	id: "modr-1",
	model: "omni-moderation-2099-09-26",
	results: [
		{
			flagged: false,
			categories: { a: false },
			category_scores: { a: 1.5e-7 },
		},
	],
};
const judged = [
	[200, JSON.stringify(verdict)],
	[
		200,
		JSON.stringify({ usage: { total_tokens: 4, cost: 9 }, model: "x", 2: "b" }),
	],
	[200, JSON.stringify({ usage: null })],
	[200, "text"],
	[200, '"te\\ud83d"'],
	[200, "[1,2]"],
	[200, "5"],
	[200, ""],
	[400, '{"error":{"message":"No"}}'],
	[400, '"No"'],
	[400, "No"],
	[422, ""],
	[404, "null"],
	[413, "false"],
];
const image = {
	type: "image_url",
	image_url: { url: "https://example.com/a.png" },
};
const moderationCases = [];
const moderate = async (body, [status, text]) => {
	reply = { status, text };
	moderationCases.push(await run(moderations, JSON.stringify(body)));
};
for (const answer of judged) {
	await moderate({ input: "Zoë 😀" }, answer);
}
for (const body of [
	{ input: ["a", "b"], model: "omni-moderation-2099-09-26" },
	{ input: [{ type: "text", text: "a", more: 1 }, image], user: { a: 1 } },
	{ input: [{ ...image, text: 5 }], user: "me", safety_identifier: "x" },
	{ input: [], model: "openai-moderation" },
	{ input: "a", model: "openai/openai-moderation" },
	{ input: "a", model: "openai/omni-moderation-latest" },
	{ input: "a", model: "" },
	{ input: "a", model: null },
	{ input: "a", safety_identifier: null, extra: true },
	{ input: "a", safety_identifier: "😀".repeat(129) },
	{ input: "a", safety_identifier: "😀".repeat(128) },
	{ input: ["a", { type: "text" }] },
	{ input: [{ type: "video" }] },
	{ input: [{ type: "image_url", image_url: {} }] },
	{ model: "x" },
	...[{}, [], null, 5],
]) {
	await moderate(body, judged[0]);
}

writeFileSync(
	`${process.env.TESTDATA}/embeddings-cases.json`,
	`{"embeddings":[\n${cases.map((one) => JSON.stringify(one)).join(",\n")}\n],"moderations":[\n${moderationCases.map((one) => JSON.stringify(one)).join(",\n")}\n]}\n`,
);
process.stdout.write(
	`${cases.length} embeddings, ${cases.filter(({ status }) => status === 200).length} good; ${moderationCases.length} moderations\n`,
);
process.exit(0);
