import { describe, expect, it } from "vitest";

import {
	bodyContainsNul,
	createStorableBodyScanner,
	jsonContainsNul,
	jsonExceedsDepth,
	MAX_JSON_DEPTH,
	toStorableJson,
	toStorableRow,
} from "./storable-text.js";

const encoder = new TextEncoder();

function scanChunks(
	type: "form" | "json",
	chunks: string[],
	maxJsonDepth?: number,
) {
	const scan = createStorableBodyScanner(type, { maxJsonDepth });
	for (const chunk of chunks) {
		const issue = scan(encoder.encode(chunk));
		if (issue) {
			return issue;
		}
	}
	return undefined;
}

describe("createStorableBodyScanner", () => {
	it("finds JSON and form NUL encodings across chunks", () => {
		expect(scanChunks("json", ['{"a":"\\u', '0000"}'])).toBe("nul");
		expect(scanChunks("form", ["a=%", "00"])).toBe("nul");
		expect(scanChunks("form", ["a=", "\0"])).toBe("nul");
	});

	it("keeps escaped JSON text across a chunk boundary", () => {
		expect(scanChunks("json", ['{"a":"\\\\u', '0000"}'])).toBeUndefined();
	});

	it("counts JSON depth incrementally outside strings", () => {
		expect(scanChunks("json", ["[[", "[]]]"], 2)).toBe("json-depth");
		expect(scanChunks("json", ['["[[[', '"]'], 2)).toBeUndefined();
	});
});

describe("jsonContainsNul", () => {
	it.each([
		['{"a":"\\u0000"}', true],
		['{"\\u0000":1}', true],
		['{"a":["x",{"b":"y\\u0000z"}]}', true],
		// An escaped backslash followed by an escaped NUL.
		['{"a":"\\\\\\u0000"}', true],
		['{"a":"\\\\u0000","b":"\\u0000"}', true],
		// An escaped backslash followed by the text "u0000".
		['{"a":"\\\\u0000"}', false],
		['{"a":"{\\"b\\":\\"\\\\u0000\\"}"}', false],
		['{"a":"\\u0001 u0000"}', false],
		["", false],
	])("%s -> %s", (json, expected) => {
		expect(jsonContainsNul(json)).toBe(expected);
	});

	it("reads a large document in linear time", () => {
		const start = Date.now();
		expect(jsonContainsNul(`"${"\\\\u0000".repeat(1_000_000)}"`)).toBe(false);
		expect(jsonContainsNul(`"${"\\\\".repeat(4_000_000)}"`)).toBe(false);
		expect(Date.now() - start).toBeLessThan(2_000);
	});
});

it.each([
	["a=%00", true],
	["a=\0", true],
	["a=\\u0000", false],
])("bodyContainsNul finds one in the form %j: %s", (body, expected) => {
	expect(bodyContainsNul(body, "form")).toBe(expected);
});

describe("jsonExceedsDepth", () => {
	const nest = (levels: number, open = "[", close = "]") =>
		open.repeat(levels) + "1" + close.repeat(levels);

	it.each([
		[nest(MAX_JSON_DEPTH), false],
		[nest(MAX_JSON_DEPTH + 1), true],
		[nest(MAX_JSON_DEPTH + 1, '{"1":', "}"), true],
		[`[${"[],{},".repeat(1_000)}1]`, false],
		// Brackets in strings, also behind escaped quotes and backslashes.
		[JSON.stringify([nest(1_000)]), false],
		[JSON.stringify(['"', `\\"${nest(1_000)}`, "\\"]), false],
		[`["\\\\",${nest(MAX_JSON_DEPTH)}]`, true],
		[`["${"[".repeat(1_000)}`, false],
	])("%#", (json, expected) => {
		expect(jsonExceedsDepth(json)).toBe(expected);
	});

	it("reads a large document in linear time", () => {
		const start = Date.now();
		jsonExceedsDepth(`["${"a".repeat(20_000_000)}"]`);
		jsonExceedsDepth(`["${'\\"'.repeat(1_000_000)}"]`);
		jsonExceedsDepth(`["${"\\\\".repeat(4_000_000)}"]`);
		jsonExceedsDepth(" ".repeat(20_000_000));
		expect(Date.now() - start).toBeLessThan(2_000);
	});
});

describe("toStorableJson", () => {
	it("drops NUL characters and replaces lone surrogates everywhere", () => {
		const value = { "k\0": ["a\0b", { c: "\ud800x", d: "x\udc00" }] };
		expect(JSON.parse(toStorableJson(JSON.stringify(value)))).toEqual({
			k: ["ab", { c: "\ufffdx", d: "x\ufffd" }],
		});
	});

	it("leaves other text as it is", () => {
		const value = {
			a: "\\u0000 \\ud800 \\",
			b: '😀\n\t"quoted" \u0001',
			c: JSON.stringify({ nested: "\0" }),
		};
		const json = JSON.stringify(value);
		expect(toStorableJson(json)).toBe(json);
		expect(
			JSON.parse(toStorableJson(JSON.stringify({ ...value, d: "\0" }))),
		).toEqual({ ...value, d: "" });
	});
});

it("toStorableRow keeps dates, numbers, null and undefined", () => {
	const createdAt = new Date();
	expect(
		toStorableRow({
			createdAt,
			text: "a\0",
			json: { b: "\0c" },
			count: 1,
			none: null,
			missing: undefined,
		}),
	).toStrictEqual({
		createdAt,
		text: "a",
		json: { b: "c" },
		count: 1,
		none: null,
		missing: undefined,
	});
});
