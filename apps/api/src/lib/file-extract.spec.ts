import ExcelJS from "exceljs";
import { extractText, getDocumentProxy } from "unpdf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { utils, write } from "xlsx";

import { buildPdf } from "@/testing-pdf.js";

import { ExtractedTextTooLongError, extractFileText } from "./file-extract.js";

import type * as Unpdf from "unpdf";

const pdfCalls = vi.hoisted(() => ({ open: 0, getPage: 0, destroy: 0 }));
const textItems = vi.hoisted(() => ({ read: 0 }));

// Counts calls on the real document.
vi.mock("unpdf", async (importOriginal) => {
	const actual = await importOriginal<typeof Unpdf>();
	return {
		...actual,
		getDocumentProxy: async (
			...args: Parameters<typeof actual.getDocumentProxy>
		) => {
			pdfCalls.open++;
			const pdf = await actual.getDocumentProxy(...args);
			const { getPage, destroy } = pdf;
			pdf.getPage = async (pageNumber: number) => {
				pdfCalls.getPage++;
				const page = await getPage.call(pdf, pageNumber);
				const { streamTextContent } = page;
				page.streamTextContent = (params?: object) =>
					streamTextContent.call(page, params).pipeThrough(
						new TransformStream({
							transform(chunk, controller) {
								textItems.read += chunk.items.length;
								controller.enqueue(chunk);
							},
						}),
					);
				return page;
			};
			pdf.destroy = () => {
				pdfCalls.destroy++;
				return destroy.call(pdf);
			};
			return pdf;
		},
	};
});

async function buildXlsx(
	sheetName: string,
	rows: (string | number)[][],
): Promise<Buffer> {
	const workbook = new ExcelJS.Workbook();
	const sheet = workbook.addWorksheet(sheetName);
	sheet.addRows(rows);
	return Buffer.from(await workbook.xlsx.writeBuffer());
}

