// Writes the schemas of /v1/files and /v1/batches for gateway.zod, then records what the compiled TypeScript makes of many
// forms, queries, bodies, limits and result rows.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

import { exportSchemas } from "../zod/export.mjs";

process.env.NODE_ENV = "production";
process.env.LOG_LEVEL = "fatal";
// Only what is sealed for the test below depends on it.
process.env.GATEWAY_API_KEY_HASH_SECRET = "golden";

const root = process.env.WT
	? pathToFileURL(`${process.env.WT}/`)
	: new URL("../../../../", import.meta.url);
const SHOWN = [
	...["uploadFile", "listFiles", "createBatch", "listBatches"],
	...["clampLimit", "validateMetadata"],
];
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		return url.endsWith("/apps/gateway/dist/batches/batches.js")
			? {
					...loaded,
					source: `${String(loaded.source)}\nexport { ${SHOWN.join(", ")} };\n`,
				}
			: loaded;
	},
});
const load = async (path) => await import(new URL(path, root).href);
const kept = await load("apps/gateway/dist/batches/batches.js");
const { buildBatchOutputLine } = await load("packages/shared/dist/batch.js");
const { decryptProviderKey, encryptProviderKey } = await load(
	"packages/shared/dist/provider-key-crypto.js",
);

const body = (route, type) => route.request.body.content[type].schema;
const SCHEMAS = {
	UPLOAD: body(kept.uploadFile, "multipart/form-data"),
	FILES: kept.listFiles.request.query,
	CREATE: body(kept.createBatch, "application/json"),
	BATCHES: kept.listBatches.request.query,
};
writeFileSync(
	new URL("../../src/batch_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.batch_rules",
		by: "golden/batches/generate.mjs",
		schemas: SCHEMAS,
	}),
);

let state = 7;
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];

/** What a call returns, or what it says when it throws. */
function outcome(run) {
	try {
		return { value: run() ?? null };
	} catch (error) {
		return { status: error.status ?? 500, message: error.message };
	}
}

const judged = (name, input) => {
	const read = SCHEMAS[name].safeParse(input);
	return [
		name,
		input,
		read.success ? { data: read.data } : { refused: JSON.stringify(read) },
	];
};

// Queries and bodies ----------------------------------------------------------------------------

const WRONG = [null, 5, "text", "", true, [], ["a", "b"], {}, { a: 1 }];
const ENDPOINTS = [
	"/v1/chat/completions",
	"/v1/responses",
	"/v1/embeddings",
	"/v1/images/generations",
];
const METADATA = [
	null,
	{},
	{ a: "b" },
	{ 2: "b", 1: "a", z: "\ud83d", "": "" },
	{ a: 1, b: null, c: ["x"] },
	JSON.parse('{"__proto__":"a","constructor":"b"}'),
];
const readings = WRONG.map((value) => judged("CREATE", value));
for (let index = 0; index < 400; index++) {
	const value = {
		input_file_id: "file-1",
		endpoint: pick(ENDPOINTS),
		completion_window: "24h",
		metadata: pick(METADATA),
		more: 1,
	};
	for (const key of Object.keys(value)) {
		const dice = random(10);
		if (dice === 0) {
			delete value[key];
		} else if (dice === 1) {
			value[key] = pick(WRONG);
		}
	}
	readings.push(judged("CREATE", value));
}
const QUERY = [undefined, "batch", "batch_output", "batch_error", "", "x"];
for (const purpose of [...QUERY, ["batch", "batch"]]) {
	for (const limit of [undefined, "5", ["1", "2"]]) {
		for (const after of [undefined, "file-1", ["a", "b"]]) {
			const query = JSON.parse(JSON.stringify({ purpose, limit, after }));
			readings.push(judged("FILES", query), judged("BATCHES", query));
		}
	}
}
for (const purpose of [undefined, "batch", "", ["batch", "batch"]]) {
	readings.push(judged("UPLOAD", JSON.parse(JSON.stringify({ purpose }))));
}

// Limits, metadata, output lines ----------------------------------------------------------------

const limits = [
	undefined,
	...["", " ", "0", "1", "-1", "1.5", "1.0", "20", "100", "101", "1000"],
	...["1001", "1e2", "1e3", "0x10", "0b11", " 7 ", "\u00a07", "7a", "NaN"],
	...["Infinity", "+5", "00005", "5.", ".5e1", "1_0", "9007199254740993"],
].flatMap((raw) =>
	[
		[100, 1000],
		[20, 100],
	].map(([usual, most]) => [
		raw ?? null,
		usual,
		most,
		outcome(() => kept.clampLimit(raw, usual, most)),
	]),
);

const many = (count) =>
	Object.fromEntries(Array.from({ length: count }, (_, i) => [`key${i}`, "v"]));
const metadata = [
	null,
	{},
	many(16),
	many(17),
	{ ["k".repeat(64)]: "v" },
	{ ["k".repeat(65)]: "v" },
	{ ["\u{1f6f9}".repeat(32)]: "v" },
	{ ["\u{1f6f9}".repeat(33)]: "v" },
	{ a: "v".repeat(512) },
	{ a: "v".repeat(513) },
	{ a: "\u{1f6f9}".repeat(256) },
	{ a: `${"\u{1f6f9}".repeat(256)}x` },
	{ "a\u0000": "v" },
	{ a: "v\u0000" },
	{ 2: "b", 1: "a" },
	{ a: "\ud83d" },
].map((value) => [
	JSON.stringify(value),
	outcome(() => kept.validateMetadata(value)).message ?? null,
]);

const TEXTS = [
	"batch_req_1",
	'quote " backslash \\ slash /',
	"tab\tline\nreturn\r\u0001\u007f",
	"\u2028 \u{1f6f9} \ue000 \uf8ff \ufffd",
	"",
];
const ERRORS = [
	null,
	{ code: "server_error", message: 'It "failed"\n' },
	{ code: "batch_cancelled", message: "\u{1f6f9}" },
];
const lines = [];
for (const text of TEXTS) {
	for (const error of ERRORS) {
		for (const responseStatus of [null, 200, 500]) {
			for (const responseBody of [
				null,
				'{"a":[1, 2.50],"b":"\\ud83d"}',
				'"x"',
			]) {
				const row = {
					id: pick(TEXTS),
					customId: text,
					responseStatus,
					responseBody,
					requestId: pick([null, ...TEXTS]),
					error,
				};
				lines.push([row, buildBatchOutputLine(row)]);
			}
		}
	}
}

// A sealed token: the test seals the same with the same nonce.
const sealed = encryptProviderKey("llmgtwy_token", "batch:batch_1", "org-1");
if (decryptProviderKey(sealed, "batch:batch_1", "org-1") !== "llmgtwy_token") {
	throw new Error("the seal does not open");
}

writeFileSync(
	`${process.env.TESTDATA}/batches.json`,
	`${JSON.stringify({ readings, limits, metadata, lines, sealed })}\n`,
);
process.exit(0);
