// Whole requests to the compiled /v1/decisions and /v1/systemone with a provider that answers what this file makes up: what is
// refused, what the provider is sent, and what becomes of its answer for the client and for the log row. Writes
// decisions-cases.json and src/decisions_rules.blood.
process.env.LLM_AZURE_RESOURCE = "our-resource";
process.env.LLM_CLOUDFLARE_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
/** GOLDEN_SCALE=9 asks nine times as much and sends the largest pictures there may be, for a look by hand. */
const SCALE = Number(process.env.GOLDEN_SCALE ?? 1);
const large = (make) => (SCALE > 1 ? make() : []);

import crypto from "node:crypto";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import { exportSchemas } from "../zod/export.mjs";
import { gateway, load, pick, random, stage } from "../audio/load.mjs";

// The names of pictures are random. Here they are counted, as in the Blood test.
let names = 0;
crypto.randomUUID = () =>
	`00000000-0000-4000-8000-${String(names++).padStart(12, "0")}`;
syncBuiltinESMExports();

const { decisions, decisionRequestSchema } = await gateway(
	"decisions/decisions",
);
const { systemone, systemOneRequestSchema } = await gateway(
	"systemone/systemone",
);
const { models } = await load("packages/models/dist/index.js");
const { RequestError } = await load("packages/actions/dist/index.js");

const plain = (source) => source.replaceAll(/\s/g, "");
writeFileSync(
	new URL("../../src/decisions_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.decisions_rules",
		by: "golden/decisions/cases.mjs",
		schemas: {
			BODY: decisionRequestSchema,
			SYSTEM_ONE: systemOneRequestSchema,
		},
		functions: {
			"a question": (source) =>
				plain(source).endsWith("Object.keys(questions).length>0"),
			"two options": (source) =>
				plain(source).endsWith("Object.keys(criteria).length>=2"),
			"few options": (source) =>
				plain(source).endsWith("Object.keys(criteria).length<=255"),
		},
	}),
);

const OWN_HEADERS = /^typesafe-/;
let asked;
let reply;
globalThis.fetch = async (url, init) => {
	const headers = Object.entries(init.headers).filter(([name]) =>
		OWN_HEADERS.test(name.toLowerCase()),
	);
	asked = [String(url), headers, JSON.parse(init.body)];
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
// app.ts words the refusals; what matters here is their status and message.
for (const app of [decisions, systemone]) {
	app.onError((error, c) => {
		if (error instanceof RequestError) {
			return c.json({ refused: error.message }, error.statusCode);
		}
		if (error.status) {
			return c.json({ refused: error.message }, error.status);
		}
		throw error;
	});
}

const ROW = [
	...["content", "finishReason", "promptTokens", "completionTokens"],
	...["totalTokens", "reasoningTokens", "cachedTokens", "inputCost"],
	...["cachedInputCost", "requestCost", "cost", "estimatedCost", "discount"],
	...["pricingTier", "dataStorageCost", "messages", "usedModel"],
	...["usedModelMapping", "responseSize"],
];

/** `<<A*9>>` in a body stands for nine letters, so that large pictures need no room here. */
const unfolded = (text) =>
	text.replaceAll(/<<(.)\*(\d+)>>/g, (_, letter, count) =>
		letter.repeat(Number(count)),
	);

async function run(app, body, [status, text], discount) {
	names = 0;
	asked = undefined;
	reply = { status, text };
	stage.rows.length = 0;
	stage.discount = discount;
	const response = await app.request("/", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer x" },
		body: unfolded(body),
	});
	const answer = await response.text();
	const row = stage.rows.at(-1);
	return {
		body,
		reply: [status, text],
		discount,
		answer: [response.status, answer],
		asked,
		row:
			row && response.status === 200
				? Object.fromEntries(ROW.map((name) => [name, row[name]]))
				: undefined,
	};
}

