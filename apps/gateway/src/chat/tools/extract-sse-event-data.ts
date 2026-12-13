export function normalizeSseLines(text: string) {
	return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export function createSseLineNormalizer() {
	let endedWithCr = false;
	return (chunk: string) => {
		if (!chunk) {
			return chunk;
		}
		const start = endedWithCr && chunk.startsWith("\n") ? 1 : 0;
		endedWithCr = chunk.endsWith("\r");
		return normalizeSseLines(chunk.slice(start));
	};
}

/**
 * Returns the non-empty `data:` payloads of every complete SSE event in the
 * buffer, in order. Comments, keepalives without data, and a trailing
 * incomplete event are skipped.
 */
export function extractSseEventData(buffer: string): string[] {
	const completeEvents = normalizeSseLines(buffer).split("\n\n");
	completeEvents.pop();

	const payloads: string[] = [];
	for (const eventChunk of completeEvents) {
		const eventData = eventChunk
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();

		if (eventData.length > 0) {
			payloads.push(eventData);
		}
	}

	return payloads;
}
