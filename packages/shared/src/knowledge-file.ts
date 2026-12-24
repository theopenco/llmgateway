export const SPREADSHEET_REFUSAL =
	"Spreadsheets are not supported. Export the sheet as CSV and upload that.";
export const UNSUPPORTED_FILE_REFUSAL =
	"This file type is not supported. Upload a PDF, CSV or text file.";

const SPREADSHEET_NAME = /\.(xlsx|xls|xlsm|xlsb|xltx|xltm|ods)$/i;
const CSV_NAME = /\.(csv|tsv)$/i;
const SPREADSHEET_MIME_TYPE =
	/^application\/(vnd\.ms-excel|vnd\.openxmlformats-officedocument\.spreadsheetml|vnd\.oasis\.opendocument\.spreadsheet|(x-)?(ms-?)?excel|(x-)?xls$)/i;

const ZIP_HEADER = [0x50, 0x4b, 0x03, 0x04];
const LEGACY_OFFICE_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
// "xl/", the folder every Excel workbook keeps its parts in.
const WORKBOOK_FOLDER = [0x78, 0x6c, 0x2f];

function matchesAt(bytes: Uint8Array, expected: number[], offset: number) {
	return expected.every((byte, index) => bytes[offset + index] === byte);
}

function includesBytes(bytes: Uint8Array, expected: number[]) {
	let offset = bytes.indexOf(expected[0]);
	while (offset !== -1) {
		if (matchesAt(bytes, expected, offset)) {
			return true;
		}
		offset = bytes.indexOf(expected[0], offset + 1);
	}
	return false;
}

/**
 * Why a chat project does not take a file, or undefined when it does. Call it
 * without bytes first, then with them before anything reads the file: it only
 * compares bytes and never unpacks or parses them.
 */
export function knowledgeFileRefusal(
	name: string,
	mimeType: string,
	bytes?: Uint8Array,
): string | undefined {
	const trimmedName = name.trim();
	const spreadsheetName = SPREADSHEET_NAME.test(trimmedName);
	const spreadsheetMimeType = SPREADSHEET_MIME_TYPE.test(
		mimeType.split(";")[0].trim(),
	);
	// Windows browsers send CSV files with an Excel mime type.
	if (spreadsheetName || (spreadsheetMimeType && !CSV_NAME.test(trimmedName))) {
		return SPREADSHEET_REFUSAL;
	}
	if (!bytes) {
		return undefined;
	}
	if (matchesAt(bytes, LEGACY_OFFICE_HEADER, 0)) {
		// The header is the same for Excel and Word files.
		return spreadsheetMimeType ? SPREADSHEET_REFUSAL : UNSUPPORTED_FILE_REFUSAL;
	}
	if (matchesAt(bytes, ZIP_HEADER, 0)) {
		return includesBytes(bytes, WORKBOOK_FOLDER)
			? SPREADSHEET_REFUSAL
			: UNSUPPORTED_FILE_REFUSAL;
	}
	return undefined;
}

/** Largest PDF a project's knowledge base accepts, in bytes of the file. */
export const MAX_KNOWLEDGE_PDF_BYTES = 5_000_000;

export const MAX_KNOWLEDGE_PDF_SIZE_LABEL = `${MAX_KNOWLEDGE_PDF_BYTES / 1_000_000} MB`;

export function isPdfFile(name: string, mimeType?: string | null) {
	return mimeType === "application/pdf" || name.toLowerCase().endsWith(".pdf");
}

export function pdfTooLargeMessage(name: string) {
	return `${name} is too large. PDFs can be up to ${MAX_KNOWLEDGE_PDF_SIZE_LABEL}. Split it or upload the text.`;
}
