// Writes src/request_schema.blood: the zod schema of `POST /v1/chat/completions` as data for
// gateway.validate. And refuse-validation.json: what zod says about thousands of broken bodies.
import { writeFileSync } from "node:fs";

const { WT, GOLDEN_OUT } = process.env;
const { chat } = await import(`${WT}/apps/gateway/dist/chat/chat.js`);
const { completionsRequestSchema } = await import(
	`${WT}/apps/gateway/dist/chat/schemas/completions.js`
);
const { summarizeZodIssues } = await import(
	`${WT}/apps/gateway/dist/lib/zod-issue-log.js`
);
const { getClientSafetyIdentifierParams } = await import(
	`${WT}/apps/gateway/dist/lib/safety-identifier.js`
);
const routeSchema = chat.openAPIRegistry.definitions.find(
	(definition) =>
		definition.type === "route" && definition.route.path === "/completions",
).route.request.body.content["application/json"].schema;

/** A check zod runs on a value of the right type. */
function check(definition) {
	switch (definition.check) {
		case "min_length":
			return { min: definition.minimum };
		case "max_length":
			return { max: definition.maximum };
		case "greater_than":
			return { above: definition.value, inclusive: definition.inclusive };
		case "less_than":
			return { below: definition.value, inclusive: definition.inclusive };
		case "number_format":
			return definition.format === "safeint" ? { int: true } : undefined;
		case "string_format": {
			const prefix = /^\^([a-z_]+)$/.exec(definition.pattern?.source ?? "");
			return prefix ? { prefix: prefix[1] } : undefined;
		}
		case "overwrite":
			return definition.tx(" a \ufeff") === "a" ? { trim: true } : undefined;
		default:
			return undefined;
	}
}

/** A refinement is code. `gateway.validate` has the same under these names. */
function refinementOf(schema) {
	const keys = Object.keys(schema._zod.def.shape ?? {});
	if (keys.includes("file_data")) {
		return "file";
	}
	if (keys.includes("frame_count")) {
		return "animation";
	}
	if (keys.join() === "input,output") {
		return "price";
	}
	throw new Error("a refinement that gateway.validate does not know");
}

function checksOf(schema) {
	const own = schema._zod.def.check ? [schema._zod.def] : [];
	const all = [
		...own,
		...(schema._zod.def.checks ?? []).map((item) => item._zod.def),
	].map((definition) => check(definition) ?? { custom: refinementOf(schema) });
	return all.length > 0 ? { checks: all } : {};
}

function rule(schema) {
	const definition = schema._zod.def;
	switch (definition.type) {
		case "string":
		case "number":
			return { is: definition.type, ...checksOf(schema) };
		case "boolean":
			return { is: "boolean" };
		case "any":
		case "unknown":
			return { is: "any" };
		case "literal":
			return { is: "one of", values: definition.values };
		case "enum":
			return { is: "one of", values: Object.values(definition.entries) };
		case "array":
			return {
				is: "array",
				item: rule(definition.element),
				...checksOf(schema),
			};
		case "record":
			return { is: "record", item: rule(definition.valueType) };
		case "union":
			return { is: "union", options: definition.options.map(rule) };
		case "object": {
			const strict = definition.catchall?._zod.def.type === "never";
			return {
				is: "object",
				...(strict ? { strict } : {}),
				fields: Object.fromEntries(
					Object.entries(definition.shape).map(([name, field]) => [
						name,
						rule(field),
					]),
				),
				...checksOf(schema),
			};
		}
		case "nullable":
			return { ...rule(definition.innerType), nullable: true };
		case "optional":
		case "default":
			return { ...rule(definition.innerType), optional: true };
		case "pipe":
			if (definition.out._zod.def.type === "transform") {
				return rule(definition.in);
			}
	}
	return { is: "foreign" };
}

const schema = JSON.stringify(rule(completionsRequestSchema));
if (schema.includes('"#')) {
	throw new Error("the schema cannot stand in a raw string");
}
writeFileSync(
	new URL("../../src/request_schema.blood", import.meta.url),
	`/// Written by golden/refuse/schema.mjs from the TypeScript gateway's zod schema. Do not edit.
namespace gateway.request_schema

pub const BODY: str = r#"${schema}"#
`,
);

