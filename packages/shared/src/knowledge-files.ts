/** Largest PDF a project's knowledge base accepts, in bytes of the file. */
export const MAX_KNOWLEDGE_PDF_BYTES = 5_000_000;

export const MAX_KNOWLEDGE_PDF_SIZE_LABEL = `${MAX_KNOWLEDGE_PDF_BYTES / 1_000_000} MB`;

export function isPdfFile(name: string, mimeType?: string | null) {
	return mimeType === "application/pdf" || name.toLowerCase().endsWith(".pdf");
}

export function pdfTooLargeMessage(name: string) {
	return `${name} is too large. PDFs can be up to ${MAX_KNOWLEDGE_PDF_SIZE_LABEL}. Split it or upload the text.`;
}
