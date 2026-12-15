import { describe, expect, it } from "vitest";

import { formatCredits } from "./format-credits";

describe("formatCredits", () => {
	it.each([
		[0, "0.00"],
		[5.1, "5.10"],
		[0.12345, "0.1235"],
		[0.0001, "0.0001"],
		[0.00001, "0.00001"],
		[-0.00001, "-0.00001"],
		[1e-8, "0.00000001"],
	] as const)(
		"shows %s without hiding a nonzero balance",
		(value, expected) => {
			expect(formatCredits(value)).toBe(expected);
		},
	);
});
