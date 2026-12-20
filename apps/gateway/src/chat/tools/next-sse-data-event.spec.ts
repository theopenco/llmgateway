import { describe, expect, it } from "vitest";

import { chunkMayCompleteSseEvent } from "./chunk-may-complete-sse-event.js";
import { mightBeCompleteJson } from "./might-be-complete-json.js";
import { nextSseDataEvent } from "./next-sse-data-event.js";

const SSE_FIELD_PATTERN = /^[a-zA-Z_-]+:\s*/;

// The framing loop chat.ts ran before nextSseDataEvent existed, kept verbatim
// (minus logging) as the oracle: the extraction must not move any boundary.
function referenceNextEvent(
	bufferCopy: string,
	searchStart: number,
): { eventEnd: number; data: string } | null {
	let dataIndex = -1;
	if (searchStart === 0 && bufferCopy.startsWith("data: ")) {
		dataIndex = 0;
	} else {
		const newlineDataIndex = bufferCopy.indexOf("\ndata: ", searchStart);
		if (newlineDataIndex !== -1) {
			dataIndex = newlineDataIndex + 1;
		}
	}
	if (dataIndex === -1) {
		return null;
	}
	let eventEnd = -1;
	const nextEventIndex = bufferCopy.indexOf("\ndata: ", dataIndex + 6);
	if (nextEventIndex !== -1) {
		const betweenEvents = bufferCopy.slice(dataIndex + 6, nextEventIndex);
		const firstNewline = betweenEvents.indexOf("\n");
		if (firstNewline !== -1) {
			const jsonCandidate = betweenEvents.slice(0, firstNewline).trim();
			let isValidJson = false;
			if (mightBeCompleteJson(jsonCandidate)) {
				try {
					JSON.parse(jsonCandidate);
					isValidJson = true;
				} catch {}
			}
			eventEnd = isValidJson ? dataIndex + 6 + firstNewline : nextEventIndex;
		} else {
			eventEnd = nextEventIndex;
		}
	} else {
		const eventStartPos = dataIndex + 6;
		const newlinePos = bufferCopy.indexOf("\n", eventStartPos);
		if (newlinePos !== -1) {
			const jsonCandidate = bufferCopy.slice(eventStartPos, newlinePos).trim();
			let isValidJson = false;
			if (mightBeCompleteJson(jsonCandidate)) {
				try {
					JSON.parse(jsonCandidate);
					isValidJson = true;
				} catch {}
			}
			if (isValidJson) {
				eventEnd = newlinePos;
			} else if (newlinePos + 1 >= bufferCopy.length) {
				return null;
			} else {
				const restOfBuffer = bufferCopy.slice(newlinePos + 1);
				let trimStart = 0;
				while (
					trimStart < restOfBuffer.length &&
					restOfBuffer[trimStart] === "\n"
				) {
					trimStart++;
				}
				if (
					restOfBuffer.startsWith("\n") ||
					restOfBuffer.startsWith("data: ")
				) {
					eventEnd = newlinePos;
				} else if (trimStart > 0) {
					const afterNewlines = restOfBuffer.substring(trimStart);
					eventEnd =
						afterNewlines.startsWith("event:") ||
						afterNewlines.startsWith("id:") ||
						afterNewlines.startsWith("retry:") ||
						SSE_FIELD_PATTERN.test(afterNewlines)
							? newlinePos
							: bufferCopy.length;
				} else {
					eventEnd = SSE_FIELD_PATTERN.test(restOfBuffer)
						? newlinePos
						: bufferCopy.length;
				}
			}
		} else {
			const eventDataCandidate = bufferCopy.slice(eventStartPos);
			if (eventDataCandidate.length === 0) {
				return null;
			}
			const trimmedCandidate = eventDataCandidate.trim();
			if (!mightBeCompleteJson(trimmedCandidate)) {
				return null;
			}
			try {
				JSON.parse(trimmedCandidate);
				eventEnd = bufferCopy.length;
			} catch {
				return null;
			}
		}
	}
	return {
		eventEnd,
		data: bufferCopy.slice(dataIndex + 6, eventEnd).trim(),
	};
}

