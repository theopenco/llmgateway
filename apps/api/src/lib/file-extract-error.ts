export type FileExtractErrorCode =
	"too_large" | "invalid_pdf" | "too_many_pages" | "too_much_text";

// A refusal whose message is meant for the customer.
export class FileExtractError extends Error {
	public constructor(
		public readonly code: FileExtractErrorCode,
		message: string,
	) {
		super(message);
	}
}
