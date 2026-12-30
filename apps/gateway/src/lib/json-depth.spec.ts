import { describe, expect, it } from "vitest";

import { exceedsJsonDepth, MAX_JSON_DEPTH } from "./json-depth.js";

function nested(depth: number): unknown {
	return JSON.parse(`${"[".repeat(depth)}${"]".repeat(depth)}`);
}

describe("exceedsJsonDepth", () => {
	it("allows nesting up to the limit", () => {
		expect(exceedsJsonDepth(nested(MAX_JSON_DEPTH))).toBe(false);
		expect(exceedsJsonDepth({ a: [{ b: "x" }], c: null })).toBe(false);
		expect(exceedsJsonDepth("text")).toBe(false);
		expect(exceedsJsonDepth(null)).toBe(false);
	});

	it("flags nesting past the limit, in objects and arrays", () => {
		expect(exceedsJsonDepth(nested(MAX_JSON_DEPTH + 1))).toBe(true);
		expect(exceedsJsonDepth({ a: [{ b: {} }] }, 3)).toBe(true);
		expect(exceedsJsonDepth({ a: [{ b: "x" }] }, 3)).toBe(false);
	});

	it("checks 100,000 levels without overflowing the call stack", () => {
		const value = nested(100_000);
		expect(exceedsJsonDepth(value)).toBe(true);
		expect(exceedsJsonDepth(value, 100_000)).toBe(false);
	});
});