const maybe = (chance, make) => (random(100) < chance ? make() : undefined);
const many = (most, make) => Array.from({ length: random(most) + 1 }, make);
const PNG = `data:image/png;base64,${Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]).toString("base64")}`;
const JPG = "data:image/JPG;base64,/9j/4AAQSkY=";
const WEBP = `data:image/webp;base64,${Buffer.from("RIFF0000WEBPVP8 ").toString("base64")}`;
const TEXTS = ["Hello", "Zoë 😀", "a\ud83d", 'line\n"two"', "", "x".repeat(9)];
const PICTURES = [
	...[PNG, PNG, PNG, PNG, JPG, WEBP],
	"data:image/gif;base64,R0lGODlh",
	"data:application/octet-stream;base64,iVBORw0KGgoBAg==",
	"data:,x",
	"data:constructor,x",
	"DATA:IMAGE/PNG,%41b%zz",
	"data:image/png,%41b",
	"data:image/png",
	"data:image/png;base64,",
];
const FILES = [
	...["data:application/pdf;base64,JVBERg==", "data:Video/MP4;base64,AAAA"],
	...["data:audio/wav;x=1;base64,UklG", "data:text/plain;base64,AAAA"],
	...["data:video/mp4,plain", "data:video/mp4;base64,", "nothing"],
	"data:;base64,AAAA",
];
const NAMES = ["urgent", "7", "", "a b", "question_2", "__proto__", "x\ud83d"];
const VALUES = [
	...["yes", "no", true, false, "true", "", " padded", "tab\there"],
	...["1", "0", "é".repeat(129), "a\u00a0b", "😀", "half\ud83d", "\u0085"],
];
const described = (value) => ({
	...value,
	description: maybe(40, () => pick(TEXTS)),
});

const inputPart = (kinds) => {
	const kind = pick(kinds);
	return kind === "input_text"
		? { type: kind, text: pick(TEXTS) }
		: kind === "input_image"
			? {
					type: kind,
					image_url: pick(PICTURES),
					detail: maybe(50, () =>
						pick(["low", "high", "auto", "original", null]),
					),
				}
			: { type: kind, file_data: pick(FILES) };
};
const inputOf = (kinds) =>
	random(4) === 0
		? pick(TEXTS)
		: many(3, () => ({
				type: maybe(50, () => "message"),
				role: "user",
				content:
					random(4) === 0 ? pick(TEXTS) : many(3, () => inputPart(kinds)),
			}));
const question = () => {
	const type = pick(["predicate", "choice", "score"]);
	return {
		type,
		name: maybe(50, () => pick(NAMES)),
		instructions: pick(TEXTS),
		...(type === "choice" && {
			choices: [
				...new Set(
					many(4, () => pick(VALUES)).concat(random(9) ? ["b", "c"] : ["b"]),
				),
			].map((value) => described({ value })),
		}),
		...(type === "score" && {
			levels: Array.from({ length: random(9) ? 2 + random(4) : 11 }, () =>
				described({ label: pick(TEXTS) }),
			),
		}),
	};
};

const odd = () =>
	pick([
		null,
		5,
		-0.5,
		1.5,
		"x",
		"0.25",
		"",
		{},
		[],
		[0.5],
		["0.5"],
		[1, 2],
		true,
	]);
const share = () =>
	maybe(92, () => pick([0, 1, 0.25, 0.1, 1e-7, 0.30000000000000004])) ?? odd();

/** An answer to one question under a name, good or nearly. */
function keyedAnswer({ type, criteria }) {
	const confidence = maybe(70, () => maybe(90, () => 0.5) ?? odd());
	if (type === "noul") {
		return { type, noul: share(), confidence };
	}
	const keys = Array.isArray(criteria)
		? criteria.map((_, index) => String(index))
		: Object.keys(criteria ?? {});
	const probabilities = maybe(95, () =>
		Object.fromEntries(
			keys.flatMap((key) => (random(9) ? [[key, share()]] : [])),
		),
	);
	return type === "choice"
		? {
				type,
				choice: maybe(95, () => pick(keys)) ?? odd(),
				probabilities,
				confidence,
			}
		: {
				type,
				score: maybe(95, () => 1.25) ?? odd(),
				probabilities,
				confidence,
			};
}
const count = () =>
	maybe(90, () => pick([0, 5, 1000, 272000, 272001, 300000])) ?? odd();
const usageOf = (wire) =>
	maybe(88, () =>
		wire === "gemini"
			? {
					total_input_tokens: maybe(70, count),
					total_output_tokens: maybe(70, count),
					total_thought_tokens: maybe(50, count),
					total_tokens: maybe(70, count),
				}
			: {
					input_tokens: maybe(92, count),
					output_tokens: maybe(80, count),
					input_tokens_details: maybe(60, () => ({
						cached_tokens: maybe(80, count),
						cache_write_tokens: maybe(80, count),
					})),
					cost: maybe(20, () => 9),
				},
	) ?? pick([undefined, null, [], "none", 5]);

