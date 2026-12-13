import { describe, expect, it } from "vitest";

import {
	perMillionToPerToken,
	perTokenToPerMillion,
	formatPerMillion,
} from "./format";

describe("formatPerMillion", () => {
	it.each([
		["0", "$0/M"],
		["4e-7", "$0.4/M"],
		["0.00123456", "$1,234.56/M"],
		["4e-10", "$0.0004/M"],
		["1e-19", "$1e-13/M"],
		[null, "—"],
		["abc", "—"],
	] as const)("shows %s per token as %s", (price, display) => {
		expect(formatPerMillion(price)).toBe(display);
	});
});

describe("price notation", () => {
	it("shows stored per-token prices as dollars per million", () => {
		expect(perTokenToPerMillion("0.3e-6")).toBe("0.3");
		expect(perTokenToPerMillion("2e-6")).toBe("2");
		expect(perTokenToPerMillion("0.000004")).toBe("4");
		// Binary floating point renders 0.055e-6 * 1e6 as 0.055000000000000007
		// without the precision round-trip, which would be a nonsense edit value.
		expect(perTokenToPerMillion("0.055e-6")).toBe("0.055");
	});

	it("stores what the carrier typed as the catalogue's own notation", () => {
		expect(perMillionToPerToken("0.3")).toBe("0.3e-6");
		expect(perMillionToPerToken(" 2 ")).toBe("2e-6");
		expect(perMillionToPerToken("0")).toBe("0");
	});

	it("round-trips without drift", () => {
		for (const price of ["0.15e-6", "0.47e-6", "2e-6", "1e-5", "0.055e-6"]) {
			expect(Number(perMillionToPerToken(perTokenToPerMillion(price)))).toBe(
				Number(price),
			);
		}
	});

	it("leaves non-numeric input for the server to reject", () => {
		expect(perTokenToPerMillion("abc")).toBe("");
		expect(perTokenToPerMillion(null)).toBe("");
		expect(perMillionToPerToken("abc")).toBe("abc");
	});
});

describe("fare input", () => {
	it.each(["1e-13", "0.0000000000001"])(
		"converts %s without emitting two exponents",
		(price) => {
			const stored = perMillionToPerToken(price);
			expect(stored).toBe("1e-19");
			expect(perTokenToPerMillion(stored)).toBe("1e-13");
		},
	);
	it.each(["0x1F", "0b11", "   "])(
		"does not turn %s into a valid fare",
		(price) => {
			expect(perMillionToPerToken(price)).toBe(price.trim());
		},
	);
	it("preserves precision when editing a filed price", () => {
		const price = "1.23456789012345";
		expect(perTokenToPerMillion(perMillionToPerToken(price))).toBe(price);
	});
});

it.each(["1.234567890123456789012345", "1.234567890123456789012345e-13"])(
	"keeps every digit of %s through a fare edit",
	(price) => {
		expect(perTokenToPerMillion(perMillionToPerToken(price))).toBe(price);
	},
);
