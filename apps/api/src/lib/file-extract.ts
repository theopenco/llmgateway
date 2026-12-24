import { extractText, getDocumentProxy } from "unpdf";

// Defensive cap mirroring the upload route's base64 limit, so the extractor
// stays safe even if called from a new code path without an upstream guard.
const MAX_EXTRACT_BYTES = 10_000_000;
const PDF_HEADER = "%PDF-";
// Some writers put bytes before the header; pdf.js looks this far for it.
const PDF_HEADER_SEARCH_BYTES = 1024;

function isPdf(name: string, mimeType: string) {
	return mimeType === "application/pdf" || name.toLowerCase().endsWith(".pdf");
}

export class InvalidPdfError extends Error {}

// Extract plain text from an uploaded knowledge base file. PDFs are parsed
// with unpdf (pdf.js), anything else is treated as UTF-8 text. Callers refuse
// unsupported files with knowledgeFileRefusal first.
export async function extractFileText(
	name: string,
	mimeType: string,
	buffer: Buffer,
): Promise<string> {
	if (buffer.length > MAX_EXTRACT_BYTES) {
		throw new Error(`${name} is too large to extract`);
	}

	if (isPdf(name, mimeType)) {
		if (!buffer.subarray(0, PDF_HEADER_SEARCH_BYTES).includes(PDF_HEADER)) {
			throw new InvalidPdfError(`${name} is not a valid PDF file`);
		}
		// verbosity 0 (VerbosityLevel.ERRORS): pdf.js logs recoverable parse
		// warnings for malformed uploads ("Indexing all PDF objects", missing
		// fonts) that surface as production error alerts.
		const pdf = await getDocumentProxy(new Uint8Array(buffer), {
			verbosity: 0,
		});
		const { text } = await extractText(pdf, { mergePages: true });
		return text;
	}

	return buffer.toString("utf8");
}
