// Writes the schemas of /v1/responses and /v1/conversations for gateway.zod, then records what zod makes of many bodies.
import { writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";

const { WT, TESTDATA } = process.env;
const {
	compactRequestSchema,
	conversationCreateSchema,
	conversationItemsCreateSchema,
	conversationUpdateSchema,
	formatValidationError,
	responsesRequestSchema,
} = await import(`${WT}/apps/gateway/dist/responses/schemas.js`);

const SCHEMAS = {
	RESPONSE: responsesRequestSchema,
	COMPACT: compactRequestSchema,
	CONVERSATION: conversationCreateSchema,
	CONVERSATION_UPDATE: conversationUpdateSchema,
	CONVERSATION_ITEMS: conversationItemsCreateSchema,
};
const plain = (source) => source.replace(/[\s()]/g, "");
const nullGoes = /^(\w+)=>\1===null\?undefined:\1$/;
writeFileSync(
	new URL("../../src/respond_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.respond_rules",
		by: "golden/respond/schema.mjs",
		schemas: SCHEMAS,
		functions: {
			"null goes": (source) =>
				nullGoes.test(plain(source)) ||
				/^(\w+)=>\1\?\?undefined$/.test(plain(source)),
			"or list": (source) => plain(source).endsWith("??[]"),
			"or object": (source) => plain(source).endsWith("??{}"),
			"only id": (source) => source.includes("{ id: typeof val"),
			"only text": (source) => source.includes('typeof value === "string"'),
			"message type": (source) => source.includes('type: "message"'),
			"has model": (source) =>
				plain(source) === "req=>req.model!==undefined||req.prompt!==undefined",
			"has input": (source) => source.includes("parsePromptModelReference"),
			"few keys": (source) => source.includes("Object.keys(metadata).length"),
		},
	}),
);

let state = 5;
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];
const WRONG = [
	null,
	5,
	"text",
	true,
	[],
	{},
	[null],
	{ type: 5 },
	{ type: "message" },
	-1.5,
	"",
	["a", 5],
];
const spice = (value, chance = 12) =>
	random(chance) === 0 ? pick(WRONG) : value;
const some = (fields, keep = 2) =>
	Object.fromEntries(
		Object.entries(fields)
			.filter(() => random(keep) > 0)
			.map(([key, value]) => [key, spice(value, 25)]),
	);
const mark = () =>
	pick([undefined, undefined, { mode: "explicit" }, {}, { mode: "x" }]);
const part = () =>
	spice(
		pick([
			{ type: "input_text", text: "hi", prompt_cache_breakpoint: mark(), x: 1 },
			{
				type: "input_image",
				image_url: "https://a/b.png",
				detail: pick(["low", "original", "most", undefined]),
			},
			{ type: "input_image", image_url: { url: "x" } },
			{ type: "input_file", file_data: "data:", detail: pick(["auto", "low"]) },
			{ type: "refusal", refusal: "no" },
			{
				type: "output_text",
				text: "out",
				annotations: [],
				extra_content: pick([
					undefined,
					{ google: { thought_signature: "s", y: 1 } },
					{ google: 1 },
					{},
				]),
			},
			{ type: "text", text: pick(["t", 5]) },
			{ type: "image_url", image_url: { url: "u", detail: "high" } },
			{ type: "image_url", image_url: "u" },
			{ type: "audio", data: "x" },
			{},
		]),
		20,
	);
const list = (make, most) => Array.from({ length: random(most + 1) }, make);
const id = () => pick([undefined, null, "it_1", 5]);
const status = () =>
	pick([undefined, null, "completed", "in_progress", "incomplete", "done"]);
const tree = (depth = 0) =>
	spice(
		pick([
			{
				type: "namespace",
				name: "n",
				description: pick([undefined, null, "d"]),
				tools: depth > 2 ? [] : list(() => tree(depth + 1), 2),
			},
			{
				type: "function",
				name: "f",
				parameters: pick([null, undefined, { 2: 1, 1: [2] }, "x"]),
				strict: pick([null, true, "yes"]),
			},
			{ type: "custom", name: pick(["c", null]) },
			{ type: "other", name: "o" },
		]),
		20,
	);
