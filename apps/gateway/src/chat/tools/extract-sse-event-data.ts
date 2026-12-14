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
	return completeEvents.map(sseFrameData).filter(Boolean);
}

export function sseFrameData(frame: string): string {
	if (!frame.includes("\n")) {
		return frame.startsWith("data:") ? frame.slice(5).trim() : "";
	}
	return frame
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trimStart())
		.join("\n")
		.trim();
}

export function* bufferedSseData(text: string) {
	const fields: string[] = [];
	for (const line of normalizeSseLines(text).split("\n")) {
		if (line && !line.startsWith("data:")) {
			continue;
		}
		const value = line.slice(5).trim();
		const last = fields.at(-1);
		const nested =
			last?.endsWith(":") || last?.endsWith("[") || last?.endsWith(",");
		const startsRecord =
			!nested && (value.startsWith("{") || value.startsWith("["));
		if (fields.length && (!line || value === "[DONE]" || startsRecord)) {
			yield* bufferedPayloads(fields);
			fields.length = 0;
		}
		if (value && value !== "[DONE]") {
			fields.push(value);
		}
	}
	yield* bufferedPayloads(fields);
}

function bufferedPayloads(fields: string[]): string[] {
	if (fields.length < 2) {
		return fields;
	}
	const joined = fields.join("\n");
	const hasStandaloneCandidate = fields.some(
		(field) =>
			(field.startsWith("{") && field.endsWith("}")) ||
			(field.startsWith("[") && field.endsWith("]")),
	);
	if (hasStandaloneCandidate) {
		try {
			JSON.parse(joined);
		} catch {
			return fields;
		}
	}
	return [joined];
}

export function getStreamError(event: unknown): Record<string, unknown> | null {
	if (!event || typeof event !== "object") {
		return null;
	}
	const payload = event as Record<string, unknown>;
	if (payload.error && typeof payload.error === "object") {
		return payload.error as Record<string, unknown>;
	}
	if (payload.type === "response.failed") {
		const response = payload.response;
		if (
			response &&
			typeof response === "object" &&
			"error" in response &&
			response.error &&
			typeof response.error === "object"
		) {
			return response.error as Record<string, unknown>;
		}
		return payload;
	}
	return payload.type === "error" ? payload : null;
}
