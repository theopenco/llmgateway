import { describe, expect, test } from "vitest";

import { INTERNAL_STREAM_ERROR_STATUS_FIELD } from "@/lib/error-response.js";

import {
	inspectFirstEvent,
	readLeadingStreamError,
} from "./leading-stream-error.js";

const encoder = new TextEncoder();

function streamOf(
	parts: Array<string | { delayMs: number }>,
): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		async start(controller) {
			for (const part of parts) {
				if (typeof part === "string") {
					controller.enqueue(encoder.encode(part));
				} else {
					await new Promise((resolve) => setTimeout(resolve, part.delayMs));
				}
			}
			controller.close();
		},
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	return await new Response(stream).text();
}

function errorEvent(payload: Record<string, unknown>): string {
	return `event: error\ndata: ${JSON.stringify(payload)}\nid: 0\n\n`;
}

const UPSTREAM_ERROR = {
	type: "error",
	error: {
		type: "invalid_request_error",
		message: "prompt is too long",
		details: { error_code: "auto_mode_gateway_check_retired" },
	},
};

describe("inspectFirstEvent", () => {
	test("waits for a complete data line", () => {
		expect(inspectFirstEvent("")).toEqual({ kind: "pending" });
		expect(inspectFirstEvent(": ping\n")).toEqual({ kind: "pending" });
		expect(inspectFirstEvent('event: error\ndata: {"err')).toEqual({
			kind: "pending",
		});
	});

	test("a data event that is not an error commits to the stream", () => {
		expect(inspectFirstEvent('data: {"id":"chatcmpl-1"}\n\n')).toEqual({
			kind: "stream",
		});
	});

	test("an error without a 4xx status commits to the stream", () => {
		expect(
			inspectFirstEvent(errorEvent({ error: { message: "boom" } })),
		).toEqual({ kind: "stream" });
		expect(
			inspectFirstEvent(
				errorEvent({
					error: { message: "boom" },
					[INTERNAL_STREAM_ERROR_STATUS_FIELD]: 502,
				}),
			),
		).toEqual({ kind: "stream" });
	});

	test("a leading 4xx error returns its status without the internal field", () => {
		expect(
			inspectFirstEvent(
				`: ping\n${errorEvent({
					...UPSTREAM_ERROR,
					[INTERNAL_STREAM_ERROR_STATUS_FIELD]: 413,
				})}`,
			),
		).toEqual({ kind: "error", status: 413, event: UPSTREAM_ERROR });
	});
});

describe("readLeadingStreamError", () => {
	test("returns a leading upstream 4xx error", async () => {
		const result = await readLeadingStreamError(
			streamOf([
				": ping\n",
				"event: error\n",
				`data: ${JSON.stringify({
					...UPSTREAM_ERROR,
					[INTERNAL_STREAM_ERROR_STATUS_FIELD]: 400,
				}).slice(0, 20)}`,
				`${JSON.stringify({
					...UPSTREAM_ERROR,
					[INTERNAL_STREAM_ERROR_STATUS_FIELD]: 400,
				}).slice(20)}\nid: 0\n\n`,
				"event: done\ndata: [DONE]\n\n",
			]),
		);
		expect(result).toEqual({
			kind: "error",
			status: 400,
			event: UPSTREAM_ERROR,
		});
	});

	test("replays every byte of a successful stream", async () => {
		const parts = [
			": ping\n",
			'data: {"id":"chatcmpl-1","choices":[]}',
			"\n\n",
			'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"hi"}}]}\n\n',
			"data: [DONE]\n\n",
		];
		const result = await readLeadingStreamError(streamOf(parts));
		expect(result.kind).toBe("stream");
		if (result.kind === "stream") {
			expect(await readAll(result.body)).toBe(parts.join(""));
		}
	});

	test("keeps a 5xx error event in the stream", async () => {
		const text = `${errorEvent({
			error: { message: "All provider attempts failed" },
		})}event: done\ndata: [DONE]\n\n`;
		const result = await readLeadingStreamError(streamOf([text]));
		expect(result.kind).toBe("stream");
		if (result.kind === "stream") {
			expect(await readAll(result.body)).toBe(text);
		}
	});

	test("stops waiting after the deadline and keeps the pending read", async () => {
		const parts = [
			": ping\n",
			{ delayMs: 60 },
			'data: {"id":"chatcmpl-1","choices":[]}\n\n',
			"data: [DONE]\n\n",
		];
		const result = await readLeadingStreamError(streamOf(parts), 10);
		expect(result.kind).toBe("stream");
		if (result.kind === "stream") {
			expect(await readAll(result.body)).toBe(
				parts.filter((p) => typeof p === "string").join(""),
			);
		}
	});

	test("an empty stream replays as empty", async () => {
		const result = await readLeadingStreamError(streamOf([]));
		expect(result.kind).toBe("stream");
		if (result.kind === "stream") {
			expect(await readAll(result.body)).toBe("");
		}
	});
});
