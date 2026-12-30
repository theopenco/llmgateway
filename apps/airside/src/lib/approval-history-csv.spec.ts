import { describe, expect, it } from "vitest";

import { csvCell } from "./approval-history-csv";

describe("approval history CSV", () => {
	it("preserves commas, quotes and newlines inside one cell", () => {
		expect(csvCell('a, "b"\nc')).toBe('"a, ""b""\nc"');
	});

	it.each([
		"=1+1",
		"+1+1",
		"-1+1",
		"@SUM(1)",
		"  =1",
		"\ttext",
		"\rtext",
		"\ntext",
	])("neutralizes spreadsheet formulas and control characters: %j", (value) =>
		expect(csvCell(value)).toBe(`"'${value}"`),
	);
});
