import { createHash } from "node:crypto";

import { describe, expect, test } from "vitest";

import { jsonOutline } from "./json-outline.js";
import { digestMessage } from "./prompt-digest.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";

type Message = CompletionsRequest["messages"][number];

const MARKERS = [
	"cache_control",
	"tool_result_cache_control",
	"prompt_cache_breakpoint",
];

/**
 * How digests are defined, visiting every value. Stored turns are found by
 * them, and other gateways calculate them too, so they must not change.
 */
function expectedDigest({ content, ...message }: Message): string {
	const long: string[] = [];
	const outline = (value: unknown) =>
		JSON.stringify(value, (key, item: unknown) => {
			if (typeof item !== "string" || item.length <= 256) {
				return MARKERS.includes(key) ? undefined : item;
			}
			long.push(item);
			return { length: item.length };
		});
	const parts: unknown[] = [];
	let chars = 0;
	for (const part of Array.isArray(content) ? content : [content ?? ""]) {
		if (typeof part === "string" || part.type === "text") {
			const text = typeof part === "string" ? part : part.text;
			long.push(text);
			chars += text.length;
		} else {
			parts.push(chars, outline(part));
			chars = 0;
		}
	}
	parts.push(chars);
	const json = JSON.stringify([parts, outline(message)]);
	const hash = createHash("sha256").update("before").update(json);
	for (const text of long) {
		hash.update(text, "utf16le");
	}
	return hash.digest("hex");
}

async function digest(message: Message) {
	let pauses = 0;
	const result = await digestMessage("before", message, async () => {
		pauses++;
	});
	return { result, pauses };
}

const withBlocks = (...blocks: unknown[]) =>
	({
		role: "assistant",
		content: "a",
		anthropic_native_blocks: blocks.map((input) => ({ type: "b", input })),
	}) as Message;
const withDetails = (...details: unknown[]) =>
	({
		role: "assistant",
		reasoning_details: details.map((data) => ({ type: "r", data })),
	}) as Message;

describe("the digest of a message", () => {
	const long = "é🙂".repeat(100);

	test.each<[string, unknown]>([
		["nothing", undefined],
		["empty values", [[], {}, "", null, false, 0]],
		["numbers", [-0, 1e21, 1e-7, 0.1, Infinity, NaN]],
		["items that are not defined", [undefined, { a: undefined, b: 1 }]],
		["escapes", ['"\\\n\u2028', "\ud83d", { '"\\\n': "\udc00" }]],
		["long texts", [long, { a: long, b: [long, 1] }, "x", long]],
		["texts at the limit", ["x".repeat(256), "x".repeat(257)]],
		["markers", { cache_control: { type: "ephemeral" }, a: 1 }],
		["only a marker", [{ prompt_cache_breakpoint: {} }, 1]],
		["a marker that is a text", { cache_control: "x", a: 1 }],
		["a marker that is a long text", { cache_control: long, a: 1 }],
		["markers deep down", [1, { a: [{ b: 1, cache_control: 1 }] }, 2]],
		["keys that are numbers", { b: 1, 2: long, 1: long, a: 1 }],
		["a key named __proto__", JSON.parse('{"a":1,"__proto__":{"b":"c"}}')],
		["more values than one step takes", new Array(5000).fill([1, { a: 2 }])],
		["many keys", Object.fromEntries(new Array(3000).fill(0).entries())],
		[
			"many long texts and markers",
			new Array(3000).fill({ a: long, cache_control: 1, b: ["c"] }),
		],
	])("is the same for %s", async (_, value) => {
		for (const message of [
			withBlocks(value),
			withBlocks(1, value, value),
			withDetails(value, "a"),
			{
				role: "user",
				content: [
					{ type: "text", text: "a" },
					{ type: "file", file: { filename: "a", other: value } },
					{ type: "text", text: "b", cache_control: { type: "ephemeral" } },
					{ type: "text", text: "c" },
				],
			} as Message,
		]) {
			expect((await digest(message)).result).toBe(expectedDigest(message));
		}
	});

	test("is the same for any mix of values", async () => {
		let seed = 7;
		const below = (limit: number) => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed % limit;
		};
		const keys = ["a", "b", "1", "length", "type", ...MARKERS];
		const value = (depth: number): unknown => {
			const kind = below(depth > 5 ? 5 : 9);
			if (kind < 5) {
				return ["short", long, below(1000) / 7, null, true][kind];
			}
			const isLarge = below(12) === 0;
			const list = Array.from({ length: below(isLarge ? 1500 : 5) }, () =>
				value(isLarge ? 6 : depth + 1),
			);
			return kind < 7
				? list
				: Object.fromEntries(
						list.map((item) => [keys[below(keys.length)], item]),
					);
		};
		for (let run = 0; run < 300; run++) {
			const message = withBlocks(value(0), value(1));
			expect((await digest(message)).result).toBe(expectedDigest(message));
		}
	});

	test.each([
		["blocks", withBlocks],
		["reasoning details", withDetails],
	])("pauses within large %s", async (_, message) => {
		const list = new Array(200_000);
		for (const values of [
			list.fill(1),
			list.map(() => ({ a: 1 })),
			list.map(() => [[]]),
			[long, ...list, long],
		]) {
			expect((await digest(message(values))).pauses).toBeGreaterThan(20);
		}
	});

	test("is written in small steps, whatever the values are", async () => {
		const short = "x".repeat(250);
		let triangle: unknown[] = [];
		for (let size = 1; size < 400; size++) {
			triangle = [triangle, ...new Array(size).fill(short)];
		}
		const longKeys = Object.fromEntries(
			Array.from({ length: 200 }, (_, at) => [`${at}${"k".repeat(5000)}`, at]),
		);
		for (const value of [
			triangle,
			longKeys,
			new Array(20_000).fill(short),
			new Array(20_000).fill({ [short]: short }),
		]) {
			let longest = 0;
			let all = 0;
			const onLong = () => {};
			for (const piece of jsonOutline(
				[value],
				(_, item) => item,
				256,
				onLong,
			)) {
				longest = Math.max(longest, piece.length);
				all += piece.length;
			}
			expect(all).toBe(JSON.stringify([value]).length);
			expect(longest).toBeLessThan(50_000);
		}
	});

	test("is calculated without visiting every value", async () => {
		const message = withBlocks(new Array(1_000_000).fill(1));
		const visiting: number[] = [];
		const digesting: number[] = [];
		for (let run = 0; run < 3; run++) {
			let start = performance.now();
			expectedDigest(message);
			visiting.push(performance.now() - start);
			start = performance.now();
			await digest(message);
			digesting.push(performance.now() - start);
		}
		expect(Math.min(...digesting)).toBeLessThan(Math.min(...visiting) / 2);
	});

	test("is the same however values are nested", async () => {
		const nested = (end: unknown) => {
			let value = end;
			for (let depth = 0; depth < 20_000; depth++) {
				value = depth % 2 ? [value] : { a: value };
			}
			return withBlocks(value);
		};
		const { result } = await digest(nested(1));
		expect((await digest(nested(1))).result).toBe(result);
		expect((await digest(nested(2))).result).not.toBe(result);
	});
});
