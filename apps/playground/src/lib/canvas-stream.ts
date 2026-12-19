// The canvas spec streams as plain text after a 200, so a failure that comes
// after the first chunk travels in the body: this marker, then the message.
// A JSON spec never contains a raw NUL.
const FAILURE_MARKER = "\u0000";

export function canvasStreamFailure(message: string): string {
	return `${FAILURE_MARKER}${message}`;
}

/** Splits streamed canvas text into the spec and the failure message, if any. */
export function readCanvasStream(text: string): {
	spec: string;
	failure?: string;
} {
	const at = text.indexOf(FAILURE_MARKER);
	if (at === -1) {
		return { spec: text };
	}
	return {
		spec: text.slice(0, at),
		failure: text.slice(at + FAILURE_MARKER.length),
	};
}
