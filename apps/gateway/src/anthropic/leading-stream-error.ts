import { INTERNAL_STREAM_ERROR_STATUS_FIELD } from "@/lib/error-response.js";

// The internal /v1/chat/completions hop answers a streaming request with HTTP
// 200 right away and only then calls the provider, so an upstream 4xx arrives
// as its first SSE event. Anthropic returns such errors as a plain HTTP 4xx
// before any stream starts, and clients such as Claude Code rely on that
// status. /v1/messages therefore reads the hop up to its first event before
// committing to a stream, waiting at most this long so a slow first token does
// not hold back the response headers.
export const LEADING_STREAM_ERROR_WAIT_MS = 10_000;

export type LeadingStreamResult =
	| {
			kind: "error";
			status: number;
			/** The hop's error event payload, without the internal status field. */
			event: Record<string, unknown>;
	  }
	| { kind: "stream"; body: ReadableStream<Uint8Array> };

type FirstEvent =
	| { kind: "pending" }
	| { kind: "stream" }
	| { kind: "error"; status: number; event: Record<string, unknown> };

// Inspects the complete lines read so far for the first SSE event that carries
// data. Comment lines (the hop's `: ping` keepalive) are skipped.
export function inspectFirstEvent(text: string): FirstEvent {
	let eventType: string | null = null;
	const lines = text.split("\n");
	// The last element is an unterminated line, still being received.
	lines.pop();
	for (const rawLine of lines) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			eventType = null;
			continue;
		}
		if (line.startsWith(":")) {
			continue;
		}
		if (line.startsWith("event:")) {
			eventType = line.slice(6).trim();
			continue;
		}
		if (!line.startsWith("data:")) {
			continue;
		}
		if (eventType !== "error") {
			return { kind: "stream" };
		}
		let payload: unknown;
		try {
			payload = JSON.parse(line.slice(5).trim());
		} catch {
			return { kind: "stream" };
		}
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			return { kind: "stream" };
		}
		const { [INTERNAL_STREAM_ERROR_STATUS_FIELD]: status, ...event } =
			payload as Record<string, unknown>;
		if (
			typeof status === "number" &&
			Number.isInteger(status) &&
			status >= 400 &&
			status < 500
		) {
			return { kind: "error", status, event };
		}
		return { kind: "stream" };
	}
	return { kind: "pending" };
}

/**
 * Reads `body` up to its first event. A leading error event that carries an
 * upstream 4xx status is returned as such, and the rest of the hop is drained
 * in the background. Anything else (data, a 5xx error, the end of the stream or
 * the wait running out) returns a stream that replays every byte read so far
 * followed by the remainder.
 */
export async function readLeadingStreamError(
	body: ReadableStream<Uint8Array>,
	waitMs: number = LEADING_STREAM_ERROR_WAIT_MS,
): Promise<LeadingStreamResult> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const buffered: Uint8Array[] = [];
	let text = "";
	let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
	let ended = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), waitMs);
	});

	try {
		while (true) {
			pending = reader.read();
			const result = await Promise.race([pending, deadline]);
			if (result === "timeout") {
				// The replay takes over this read; keep a failure from going
				// unhandled if the client leaves before pulling it.
				pending.catch(() => {});
				break;
			}
			pending = undefined;
			if (result.done) {
				ended = true;
				break;
			}
			buffered.push(result.value);
			text += decoder.decode(result.value, { stream: true });
			const first = inspectFirstEvent(text);
			if (first.kind === "pending") {
				continue;
			}
			if (first.kind === "error") {
				// The hop finishes on its own (`[DONE]`, then it closes), so read
				// it to the end rather than cancel its writes mid-flight.
				void drain(reader);
				return { kind: "error", status: first.status, event: first.event };
			}
			break;
		}
	} catch (error) {
		// A read that fails here would fail the same way inside the stream;
		// surface it there, where the mid-stream error handling lives.
		const failed = Promise.reject(
			error instanceof Error ? error : new Error(String(error)),
		);
		failed.catch(() => {});
		return {
			kind: "stream",
			body: replay(reader, buffered, failed, false),
		};
	} finally {
		clearTimeout(timer);
	}

	return { kind: "stream", body: replay(reader, buffered, pending, ended) };
}

async function drain(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
	try {
		while (!(await reader.read()).done) {
			// discard
		}
	} catch {
		// The hop already reported its error; nothing left to read.
	}
}

function replay(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	buffered: Uint8Array[],
	pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined,
	ended: boolean,
): ReadableStream<Uint8Array> {
	const queue = [...buffered];
	let next = pending;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const chunk = queue.shift();
			if (chunk) {
				controller.enqueue(chunk);
				return;
			}
			if (ended) {
				controller.close();
				return;
			}
			const read = next ?? reader.read();
			next = undefined;
			const result = await read;
			if (result.done) {
				controller.close();
				return;
			}
			controller.enqueue(result.value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}
