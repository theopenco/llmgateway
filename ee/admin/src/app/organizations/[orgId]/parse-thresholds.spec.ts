import { describe, expect, test } from "vitest";

import { parseThresholds } from "./parse-thresholds";

describe("parseThresholds", () => {
	test("keeps thousands separators inside one amount", () => {
		expect(parseThresholds("$5,500")).toEqual([5500]);
		expect(parseThresholds("5,000 2,000.50")).toEqual([5000, 2000.5]);
	});

	test("splits on spaces and new lines", () => {
		expect(parseThresholds(" 5000\n2000  $1000 ")).toEqual([5000, 2000, 1000]);
		expect(parseThresholds("")).toEqual([]);
	});

	test("leaves junk as NaN so the form rejects it", () => {
		expect(parseThresholds("abc")).toEqual([Number.NaN]);
	});
});