const item = () =>
	spice(
		pick([
			() => ({ role: "user", content: "hello" }),
			() => ({
				type: "message",
				id: "msg_1",
				role: pick(["user", "assistant", "system", "developer", "tool"]),
				content: pick([null, undefined, "x", 5, list(part, 3)]),
				phase: pick([undefined, "commentary", "final_answer", "x"]),
				reasoning_details: pick([
					undefined,
					undefined,
					[{ text: "t", more: 1 }],
					[{ text: 5 }],
				]),
				tool_calls: pick([
					undefined,
					undefined,
					[
						{
							id: "c",
							type: "function",
							function: { name: "f", arguments: "{}" },
						},
					],
					[{ id: "c", type: "custom" }],
				]),
			}),
			() => ({ type: undefined, role: "user", content: list(part, 4) }),
			() => ({
				type: "function_call",
				id: id(),
				call_id: "call_1",
				name: "f",
				namespace: id(),
				arguments: pick(["{}", {}]),
				status: status(),
			}),
			() => ({
				type: "function_call_output",
				id: id(),
				call_id: pick(["call_1", undefined]),
				output: pick(["done", list(part, 2), { a: 1 }, null]),
				status: status(),
			}),
			() => ({
				type: "custom_tool_call",
				id: id(),
				call_id: "c",
				name: "f",
				input: pick(["raw", 1]),
				status: status(),
			}),
			() => ({
				type: "custom_tool_call_output",
				call_id: "c",
				output: pick(["done", list(part, 2)]),
			}),
			() => ({
				type: "reasoning",
				id: id(),
				summary: pick([null, [], [{ type: "summary_text", text: "s" }], ["x"]]),
				content: pick([null, undefined, [{ b: 1, a: 2 }], 5]),
				encrypted_content: id(),
				status: status(),
			}),
			() => ({
				type: "image_generation_call",
				id: id(),
				result: pick([null, "aGk=", 5]),
				status: status(),
				size: "x",
				2: 1,
			}),
			() => ({
				type: "additional_tools",
				id: id(),
				role: pick([undefined, null, "developer", "x"]),
				tools: list(() => tree(), 3),
			}),
			() => ({ type: "item_reference", id: pick(["fc_1", undefined, null]) }),
			() => ({ type: "local_shell_call", action: { a: [1] }, id: null }),
			() => ({ type: "web_search_call", status: 5 }),
			() => ({ type: "nothing_known" }),
			() => ({ type: null, role: "user" }),
		])(),
		25,
	);
const tool = () =>
	spice(
		pick([
			{
				type: "function",
				name: "f",
				description: pick([undefined, "d", null]),
				parameters: { type: "object" },
				strict: pick([true, null]),
			},
			{ type: "function", function: { name: "nested" } },
			{
				type: "web_search",
				user_location: pick([undefined, { city: "B", x: 1 }, { city: 5 }]),
				search_context_size: pick(["low", "huge", undefined]),
				filters: pick([undefined, { allowed_domains: ["a"] }]),
				max_uses: 3,
			},
			{ type: "image_generation", size: pick(["1024x1024", "9x9"]) },
			{ type: "computer_use", b: 1, a: 2 },
		]),
		15,
	);
const conversation = () =>
	pick(["conv_1", "", { id: "conv_2", x: 1 }, { id: "" }, null, {}, 5]);
const fields = () =>
	some(
		{
			instructions: "be brief",
			previous_response_id: "resp_1",
			stream: pick([true, false, "yes"]),
			prompt_cache_key: pick([null, "k"]),
			prompt_cache_retention: pick([null, "24h", "in_memory", "1h"]),
			prompt_cache_options: pick([
				null,
				{},
				{ mode: "explicit", ttl: "30m" },
				{ ttl: 1 },
			]),
			routing: pick(["auto", "price", "fast"]),
			service_tier: pick([null, "flex", "scale"]),
			temperature: pick([null, 0.5, 2, "1"]),
			max_output_tokens: pick([null, 100, -5, 1.5]),
			tools: list(tool, 3),
			tool_choice: pick([
				"auto",
				"none",
				"required",
				"any",
				{ type: "function", name: "f" },
				{ type: "function", function: { name: "f" } },
				{ type: "web_search" },
				{ type: "web_search_preview", x: 1 },
				{ type: "function" },
				null,
			]),
			parallel_tool_calls: pick([null, true, 1]),
			reasoning: pick([
				null,
				{},
				{ effort: "high", summary: "auto", context: "all_turns", mode: "pro" },
				{ effort: "huge", summary: "x" },
			]),
			text: pick([{}, { format: { type: "text" }, verbosity: "low" }, "x"]),
			store: pick([true, false, null]),
			background: pick([null, true, false]),
			include: pick([null, ["reasoning.encrypted_content"], [5]]),
			metadata: pick([{}, { a: "b", 1: "c" }, { a: 5, b: null }, null]),
			safety_identifier: pick([null, "x", "y".repeat(129), "ü".repeat(128)]),
			user: pick([null, "u", 5, {}]),
			top_p: pick([null, 1]),
			truncation: pick(["auto", "disabled", null]),
			conversation: conversation(),
			prompt: pick([
				null,
				{ id: "p" },
				{ id: "p", version: pick([1, "2", "02", 0, 1.5, "x"]), label: null },
				{ id: "", variables: { a: 1, b: "x", c: true } },
				{ id: "p", variables: { a: null, b: {} } },
				{},
			]),
			unknown_key: 1,
		},
		4,
	);
