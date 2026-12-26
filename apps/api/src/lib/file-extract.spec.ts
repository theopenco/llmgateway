import { extractText, getDocumentProxy } from "unpdf";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildPdf } from "@/testing-pdf.js";

import { extractFileText } from "./file-extract.js";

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

describe("extractFileText", () => {
	it("passes plain text through as UTF-8", async () => {
		const text = await extractFileText(
			"notes.txt",
			"text/plain",
			Buffer.from("hello world"),
		);
		expect(text).toBe("hello world");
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

	it.each([
		["no PDF header", "not a real pdf"],
		["a header past the first 1,024 bytes", `${" ".repeat(1020)}%PDF-1.4`],
	])("refuses %s without opening it", async (_label, content) => {
		await expect(extractPdf(Buffer.from(content))).rejects.toMatchObject({
			code: "invalid_pdf",
			message: "report.pdf is not a valid PDF file",
		});
		expect(pdfCalls.open).toBe(0);
	});

	it("opens a PDF whose header ends at byte 1,024", async () => {
		const pdf = Buffer.from(`${" ".repeat(1019)}%PDF-1.4`);

		await expect(extractPdf(pdf)).rejects.not.toHaveProperty("code");
		expect(pdfCalls.open).toBe(1);
	});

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
		await expect(extractPdf(pdf, 4)).rejects.toMatchObject({
			code: "too_much_text",
		});
	});

	it("closes the document when a later page fails", async () => {
		const pdf = buildPdf([["one"], ["two"], ["three"]]);
		const missingPage = Buffer.from(
			pdf.toString("latin1").replace("4 0 R 5 0 R 6 0 R", "4 0 R 0 0 R 6 0 R"),
			"latin1",
		);

		await expect(extractPdf(missingPage)).rejects.toThrow();
		expect(pdfCalls).toEqual({ open: 1, getPage: 2, destroy: 1 });
		expect(await extractPdf(pdf)).toBe("one two three");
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
