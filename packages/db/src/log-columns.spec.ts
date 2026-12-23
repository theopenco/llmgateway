import { describe, expect, it } from "vitest";

import { toIndexedText } from "./log-columns.js";

describe("toIndexedText", () => {
	it("keeps text that fits", () => {
		const text = "a".repeat(512);
		expect(toIndexedText(text)).toBe(text);
	});

	it("shortens longer text the same way each time", () => {
		const text = "a".repeat(8_000);
		expect(toIndexedText(text)).toHaveLength(512);
		expect(toIndexedText(text)).toBe(toIndexedText(text));
		expect(toIndexedText(toIndexedText(text))).toBe(toIndexedText(text));
	});

	it("keeps different texts with the same beginning apart", () => {
		const start = "a".repeat(8_000);
		expect(toIndexedText(`${start}1`)).not.toBe(toIndexedText(`${start}2`));
	});
});
