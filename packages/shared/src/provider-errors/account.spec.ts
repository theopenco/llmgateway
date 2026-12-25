import { describe, expect, test } from "vitest";

import { ACCOUNT_WORDING_PATTERN } from "./account.js";

describe("ACCOUNT_WORDING_PATTERN", () => {
	test.each([
		["project 123456", true],
		["project number: 123456789012", true],
		["project id # 123456", true],
		["project  :\n 123456", true],
		["project : # 123456", false],
		["project 12345", false],
		["project timeline", false],
	])("%j matches: %s", (text, expected) => {
		expect(ACCOUNT_WORDING_PATTERN.test(text)).toBe(expected);
	});

	test("reads a long run of spaces in linear time", () => {
		const text = `project ${" ".repeat(100_000)}x`;
		const startedAt = performance.now();
		expect(ACCOUNT_WORDING_PATTERN.test(text)).toBe(false);
		// Overlapping space runs took seconds here.
		expect(performance.now() - startedAt).toBeLessThan(500);
	});
});
