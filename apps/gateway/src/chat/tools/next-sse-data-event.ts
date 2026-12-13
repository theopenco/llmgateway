import { mightBeCompleteJson } from "./might-be-complete-json.js";

const SSE_FIELD_PATTERN = /^[a-zA-Z_-]+:\s*/;

export interface SseDataEvent {
	/** Offset of the event's `data:` prefix in the buffer. */
	dataIndex: number;
	/** Offset where the event's data ends; the next scan starts here. */
	eventEnd: number;
	/** The trimmed data payload. */
	data: string;
	/** True when `parsed` holds `JSON.parse(data)` from the boundary check. */
	hasParsed: boolean;
	parsed: unknown;
}

const NOT_PARSED = Symbol("not-parsed");

// Parses a JSON object/array candidate, or returns NOT_PARSED. The boundary
// check and the caller need the same parse, so its result is handed back
// instead of parsing each event twice.
function parseJsonCandidate(candidate: string, scanBrackets: boolean): unknown {
	if (scanBrackets) {
		if (!mightBeCompleteJson(candidate)) {
			return NOT_PARSED;
		}
	} else {
		// A candidate that ends at a newline is almost always complete, so the
		// O(n) bracket scan is skipped; mightBeCompleteJson accepts every valid
		// object/array, so only the cheap first/last char check is kept.
		const first = candidate.charCodeAt(0);
		const last = candidate.charCodeAt(candidate.length - 1);
		if (
			!(first === 123 && last === 125) && // { }
			!(first === 91 && last === 93) // [ ]
		) {
			return NOT_PARSED;
		}
	}
	try {
		return JSON.parse(candidate);
	} catch {
		return NOT_PARSED;
	}
}

function toEvent(
	dataIndex: number,
	eventEnd: number,
	data: string,
	parsed: unknown,
): SseDataEvent {
	return parsed === NOT_PARSED
		? { dataIndex, eventEnd, data, hasParsed: false, parsed: undefined }
		: { dataIndex, eventEnd, data, hasParsed: true, parsed };
}

/**
 * Finds the next complete `data:` event in an SSE buffer at or after
 * `searchStart`, or returns null when the rest of the buffer holds no complete
 * event yet. An event ends at the next `\ndata:`, or at a newline when the
 * line is complete JSON or is followed by a blank line or another SSE field
 * (Anthropic sends `event:` lines between events).
 *
 * Like the loop it replaced, a line that is not complete JSON and is followed
 * by more text that is not an SSE field is treated as continuing to the end of
 * the buffer, so the returned data can be incomplete JSON (the caller's parse
 * then fails and logs it). A non-null result is not proof of completeness.
 */
export function nextSseDataEvent(
	buffer: string,
	searchStart: number,
	onKeepalive?: (end: number) => void,
): SseDataEvent | null {
	let cursor = searchStart;
	let dataIndex: number;
	while (true) {
		if (cursor === 0 && buffer.startsWith("data:")) {
			dataIndex = 0;
		} else {
			const newlineDataIndex = buffer.indexOf("\ndata:", cursor);
			if (newlineDataIndex === -1) {
				return null;
			}
			dataIndex = newlineDataIndex + 1;
		}
		cursor = dataIndex + 5;
		while (
			buffer[cursor] === " " ||
			buffer[cursor] === "\t" ||
			buffer[cursor] === "\r"
		) {
			cursor++;
		}
		if (buffer[cursor] !== "\n") {
			break;
		}
		onKeepalive?.(cursor + 1);
	}
	const dataStart = cursor;
	const nextEventIndex = buffer.indexOf("\ndata:", dataStart);
	if (
		nextEventIndex !== -1 &&
		nextEventIndex + "\ndata:".length < buffer.length
	) {
		const firstNewline = buffer.indexOf("\n", dataStart);
		if (firstNewline < nextEventIndex) {
			// SSE fields may sit between this line and the next event; end at the
			// first newline when the line is complete JSON.
			const candidate = buffer.slice(dataStart, firstNewline).trim();
			const parsed = parseJsonCandidate(candidate, false);
			if (parsed !== NOT_PARSED) {
				return toEvent(dataIndex, firstNewline, candidate, parsed);
			}
		}
		return toEvent(
			dataIndex,
			nextEventIndex,
			buffer.slice(dataStart, nextEventIndex).trim(),
			NOT_PARSED,
		);
	}

	const newlinePos = buffer.indexOf("\n", dataStart);
	if (newlinePos === -1) {
		// No newline yet: complete only if the tail is already valid JSON.
		if (dataStart >= buffer.length) {
			return null;
		}
		const candidate = buffer.slice(dataStart).trim();
		const parsed = parseJsonCandidate(candidate, true);
		if (parsed === NOT_PARSED) {
			return null;
		}
		return toEvent(dataIndex, buffer.length, candidate, parsed);
	}

	const candidate = buffer.slice(dataStart, newlinePos).trim();
	const parsed = parseJsonCandidate(candidate, false);
	if (parsed !== NOT_PARSED) {
		return toEvent(dataIndex, newlinePos, candidate, parsed);
	}
	if (newlinePos + 1 >= buffer.length) {
		// Newline at the end of the buffer: the event may continue.
		return null;
	}
	const rest = buffer.slice(newlinePos + 1);
	let trimStart = 0;
	while (trimStart < rest.length && rest[trimStart] === "\n") {
		trimStart++;
	}
	let endsHere: boolean;
	if (rest.startsWith("\n") || rest.startsWith("data:")) {
		endsHere = true;
	} else if (trimStart > 0) {
		const afterNewlines = rest.substring(trimStart);
		endsHere =
			afterNewlines.startsWith("event:") ||
			afterNewlines.startsWith("id:") ||
			afterNewlines.startsWith("retry:") ||
			SSE_FIELD_PATTERN.test(afterNewlines);
	} else {
		endsHere = SSE_FIELD_PATTERN.test(rest);
	}
	const eventEnd = endsHere ? newlinePos : buffer.length;
	return toEvent(
		dataIndex,
		eventEnd,
		endsHere ? candidate : buffer.slice(dataStart, eventEnd).trim(),
		NOT_PARSED,
	);
}
