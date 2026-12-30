// Records what the small pure modules of /v1/responses do: the tool registry, usage, item lists, stored input.
// Every value travels as the JSON text TypeScript would write.
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const from = (name) => import(`${WT}/apps/gateway/dist/responses/${name}.js`);
const { extractAdditionalTools, toResponsesToolCallItem } = await from(
	"tools/tool-registry",
);
const { toResponsesInputTokensDetails } = await from(
	"tools/input-tokens-details",
);
const { usageFromLogRow, storedResponseUsage, ZERO_BILLED_USAGE } =
	await from("tools/billed-usage");
const { toListItem, pageItems } = await from("item-list");
const { storedInput } = await from("tools/stored-input");

const json = (value) => JSON.stringify(value) ?? null;
let state = 7;
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];

// --- tools ---
const NAMES = ["a", "b", "a__b", "functions", "ü", "shell", "", "x__y"];
function node(depth) {
	const kind = pick(
		depth > 2
			? ["function", "custom"]
			: ["namespace", "function", "custom", "namespace"],
	);
	const name = pick(NAMES);
	const description = pick([undefined, "", "about it"]);
	if (kind === "namespace") {
		return {
			type: kind,
			name,
			description,
			tools: Array.from({ length: random(4) }, () => node(depth + 1)),
		};
	}
	return kind === "custom"
		? { type: kind, name, description }
		: {
				type: kind,
				name,
				description,
				parameters: pick([undefined, {}, { type: "object", 2: 1, 1: 2 }]),
				strict: pick([undefined, true, false]),
			};
}
const ARGUMENTS = [
	'{"input":"ls -la"}',
	'{"input":"\\ud83d half"}',
	'{"input":5}',
	'["input"]',
	"ls -la",
	"",
	'{"input":"cut',
	'\ufeff{"input":"x"}',
	' {"a":1,"input":"twice","input":"last"} ',
	"null",
];
const lifted = [];
for (let i = 0; i < 60; i++) {
	const items = [
		{ type: "message", role: "user", content: "hi" },
		...Array.from({ length: 1 + random(3) }, () => ({
			type: "additional_tools",
			tools: Array.from({ length: random(5) }, () => node(0)),
		})),
		{ type: "additional_tools", tools: pick([null, "x", []]) },
	];
	const input = json(items);
	const found = extractAdditionalTools(JSON.parse(input));
	const names = [...found.tools.map((tool) => tool.name), "a", "a__b", "none"];
	lifted.push({
		input,

		tools: json(found.tools),
		calls: [...new Set(names)].slice(0, 8).map((name) => {
			const call = {
				id: "fc_1",
				callId: "call_1",
				extraContent: pick([undefined, { google: { thought_signature: "s" } }]),
				name,
				arguments: pick(ARGUMENTS),
				status: pick(["completed", "completed", "in_progress"]),
			};
			return {
				call: json(call),
				item: json(toResponsesToolCallItem(found.registry, call)),
			};
		}),
	});
}

// --- usage ---
const COUNTS = [
	undefined,
	null,
	0,
	1,
	12.5,
	-3,
	"7",
	"0.000125",
	"",
	"x",
	1e21,
];
const details = () => ({
	cached_tokens: pick(COUNTS),
	cache_write_tokens: pick(COUNTS),
	cache_creation_tokens: pick(COUNTS),
	cache_creation: pick([
		undefined,
		null,
		5,
		[],
		{},
		{
			ephemeral_5m_input_tokens: pick(COUNTS),
			ephemeral_1h_input_tokens: pick(COUNTS),
		},
	]),
	audio_tokens: pick(COUNTS),
});
const usage = [null, [], 5, "x", ...Array.from({ length: 60 }, details)].map(
	(value) => ({
		input: json(value),
		output: json(toResponsesInputTokensDetails(JSON.parse(json(value)))),
	}),
);
const COLUMNS =
	"promptTokens completionTokens totalTokens reasoningTokens cachedTokens cacheWriteTokens cacheWrite5mTokens cacheWrite1hTokens audioInputTokens cost inputCost outputCost cachedInputCost cacheWriteInputCost requestCost webSearchCost contentFilterCost imageInputCost imageOutputCost audioInputCost dataStorageCost".split(
		" ",
	);