// --- broken bodies ---
const user = { role: "user", content: "hi" };
const tool = (extra = {}) => ({
	type: "function",
	function: { name: "f", parameters: { type: "object" }, strict: true },
	...extra,
});
const RICH = [
	{ model: "m", messages: [user] },
	{
		model: "m",
		messages: [
			{ role: "system", content: [{ type: "text", text: "a" }], name: "n" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "c",
						type: "function",
						extra_content: { google: { thought_signature: "s" } },
						function: { name: "f", arguments: "{}" },
					},
				],
				refusal: null,
				reasoning: "r",
				reasoning_content: "r",
				reasoning_details: [{ type: "reasoning.text", text: "t", id: 1 }],
				phase: "commentary",
				content_before_tool_calls: true,
				message_items: [
					{ text: "x", phase: "final_answer", preceding_tool_calls: 1 },
				],
				anthropic_native_blocks: [{ type: "x", more: 1 }],
			},
			{
				role: "tool",
				tool_call_id: "c",
				content: "ok",
				tool_result_cache_control: { type: "ephemeral", ttl: "5m" },
			},
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "a",
						extra_content: { google: {} },
						cache_control: { type: "ephemeral", ttl: "1h" },
						prompt_cache_breakpoint: { mode: "explicit" },
					},
					{ type: "image_url", image_url: { url: "u", detail: "low" } },
					{ type: "input_audio", input_audio: { data: "d", format: "wav" } },
					{ type: "file", file: { file_id: "i" } },
				],
				loads_tools: ["f", "g"],
			},
		],
	},
	{
		model: "m",
		messages: [user],
		temperature: 1,
		max_tokens: 1.5,
		top_p: 1,
		frequency_penalty: 0,
		presence_penalty: null,
		stop: ["a", "b"],
		seed: 1,
		stream: true,
		n: 1,
		user: "u",
		safety_identifier: "s",
		parallel_tool_calls: true,
		reasoning_effort: "low",
		effort: "low",
		verbosity: "low",
		service_tier: "auto",
		routing: "price",
		free_models_only: false,
		no_reasoning: false,
		onboarding: false,
		web_search: false,
		stream_options: { include_usage: true },
	},
	{
		model: "m",
		messages: [user],
		stop: "x",
		response_format: {
			type: "json_schema",
			json_schema: { name: "n", schema: { type: "object" }, strict: true },
		},
		tools: [
			tool({
				allowed_callers: ["a"],
				eager_input_streaming: true,
				defer_loading: false,
				cache_control: { type: "ephemeral" },
			}),
			{
				type: "tool_search",
				tool_search_type: "tool_search_tool_x",
				name: "n",
			},
			{ type: "web_search", user_location: { city: "c" }, max_uses: 1 },
			{
				type: "web_fetch",
				web_fetch_type: "web_fetch_1",
				max_uses: 1,
				citations: { enabled: true },
			},
		],
		tool_choice: { type: "function", function: { name: "f" } },
		reasoning: { effort: "low", max_tokens: 5, context: "auto", mode: "pro" },
		prompt_cache_key: "k",
		prompt_cache_retention: "24h",
		prompt_cache_options: { mode: "implicit", ttl: "30m" },
	},
	{
		model: "m",
		messages: [user],
		response_format: { type: "json_object" },
		tool_choice: "auto",
		anthropic_safeguards: { safeguards: [{ type: "t" }], betas: ["b"] },
		max_price: { input: 1, output: 2 },
		preferred_max_latency: 1,
		preferred_min_throughput: 1,
		sensitive_word_check: { status: "ENABLE" },
		image_config: { aspect_ratio: "1:1", frame_count: 2, svg: { model: "x" } },
		web_search_options: {
			search_context_size: "low",
			user_location: { type: "approximate", approximate: { city: "c" } },
		},
		plugins: [{ id: "response-healing" }],
	},
];
const MARK = "\u0001raw:";
const VALUES = [
	null,
	true,
	0,
	-1,
	1.5,
	99999,
	9007199254740993,
	"",
	"x",
	"😀".repeat(70),
	[],
	[1],
	["a", "b", "c", "d", "e"],
	{},
	{ type: "x" },
	{ length: 9 },
	`${MARK}1e999`,
	`${MARK}-1e999`,
];