// Items that pass, of which chance makes too few.
const fine = () => {
	for (;;) {
		const made = item();
		if (
			conversationItemsCreateSchema.safeParse(
				JSON.parse(JSON.stringify({ items: [made] })),
			).success
		) {
			return made;
		}
	}
};
const input = () =>
	pick(["hello", "", list(item, 5), list(fine, 6), list(fine, 3), null, 5]);
const model = () =>
	pick([
		"gpt",
		"gpt",
		"@prompt/x",
		"@prompt/x@2",
		"@prompt/@a",
		"",
		5,
		null,
		undefined,
	]);

const cases = [];
const keep = (name, body) => {
	const text = JSON.stringify(body);
	const result = SCHEMAS[name].safeParse(JSON.parse(text));
	cases.push({
		schema: name,
		body: text,
		...(result.success
			? { data: JSON.stringify(result.data) }
			: {
					message: formatValidationError(result.error),
				}),
	});
};
const good = (name, make, wanted) => {
	// Half of the cases are to be right, so what is wrong is taken out.
	const right = cases.length;
	for (let tries = 0; tries < 20_000; tries++) {
		const body = JSON.parse(JSON.stringify(make()));
		for (let round = 0; round < 12; round++) {
			const result = SCHEMAS[name].safeParse(body);
			if (result.success) {
				keep(name, body);
				if (cases.length - right === wanted) {
					return;
				}
				break;
			}
			for (const line of formatValidationError(result.error).split(", ")) {
				const [key, at] = line.split(":")[0].split(".");
				if (Array.isArray(body[key]) && /^\d+$/.test(at)) {
					body[key][Number(at)] = undefined;
				} else {
					delete body[key];
				}
			}
			for (const [key, value] of Object.entries(body)) {
				if (Array.isArray(value)) {
					body[key] = value.filter((entry) => entry !== undefined);
				}
			}
			body.model ??= "@prompt/x";
		}
	}
	throw new Error(`too few good bodies for ${name}`);
};
for (const value of [null, 5, "x", [], {}, true]) {
	for (const name of Object.keys(SCHEMAS)) {
		keep(name, value);
	}
}
const request = () => ({ model: model(), input: input(), ...fields() });
for (let n = 0; n < 100; n++) {
	keep("RESPONSE", request());
}
good("RESPONSE", request, 160);
keep("RESPONSE", {
	model: "m",
	input: Array.from({ length: 9 }, () => ({ type: "x" })),
});
keep("RESPONSE", {
	model: "m",
	input: [
		{
			role: "user",
			content: [{ type: "input_text" }, { type: "input_image", detail: "x" }],
		},
	],
});
const compact = () => ({
	model: model(),
	input: input(),
	...some({
		previous_response_id: pick([null, "resp_1"]),
		instructions: pick([null, "i"]),
		prompt_cache_key: pick([null, "k", "k".repeat(65), "😀".repeat(33)]),
		safety_identifier: pick([null, "s", "s".repeat(129)]),
	}),
});
for (let n = 0; n < 30; n++) {
	keep("COMPACT", compact());
}
good("COMPACT", compact, 20);
const metadata = () =>
	pick([
		null,
		undefined,
		{},
		{ b: "1", a: "2", 7: "x" },
		{ ["k".repeat(65)]: "v" },
		{ k: "v".repeat(513) },
		{ k: 5 },
		Object.fromEntries(Array.from({ length: 17 }, (_, n) => [`k${n}`, "v"])),
		[],
		"x",
	]);
const items = () => pick([null, undefined, list(item, 3), list(item, 2), "x"]);
for (let n = 0; n < 40; n++) {
	keep("CONVERSATION", { items: items(), metadata: metadata() });
	keep("CONVERSATION_ITEMS", { items: items() });
}
for (let n = 0; n < 20; n++) {
	keep("CONVERSATION_UPDATE", { metadata: metadata() });
}
good("CONVERSATION", () => ({ items: items(), metadata: metadata() }), 20);
good("CONVERSATION_ITEMS", () => ({ items: items(), x: 1 }), 20);
const many = Array.from({ length: 21 }, () => ({ role: "user", content: "x" }));
keep("CONVERSATION", { items: many });
keep("CONVERSATION_ITEMS", { items: many });

writeFileSync(
	`${TESTDATA}/respond-schemas.json`,
	`${JSON.stringify({ cases }).replaceAll('},{"schema"', '},\n{"schema"')}\n`,
);
console.log(cases.length, cases.filter((entry) => entry.data).length);
process.exit(0);