interface Framed {
	data: string;
	/** Event end, relative to the buffer it was found in. */
	end: number;
	parsed?: unknown;
}

// Feeds chunks through the same buffer/consume loop chat.ts runs.
function frame(
	chunks: string[],
	next: (
		buffer: string,
		searchStart: number,
	) => {
		eventEnd: number;
		data: string;
		hasParsed?: boolean;
		parsed?: unknown;
	} | null,
): Framed[] {
	const events: Framed[] = [];
	let buffer = "";
	for (const chunk of chunks) {
		buffer += chunk;
		// chat.ts skips rescans of a large incomplete event the same way.
		if (buffer.length > 64 * 1024 && !chunkMayCompleteSseEvent(chunk)) {
			continue;
		}
		let processedLength = 0;
		let searchStart = 0;
		while (searchStart < buffer.length) {
			const event = next(buffer, searchStart);
			if (!event) {
				break;
			}
			events.push(
				event.hasParsed
					? { data: event.data, end: event.eventEnd, parsed: event.parsed }
					: { data: event.data, end: event.eventEnd },
			);
			processedLength = event.eventEnd;
			searchStart = event.eventEnd;
		}
		if (processedLength > 0) {
			buffer = buffer.slice(processedLength);
		}
	}
	return events;
}

function splitEvery(text: string, size: number): string[] {
	const chunks: string[] = [];
	for (let i = 0; i < text.length; i += size) {
		chunks.push(text.slice(i, i + size));
	}
	return chunks;
}

// Deterministic PRNG so failures reproduce.
function rng(seed: number): () => number {
	let s = seed;
	return () => {
		const scaled = s * 1103515245;
		s = (scaled + 12345) & 0x7fffffff;
		return s / 0x7fffffff;
	};
}

function randomSplits(text: string, seed: number): string[] {
	const rand = rng(seed);
	// Bounded chunk count: the harness rescans the buffer per chunk.
	const maxSize = Math.max(40, Math.ceil(text.length / 100));
	const chunks: string[] = [];
	let i = 0;
	while (i < text.length) {
		const size = 1 + Math.floor(rand() * maxSize);
		chunks.push(text.slice(i, i + size));
		i += size;
	}
	return chunks;
}

const openAiChunk = (content: string) =>
	JSON.stringify({
		id: "chatcmpl-1",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { content }, finish_reason: null }],
	});

