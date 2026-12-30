import { describe, expect, it } from "vitest";

import {
	healAndValidateJson,
	healJsonResponse,
	validateJsonSchema,
} from "./heal-json-response.js";

describe("healJsonResponse", () => {
	describe("valid JSON (no healing needed)", () => {
		it("should return unmodified valid JSON object", () => {
			const input = '{"name": "test", "value": 123}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(false);
			expect(result.content).toBe(input);
		});

		it("should return unmodified valid JSON array", () => {
			const input = '[1, 2, 3, "test"]';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(false);
			expect(result.content).toBe(input);
		});

		it("should handle nested valid JSON", () => {
			const input = '{"outer": {"inner": {"deep": true}}, "array": [1, 2, 3]}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(false);
			expect(result.content).toBe(input);
		});
	});

	describe("markdown extraction", () => {
		it("should extract JSON from ```json code blocks", () => {
			const input = 'Here is the data:\n```json\n{"name": "test"}\n```\nDone!';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("markdown_extraction");
			expect(JSON.parse(result.content)).toEqual({ name: "test" });
		});

		it("should extract JSON from generic ``` code blocks", () => {
			const input = '```\n{"value": 42}\n```';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ value: 42 });
		});

		it("should handle multiline JSON in code blocks", () => {
			const input = `\`\`\`json
{
  "users": [
    {"name": "Alice", "age": 30},
    {"name": "Bob", "age": 25}
  ]
}
\`\`\``;
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content).users).toHaveLength(2);
		});
	});

	describe("mixed content extraction", () => {
		it.each([
			"[Note]",
			"['Note']",
			"{'note':'x'}",
			"[1,2,]",
			"[Editor's note]",
			`{'note':'a}b',"user":{"name":"x"},"ok":True}`,
			"  {Note}",
			"[True]",
			"[False]",
			"[Null]",
			'[{"id":1} {"id":2}]',
			'{"user":{"name":"a"},"ok":True}',
		])("should extract JSON after %s", (prefix) => {
			const result = healJsonResponse(`${prefix} here is {"a":1}`);
			expect(result.healingMethod).toBe("mixed_content_extraction");
			expect(JSON.parse(result.content)).toEqual({ a: 1 });
		});

		it.each([
			'[Result: {"a":1}]',
			`['Tis the answer: {"a":1}]`,
			`['Tis the answer: {"a":1}`,
			`{'Tis the answer: {"a":1}}`,
			`{'Tis the answer: {"a":1}`,
			`['Tis the answer: {"a":1}] per users'`,
			`[['Tis the answer: {"a":1}]]`,
			`[Here's the answer: {"a":1}]`,
			'[{"a":1} is the answer]',
			'[{"a":1} is the answer',
			'[{"a":1}, followed by prose]',
			'[Result: {"a":1}',
			'{Result: here is {"a":1}',
			'{"label": prose before {"a":1}',
			'[true, here is {"a":1}',
			'[2026, report: {"a":1}',
			'["Note", report: {"a":1}',
			'[{not JSON} then {"a":1}',
			' {Result is {"a":1}',
			'[2026 report: {"a":1}',
			'["label" says {"a":1}',
			'{"note" says {"a":1}',
		])("should extract JSON inside prose: %s", (input) => {
			const result = healJsonResponse(input);
			expect(result.healingMethod).toBe("mixed_content_extraction");
			expect(JSON.parse(result.content)).toEqual({ a: 1 });
		});

		it("should consider the 50th candidate but not the 51st", () => {
			const prefix = "{Result: prose " + "[Note]".repeat(48);
			expect(healJsonResponse(prefix + '{"ok":true}').content).toBe(
				'{"ok":true}',
			);
			expect(healJsonResponse(prefix + '[Note]{"ok":true}').healed).toBe(false);
		});

		it.each([
			['The "emoji" map is {":smile:":"x"}', '{":smile:":"x"}'],
			['The "result" is {":a":1}', '{":a":1}'],
			['Use " before {":a":1}', '{":a":1}'],
		])("should preserve a colon-prefixed key in %s", (input, expected) => {
			expect(healJsonResponse(input).content).toBe(expected);
		});

		it.each(["\uFEFF{}", "\u00a0{}"])(
			"keeps mixed extraction for %j",
			(input) => {
				expect(healJsonResponse(input)).toMatchObject({
					healingMethod: "mixed_content_extraction",
					content: "{}",
				});
			},
		);

		it("keeps JSON-looking text in a single-quoted array element", () => {
			const result = healJsonResponse(
				`[['Tis the answer: {"a":1}] per users', {"id":2}]]`,
			);
			expect(JSON.parse(result.content)).toEqual([
				[`Tis the answer: {"a":1}] per users`, { id: 2 }],
			]);
		});

		it("should not extract a child after a completed array element", () => {
			const input = `[{"id":1}, 'Tis the answer: {"a":1}]`;
			expect(healJsonResponse(input)).toMatchObject({
				healed: false,
				content: input,
			});
		});

		it("should extract JSON from surrounding text", () => {
			const input =
				'The response is: {"status": "success", "code": 200} as expected.';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("mixed_content_extraction");
			expect(JSON.parse(result.content)).toEqual({
				status: "success",
				code: 200,
			});
		});

		it("should extract array from surrounding text", () => {
			const input = "Here are the numbers: [1, 2, 3, 4, 5] in sequence.";
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual([1, 2, 3, 4, 5]);
		});

		it("should handle brackets inside strings correctly", () => {
			const input =
				'Text with { bracket } and then {"valid": "json with } inside"}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({
				valid: "json with } inside",
			});
		});

		it("should skip invalid first bracket and find valid JSON later", () => {
			const input =
				'Some text { not valid json } but here is {"actual": "data"}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ actual: "data" });
		});

		it("should handle nested objects with brackets in string values", () => {
			const input =
				'Response: {"outer": {"message": "Use {braces} here"}, "code": 200}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({
				outer: { message: "Use {braces} here" },
				code: 200,
			});
		});

		it("should handle escaped quotes in strings", () => {
			const input = 'Result: {"text": "He said \\"hello\\"", "count": 1}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({
				text: 'He said "hello"',
				count: 1,
			});
		});

		it("should handle arrays with objects containing brackets in strings", () => {
			const input =
				'Data: [{"name": "test[1]"}, {"name": "test{2}"}] is the list.';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual([
				{ name: "test[1]" },
				{ name: "test{2}" },
			]);
		});
	});

	describe("syntax fixes", () => {
		it("should remove trailing commas before closing brace", () => {
			const input = '{"name": "test", "value": 123,}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("syntax_fix");
			expect(JSON.parse(result.content)).toEqual({ name: "test", value: 123 });
		});

		it("should remove trailing commas before closing bracket", () => {
			const input = "[1, 2, 3,]";
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual([1, 2, 3]);
		});

		it("should fix unquoted keys", () => {
			const input = '{name: "test", value: 123}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ name: "test", value: 123 });
		});

		it("should convert single quotes to double quotes", () => {
			const input = "{'name': 'test'}";
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ name: "test" });
		});

		it("does not quote key-like text inside string values", () => {
			const input = '{"text": "a, b: c",}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ text: "a, b: c" });
		});

		it("does not rewrite apostrophes inside string values", () => {
			const input = `{"text": "it's Bob's",}`;
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ text: "it's Bob's" });
		});

		it("keeps commas before brackets inside string values", () => {
			const input = '{"text": "a,]", "n": 1,}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ text: "a,]", n: 1 });
		});
	});

	describe("truncation completion", () => {
		it("should complete missing closing brace", () => {
			const input = '{"name": "test"';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual({ name: "test" });
		});

		it("should complete missing closing bracket", () => {
			const input = "[1, 2, 3";
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual([1, 2, 3]);
		});

		it("should complete nested unclosed structures", () => {
			const input = '{"outer": {"inner": "value"';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({
				outer: { inner: "value" },
			});
		});

		it("should close unclosed strings", () => {
			const input = '{"name": "incomplete';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			// The healed content should be valid JSON
			expect(() => JSON.parse(result.content)).not.toThrow();
		});

		it("should complete when a string value contains a brace", () => {
			const input = '{"note": "a}b"';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual({ note: "a}b" });
		});

		it("should complete the outer object instead of returning a nested one", () => {
			const input = '{"user": {"name": "a"}, "items": [1, 2';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual({
				user: { name: "a" },
				items: [1, 2],
			});
		});

		it.each([
			{ input: '  [true, {"a":1}', expected: [true, { a: 1 }] },
			{ input: '[-1.2e3, {"a":1}', expected: [-1200, { a: 1 }] },
			{ input: '["x,y", {"a":1}', expected: ["x,y", { a: 1 }] },
			{ input: '["{}"', expected: ["{}"] },
			{ input: "[null, {a:1}", expected: [null, { a: 1 }] },
			{ input: "{items: [1, 2]", expected: { items: [1, 2] } },
		])("should preserve the outer value of $input", ({ input, expected }) => {
			const result = healJsonResponse(input);
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual(expected);
		});

		it.each([
			'[{"id":1} {"id":2}]',
			'{"items":[{"id":1} {"id":2}]}',
			"[[1] [2]]",
			`{'note':'a}b',"user":{"name":"x"},"ok":True}`,
			String.raw`{'note':'it\'s } here',"user":{"name":"x"},"ok":True}`,
			`['a]b',{"name":"x"},True]`,
			'{user:{"name":"a"},items',
			`{"user":{"name":"a"},'items':'ab`,
			'{"user":{"name":"a"},"ok":True}',
			'{"user":{"name":"a"} "items":[1,2]}',
			'{"items[0]":"a","n":',
			'{"user":{"name":"a"},"items":',
			'{"user":{"name":"a"},"items":[1,2],"n',
			'{"user":{"name":"a"},"ok":tru',
			'[{"id":1},tru ',
			'{"child":{"id":1},"count":1e+\n',
			'{"user":{"name":"a"},"ok":}',
			'[{"id":1},{"id":',
		])("should leave an unrecoverable root intact: %s", (input) => {
			expect(healJsonResponse(input)).toEqual({
				healed: false,
				content: input,
				originalContent: input,
			});
		});

		it.each([
			String.raw`{"items[0]":"a","n":{"k\"[1]":"x\\[2]","flag":true},"count":-1.23e+4}`,
			String.raw`[{"id":1},false,null,[{"{}":"\u0041"},-0.25E-3],"[3]"]`,
		])("should preserve the root at every cut of %s", (json) => {
			expect(healJsonResponse(json).content).toBe(json);
			for (let end = 0; end < json.length; end++) {
				const input = json.slice(0, end);
				const result = healJsonResponse(input);
				// A repair may drop a dangling comma and append closers, but never
				// discard a prefix or replace it with a separately parseable child.
				if (!result.healed) {
					expect(result.content).toBe(input);
					continue;
				}
				expect(result.content.startsWith(input.replace(/,$/, "")), input).toBe(
					true,
				);
				expect(() => JSON.parse(result.content)).not.toThrow();
			}
		});

		it("should keep all array elements when cut after a comma", () => {
			const result = healJsonResponse('[{"id":1},{"id":2},');
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual([{ id: 1 }, { id: 2 }]);
		});

		it("should repair a closed root before extracting any child", () => {
			const result = healJsonResponse('{"user":{"name":"a"},"items":[1,2],}');
			expect(result.healingMethod).toBe("syntax_fix");
			expect(JSON.parse(result.content)).toEqual({
				user: { name: "a" },
				items: [1, 2],
			});
		});

		it("should complete a truncated array of objects", () => {
			const input = '[{"id": 1}, {"id": 2}';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual([{ id: 1 }, { id: 2 }]);
		});
	});

	describe("combined strategies", () => {
		it("should handle markdown with trailing comma", () => {
			const input = '```json\n{"name": "test",}\n```';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ name: "test" });
		});

		it("should handle truncated JSON with missing brackets", () => {
			const input = '{"data": {"value": 42';
			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ data: { value: 42 } });
		});
	});

	describe("irreparable content", () => {
		it("should return original content when healing fails", () => {
			const input = "This is not JSON at all, just plain text.";
			const result = healJsonResponse(input);

			expect(result.healed).toBe(false);
			expect(result.content).toBe(input);
		});

		it("should handle empty string", () => {
			const input = "";
			const result = healJsonResponse(input);

			expect(result.healed).toBe(false);
		});
	});
});