const cases = [];
const { getDecisionWireFormat } = await load("packages/actions/dist/index.js");
const routes = models.flatMap((model) =>
	model.providers
		.filter(
			(mapping) =>
				mapping.decisions &&
				(!mapping.deactivatedAt || mapping.deactivatedAt > new Date()),
		)
		.map((mapping) => ({
			name: `${mapping.providerId}/${model.id}`,
			provider: mapping.providerId,
			wire: getDecisionWireFormat(mapping.providerId, model.family),
			vision: mapping.vision,
		})),
);
const good = {
	input: "Hi",
	questions: [{ type: "predicate", instructions: "?" }],
};
const ask = async (body, answer = [200, "{}"], discount = undefined) => {
	const found = await run(
		decisions,
		typeof body === "string" ? body : JSON.stringify(body),
		answer,
		discount,
	);
	cases.push(found);
	return found;
};

for (const { name, provider, wire, vision } of routes) {
	const kinds = [
		"input_text",
		"input_text",
		...(vision ? ["input_image"] : []),
		...(wire === "gemini" ? ["input_file"] : []),
		...(random(5) ? [] : ["input_file"]),
	];
	for (let round = 0; round < (wire === "openai" ? 3 : 6) * SCALE; round++) {
		const body = {
			model: name,
			input: inputOf(kinds),
			questions: many(3, question),
			safety_identifier: maybe(30, () => pick(["me", null])),
			more: maybe(20, () => 1),
		};
		// Asked once to learn the names the provider gets, then with an answer to them.
		const probe = await run(decisions, JSON.stringify(body), [200, "{}"]);
		const sent = probe.asked?.[2].questions ?? {};
		const inner = {
			id: maybe(30, () => "d-1"),
			model: maybe(80, () => "upstream-name"),
			answers:
				maybe(94, () =>
					wire === "openai"
						? many(2, () => ({
								type: "predicate",
								name: null,
								probability: share(),
							}))
						: Object.fromEntries(
								Object.entries(sent)
									.filter(() => random(12))
									.map(([key, value]) => [
										key,
										maybe(95, () => keyedAnswer(value)) ?? odd(),
									]),
							),
				) ?? odd(),
			usage: usageOf(wire),
		};
		const said =
			provider === "cloudflare"
				? { result: maybe(95, () => inner), success: true, errors: [] }
				: inner;
		await ask(
			body,
			[200, JSON.stringify(said)],
			maybe(30, () => pick(["0.1", "0.33", "1", "0"])),
		);
	}
	// Odd answers.
	for (const answer of [
		[200, ""],
		[200, "text"],
		[200, "[1,2]"],
		[200, "5"],
		[200, '{"answers":[],"usage":{"input_tokens":3,"total_input_tokens":3}}'],
		[400, '{"error":{"message":"No"}}'],
		[400, '"No"'],
		[422, "No"],
		[400, ""],
		[404, "null"],
		[413, '{"errors":[{"message":"Too large"}],"success":false}'],
		[413, '{"errors":[]}'],
		[400, "[1,2]"],
	]) {
		await ask({ ...good, model: name }, answer);
	}
}

// Refusals of what is asked.
const LUNA = "gpt-6-luna-decisions";
const image = (url) => ({ type: "input_image", image_url: url });
const withParts = (model, ...content) => ({
	...good,
	model,
	input: [{ role: "user", content }],
});
const levels = (length) =>
	Array.from({ length }, (_, index) => ({ label: `l${index}` }));