const streams: Record<string, string> = {
	openai: `${["Hello", " wor\\nld", ' "quoted" {braces} [x]']
		.map((c) => `data: ${openAiChunk(c)}\n\n`)
		.join("")}data: [DONE]\n\n`,
	crlfAndIds: `id: 1\ndata: ${openAiChunk("a")}\n\nid: 2\ndata: ${openAiChunk("b")}\n\ndata: [DONE]\n\n`,
	anthropic: [
		["message_start", { type: "message_start", message: { id: "msg_1" } }],
		[
			"content_block_delta",
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "event: not a field" },
			},
		],
		["ping", { type: "ping" }],
		["message_stop", { type: "message_stop" }],
	]
		.map(
			([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
		)
		.join(""),
	retryField: `data: ${openAiChunk("x")}\nretry: 1000\n\ndata: ${openAiChunk("y")}\n`,
	noTrailingNewline: `data: ${openAiChunk("tail")}`,
	large: `data: ${JSON.stringify({ image: "A".repeat(150_000), parts: [{ x: 1 }] })}\n\ndata: ${openAiChunk("after")}\n\n`,
	largeImageCrlf: `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "B".repeat(2_000_000) } }] } }] })}\r\n\r\ndata: ${JSON.stringify({ usageMetadata: { totalTokenCount: 3 } })}\r\n\r\n`,
	largeUnbalancedTail: `data: ${JSON.stringify({ items: Array.from({ length: 3000 }, (_, i) => ({ i, s: "}]" })) })}\n\ndata: [DONE]\n\n`,
};

describe("nextSseDataEvent", () => {
	it("joins data fields only within their frame, even when a read splits a field", () => {
		const text =
			'data:{"a":\n: ping\nevent: update\ndata: [1,\ndata:\nid: 3\ndata:2]}\n\ndata:[DONE]\n\n:ping\n\ndata:\n\n';
		for (let i = 0; i <= text.length; i++) {
			const events = frame([text.slice(0, i), text.slice(i)], nextSseDataEvent);
			expect(events.map((e) => e.data)).toEqual([
				'{"a":\n[1,\n\n2]}',
				"[DONE]",
			]);
		}
	});

	it("does not parse a comment as the rest of an unfinished JSON property", () => {
		const start = 'data:{"choices"\n: []}\n';
		const text = start + 'data::[{"delta":{"content":"ok"}}]}\n\n';
		expect(nextSseDataEvent(start, 0)).toBeNull();
		for (let split = 0; split <= text.length; split++) {
			const events = frame(
				[text.slice(0, split), text.slice(split)],
				nextSseDataEvent,
			);
			expect(events.map((e) => e.parsed)).toEqual([
				{ choices: [{ delta: { content: "ok" } }] },
			]);
		}
	});

	it("keeps a malformed event separate from the next JSON object", () => {
		const text = 'data: {"broken":\n\n: ping\n\ndata:{"ok":true}\n\n';
		expect(frame([text], nextSseDataEvent).map((e) => e.data)).toEqual([
			'{"broken":',
			'{"ok":true}',
		]);
	});

	it("does not consume incomplete multiline JSON as a parse error", () => {
		expect(nextSseDataEvent('data: {"a":\ndata: {"b":1}\n', 0)).toBeNull();
	});

	it("skips empty data keepalives before and between payloads", () => {
		const keepalive = "data:\n\ndata: \t\n\n";
		const text =
			keepalive +
			`event: message\ndata:${openAiChunk("hello")}\n\n` +
			keepalive +
			"data:[DONE]\n\n";
		expect(nextSseDataEvent(keepalive, 0)).toBeNull();
		for (const chunks of [[text], splitEvery(text, 1), splitEvery(text, 7)]) {
			expect(frame(chunks, nextSseDataEvent).map((e) => e.data)).toEqual([
				openAiChunk("hello"),
				"[DONE]",
			]);
		}
	});

	it("keeps compact data fields and the terminal sentinel across arbitrary chunk boundaries", () => {
		const text = `data:${openAiChunk("hello")}\n\nid: 2\ndata: ${openAiChunk(" world")}\n\ndata:[DONE]\n\n`;
		for (const chunks of [[text], splitEvery(text, 1), splitEvery(text, 7)]) {
			expect(frame(chunks, nextSseDataEvent).map((e) => e.data)).toEqual([
				openAiChunk("hello"),
				openAiChunk(" world"),
				"[DONE]",
			]);
		}
	});

	it.each([
		[
			"multiline data",
			'data: {"a":\ndata: 1}\n\ndata: {"b":2}\n\n',
			['{"a":\n1}', '{"b":2}'],
		],
		[
			"scalar and text",
			'data: 42\n\ndata: not json\n\ndata: {"ok":true}\n\n',
			["42", "not json", '{"ok":true}'],
		],
		[
			"consecutive JSON",
			'data:{"a":1}\ndata:{"b":2}\n\n',
			['{"a":1}', '{"b":2}'],
		],
	] as const)("frames %s consistently across reads", (_, text, expected) => {
		for (const chunks of [
			[text],
			splitEvery(text, 1),
			splitEvery(text, 7),
			...Array.from({ length: 20 }, (_, seed) => randomSplits(text, seed)),
		]) {
			expect(frame(chunks, nextSseDataEvent).map((e) => e.data)).toEqual(
				expected,
			);
		}
	});

	for (const [name, text] of Object.entries(streams)) {
		it(`matches the previous framing for ${name} in one chunk and split`, () => {
			const splits = [
				[text],
				...(text.length < 10_000 ? [splitEvery(text, 1)] : []),
				splitEvery(text, 7),
				splitEvery(text, 4096),
				splitEvery(text, 16_384),
				...Array.from({ length: text.length < 10_000 ? 20 : 4 }, (_, seed) =>
					randomSplits(text, seed),
				),
			];
			for (const chunks of splits) {
				const actual = frame(chunks, nextSseDataEvent);
				const expected = frame(chunks, referenceNextEvent);
				expect(actual.map(({ data, end }) => ({ data, end }))).toEqual(
					expected.map(({ data, end }) => ({ data, end })),
				);
			}
		});
	}

	it("hands back the parsed JSON so the caller parses each event once", () => {
		const events = frame(splitEvery(streams.openai, 5), nextSseDataEvent);
		for (const event of events) {
			if (event.data === "[DONE]") {
				expect(event).not.toHaveProperty("parsed");
			} else {
				expect(event.parsed).toEqual(JSON.parse(event.data));
			}
		}
		expect(events).toHaveLength(4);
	});

	it("keeps Anthropic event lines out of the data", () => {
		const events = frame(randomSplits(streams.anthropic, 3), nextSseDataEvent);
		expect(events.map((e) => (e.parsed as { type: string }).type)).toEqual([
			"message_start",
			"content_block_delta",
			"ping",
			"message_stop",
		]);
	});

	it("parses a multi-MB image event split across 16 KB reads once", () => {
		const events = frame(
			splitEvery(streams.largeImageCrlf, 16_384),
			nextSseDataEvent,
		);
		expect(events).toHaveLength(2);
		expect(events[0].parsed).toEqual(JSON.parse(events[0].data));
		expect(events[1].parsed).toEqual({ usageMetadata: { totalTokenCount: 3 } });
	});

	it("waits for a split event to complete", () => {
		const event = `data: ${openAiChunk("split")}\n\n`;
		expect(nextSseDataEvent(event.slice(0, 20), 0)).toBeNull();
		expect(nextSseDataEvent(event, 0)?.data).toBe(openAiChunk("split"));
	});

	it.each(["", "data: "])(
		"validates multiline tails with %j continuations before a blank line",
		(prefix) => {
			const wire =
				'data: {"choices":[\n' +
				prefix +
				'{"index":0,"delta":{"content":"hello"},"finish_reason":"stop"}\n' +
				prefix +
				"]}";
			expect(nextSseDataEvent(wire.slice(0, -1), 0)).toBeNull();
			for (const parts of [[wire], splitEvery(wire, 1), splitEvery(wire, 7)]) {
				const events = frame(parts, nextSseDataEvent);
				expect(events).toHaveLength(1);
				expect(JSON.parse(events[0].data)).toEqual({
					choices: [
						{ index: 0, delta: { content: "hello" }, finish_reason: "stop" },
					],
				});
			}
		},
	);

	it("keeps a JSON value that continues on the next line together", () => {
		const text = 'data: {"a":\n1}\n\ndata: {"b":2}\n\n';
		const events = frame([text], nextSseDataEvent);
		expect(
			frame(splitEvery(text, 1), nextSseDataEvent).map((e) => e.data),
		).toEqual(['{"a":\n1}', '{"b":2}']);
		expect(events[0]).toEqual({
			data: '{"a":\n1}',
			end: text.indexOf("\n\n"),
			parsed: { a: 1 },
		});
		expect(events[1]).toEqual({ data: '{"b":2}', end: 29, parsed: { b: 2 } });
	});
});