const rows = Array.from({ length: 60 }, () => {
	const row = Object.fromEntries(COLUMNS.map((name) => [name, pick(COUNTS)]));
	row.cached = pick([undefined, null, false, true]);
	const input = json(row);
	return { input, output: json(usageFromLogRow(JSON.parse(input))) };
});
const stored = [
	undefined,
	{},
	...Array.from({ length: 35 }, () => ({
		input_tokens: pick(COUNTS),
		output_tokens: pick(COUNTS),
		total_tokens: pick(COUNTS),
		input_tokens_details: pick([undefined, null, details()]),
		output_tokens_details: pick([undefined, null, { reasoning_tokens: 4 }, {}]),
		cost: pick(COUNTS),
		cost_details: pick([undefined, null, { total_cost: 1 }]),
	})),
].flatMap((value) =>
	[true, false].map((finished) => ({
		input: json(value),
		finished,
		output: json(
			storedResponseUsage(
				value === undefined ? undefined : JSON.parse(json(value)),
				finished,
			),
		),
	})),
);

// --- items ---
const PICTURE = { type: "input_image", image_url: "u" };
const ITEMS = [
	{ role: "user", content: "hi" },
	{ type: "message", role: "assistant", content: "yes", id: "msg_1" },
	{ type: null, role: "user", content: "hi" },
	{ id: 5, role: "system", content: [PICTURE, { type: "input_text" }] },
	{ type: "message", content: null, status: null },
	{ type: "message", role: "user", content: "", status: "incomplete" },
	{ type: "reasoning", encrypted_content: "e", id: "rs_1", summary: [] },
	{ type: "function_call_output", output: [PICTURE, "x", null] },
	{ type: "function_call_output", output: "text", content: { type: "x" } },
	{
		type: "image_generation_call",
		id: "ig",
		result: "AAAA",
		content: [PICTURE],
	},
	{ type: "image_generation_call", output: [PICTURE] },
	{ content: "no role" },
	{
		type: "additional_tools",
		id: "at_1",
		role: "developer",
		tools: [{ type: "custom", name: "sh" }],
		content: "kept",
	},
	{},
	"text",
	null,
];
const entries = ITEMS.flatMap((item) =>
	[true, false].map((encrypted) => ({
		item: json(item),
		encrypted,
		entry: json(toListItem(item, "id_1", encrypted)),
	})),
);
const inputs = [undefined, "max_output_tokens", "content_filter"].map(
	(reason) => ({
		reason: reason ?? "",
		items: json(ITEMS),
		stored: json(storedInput(ITEMS, reason)),
	}),
);
const pages = [];
for (const count of [0, 1, 21, 104]) {
	const items = Array.from({ length: count }, (_, at) => ({ id: `i${at}` }));
	for (const limit of [
		undefined,
		"1",
		"20",
		"100",
		"101",
		"0",
		"-1",
		"",
		" 5 ",
		"0x10",
		"1e1",
		"1.0",
		"1.5",
		"x",
		"Infinity",
	]) {
		for (const order of [undefined, "asc", "desc", "up", ""]) {
			for (const after of [undefined, "i0", "i20", "none", ""]) {
				if (random(count > 1 ? 12 : 3) > 0) {
					continue;
				}
				const query = { limit, order, after };
				const page = pageItems(
					{ req: { query: (name) => query[name] } },
					items,
					(id) => `No item '${id}' in this conversation`,
				);
				pages.push({ count, limit, order, after, page: json(page) });
			}
		}
	}
}

// --- text into bytes and numbers ---
const bytes = [
	"QUJD=REVG",
	"QQ==REVG",
	"QU JD",
	"QU*JD",
	"Q",
	"QUJDR",
	"QUJDRE",
	"=QUJD",
	"QUJD\n",
	"QU-_",
	"é QUJD",
	"QUJDREV",
	"",
	"/+A=",
].map((text) => [text, Buffer.from(text, "base64").toString("hex")]);
const numbers = [
	"",
	" ",
	"1",
	"+1",
	"-1",
	"--1",
	".5",
	"5.",
	".",
	"+.5e1",
	"1e3",
	"1e",
	"1e+",
	"1E-3",
	"1e400",
	"0x1f",
	"0X1F",
	"0x",
	"-0x1",
	"0b101",
	"0b2",
	"0o17",
	"00012",
	"Infinity",
	"-Infinity",
	"+Infinity",
	"infinity",
	"NaN",
	"nan",
	"inf",
	"1_000",
	"1,5",
	"\u00a07\ufeff",
	"0.1",
	"123456789012345678901234567890",
].map((text) => [text, String(Number(text))]);

writeFileSync(
	`${TESTDATA}/respond-parts.json`,
	`${JSON.stringify({ lifted, usage, rows, zero: json(ZERO_BILLED_USAGE), stored, entries, inputs, pages, bytes, numbers })}\n`,
);
console.log("respond parts:", {
	lifted: lifted.length,
	usage: usage.length,
	rows: rows.length,
	stored: stored.length,
	pages: pages.length,
});
process.exit(0);
