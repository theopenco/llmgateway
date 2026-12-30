import { describe, expect, it } from "vitest";

import { inspectImmediateStreamingProviderError } from "./chat.js";

function sseResponse(...events: unknown[]): Response {
	const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
	return new Response(body, {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("inspectImmediateStreamingProviderError", () => {
	it("recognizes a flat Responses API error before any output", async () => {
		const result = await inspectImmediateStreamingProviderError(
			sseResponse(
				{ type: "response.created" },
				{ type: "error", code: "server_error", message: "failed" },
			),
			"openai",
		);
		expect(result.immediateError).toMatchObject({
			errorCode: "server_error",
			errorType: "upstream_error",
			errorMessage: "failed",
		});
	});

	it("catches a Responses rate limit error after response.created", async () => {
		const result = await inspectImmediateStreamingProviderError(
			sseResponse(
				{
					type: "response.created",
					response: { id: "resp_1", status: "in_progress" },
					sequence_number: 0,
				},
				{
					type: "error",
					error: {
						type: "too_many_requests",
						code: "rate_limit_exceeded",
						message: "Your requests have exceeded token rate limit.",
						param: null,
					},
					sequence_number: 1,
				},
			),
			"azure",
		);

		expect(result.immediateError).toMatchObject({
			errorCode: "rate_limit_exceeded",
			errorType: "upstream_error",
			inferredStatusCode: 429,
		});
	});

	it("classifies an OpenAI cyber_policy error as content_filter", async () => {
		const result = await inspectImmediateStreamingProviderError(
			sseResponse(
				{
					type: "response.created",
					response: { id: "resp_1", status: "in_progress" },
					sequence_number: 0,
				},
				{
					type: "error",
					error: {
						type: "invalid_request",
						code: "cyber_policy",
						message:
							"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
						param: null,
					},
					sequence_number: 1,
				},
			),
			"openai",
		);

		expect(result.immediateError).toMatchObject({
			errorCode: "cyber_policy",
			errorType: "content_filter",
			inferredStatusCode: 400,
		});
	});

	it("catches an Anthropic error after message_start and ping", async () => {
		const result = await inspectImmediateStreamingProviderError(
			sseResponse(
				{ type: "message_start", message: { id: "msg_1" } },
				{ type: "ping" },
				{
					type: "error",
					error: { type: "overloaded_error", message: "Overloaded" },
				},
			),
			"anthropic",
		);

		expect(result.immediateError).toMatchObject({
			errorCode: "overloaded_error",
			errorMessage: "Overloaded",
		});
	});

	it("catches an early response.failed", async () => {
		const result = await inspectImmediateStreamingProviderError(
			sseResponse(
				{ type: "response.created", response: { id: "resp_1" } },
				{ type: "response.in_progress", response: { id: "resp_1" } },
				{
					type: "response.failed",
					response: {
						id: "resp_1",
						error: { code: "server_error", message: "boom" },
					},
				},
			),
			"openai",
		);

		expect(result.immediateError).toMatchObject({
			errorCode: "server_error",
			errorMessage: "boom",
			errorType: "upstream_error",
		});
	});

	it("passes the stream through once output has started", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_1" } },
			{ type: "response.output_text.delta", delta: "Hi" },
			{ type: "error", error: { code: "rate_limit_exceeded" } },
		];
		const result = await inspectImmediateStreamingProviderError(
			sseResponse(...events),
			"azure",
		);

		expect(result.immediateError).toBeNull();
		expect(await result.response.text()).toBe(
			await sseResponse(...events).text(),
		);
	});

	it("frames CRLF events that arrive one byte at a time", async () => {
		const bytes = new TextEncoder().encode(
			': ping\r\n\r\nevent: response.created\r\ndata: {"type":"response.created",\r\ndata: "note":"é"}\r\n\r\ndata: {"type":"error","code":"server_error","message":"failed"}\r\n\r\n',
		);
		const result = await inspectImmediateStreamingProviderError(
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						for (const byte of bytes) {
							controller.enqueue(Uint8Array.of(byte));
						}
						controller.close();
					},
				}),
			),
			"openai",
		);
		expect(result.immediateError).toMatchObject({
			errorCode: "server_error",
			errorMessage: "failed",
		});
	});

	it("releases a large stream without blank lines between events", async () => {
		const line = `data: ${JSON.stringify({ type: "response.in_progress", pad: "x".repeat(100_000) })}\n`;
		const chunk = new TextEncoder().encode(line);
		let sent = 0;
		const result = await inspectImmediateStreamingProviderError(
			new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							sent++;
							controller.enqueue(chunk.slice());
							if (sent === 30) {
								controller.close();
							}
						},
					},
					{ highWaterMark: 0 },
				),
			),
			"openai",
		);
		expect(result.immediateError).toBeNull();
		expect(sent).toBeLessThan(6);
		expect(await result.response.text()).toBe(line.repeat(30));
	});

	it("stops holding a stream of lifecycle events at 4 MB", async () => {
		const chunk = new TextEncoder().encode(
			`data: ${JSON.stringify({ type: "response.in_progress", pad: "x".repeat(64 * 1024) })}\n\n`,
		);
		const limit = 4 * 1024 * 1024;
		let sent = 0;
		const result = await inspectImmediateStreamingProviderError(
			new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							sent += chunk.byteLength;
							controller.enqueue(chunk.slice());
							if (sent > 2 * limit) {
								controller.close();
							}
						},
					},
					{ highWaterMark: 0 },
				),
			),
			"openai",
		);
		expect(result.immediateError).toBeNull();
		expect(sent).toBeGreaterThanOrEqual(limit);
		// The bound, the last chunk, and the first read of the replay.
		expect(sent - limit).toBeLessThan(3 * chunk.byteLength);
		await result.response.body?.cancel();
	});

	it.each([
		new Error("stream read failed"),
		new DOMException("stream read failed", "AbortError"),
	])(
		"classifies upstream reader rejection without a client abort: %s",
		async (error) => {
			const response = new Response(
				new ReadableStream<Uint8Array>({
					pull() {
						throw error;
					},
				}),
			);

			const result = await inspectImmediateStreamingProviderError(
				response,
				"openai",
			);

			expect(result.immediateError).toEqual({
				errorCode: "stream_read_error",
				errorMessage: "stream read failed",
				errorResponseText: "",
				errorType: "upstream_error",
				inferredStatusCode: 502,
				statusText: "stream_read_error",
			});
		},
	);
});

it("detects a rate limit before streaming with CR-only event delimiters", async () => {
	const result = await inspectImmediateStreamingProviderError(
		new Response(
			'data: {"error":{"code":"rate_limit_exceeded","message":"Too many requests"}}\r\r',
			{ headers: { "content-type": "text/event-stream" } },
		),
		"openai",
	);
	expect(result.immediateError?.inferredStatusCode).toBe(429);
});
