import { setImmediate } from "node:timers/promises";

import { getDocumentProxy } from "unpdf";

import {
	isPdfFile,
	MAX_KNOWLEDGE_PDF_BYTES,
	pdfTooLargeMessage,
} from "@llmgateway/shared/knowledge-file";

import { FileExtractError } from "./file-extract-error.js";

// Defensive cap mirroring the upload route's base64 limit, so the extractor
// stays safe even if called from a new code path without an upstream guard.
const MAX_EXTRACT_BYTES = 10_000_000;
const MAX_EXTRACT_CHARS = 500_000;
const MAX_PDF_PAGES = 2000;
const PDF_HEADER = "%PDF-";
// Some writers put bytes before the header; pdf.js looks this far for it.
const PDF_HEADER_SEARCH_BYTES = 1024;

export function hasPdfHeader(buffer: Buffer): boolean {
	return buffer.subarray(0, PDF_HEADER_SEARCH_BYTES).includes(PDF_HEADER);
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
				throw new FileExtractError(
					"too_much_text",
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
			// Lets the process answer other requests between pages.
			await setImmediate();
		}
		return parts.join("");
	} finally {
		// Also cancels a page that is still being read.
		await pdf.destroy();
	}
}

// Extract plain text from an uploaded knowledge base file. PDFs are parsed
// with unpdf (pdf.js), anything else is treated as UTF-8 text. Callers refuse
// unsupported files with knowledgeFileRefusal first.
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
		if (!hasPdfHeader(buffer)) {
			throw new FileExtractError(
				"invalid_pdf",
				`${name} is not a valid PDF file`,
			);
		}
		return await extractPdfText(name, buffer, maxChars);
	}

	return buffer.toString("utf8");
}
