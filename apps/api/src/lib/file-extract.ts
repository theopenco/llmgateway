import ExcelJS from "exceljs";
import { getDocumentProxy } from "unpdf";
import { read, utils } from "xlsx";

import {
	isPdfFile,
	MAX_KNOWLEDGE_PDF_BYTES,
	pdfTooLargeMessage,
} from "@llmgateway/shared/knowledge-files";

import { FileExtractError } from "./file-extract-error.js";

import type { WorkSheet } from "xlsx";

// Defensive cap mirroring the upload route's base64 limit, so the extractor
// stays safe even if called from a new code path without an upstream guard.
const MAX_EXTRACT_BYTES = 10_000_000;
const MAX_EXTRACT_CHARS = 500_000;
const MAX_PDF_PAGES = 2000;

function isSpreadsheet(name: string, mimeType: string) {
	const lower = name.toLowerCase();
	return (
		lower.endsWith(".xlsx") ||
		lower.endsWith(".xls") ||
		mimeType === "application/vnd.ms-excel" ||
		mimeType ===
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	);
}

// Quote a CSV field when it contains a delimiter, quote, or newline, doubling
// any embedded quotes — matching standard CSV escaping.
function csvEscape(value: string) {
	if (/[",\n\r]/.test(value)) {
		return `"${value.replace(/"/g, '""')}"`;
	}
	return value;
}

export class ExtractedTextTooLongError extends FileExtractError {
	public constructor(message: string) {
		super("too_much_text", message);
	}
}

// Counts characters as rows are built, so a spreadsheet whose declared size
// is far larger than its contents stops at the caller's text cap instead of
// padding out millions of empty cells first.
function createCharBudget(name: string, maxChars: number) {
	let used = 0;
	return (chars: number) => {
		used += chars;
		if (used > maxChars) {
			throw new ExtractedTextTooLongError(
				`${name} has too much text to index (max ${maxChars} characters)`,
			);
		}
	};
}

// Walks only the rows and cells stored in the file and charges the empty
// padding between them before building it, so a sheet with a cell at the last
// row throws at the cap instead of materialising every row in between.
function sheetToCsv(
	worksheet: ExcelJS.Worksheet,
	charge: (chars: number) => void,
) {
	const columnCount = worksheet.columnCount;
	const emptyRow = ",".repeat(Math.max(0, columnCount - 1));
	const lines: string[] = [];
	let lastRow = 0;
	worksheet.eachRow((row, rowNumber) => {
		const gap = rowNumber - lastRow - 1;
		charge(gap * (emptyRow.length + 1));
		for (let i = 0; i < gap; i++) {
			lines.push(emptyRow);
		}
		lastRow = rowNumber;
		const cells: string[] = [];
		row.eachCell((cell, col) => {
			charge(col - cells.length - 1);
			while (cells.length < col - 1) {
				cells.push("");
			}
			const text = csvEscape(cell.text ?? "");
			charge(text.length + 1);
			cells.push(text);
		});
		charge(Math.max(0, columnCount - cells.length));
		while (cells.length < columnCount) {
			cells.push("");
		}
		lines.push(cells.join(","));
	});
	return lines.join("\n");
}

// A legacy sheet's declared range (DIMENSIONS) is not trusted: only the cells
// actually stored in the file are read.
function xlsSheetToCsv(sheet: WorkSheet, charge: (chars: number) => void) {
	const rows = new Map<number, Map<number, string>>();
	let maxCol = -1;
	let lastRow = -1;
	for (const address of Object.keys(sheet)) {
		if (address.startsWith("!")) {
			continue;
		}
		const { r, c } = utils.decode_cell(address);
		const text = utils.format_cell(sheet[address]);
		let row = rows.get(r);
		if (!row) {
			row = new Map();
			rows.set(r, row);
		}
		row.set(c, text);
		maxCol = Math.max(maxCol, c);
		lastRow = Math.max(lastRow, r);
	}
	const lines: string[] = [];
	for (let r = 0; r <= lastRow; r++) {
		const row = rows.get(r);
		const cells: string[] = [];
		for (let c = 0; c <= maxCol; c++) {
			const cell = csvEscape(row?.get(c) ?? "");
			charge(cell.length + 1);
			cells.push(cell);
		}
		lines.push(cells.join(","));
	}
	return lines.join("\n");
}

// Reads one page at a time, so extraction ends at the first limit it reaches.
// Pages are joined with a newline and every whitespace run becomes one space.
async function extractPdfText(name: string, buffer: Buffer, maxChars: number) {
	// verbosity 0 (VerbosityLevel.ERRORS): pdf.js logs recoverable parse
	// warnings for malformed uploads ("Indexing all PDF objects", missing
	// fonts) that surface as production error alerts.
	const pdf = await getDocumentProxy(new Uint8Array(buffer), { verbosity: 0 });
	try {
		if (pdf.numPages > MAX_PDF_PAGES) {
			throw new FileExtractError(
				"too_many_pages",
				`${name} has too many pages (max ${MAX_PDF_PAGES.toLocaleString("en-US")}). Split it into smaller PDFs.`,
			);
		}

		const parts: string[] = [];
		let length = 0;
		let endsWithSpace = false;
		const append = (raw: string) => {
			let text = raw.replace(/\s+/g, " ");
			if (endsWithSpace && text.startsWith(" ")) {
				text = text.slice(1);
			}
			if (!text) {
				return;
			}
			endsWithSpace = text.endsWith(" ");
			// PDF text can hold NUL characters, which are not indexed.
			text = text.replaceAll("\0", "");
			length += text.length;
			if (length > maxChars) {
				throw new ExtractedTextTooLongError(
					`${name} has too much text to index (max ${maxChars} characters)`,
				);
			}
			parts.push(text);
		};

		for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
			if (pageNumber > 1) {
				append("\n");
			}
			const page = await pdf.getPage(pageNumber);
			const reader = page.streamTextContent().getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				for (const item of value.items) {
					if ("str" in item) {
						append(item.hasEOL ? `${item.str}\n` : item.str);
					}
				}
			}
			page.cleanup();
		}
		return parts.join("");
	} finally {
		// Also cancels a page that is still being read.
		await pdf.destroy();
	}
}