const text = (value) =>
	JSON.stringify(value).replace(/"\\u0001raw:([^"]+)"/g, "$1");

function* paths(value, at = []) {
	yield at;
	if (value && typeof value === "object") {
		for (const key of Object.keys(value)) {
			yield* paths(value[key], [...at, key]);
		}
	}
}
function changed(body, at, change) {
	const copy = structuredClone(body);
	if (at.length === 0) {
		return change({ root: copy }, "root").root;
	}
	const parent = at.slice(0, -1).reduce((node, key) => node[key], copy);
	change(parent, at.at(-1));
	return copy;
}
const bodies = new Set();
for (const body of RICH) {
	bodies.add(text(body));
	for (const at of paths(body)) {
		for (const value of VALUES) {
			bodies.add(
				text(
					changed(body, at, (parent, key) => {
						parent[key] = value;
						return parent;
					}),
				),
			);
		}
		if (at.length > 0) {
			bodies.add(
				text(
					changed(body, at, (parent, key) => {
						if (Array.isArray(parent)) {
							parent.splice(Number(key), 1);
						} else {
							delete parent[key];
						}
						return parent;
					}),
				),
			);
		}
	}
	for (const at of paths(body)) {
		const node = at.reduce((found, key) => found[key], body);
		if (node && typeof node === "object" && !Array.isArray(node)) {
			bodies.add(
				text(
					changed(body, at, (parent, key) => {
						parent[key].unknown_key = 1;
						return parent;
					}),
				),
			);
		}
	}
}
// Two mistakes at once, and what only the root schema looks at.
for (const extra of [
	{ temperature: "1", model: 1 },
	{ messages: 5, model: undefined },
	{ messages: undefined, seed: 1.5 },
	{ messages: undefined, stop: ["a", "b", "c", "d", "e"] },
	{ model: undefined, messages: undefined },
	{ model: "@prompt/x", messages: undefined },
	{ models: ["a", "b"] },
	{ models: 5 },
	{ prompt: { id: "x" }, model: undefined, messages: undefined },
	{ user: "a".repeat(200), safety_identifier: "", temperature: "1" },
	{ user: 5, safety_identifier: "b".repeat(129), temperature: "1" },
	{ user: "😀".repeat(128), temperature: "1" },
	{ messages: "text", temperature: "1", user: "u" },
	{ stop: ["a", "b", "c", "d", "e"], n: 0 },
	{ n: 129 },
	{ n: 2, stream: true, tools: [tool()] },
	{ n: 2, stream: true, tools: [] },
	{ n: 2, stream: true },
	{ n: 2, tools: [tool()] },
	{ reasoning_effort: "low", reasoning: { effort: "low" } },
	{ reasoning_effort: null, reasoning: { effort: "low" } },
	{ reasoning_effort: "low", reasoning: {} },
]) {
	bodies.add(text({ ...RICH[0], ...extra }));
}

const cases = [];
for (const body of bodies) {
	const value = JSON.parse(body);
	const first = routeSchema.safeParse(value);
	// A managed prompt or a chain of models fills in what is missing before TypeScript looks again.
	const isWhole = value?.model !== undefined && value.messages !== undefined;
	const second =
		first.success && isWhole
			? completionsRequestSchema.safeParse(value)
			: first;
	cases.push({
		body,
		issues: second.success
			? null
			: JSON.stringify(summarizeZodIssues(second.error.issues)),
		params: getClientSafetyIdentifierParams(value).safety_identifier ?? null,
	});
}
writeFileSync(
	`${GOLDEN_OUT}/refuse-validation.json`,
	`${JSON.stringify(cases, null, "\t")}\n`,
);
console.log(
	"validation:",
	cases.length,
	"bodies,",
	cases.filter((item) => item.issues).length,
	"refused, schema",
	schema.length,
	"bytes",
);
process.exit(0);
