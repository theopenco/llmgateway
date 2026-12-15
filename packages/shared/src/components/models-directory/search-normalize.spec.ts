import { describe, expect, it } from "vitest";

import { normalizeSearchText } from "./search-normalize";

describe("normalizeSearchText", () => {
	it("strips Latin accents and punctuation", () => {
		expect(normalizeSearchText("Café-Crème 3.5")).toBe("cafecreme35");
	});

	it("keeps Cyrillic marks so й and и stay distinct", () => {
		expect(normalizeSearchText("Й")).toBe("й");
		expect(normalizeSearchText("й")).not.toBe(normalizeSearchText("и"));
	});

	it("keeps non-Latin combining marks", () => {
		expect(normalizeSearchText("हिंदी")).toBe("हिंदी");
	});

	it("returns an empty string for punctuation-only input", () => {
		expect(normalizeSearchText(" - . ")).toBe("");
	});
});
