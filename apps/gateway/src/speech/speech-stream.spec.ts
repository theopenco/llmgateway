import { get } from "node:http";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vitest";

import { waitForPendingWork as drainPendingWork } from "@/lib/pending-work.js";
import {
	prepareSpeechStream,
	SPEECH_DELIVERY_STALL_MS,
} from "@/speech/speech-stream.js";

import type { SpeechStreamStats } from "@/speech/speech-stream.js";
import type { AddressInfo } from "node:net";

const encode = (text: string) => new TextEncoder().encode(text);
const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const delta = (audio = "FIRST") =>
	event({
		type: "speech.audio.delta",
		audio: Buffer.from(audio).toString("base64"),
	});
const done = event({
	type: "speech.audio.done",
	usage: { input_tokens: 7, output_tokens: 42 },
});

function upstream() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const cancel = vi.fn();
	const response = new Response(
		new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
			},
			cancel,
		}),
	);
	return { response, controller, cancel };
}

function setup(
	source = upstream(),
	extra: Partial<Parameters<typeof prepareSpeechStream>[0]> = {},
) {
	const abort = new AbortController();
	const client = new AbortController();
	const onSettled = vi.fn(async () => {});
	const result = prepareSpeechStream({
		response: source.response,
		upstreamSse: true,
		clientSse: false,
		signal: abort.signal,
		clientSignal: client.signal,
		abort: () => abort.abort(),
		onSettled,
		...extra,
	});
	return { ...source, abort, client, onSettled, result };
}