describe("validateJsonSchema", () => {
	it("should validate object type", () => {
		const schema = { type: "object" };
		expect(validateJsonSchema('{"key": "value"}', schema)).toBe(true);
		expect(validateJsonSchema("[1, 2, 3]", schema)).toBe(false);
	});

	it("should validate array type", () => {
		const schema = { type: "array" };
		expect(validateJsonSchema("[1, 2, 3]", schema)).toBe(true);
		expect(validateJsonSchema('{"key": "value"}', schema)).toBe(false);
	});

	it("should validate required properties", () => {
		const schema = {
			type: "object",
			required: ["name", "age"],
		};
		expect(validateJsonSchema('{"name": "John", "age": 30}', schema)).toBe(
			true,
		);
		expect(validateJsonSchema('{"name": "John"}', schema)).toBe(false);
	});

	it("should validate property types", () => {
		const schema = {
			type: "object",
			properties: {
				name: { type: "string" },
				age: { type: "number" },
				active: { type: "boolean" },
			},
		};
		expect(
			validateJsonSchema('{"name": "John", "age": 30, "active": true}', schema),
		).toBe(true);
		expect(
			validateJsonSchema('{"name": 123, "age": 30, "active": true}', schema),
		).toBe(false);
	});

	it("should return false for invalid JSON", () => {
		const schema = { type: "object" };
		expect(validateJsonSchema("not json", schema)).toBe(false);
	});
});