describe("extractFileText", () => {
	it("passes plain text through as UTF-8", async () => {
		const text = await extractFileText(
			"notes.txt",
			"text/plain",
			Buffer.from("hello world"),
		);
		expect(text).toBe("hello world");
	});

	it("converts spreadsheet sheets to CSV with sheet headers", async () => {
		const buffer = await buildXlsx("Team", [
			["name", "role"],
			["Ada", "engineer"],
		]);

		const text = await extractFileText(
			"team.xlsx",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			buffer,
		);
		expect(text).toContain("# Team");
		expect(text).toContain("name,role");
		expect(text).toContain("Ada,engineer");
	});

	it("quotes CSV fields containing commas", async () => {
		const buffer = await buildXlsx("Places", [
			["city", "country"],
			["Lund, Skåne", "Sweden"],
		]);

		const text = await extractFileText(
			"places.xlsx",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			buffer,
		);
		expect(text).toContain('"Lund, Skåne",Sweden');
	});

	it("extracts a legacy binary XLS workbook with multiple sheets", async () => {
		const workbook = utils.book_new();
		utils.book_append_sheet(
			workbook,
			utils.aoa_to_sheet([
				["name", "value"],
				["Lund, Skåne", 42],
			]),
			"Places",
		);
		utils.book_append_sheet(
			workbook,
			utils.aoa_to_sheet([["second sheet"]]),
			"Notes",
		);
		const buffer: Buffer = write(workbook, {
			type: "buffer",
			bookType: "biff8",
		});
		const text = await extractFileText(
			"places.xls",
			"application/vnd.ms-excel",
			buffer,
		);
		expect(text).toContain('# Places\nname,value\n"Lund, Skåne",42');
		expect(text).toContain("# Notes\nsecond sheet");
	});

	it("ignores a forged XLS sheet range", async () => {
		const workbook = utils.book_new();
		utils.book_append_sheet(
			workbook,
			utils.aoa_to_sheet([["name"], ["Ada"]]),
			"Forged",
		);
		const buffer: Buffer = write(workbook, {
			type: "buffer",
			bookType: "biff8",
		});
		// Patch the DIMENSIONS record (0x0200, 14 bytes) to claim 4.29 billion
		// rows by 256 columns, as a hand-forged file would.
		const dimensions = buffer.indexOf(Buffer.from([0x00, 0x02, 0x0e, 0x00]));
		buffer.writeUInt32LE(0xffffffff, dimensions + 8);
		buffer.writeUInt16LE(256, dimensions + 14);

		const start = performance.now();
		const text = await extractFileText(
			"forged.xls",
			"application/vnd.ms-excel",
			buffer,
		);
		expect(performance.now() - start).toBeLessThan(2000);
		expect(text).toBe("# Forged\nname\nAda");
	});

	it("stops a sparse XLS sheet at the text cap instead of padding it", async () => {
		const sheet = utils.aoa_to_sheet([["first"]]);
		sheet.A60000 = { t: "s", v: "far away" };
		sheet["!ref"] = "A1:A60000";
		const workbook = utils.book_new();
		utils.book_append_sheet(workbook, sheet, "Sparse");
		const buffer: Buffer = write(workbook, {
			type: "buffer",
			bookType: "biff8",
		});

		await expect(
			extractFileText("sparse.xls", "application/vnd.ms-excel", buffer, 1000),
		).rejects.toThrow(ExtractedTextTooLongError);
	});

	it("stops a sparse XLSX sheet at the cap without building every row", async () => {
		const workbook = new ExcelJS.Workbook();
		const sheet = workbook.addWorksheet("Sparse");
		sheet.getCell("A1").value = "first";
		sheet.getCell("A1048576").value = "last";
		const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
		// Each Row object ExcelJS materialises goes through getRow.
		const getRow = vi.spyOn(Object.getPrototypeOf(sheet), "getRow");

		await expect(
			extractFileText(
				"sparse.xlsx",
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				buffer,
			),
		).rejects.toThrow(ExtractedTextTooLongError);
		expect(getRow.mock.calls.length).toBeLessThan(10);
		getRow.mockRestore();
	});

	it("keeps empty rows and cells between present XLSX values", async () => {
		const workbook = new ExcelJS.Workbook();
		const sheet = workbook.addWorksheet("Gaps");
		sheet.getCell("A1").value = "a";
		sheet.getCell("C1").value = "c";
		sheet.getCell("B3").value = "b";
		const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

		expect(
			await extractFileText(
				"gaps.xlsx",
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				buffer,
			),
		).toBe("# Gaps\na,,c\n,,\n,b,");
	});

	it("rejects unreadable spreadsheet data", async () => {
		await expect(
			extractFileText(
				"legacy.xls",
				"application/vnd.ms-excel",
				Buffer.from("not a real spreadsheet"),
			),
		).rejects.toThrow();
	});

	it("rejects buffers over the extraction size cap", async () => {
		await expect(
			extractFileText("huge.txt", "text/plain", Buffer.alloc(10_000_001, 97)),
		).rejects.toThrow(/too large/);
	});

	it("extracts a malformed PDF without logging pdf.js warnings", async () => {
		// A bad startxref offset and an undeclared font: pdf.js recovers from both but
		// warns "Indexing all PDF objects" and 'Font "F1" is not available'.
		const stream = "BT /F1 12 Tf 72 712 Td (Hello PDF) Tj ET";
		const pdf = Buffer.from(
			[
				"%PDF-1.4",
				"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
				"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
				"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >> endobj",
				`4 0 obj << /Length ${stream.length} >> stream`,
				stream,
				"endstream endobj",
				"trailer << /Root 1 0 R >>",
				"startxref",
				"99999",
				"%%EOF",
			].join("\n"),
		);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const text = await extractFileText("broken.pdf", "application/pdf", pdf);
			expect(text).toContain("Hello PDF");
			expect([...log.mock.calls, ...warn.mock.calls]).toEqual([]);
		} finally {
			log.mockRestore();
			warn.mockRestore();
		}
	});

	it("rejects invalid PDF data", async () => {
		await expect(
			extractFileText(
				"broken.pdf",
				"application/pdf",
				Buffer.from("not a real pdf"),
			),
		).rejects.toThrow();
	});
});

describe("extractFileText workbook lookups", () => {
	const globals = [Object, Object.prototype];
	const ownKeys = () => globals.map((target) => Reflect.ownKeys(target));

	// Restore after a failure, so it does not carry over to other tests.
	const before = ownKeys();
	afterEach(() => {
		globals.forEach((target, index) => {
			for (const key of Reflect.ownKeys(target)) {
				if (!before[index].includes(key)) {
					Reflect.deleteProperty(target, key);
				}
			}
		});
	});

	it("keeps sheet name lookups inside the workbook", async () => {
		const workbook = new ExcelJS.Workbook();
		workbook.addWorksheet("constructor").addRow(["total", 42]);
		workbook.definedNames.add("constructor!$A$1:$B$1", "Totals");
		const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

		const text = await extractFileText("totals.xlsx", "", buffer);

		expect(text).toBe("# constructor\ntotal,42");
		expect(ownKeys()).toEqual(before);
	});

	it("keeps formatting rule lookups inside the workbook", async () => {
		const workbook = new ExcelJS.Workbook();
		const sheet = workbook.addWorksheet("Rules");
		sheet.addRow(["total", 42]);
		sheet.addConditionalFormatting({
			ref: "A1:A1",
			rules: [
				{ type: "expression", priority: 1, formulae: ["TRUE"], style: {} },
			],
		});
		const iconRule: ExcelJS.IconSetRuleType & { x14Id: string } = {
			type: "iconSet",
			iconSet: "3Triangles",
			priority: 2,
			// The writer assigns a random id; keep this one instead.
			get x14Id() {
				return "constructor";
			},
			set x14Id(_id) {},
			cfvo: [
				{ type: "percent", value: 0 },
				{ type: "percent", value: 33 },
				{ type: "percent", value: 67 },
			],
		};
		sheet.addConditionalFormatting({ ref: "B1:B1", rules: [iconRule] });
		const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

		const text = await extractFileText("rules.xlsx", "", buffer);

		expect(text).toBe("# Rules\ntotal,42");
		expect(ownKeys()).toEqual(before);
	});
});