for (const body of [
	...[[], {}, null, '"text"', 5],
	...[
		"gpt-4o-mini",
		"",
		`/${LUNA}`,
		`nobody/${LUNA}`,
		`azure/${LUNA}`,
		`openai/openai/${LUNA}`,
		`${LUNA}:us`,
		"jev-latest",
		"no\ud83dne",
	].map((model) => ({ ...good, model })),
	{ ...good, model: LUNA, input: 5 },
	{ ...good, model: LUNA, input: [{ role: "assistant", content: "x" }] },
	{
		...good,
		model: LUNA,
		input: [{ role: "user", content: [{ type: "video" }] }],
	},
	{
		...good,
		model: LUNA,
		input: [{ role: "user", content: [{ ...image("x"), detail: "huge" }] }],
	},
	{ ...good, model: LUNA, questions: [] },
	{ ...good, model: LUNA, questions: [{ type: "box", instructions: "?" }] },
	{
		...good,
		model: LUNA,
		questions: [{ type: "choice", instructions: "?", choices: [{ value: 1 }] }],
	},
	{
		...good,
		model: LUNA,
		questions: [
			{ type: "choice", instructions: "?", choices: [{ value: "a" }] },
		],
	},
	{
		...good,
		model: LUNA,
		questions: [{ type: "score", instructions: "?", levels: levels(1) }],
	},
	{ ...good, model: LUNA, safety_identifier: "x".repeat(129) },
	{
		...good,
		model: "nemotron-3.5-decision-8b",
		input: [{ role: "user", content: [image(PNG)] }],
	},
	{
		...good,
		model: "gemini-decision-2",
		questions: [{ type: "score", instructions: "?", levels: levels(256) }],
	},
	{
		...good,
		model: "gemini-decision-2",
		questions: Array.from({ length: 1001 }, () => good.questions[0]),
	},
	{ ...good, model: "jev-latest", input: "x".repeat(32001) },
	{ ...good, model: "jev-latest", input: "é".repeat(4001) },
	...[
		["gemini-decision-2", 17],
		["jev-latest", 17],
		["clef-2", 17],
		["guardian-1-decider", 9],
	].map(([model, length]) =>
		withParts(
			model,
			...Array.from({ length }, () => image("https://example.com/a.png")),
		),
	),
	...large(() => [
		withParts("gemini-decision-2", {
			type: "input_file",
			file_data: "data:video/mp4;base64,<<A*66666672>>",
		}),
		withParts(
			"gemini-decision-2",
			image("data:image/png;base64,<<A*22369624>>"),
			image(PNG),
		),
		withParts(
			"gemini-decision-2",
			{ type: "input_file", file_data: "data:audio/wav;base64,<<A*66666600>>" },
			image("data:image/png;base64,<<A*400>>"),
		),
		withParts("jev-latest", image("data:image/png;base64,<<A*22369700>>")),
		withParts(
			"jev-latest",
			image("data:image/png;base64,<<A*22369000>>"),
			image("data:image/jpeg;base64,<<A*9200000>>"),
		),
		withParts(
			"jev-latest",
			image("data:image/png;base64,<<A*22369000>>"),
			image("data:image/jpeg;base64,<<A*9000000>>"),
			image(PNG),
		),
		withParts("clef-2", image("data:image/png;base64,<<A*5600000>>")),
		withParts(
			"clef-2",
			...Array.from({ length: 5 }, () =>
				image("data:image/png;base64,<<A*5592000>>"),
			),
		),
		withParts(
			"guardian-1-decider",
			image("data:image/png;base64,<<A*22369700>>"),
		),
	]),
]) {
	await ask(body);
}

// /v1/systemone ----------------------------------------------------------------------------------

const inline = (url = pick([PNG, PNG, JPG])) =>
	random(3)
		? { type: "image_url", image_url: { url }, more: 1 }
		: { type: "image_url", image_url: url };
const structured = (depth = 0) =>
	pick([
		() => pick(TEXTS),
		() => pick(TEXTS),
		() => inline(),
		() => ({
			b: depth < 2 ? structured(depth + 1) : 5,
			10: inline(),
			2: pick(TEXTS),
			1: null,
		}),
		() => [depth < 2 ? structured(depth + 1) : true, inline(), 1.5],
	])();