// Extract plain text from an uploaded knowledge base file. PDFs are parsed
// with unpdf (pdf.js), spreadsheets are converted sheet-by-sheet to CSV, and
// anything else is treated as UTF-8 text.
export async function extractFileText(
	name: string,
	mimeType: string,
	buffer: Buffer,
	maxChars = MAX_EXTRACT_CHARS,
): Promise<string> {
	const isPdf = isPdfFile(name, mimeType);
	if (isPdf && buffer.length > MAX_KNOWLEDGE_PDF_BYTES) {
		throw new FileExtractError("too_large", pdfTooLargeMessage(name));
	}
	if (buffer.length > MAX_EXTRACT_BYTES) {
		throw new Error(`${name} is too large to extract`);
	}

	if (isPdf) {
		return await extractPdfText(name, buffer, maxChars);
	}

	if (isSpreadsheet(name, mimeType)) {
		const charge = createCharBudget(name, maxChars);
		if (buffer.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) {
			const workbook = read(buffer, { type: "buffer" });
			return workbook.SheetNames.map(
				(sheetName) =>
					`# ${sheetName}\n${xlsSheetToCsv(workbook.Sheets[sheetName]!, charge)}`,
			).join("\n\n");
		}
		const workbook = new ExcelJS.Workbook();
		// exceljs's bundled types declare `Buffer extends ArrayBuffer`, which is
		// incompatible with Node's Buffer type; the loader accepts a Node Buffer
		// at runtime, so cast for the type checker only.
		await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
		return workbook.worksheets
			.map(
				(worksheet) => `# ${worksheet.name}\n${sheetToCsv(worksheet, charge)}`,
			)
			.join("\n\n");
	}

	return buffer.toString("utf8");
}
