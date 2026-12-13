import { sseFrameData } from "./extract-sse-event-data.js";
import { mightBeCompleteJson } from "./might-be-complete-json.js";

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

/** Only dispatch an unterminated event when its JSON is complete. */
export function nextSseDataEvent(
	buffer: string,
	searchStart: number,
	onKeepalive?: (end: number) => void,
): SseDataEvent | null {
	let cursor = searchStart;
	while (cursor < buffer.length) {
		const end = buffer.indexOf("\n", cursor);
		if (!buffer.startsWith("data:", cursor)) {
			if (end === -1) {
				return null;
			}
			if (buffer[cursor] === ":" || end === cursor) {
				onKeepalive?.(end + 1);
			}
			cursor = end + 1;
			continue;
		}
		const lineEnd = end === -1 ? buffer.length : end;
		const candidate = buffer.slice(cursor + 5, lineEnd).trim();
		if (!candidate) {
			if (end === -1) {
				return null;
			}
			onKeepalive?.(end + 1);
			cursor = end + 1;
			continue;
		}
		const parsed = parseJsonCandidate(candidate, end === -1);
		if (parsed !== NOT_PARSED) {
			return toEvent(cursor, lineEnd, candidate, parsed);
		}
		if (end === -1) {
			return null;
		}
		const boundary = buffer.indexOf("\n\n", end);
		if (end === boundary) {
			return toEvent(cursor, end, candidate, NOT_PARSED);
		}
		const eventEnd = boundary === -1 ? buffer.length : boundary;
		const frame = buffer.slice(cursor, eventEnd);
		if (!frame.includes("\ndata:") && !frame.includes("\n:")) {
			const raw = frame.slice(5).trim();
			const rawJson = parseJsonCandidate(raw, boundary === -1);
			if (rawJson !== NOT_PARSED) {
				return toEvent(cursor, eventEnd, raw, rawJson);
			}
		}
		const data = sseFrameData(frame);
		const json = parseJsonCandidate(data, boundary === -1);
		if (boundary === -1 && json === NOT_PARSED) {
			return null;
		}
		return toEvent(cursor, eventEnd, data, json);
	}
	return null;
}