const optional = (chance, make) => {
	const value = maybe(chance, make);
	return value === undefined ? {} : { criteria: value };
};
const keyedQuestion = () => {
	const type = pick(["noul", "choice", "score", "score", "box"]);
	return {
		type,
		instructions: structured(),
		...(type === "noul" &&
			optional(50, () => ({
				true: maybe(60, structured),
				false: maybe(60, structured),
			}))),
		...(type === "choice" && {
			criteria: { a: null, b: structured(), 3: pick(TEXTS) },
		}),
		...(type === "score" && { criteria: [structured(), structured()] }),
	};
};
const systemCases = [];
const askSystem = async (body, answer = [200, "{}"], discount = undefined) => {
	const found = await run(
		systemone,
		typeof body === "string" ? body : JSON.stringify(body),
		answer,
		discount,
	);
	systemCases.push(found);
};
for (let round = 0; round < 25 * SCALE; round++) {
	const body = {
		model: pick([
			"jev-1.14.0",
			"typesafe/jev-latest",
			"jev-1.13.0",
			"jev-preview",
		]),
		state: structured(),
		assets: maybe(25, () => ({
			pic: {
				type: maybe(50, () => "image"),
				format: pick(["png", "jpeg"]),
				data_base64: "iVBORw==",
			},
			4: { format: "jpg", data_base64: "/9j/" },
		})),
		questions: Object.fromEntries(
			many(3, () => [pick(["urgent", "7", "3", "b c", "q"]), keyedQuestion()]),
		),
		more: maybe(20, () => 1),
	};
	const probe = await run(systemone, JSON.stringify(body), [200, "{}"]);
	const sent = probe.asked?.[2].questions ?? {};
	const answers = Object.fromEntries(
		Object.entries(sent).map(([id, value]) => [
			id,
			maybe(92, () => ({
				...keyedAnswer(value),
				...(value.type === "score" && {
					legend:
						maybe(90, () =>
							Object.fromEntries(
								value.criteria.map((level, index) => [index, level]),
							),
						) ?? odd(),
				}),
			})) ?? odd(),
		]),
	);
	await askSystem(
		body,
		[
			200,
			JSON.stringify({
				model: "jev",
				...(random(12) ? { answers } : {}),
				usage:
					maybe(85, () => ({
						input_tokens: maybe(90, count),
						output_tokens: maybe(80, count),
					})) ?? odd(),
				9: 1,
			}),
		],
		maybe(20, () => "0.2"),
	);
}
const system = {
	model: "jev-1.14.0",
	state: "Hi",
	questions: { q: { type: "noul", instructions: "?" } },
};
const options = (length) =>
	Object.fromEntries(Array.from({ length }, (_, index) => [`o${index}`, null]));
const choice = (criteria) => ({
	...system,
	questions: { q: { type: "choice", instructions: "?", criteria } },
});
for (const body of [
	...[[], {}, null, 5],
	{ ...system, questions: {} },
	{ ...system, questions: { q: { type: "predicate" } } },
	{ ...system, state: 5 },
	{ ...system, model: "gpt-4o-mini" },
	{ ...system, model: LUNA },
	{ ...system, model: "clef-2" },
	{ ...system, model: `azure/${LUNA}` },
	choice(options(1)),
	choice(options(255)),
	choice(options(256)),
	choice({ type: "image_url", image_url: PNG }),
	{ ...system, assets: {} },
	{ ...system, assets: { a: { format: "gif", data_base64: "" } } },
	{ ...system, state: { type: "image_url", image_url: { url: "" } } },
	{ ...system, state: [{ type: "image_url" }] },
	{
		...system,
		state: [{ type: "image_url", image_url: "data:image/webp;base64,AA" }],
	},
	{
		...system,
		state: Array.from({ length: 17 }, () => ({
			type: "image_url",
			image_url: "https://example.com/a",
		})),
	},
	...large(() => [
		{
			...system,
			assets: { a: { format: "png", data_base64: "<<A*31457280>>" } },
			state: [inline(PNG)],
		},
	]),
	{
		...system,
		assets: { a: { format: "png", data_base64: "AAAA" } },
		state: "x".repeat(32001),
	},
	{ ...system, state: "x".repeat(32001) },
	{ ...system, questions: { q: { type: "box", instructions: "?" } } },
	{
		...system,
		model: "jev-1.13.0",
		state: [inline(PNG)],
		questions: { q: { type: "box", instructions: "?" } },
	},
	JSON.stringify({ ...system, state: { a: 1 } }).replace(
		'"a":1',
		'"__proto__":{"x":"y"},"constructor":2',
	),
	JSON.stringify(system).replace('"q":', '"__proto__":'),
]) {
	await askSystem(body, [
		200,
		'{"answers":{"q":{"type":"noul","noul":1}},"usage":{"input_tokens":12}}',
	]);
}
for (const answer of [
	[200, ""],
	[200, "[1]"],
	[200, "text"],
	[400, '{"error":"No"}'],
	[400, "No"],
	[500, ""],
]) {
	await askSystem(system, answer);
}

const folded = (list) =>
	list
		.map((one) =>
			JSON.stringify(one).replaceAll(
				/([A-Za-zé])\1{99,}/g,
				(run) => `<<${run[0]}*${run.length}>>`,
			),
		)
		.join(",\n");
writeFileSync(
	`${process.env.TESTDATA}/decisions-cases.json`,
	`{"decisions":[\n${folded(cases)}\n],"systemone":[\n${folded(systemCases)}\n]}\n`,
);
const good200 = (list) => list.filter(({ answer }) => answer[0] === 200).length;
process.stdout.write(
	`${cases.length} decisions, ${good200(cases)} good; ${systemCases.length} of System One, ${good200(systemCases)} good\n`,
);
process.exit(0);
