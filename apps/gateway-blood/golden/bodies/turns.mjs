/**
 * Records the bodies the compiled `prepareRequestBody` builds for conversations only the schema allows: calls without a
 * name, the role `function`, calls and results in the wrong turns, turns without content, none at all, and deep nesting.
 *   TESTDATA=<folder> node golden/bodies/turns.mjs          ALL=1 keeps every body, not only those that differ
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bodyOf } from "../../scripts/export/search.mjs";

const dist = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const { models, expandAllProviderRegions } = await dist(
	"packages/models/dist/index.js",
);
const { completionsRequestSchema } = await dist(
	"apps/gateway/dist/chat/schemas/completions.js",
);
const { foldAssistantRefusals } = await dist(
	"apps/gateway/dist/chat/tools/fold-assistant-refusals.js",
);
const { logger } = await dist("packages/logger/dist/index.js");
logger.warn = () => {};
logger.debug = () => {};

const { TESTDATA, ALL } = process.env;
const catalogue = JSON.parse(
	readFileSync(
		new URL("../../testdata/search-catalogue.json", import.meta.url),
	),
);

const hi = { role: "user", content: "Hi" };
const bye = { role: "user", content: "Bye" };
const text = (value) => ({ type: "text", text: value });
const call = (id, name, args = '{"a":1}') => ({
	id,
	type: "function",
	function: { name, arguments: args },
});
const calls = (...list) => ({
	role: "assistant",
	content: null,
	tool_calls: list,
});
const result = (id, content = "r") => ({
	role: "tool",
	tool_call_id: id,
	content,
});
const tool = {
	type: "function",
	function: {
		name: "f",
		description: "d",
		parameters: { type: "object", properties: { a: { type: "number" } } },
	},
};
const nested = (depth) => {
	let value = { leaf: true };
	for (let at = 0; at < depth; at++) {
		value = at % 2 ? [value] : { a: value };
	}
	return value;
};
const deepTool = {
	type: "function",
	function: {
		name: "f",
		parameters: { type: "object", properties: { a: { default: nested(150) } } },
	},
};

const TALKS = [
	// Calls without a name.
	[hi, calls(call("1", "f"), call("2", " ")), result("1"), result("2"), bye],
	[hi, calls(call("2", "")), result("2"), bye],
	[hi, { ...calls(call("2", "")), content: "Well" }, result("2"), bye],
	[hi, { ...calls(call("2", "")), content: " " }, result("2"), bye],
	[hi, { ...calls(call("2", "")), content: [text(" ")] }, bye],
	[hi, { ...calls(call("2", "")), content: [text("x")] }, bye],
	[hi, calls(call("", ""), call("", "f")), result(""), bye],
	[hi, calls(call("", "")), result(""), bye],
	[hi, calls(call("1", "f"), call("1", "")), result("1"), bye],
	[hi, calls(call("2", "")), result("3"), result("2"), bye, result("2")],
	[hi, calls(call("2", ""), call("3", "g")), result("3")],
	[hi, calls(call("2", ""))],
	[hi, { role: "assistant", content: "A" }, calls(call("2", ""))],
	[
		hi,
		calls(call("2", ""), call("3", "g")),
		{ role: "function", name: "g", content: "by name" },
		{ role: "function", name: "h", content: "by no name" },
		{ role: "user", tool_call_id: "2", content: "of a user" },
		bye,
	],
	[
		hi,
		{
			...calls(call("2", "")),
			reasoning_details: [
				{ type: "reasoning.text", text: "hm", signature: "s" },
			],
		},
		result("2"),
		bye,
	],
	// Roles and fields where they do not belong.
	[hi, { role: "function", name: "f", content: "out" }, bye],
	[
		hi,
		calls(call("1", "f")),
		{ role: "function", name: "f", content: "out" },
		bye,
	],
	[
		hi,
		calls(call("1", "f")),
		{ role: "function", name: "f", tool_call_id: "1", content: "out" },
		bye,
	],
	[hi, { role: "function", content: "nameless" }],
	[hi, { role: "tool", content: "to nobody" }, bye],
	[hi, calls(call("1", "f")), { role: "tool", content: "to nobody" }, bye],
	[
		hi,
		calls(call("1", "f")),
		{ role: "tool", name: "f", content: "to nobody" },
		bye,
	],
	[
		hi,
		calls(call("1", "f")),
		{ role: "user", tool_call_id: "1", content: "I say" },
		bye,
	],
	[{ role: "user", tool_call_id: "1", content: "first" }],
	[{ ...hi, tool_calls: [call("1", "f")] }, result("1"), bye],
	[{ ...hi, tool_calls: [] }],
	[{ role: "system", content: "S", tool_calls: [call("1", "f")] }, hi],
	[{ role: "system", content: "S", tool_call_id: "1" }, hi],
	[hi, { role: "assistant", content: "A", tool_call_id: "9" }, bye],
	[
		hi,
		calls(call("1", "f")),
		{ ...result("1"), tool_calls: [call("2", "g")] },
		bye,
	],
	[{ role: "developer", content: "D", tool_calls: [call("1", "f")] }, hi],
	// Nothing where a text belongs.
	[{ role: "user" }],
	[{ role: "user", content: null }],
	[{ role: "user", content: [] }],
	[{ role: "user", content: "" }],
	[{ role: "user", name: "n" }, hi],
	[{ role: "system" }, hi],
	[{ role: "system", content: null }, hi],
	[{ role: "system", content: [] }, hi],
	[{ role: "developer" }, hi],
	[{ role: "developer", content: null }, hi],
	[hi, { role: "user", content: [] }, bye],
	[hi, { role: "assistant", content: [] }, bye],
	[hi, { role: "assistant" }],
	[hi, calls(call("1", "f")), { role: "tool", tool_call_id: "1" }, bye],
	[hi, calls(call("1", "f")), result("1", null), bye],
	[hi, calls(call("1", "f")), result("1", []), bye],
	[hi, calls(call("1", "f")), result("1", ""), bye],
	[{ role: "system", content: "only" }],
	[{ role: "developer", content: "only" }],
	[{ role: "assistant", content: "only" }],
	[result("1")],
	[],
	// Deep nesting.
	[hi, calls(call("1", "f", JSON.stringify(nested(201)))), result("1"), bye],
];
const REQUESTS = TALKS.flatMap((messages) => [
	{ messages },
	...(messages.some(({ tool_calls: list, tool_call_id: id }) => list || id)
		? [{ messages, tools: [tool] }]
		: []),
]);
REQUESTS.push(
	{ messages: [hi], tools: [deepTool] },
	{
		messages: [hi],
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "n",
				schema: { type: "object", default: nested(150) },
			},
		},
	},
	{
		messages: [
			{
				...hi,
				content: [{ ...text("x"), cache_control: { type: "ephemeral" } }],
			},
			{ role: "user" },
		],
	},
);

/** The part of a body that says what was said, whichever model it is for. */
function talkIn(body) {
	if (body.startsWith("!")) {
		return body;
	}
	const { messages, system, contents, input, ...rest } = JSON.parse(body);
	return JSON.stringify([messages, system, contents, input, Object.keys(rest)]);
}

