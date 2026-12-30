import { describe, expect, it } from "vitest";

import { approvalHistoryCsv, csvCell, csvRow } from "./approval-history-csv";

describe("approval history CSV", () => {
	it("prefixes UTF-8 bytes with the marker Excel expects", async () => {
		const file = approvalHistoryCsv([csvRow(["Équipe"])]);
		expect([...new Uint8Array(await file.arrayBuffer()).slice(0, 3)]).toEqual([
			0xef, 0xbb, 0xbf,
		]);
		expect(await file.text()).toBe('"Équipe"\r\n');
	});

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