describe("extractFileText PDF limits", () => {
	const extractPdf = (buffer: Buffer, maxChars?: number) =>
		extractFileText("report.pdf", "application/pdf", buffer, maxChars);

	const padTo = (size: number, buffer: Buffer) =>
		Buffer.concat([buffer, Buffer.alloc(size - buffer.length, "\n")]);

	beforeEach(() => {
		Object.assign(pdfCalls, { open: 0, getPage: 0, destroy: 0 });
		textItems.read = 0;
	});

	it("reads a PDF at the size limit", async () => {
		const pdf = padTo(5_000_000, buildPdf([["hello"]]));

		expect(await extractPdf(pdf)).toBe("hello");
	});

	it.each([
		["report.pdf", "application/octet-stream"],
		["report", "application/pdf"],
	])(
		"refuses a PDF over the size limit without opening it: %s, %s",
		async (name, mimeType) => {
			const pdf = padTo(5_000_001, buildPdf([["hello"]]));

			await expect(extractFileText(name, mimeType, pdf)).rejects.toMatchObject({
				code: "too_large",
				message: `${name} is too large. PDFs can be up to 5 MB. Split it or upload the text.`,
			});
			expect(pdfCalls.open).toBe(0);
		},
	);

	it("keeps the general size limit for a text file", async () => {
		const text = "a".repeat(6_000_000);

		expect(
			await extractFileText("notes.txt", "text/plain", Buffer.from(text)),
		).toBe(text);
	});

	it("joins pages and lines with single spaces", async () => {
		const pdf = buildPdf([["First  line", "second line "], [], ["Page three"]]);

		expect(await extractPdf(pdf)).toBe("First line second line Page three");
		expect(pdfCalls).toEqual({ open: 1, getPage: 3, destroy: 1 });
	});

	it("returns the same text as unpdf's extractText", async () => {
		const pdf = buildPdf([
			["  Leading", "", "a\tb", "trailing  "],
			["  "],
			[" next page", "end "],
		]);
		const document = await getDocumentProxy(new Uint8Array(pdf));
		const { text } = await extractText(document, { mergePages: true });

		expect(await extractPdf(pdf)).toBe(text);
	});

	it("reads a PDF at the page limit", async () => {
		const text = await extractPdf(
			buildPdf(Array.from({ length: 2000 }, () => ["x"])),
		);

		expect(text).toBe(Array.from({ length: 2000 }, () => "x").join(" "));
	});

	it("refuses a PDF over the page limit without requesting a page", async () => {
		await expect(
			extractPdf(buildPdf(Array.from({ length: 2001 }, () => ["x"]))),
		).rejects.toMatchObject({
			code: "too_many_pages",
			message:
				"report.pdf has too many pages (max 2,000). Split it into smaller PDFs.",
		});
		expect(pdfCalls).toEqual({ open: 1, getPage: 0, destroy: 1 });
	});

	it("stops at the text limit without requesting the next page", async () => {
		await expect(
			extractPdf(buildPdf([["more than ten characters"], ["second"]]), 10),
		).rejects.toMatchObject({
			code: "too_much_text",
			message: "report.pdf has too much text to index (max 10 characters)",
		});
		expect(pdfCalls).toEqual({ open: 1, getPage: 1, destroy: 1 });
	});

	it("stops at the text limit inside a long page", async () => {
		const lines = Array.from({ length: 900 }, (_, i) => `line ${i}`);

		await extractPdf(buildPdf([lines]));
		const allItems = textItems.read;
		textItems.read = 0;
		pdfCalls.getPage = 0;

		await expect(extractPdf(buildPdf([lines]), 10)).rejects.toMatchObject({
			code: "too_much_text",
		});
		expect(pdfCalls.getPage).toBe(1);
		expect(textItems.read).toBeLessThan(allItems / 2);
	});

	it("counts collapsed text towards the limit", async () => {
		const pdf = buildPdf([["a     b"], ["c"]]);

		expect(await extractPdf(pdf, 5)).toBe("a b c");
		await expect(extractPdf(pdf, 4)).rejects.toThrow(ExtractedTextTooLongError);
	});

	it("keeps parallel extractions apart", async () => {
		const results = await Promise.allSettled([
			extractPdf(buildPdf([["one"], ["two"]])),
			extractPdf(buildPdf([["too long for the limit"]]), 5),
			extractPdf(buildPdf([["three"], ["four"]])),
		]);

		expect(results).toMatchObject([
			{ status: "fulfilled", value: "one two" },
			{ status: "rejected", reason: { code: "too_much_text" } },
			{ status: "fulfilled", value: "three four" },
		]);
	});
});