const cases = [];
const seen = new Set();
for (const model of catalogue.models) {
	for (const mapping of model.providers) {
		if (!mapping.native) {
			continue;
		}
		const source = models.find(({ id }) => id === model.id);
		const own = expandAllProviderRegions(source.providers).find(
			(found) =>
				found.providerId === mapping.providerId &&
				found.region === mapping.region &&
				found.externalId === mapping.externalId,
		);
		if (!own) {
			continue;
		}
		const bodies = [];
		for (const [index, asked] of REQUESTS.entries()) {
			const request = completionsRequestSchema.parse(
				structuredClone({ model: model.id, ...asked }),
			);
			request.messages = foldAssistantRefusals(request.messages);
			if (mapping.wire === "responses") {
				request.stream = false;
			}
			let body;
			try {
				body = JSON.stringify(
					await bodyOf(
						source,
						own,
						request,
						undefined,
						mapping.wire === "responses",
					),
				);
			} catch (error) {
				// TypeScript refuses it, in its own words.
				body = `! ${error.name} ${error.status ?? ""} ${error.message}`;
			}
			const shape = `${index} ${talkIn(body)}`;
			if (ALL || !seen.has(shape)) {
				seen.add(shape);
				bodies.push([index, body]);
			}
		}
		if (bodies.length > 0) {
			cases.push({ label: `${mapping.providerId}/${model.id}`, bodies });
		}
	}
}
writeFileSync(
	join(TESTDATA, "bodies-turns.json"),
	`${JSON.stringify({ requests: REQUESTS, cases })}\n`,
);
const count = cases.reduce((sum, { bodies }) => sum + bodies.length, 0);
process.stdout.write(`${cases.length} mappings, ${count} bodies\n`);
process.exit(0);