describe("healAndValidateJson", () => {
	it("should heal and validate successfully", () => {
		const input = '{"name": "test",}'; // trailing comma
		const schema = {
			type: "object",
			required: ["name"],
			properties: { name: { type: "string" } },
		};

		const result = healAndValidateJson(input, schema);

		expect(result.healed).toBe(true);
		expect(result.valid).toBe(true);
		expect(JSON.parse(result.content)).toEqual({ name: "test" });
	});

	it("should heal but fail validation if schema doesn't match", () => {
		const input = '{"value": 123,}';
		const schema = {
			type: "object",
			required: ["name"],
		};

		const result = healAndValidateJson(input, schema);

		expect(result.healed).toBe(true);
		expect(result.valid).toBe(false);
	});

	it("should work without schema (just validates JSON)", () => {
		const input = '{"test": true,}';
		const result = healAndValidateJson(input);

		expect(result.healed).toBe(true);
		expect(result.valid).toBe(true);
	});
});

describe("healJsonResponse - streaming scenarios", () => {
	describe("accumulated chunks simulation", () => {
		it("should heal JSON that arrives in multiple chunks", () => {
			// Simulates streaming where chunks are: '{"na', 'me": "te', 'st",}'
			const chunks = ['{"na', 'me": "te', 'st",}'];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("syntax_fix");
			expect(JSON.parse(result.content)).toEqual({ name: "test" });
		});

		it("should heal truncated JSON from streaming", () => {
			// Simulates streaming that got cut off mid-response (at a point where healing is possible)
			const chunks = ['{"data": {"nested": "value"'];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("truncation_completion");
			// The healed content should be valid JSON
			expect(() => JSON.parse(result.content)).not.toThrow();
			expect(JSON.parse(result.content)).toEqual({ data: { nested: "value" } });
		});

		it("should heal JSON with markdown wrapper from streaming", () => {
			// Simulates LLM that outputs markdown-wrapped JSON in chunks
			const chunks = [
				"Here is the data:\n```json\n{",
				'"status": "success"',
				"}\n```",
			];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("markdown_extraction");
			expect(JSON.parse(result.content)).toEqual({ status: "success" });
		});

		it("should not modify valid accumulated JSON", () => {
			const chunks = ['{"id": 1, ', '"name": "test"}'];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(false);
			expect(result.content).toBe(accumulated);
			expect(JSON.parse(result.content)).toEqual({ id: 1, name: "test" });
		});

		it("should heal complex nested JSON from streaming with trailing comma", () => {
			// Trailing comma at the end of a simple array - the healer handles this well
			const input = '{"numbers": [1, 2, 3,], "name": "test",}';

			const result = healJsonResponse(input);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("syntax_fix");
			expect(JSON.parse(result.content)).toEqual({
				numbers: [1, 2, 3],
				name: "test",
			});
		});

		it("should handle empty accumulated content", () => {
			const accumulated = "";

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(false);
			expect(result.content).toBe("");
		});

		it("should heal JSON with mixed content from streaming", () => {
			// LLM sometimes adds explanatory text around JSON
			const chunks = [
				"Based on your request, here is the response: ",
				'{"result": "success", "count": 42}',
				" Let me know if you need anything else.",
			];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("mixed_content_extraction");
			expect(JSON.parse(result.content)).toEqual({
				result: "success",
				count: 42,
			});
		});

		it("should heal JSON array that was truncated during streaming", () => {
			const chunks = ["[1, 2, 3, 4, 5"];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(result.healingMethod).toBe("truncation_completion");
			expect(JSON.parse(result.content)).toEqual([1, 2, 3, 4, 5]);
		});

		it("should handle deeply nested truncated JSON from streaming", () => {
			const chunks = [
				'{"level1": {"level2": {"level3": {"data": "value"',
				", ",
				'"more": true',
			];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			// Should complete all missing braces
			const parsed = JSON.parse(result.content);
			expect(parsed.level1.level2.level3.data).toBe("value");
		});

		it("should heal JSON with unclosed string from streaming cutoff", () => {
			const chunks = ['{"message": "Hello, this is an incomplete'];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			// Should close the string and object
			expect(() => JSON.parse(result.content)).not.toThrow();
		});
	});

	describe("edge cases for streaming", () => {
		it("should handle JSON that looks complete but has extra text after", () => {
			const accumulated = '{"valid": true} but wait there is more text here';

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ valid: true });
		});

		it("should preserve original content when healing fails completely", () => {
			const accumulated = "This is just plain text with no JSON at all.";

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(false);
			expect(result.content).toBe(accumulated);
			expect(result.originalContent).toBe(accumulated);
		});

		it("should handle multiple JSON objects in stream (extract first valid)", () => {
			const accumulated = 'First object: {"a": 1} Second object: {"b": 2} End.';

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			// Should extract the first valid JSON object
			expect(JSON.parse(result.content)).toEqual({ a: 1 });
		});

		it("should handle JSON with special characters in strings", () => {
			const chunks = [
				'{"text": "Line 1\\nLine 2\\tTabbed",',
				'"path": "C:\\\\Users\\\\test",}',
			];
			const accumulated = chunks.join("");

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			const parsed = JSON.parse(result.content);
			expect(parsed.text).toBe("Line 1\nLine 2\tTabbed");
			expect(parsed.path).toBe("C:\\Users\\test");
		});

		it("should handle single quotes from streaming (JavaScript-style)", () => {
			const accumulated = "{'key': 'value', 'number': 42}";

			const result = healJsonResponse(accumulated);

			expect(result.healed).toBe(true);
			expect(JSON.parse(result.content)).toEqual({ key: "value", number: 42 });
		});
	});
});