function speechStreamTests() {
	afterEach(async () => {
		vi.useRealTimers();
		await drainPendingWork(2000);
	});

	test.each([false, true])(
		"streams before upstream completion (native SSE %s)",
		async (clientSse) => {
			const source = upstream();
			source.controller.enqueue(encode(delta()));
			const stream = setup(source, { clientSse });
			const reader = (await stream.result).getReader();
			expect(Buffer.from((await reader.read()).value!).toString()).toBe(
				clientSse ? delta() : "FIRST",
			);
			expect(stream.onSettled).not.toHaveBeenCalled();
			source.controller.enqueue(encode(delta("SECOND") + done));
			source.controller.close();
			let remaining = "";
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) {
					break;
				}
				remaining += Buffer.from(chunk.value).toString();
			}
			expect(remaining).toBe(clientSse ? delta("SECOND") + done : "SECOND");
			await drainPendingWork(1000);
			expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					inputTokens: 7,
					outputTokens: 42,
					audioBytes: 11,
					canceled: false,
					error: null,
				}),
			);
		},
	);

	test.each(["cancel", "abort", "abort-before-read"])(
		"drains canceled speech for exact billing without consumer pulls (%s)",
		async (action) => {
			const source = upstream();
			source.controller.enqueue(encode(delta()));
			const stream = setup(source);
			const body = await stream.result;
			const reader = body.getReader();
			if (action !== "abort-before-read") {
				await reader.read();
			}
			if (action === "cancel") {
				await reader.cancel();
			} else {
				stream.client.abort();
			}
			// An errored body makes @hono/node-server log the disconnect as an error.
			await expect(reader.closed).resolves.toBeUndefined();
			source.controller.enqueue(encode(delta("DISCARDED") + done));
			source.controller.close();
			await drainPendingWork(1000);
			expect(stream.abort.signal.aborted).toBe(false);
			expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					inputTokens: 7,
					outputTokens: 42,
					audioBytes: 14,
					responseBytes: action === "abort-before-read" ? 0 : 5,
					canceled: true,
					error: null,
				}),
			);
		},
	);

	test("closes a binary stream when the handler aborts upstream on disconnect", async () => {
		const source = upstream();
		source.controller.enqueue(encode("AUDIO"));
		const abort = new AbortController();
		const client = new AbortController();
		// Registered first, like the speech handler's own disconnect listener.
		client.signal.addEventListener("abort", () => abort.abort());
		const onSettled = vi.fn(async () => {});
		const reader = (
			await prepareSpeechStream({
				response: source.response,
				upstreamSse: false,
				clientSse: false,
				signal: abort.signal,
				clientSignal: client.signal,
				abort: () => abort.abort(),
				onSettled,
			})
		).getReader();
		await reader.read();
		client.abort();
		await expect(reader.closed).resolves.toBeUndefined();
		await drainPendingWork(1000);
		expect(onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ canceled: true }),
		);
	});

	test("disconnect does not abort authorized generation after five seconds", async () => {
		const source = upstream();
		source.controller.enqueue(encode(delta()));
		const stream = setup(source);
		const reader = (await stream.result).getReader();
		await reader.read();
		vi.useFakeTimers();
		await reader.cancel();
		await vi.advanceTimersByTimeAsync(6000);
		expect(stream.abort.signal.aborted).toBe(false);
		expect(stream.onSettled).not.toHaveBeenCalled();
		source.controller.enqueue(encode(done));
		source.controller.close();
		vi.useRealTimers();
		expect(await drainPendingWork(1000)).toBe(0);
		expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				inputTokens: 7,
				outputTokens: 42,
				canceled: true,
				error: null,
			}),
		);
	});

	test("original deadline bounds disconnected drain without consumer pulls", async () => {
		const source = upstream();
		source.controller.enqueue(encode(delta()));
		const stream = setup(source);
		const reader = (await stream.result).getReader();
		await reader.read();
		await reader.cancel();
		stream.abort.abort(new DOMException("Timed out", "TimeoutError"));
		expect(await drainPendingWork(1000)).toBe(0);
		expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				canceled: true,
				outputTokens: null,
				error: expect.objectContaining({ name: "TimeoutError" }),
			}),
		);
	});

	test("deadline finalizes an idle consumer after the first chunk", async () => {
		const source = upstream();
		source.controller.enqueue(encode(delta()));
		const stream = setup(source);
		const reader = (await stream.result).getReader();
		await reader.read();
		stream.abort.abort(new DOMException("Timed out", "TimeoutError"));
		await drainPendingWork(1000);
		expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				canceled: false,
				error: expect.objectContaining({ name: "TimeoutError" }),
			}),
		);
	});

	test.each(["\n", "\r\n", "\r"])(
		"handles one-byte chunks and %j delimiters",
		async (newline) => {
			const source = upstream();
			for (const byte of encode(
				(delta("音声") + done).replaceAll("\n", newline),
			)) {
				source.controller.enqueue(new Uint8Array([byte]));
			}
			source.controller.close();
			const stream = setup(source);
			expect(await new Response(await stream.result).text()).toBe("音声");
			await drainPendingWork(1000);
			expect(stream.onSettled).toHaveBeenCalledTimes(1);
		},
	);

	test.each([false, true])(
		"completes when the upstream closes without the final blank line (SSE %s)",
		async (clientSse) => {
			for (const ending of ["", "\n", "\r\n"]) {
				const source = upstream();
				source.controller.enqueue(encode(delta()));
				source.controller.enqueue(encode(done.trimEnd() + ending));
				source.controller.close();
				const stream = setup(source, { clientSse });
				expect(await new Response(await stream.result).text()).toBe(
					clientSse ? delta() + done : "FIRST",
				);
				await drainPendingWork(1000);
				expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						inputTokens: 7,
						outputTokens: 42,
						audioBytes: 5,
						canceled: false,
						error: null,
					}),
				);
			}
		},
	);

	test.each([
		"invalid JSON",
		"truncated completion",
		"truncated delta",
		"missing completion",
		"upstream error",
		"oversized frame",
	])("rejects %s and finalizes once", async (failure) => {
		const source = upstream();
		const invalid =
			failure === "invalid JSON"
				? "data: {bad}\n\n"
				: failure === "truncated completion"
					? done.slice(0, 40)
					: failure === "truncated delta"
						? delta("SECOND").trimEnd()
						: failure === "missing completion"
							? ""
							: failure === "upstream error"
								? event({ type: "error", error: { message: "filtered" } })
								: `data: ${"é".repeat(525000)}\n\n`;
		source.controller.enqueue(encode(delta() + invalid));
		source.controller.close();
		const stream = setup(source);
		await expect(
			stream.result.then((body) => new Response(body).arrayBuffer()),
		).rejects.toThrow(
			failure.startsWith("truncated") || failure === "missing completion"
				? "Speech stream ended before completion"
				: undefined,
		);
		await drainPendingWork(1000);
		expect(stream.onSettled).toHaveBeenCalledTimes(1);
	});

	test("interrupts the connection instead of erroring the body", async () => {
		const source = upstream();
		source.controller.enqueue(encode(delta()));
		const interrupt = vi.fn();
		const stream = setup(source, { interrupt });
		const reader = (await stream.result).getReader();
		await reader.read();
		source.controller.close();
		await expect(reader.read()).resolves.toMatchObject({ done: true });
		await drainPendingWork(1000);
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				canceled: false,
				error: expect.objectContaining({
					message: "Speech stream ended before completion",
				}),
			}),
		);
	});

	test.each([
		["an upstream that ends without completion", false, false],
		["an upstream that ends without completion", true, false],
		["an upstream that ends before the client reads", false, true],
		["a deadline", false, false],
	])(
		"resets the served response without an unhandled error log on %s (SSE %s)",
		async (failure, clientSse, immediate) => {
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			const deadline = new AbortController();
			let settled: SpeechStreamStats | undefined;
			const app = new Hono<{
				Bindings: { outgoing: { destroy: () => void } };
			}>();
			app.get("/", async (c) => {
				const body = await prepareSpeechStream({
					response: new Response(
						new ReadableStream<Uint8Array>({
							async start(controller) {
								controller.enqueue(encode(delta()));
								if (failure === "a deadline") {
									setTimeout(
										() =>
											deadline.abort(
												new DOMException("Timed out", "TimeoutError"),
											),
										50,
									);
									return;
								}
								if (!immediate) {
									await new Promise((resolve) => setTimeout(resolve, 50));
								}
								controller.close();
							},
						}),
					),
					upstreamSse: true,
					clientSse,
					signal: deadline.signal,
					clientSignal: c.req.raw.signal,
					abort: () => deadline.abort(),
					interrupt: () => c.env.outgoing.destroy(),
					onSettled: async (stats) => {
						settled = { ...stats };
					},
				});
				return c.newResponse(body, 200, { "Content-Type": "audio/mpeg" });
			});
			const server = serve({ fetch: app.fetch, port: 0 });
			try {
				await new Promise((resolve) => server.once("listening", resolve));
				const { port } = server.address() as AddressInfo;
				const outcome = await new Promise<string>((resolve) => {
					get(`http://127.0.0.1:${port}/`, (res) => {
						res.resume();
						res.on("end", () => resolve(res.complete ? "complete" : "reset"));
						res.on("error", () => resolve("reset"));
					}).on("error", () => resolve("reset"));
				});
				await drainPendingWork(1000);
				expect(outcome).toBe("reset");
				expect(errors).not.toHaveBeenCalled();
				expect(settled).toMatchObject({
					canceled: false,
					error: expect.objectContaining(
						failure === "a deadline"
							? { name: "TimeoutError" }
							: { message: "Speech stream ended before completion" },
					),
				});
			} finally {
				server.close();
				errors.mockRestore();
			}
		},
	);

	test("cancels character-priced binary upstream and logs delivered bytes once", async () => {
		const source = upstream();
		source.controller.enqueue(encode("FIRST"));
		const stream = setup(source, { upstreamSse: false });
		const reader = (await stream.result).getReader();
		await reader.read();
		await reader.cancel();
		await drainPendingWork(1000);
		expect(source.cancel).toHaveBeenCalledTimes(1);
		expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ responseBytes: 5, canceled: true }),
		);
	});
	test.each([false, true])(
		"collects native usage when a connected consumer stops pulling (SSE %s)",
		async (clientSse) => {
			const source = upstream();
			source.controller.enqueue(encode(delta()));
			source.controller.enqueue(encode(delta("SECOND")));
			source.controller.enqueue(encode(delta("THIRD")));
			source.controller.enqueue(encode(done));
			const stream = setup(source, { clientSse });
			const reader = (await stream.result).getReader();
			await reader.read();
			try {
				await vi.waitFor(() => expect(source.cancel).toHaveBeenCalledTimes(1), {
					timeout: 200,
				});
				stream.abort.abort(new DOMException("Timed out", "TimeoutError"));
				expect(await drainPendingWork(1000)).toBe(0);
				expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						inputTokens: 7,
						outputTokens: 42,
						audioBytes: 16,
						responseBytes: clientSse ? encode(delta()).length : 5,
						canceled: false,
						error: expect.objectContaining({ name: "TimeoutError" }),
					}),
				);
				await expect(reader.read()).rejects.toThrow("Timed out");
			} finally {
				stream.abort.abort();
			}
		},
	);
	test.each([false, true])(
		"retains bounded audio until a connected consumer resumes (SSE %s)",
		async (clientSse) => {
			const source = upstream();
			for (const text of ["FIRST", "SECOND", "THIRD"]) {
				source.controller.enqueue(encode(delta(text)));
			}
			source.controller.enqueue(encode(done));
			const stream = setup(source, { clientSse });
			const reader = (await stream.result).getReader();
			await reader.read();
			await vi.waitFor(() => expect(source.cancel).toHaveBeenCalledTimes(1));
			expect(stream.onSettled).not.toHaveBeenCalled();
			let rest = "";
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) {
					break;
				}
				rest += Buffer.from(chunk.value).toString();
			}
			expect(rest).toBe(
				clientSse ? delta("SECOND") + delta("THIRD") + done : "SECONDTHIRD",
			);
			expect(await drainPendingWork(1000)).toBe(0);
			expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					inputTokens: 7,
					outputTokens: 42,
					responseBytes: clientSse
						? encode(delta() + delta("SECOND") + delta("THIRD") + done).length
						: 16,
					canceled: false,
					error: null,
				}),
			);
		},
	);

	test.each([false, true])(
		"bounds stalled delivery memory while draining exact native usage (SSE %s)",
		async (clientSse) => {
			const source = upstream();
			source.controller.enqueue(encode(delta()));
			const stream = setup(source, { clientSse });
			const reader = (await stream.result).getReader();
			await reader.read();
			vi.useFakeTimers();
			const generatedAudioBytes = 6 * 256 * 1024;
			for (let index = 0; index < 6; index++) {
				source.controller.enqueue(encode(delta("a".repeat(256 * 1024))));
			}
			source.controller.enqueue(encode(done));
			await vi.advanceTimersByTimeAsync(SPEECH_DELIVERY_STALL_MS - 1);
			expect(stream.onSettled).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			vi.useRealTimers();
			await vi.waitFor(() => expect(stream.onSettled).toHaveBeenCalledTimes(1));
			await expect(reader.read()).rejects.toThrow("downstream buffer limit");
			expect(await drainPendingWork(1000)).toBe(0);
			expect(stream.abort.signal.aborted).toBe(false);
			expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					canceled: true,
					error: expect.any(Error),
					inputTokens: 7,
					outputTokens: 42,
					audioBytes: 5 + generatedAudioBytes,
					responseBytes: clientSse ? encode(delta()).length : 5,
				}),
			);
		},
	);

	test.each([false, true])(
		"paces upstream to a slow client beyond the buffer limit (SSE %s)",
		async (clientSse) => {
			const source = upstream();
			const audio = "a".repeat(256 * 1024);
			for (let index = 0; index < 6; index++) {
				source.controller.enqueue(encode(delta(audio)));
			}
			source.controller.enqueue(encode(done));
			const stream = setup(source, { clientSse });
			const reader = (await stream.result).getReader();
			let received = 0;
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) {
					break;
				}
				received += chunk.value.length;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(received).toBe(
				clientSse
					? encode(delta(audio).repeat(6) + done).length
					: 6 * audio.length,
			);
			expect(await drainPendingWork(1000)).toBe(0);
			expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					inputTokens: 7,
					outputTokens: 42,
					canceled: false,
					error: null,
				}),
			);
		},
	);

	test.each(["abort", "cancel"])(
		"unblocks a pending consumer read while draining usage (%s)",
		async (action) => {
			const source = upstream();
			source.controller.enqueue(encode(delta()));
			const stream = setup(source);
			const reader = (await stream.result).getReader();
			await reader.read();
			const read = reader.read();
			const assertion = expect(read).resolves.toMatchObject({ done: true });
			if (action === "abort") {
				stream.client.abort();
			} else {
				await reader.cancel();
			}
			await assertion;
			source.controller.enqueue(encode(done));
			expect(await drainPendingWork(1000)).toBe(0);
			expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					inputTokens: 7,
					outputTokens: 42,
					canceled: true,
					error: null,
				}),
			);
		},
	);

	test("bounds bookkeeping for many tiny stalled speech chunks", async () => {
		const source = upstream();
		source.controller.enqueue(encode(delta()));
		const stream = setup(source);
		const reader = (await stream.result).getReader();
		await reader.read();
		vi.useFakeTimers();
		for (let index = 0; index < 1026; index++) {
			source.controller.enqueue(encode(delta("x")));
		}
		source.controller.enqueue(encode(done));
		await vi.advanceTimersByTimeAsync(SPEECH_DELIVERY_STALL_MS);
		vi.useRealTimers();
		await vi.waitFor(() => expect(stream.onSettled).toHaveBeenCalledTimes(1));
		await expect(reader.read()).rejects.toThrow("downstream buffer limit");
		expect(stream.onSettled).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				inputTokens: 7,
				outputTokens: 42,
				canceled: true,
				audioBytes: 1031,
				responseBytes: 5,
			}),
		);
	});
}

describe("speech stream lifecycle", speechStreamTests);

test("an unresponsive upstream cancel cannot block the billing tail", async () => {
	const response = new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encode(delta() + done));
			},
			cancel() {
				return new Promise<void>(() => {});
			},
		}),
	);
	const stream = setup(undefined, { response });
	expect(await new Response(await stream.result).text()).toBe("FIRST");
	expect(await drainPendingWork(1000)).toBe(0);
	expect(stream.onSettled).toHaveBeenCalledTimes(1);
});
