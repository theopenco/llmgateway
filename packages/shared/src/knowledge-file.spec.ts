import { describe, expect, it } from "vitest";

import {
	isPdfFile,
	knowledgeFileRefusal,
	pdfTooLargeMessage,
	SPREADSHEET_REFUSAL,
	UNSUPPORTED_FILE_REFUSAL,
} from "./knowledge-file.js";

const legacyHeader = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

describe("knowledgeFileRefusal", () => {
	it.each(["xlsx", "XLS", "xlsm", "xlsb", "xltx", "xltm", "ods"])(
		"refuses a .%s name",
		(extension) => {
			expect(knowledgeFileRefusal(`a.${extension}`, "text/plain")).toBe(
				SPREADSHEET_REFUSAL,
			);
		},
	);

	it.each([
		"application/vnd.ms-excel",
		"Application/VND.MS-Excel; charset=binary",
		"application/vnd.ms-excel.sheet.macroEnabled.12",
		"application/vnd.ms-excel.sheet.binary.macroEnabled.12",
		"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		"application/vnd.openxmlformats-officedocument.spreadsheetml.template",
		"application/vnd.oasis.opendocument.spreadsheet",
		"application/msexcel",
		"application/x-msexcel",
		"application/x-excel",
		"application/excel",
		"application/xls",
		"application/x-xls",
	])("refuses the mime type %s, except for CSV and TSV names", (mimeType) => {
		expect(knowledgeFileRefusal("report", mimeType)).toBe(SPREADSHEET_REFUSAL);
		expect(knowledgeFileRefusal("a.CSV", mimeType)).toBeUndefined();
		expect(knowledgeFileRefusal("a.tsv", mimeType)).toBeUndefined();
	});

	it.each([
		["a.pdf", "application/pdf"],
		["xlsx", "text/plain"],
		["a.xlsx.txt", "text/plain"],
		["a.json", "application/json"],
		["a.bin", "application/octet-stream"],
	])("takes %s sent as %s", (name, mimeType) => {
		expect(
			knowledgeFileRefusal(name, mimeType, new TextEncoder().encode("xl/ PK")),
		).toBeUndefined();
	});

	it("tells a workbook from another zip by its folder name", () => {
		const zip = (text: string) => new TextEncoder().encode(`PK\x03\x04${text}`);
		expect(knowledgeFileRefusal("a", "", zip("xx xl/workbook.xml"))).toBe(
			SPREADSHEET_REFUSAL,
		);
		expect(knowledgeFileRefusal("a", "", zip("word/a.xml xl"))).toBe(
			UNSUPPORTED_FILE_REFUSAL,
		);
	});

	it("names a legacy Office file a spreadsheet only when the type says so", () => {
		const bytes = new Uint8Array(legacyHeader);
		expect(knowledgeFileRefusal("a.txt", "text/plain", bytes)).toBe(
			UNSUPPORTED_FILE_REFUSAL,
		);
		expect(
			knowledgeFileRefusal("a.csv", "application/vnd.ms-excel", bytes),
		).toBe(SPREADSHEET_REFUSAL);
	});

	it("takes files shorter than a header", () => {
		expect(
			knowledgeFileRefusal("a.txt", "text/plain", new Uint8Array([0x50])),
		).toBeUndefined();
		expect(
			knowledgeFileRefusal("a.txt", "text/plain", new Uint8Array()),
		).toBeUndefined();
	});
});

describe("PDF limits", () => {
	it.each([
		["report.PDF", undefined, true],
		["report", "application/pdf", true],
		["report.pdf.txt", "text/plain", false],
	])("tells whether %s sent as %s is a PDF", (name, mimeType, expected) => {
		expect(isPdfFile(name, mimeType)).toBe(expected);
	});

	it("names the size limit", () => {
		expect(pdfTooLargeMessage("report.pdf")).toBe(
			"report.pdf is too large. PDFs can be up to 5 MB. Split it or upload the text.",
		);
	});
});
