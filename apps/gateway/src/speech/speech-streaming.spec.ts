import { request } from "node:http";

import { serve } from "@hono/node-server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { AddressInfo } from "node:net";

const encode = (text: string) => new TextEncoder().encode(text);
const delta = (text: string) =>
	`data: ${JSON.stringify({ type: "speech.audio.delta", audio: Buffer.from(text).toString("base64") })}\n\n`;
const done = `data: ${JSON.stringify({ type: "speech.audio.done", usage: { input_tokens: 7, output_tokens: 42 } })}\n\n`;

function speechStreamingTests() {
	const harness = createGatewayApiTestHarness();
	afterEach(() => vi.restoreAllMocks());

	async function seed() {
		await db.insert(tables.apiKey).values({
			id: "speech-stream-key",
			description: "Streaming test key",
			...hashApiKeyForStorage("test-token-speech-stream"),
			projectId: "project-id",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "speech-stream-provider",
			...encryptProviderKeyForStorage(
				"azure-test-key",
				"speech-stream-provider",
				"org-id",
			),
			provider: "azure",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	function upstream(body: ReadableStream<Uint8Array>, sse: boolean) {
		const original = globalThis.fetch;
		return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
			String(input).endsWith("/audio/speech")
				? Promise.resolve(
						new Response(body, {
							headers: {
								"Content-Type": sse ? "text/event-stream" : "audio/mpeg",
							},
						}),
					)
				: original(input, init),
		);
	}

	function speak(
		model = "azure/gpt-4o-mini-tts",
		extra: Record<string, unknown> = {},
		signal?: AbortSignal,
	) {
		return app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token-speech-stream",
			},
			body: JSON.stringify({ model, input: "Hello streaming audio", ...extra }),
			signal,
		});
	}

	test.each(["[12]", "<a> "])(
		"PCM is preserved when a text-like sample precedes binary bytes: %s",
		async (sample) => {
			await seed();
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(encode(sample));
					controller.enqueue(new Uint8Array([0xff, 0]));
					controller.close();
				},
			});
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				new Response(body, { headers: { "Content-Type": "audio/pcm" } }),
			);
			const res = await speak("azure/tts-1", { response_format: "pcm" });
			expect(res.status).toBe(200);
			expect(new Uint8Array(await res.arrayBuffer())).toEqual(
				new Uint8Array([...encode(sample), 0xff, 0]),
			);
			const [entry] = await waitForLogs(1);
			expect(entry.responseSize).toBe(6);
		},
	);

	test("a truncated JSON error labeled PCM is not billable", async () => {
		await seed();
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response('{"error":"No audio"', {
				headers: { "Content-Type": "audio/pcm" },
			}),
		);
		const res = await speak("azure/tts-1", { response_format: "pcm" });
		expect(res.status).toBe(502);
		const [entry] = await waitForLogs(1);
		expect(entry).toMatchObject({
			hasError: true,
			unifiedFinishReason: "upstream_error",
		});
		expect(Number(entry.cost)).toBe(0);
	});

	test.each([
		{ bytes: [0x7b, 0x22, 0xff, 0x02, 0x04, 0x00], contentType: "audio/pcm" },
		{ bytes: [0x3c, 0x61, 0x3e, 0x00, 0xff, 0xff], contentType: "audio/pcm" },
		{ bytes: [0x3c, 0x61, 0x3e, 0x20, 0xff, 0xff], contentType: "audio/pcm" },
		{
			bytes: [...Buffer.from("<a>".padEnd(64)), 0xff, 0xff],
			contentType: "audio/pcm",
		},
		{
			bytes: [0x5b, 0x00, ...new Array<number>(62).fill(0)],
			contentType: "audio/pcm",
		},
		{
			bytes: [0x7b, ...new Array<number>(63).fill(0x41), 0, 0],
			contentType: "audio/pcm",
		},
		{ bytes: [0x7b, 0x22], contentType: "audio/pcm" },
		{ bytes: [0x7b, 0x22], contentType: "application/octet-stream" },
		{ bytes: [0x5b, 0x31], contentType: null },
	])(
		"binary audio with a text-like first sample remains intact: $bytes ($contentType)",
		async ({ bytes, contentType }) => {
			await seed();
			const audio = new Uint8Array(bytes);
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				new Response(audio, {
					headers: contentType ? { "Content-Type": contentType } : {},
				}),
			);
			const res = await speak("azure/tts-1", { response_format: "pcm" });
			expect(res.status).toBe(200);
			expect(new Uint8Array(await res.arrayBuffer())).toEqual(audio);
			const [entry] = await waitForLogs(1);
			expect(entry.hasError).toBe(false);
		},
	);

	test.each([
		["text/plain", 1],
		["audio/mpeg", 1],
		[null, 1],
		[null, 64],
		["text/plain", 100],
	] as const)(
		"unlabeled JSON is not binary audio (%s, %i padding bytes)",
		async (contentType, padding) => {
			await seed();
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(encode(" ".repeat(padding) + "{"));
					controller.enqueue(encode('"error":{"message":"No audio"}}'));
					controller.close();
				},
			});
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				new Response(body, {
					headers: contentType ? { "Content-Type": contentType } : {},
				}),
			);
			const res = await speak("azure/tts-1");
			expect(res.status).toBe(502);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
				timeToFirstToken: null,
			});
			expect(Number(entry.cost)).toBe(0);
		},
	);

	test.each([16, 64, 80, 5000])(
		"a mislabeled HTML opening tag is not audio (%i bytes of attributes)",
		async (length) => {
			await seed();
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(encode('<html lang="en" data-error="'));
					controller.enqueue(encode("x".repeat(length)));
					controller.enqueue(encode('"><body>Unavailable</body></html>'));
					controller.close();
				},
			});
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				new Response(body, { headers: { "Content-Type": "audio/mpeg" } }),
			);
			const response = await speak("azure/tts-1");
			expect(response.status).toBe(502);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
				timeToFirstToken: null,
				responseSize: 0,
			});
			expect(Number(entry.cost)).toBe(0);
		},
	);

	test.each([
		"text/html; charset=UTF-8",
		"application/xhtml+xml",
		"audio/mpeg",
		null,
	])("an HTML error is not binary audio (%s)", async (contentType) => {
		await seed();
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(encode("  <!DO"));
				controller.enqueue(
					encode("CTYPE html><html><body>Unavailable</body></html>"),
				);
				controller.close();
			},
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(body, {
				headers: contentType ? { "Content-Type": contentType } : {},
			}),
		);
		const response = await speak("azure/tts-1");
		expect(response.status).toBe(502);
		const [entry] = await waitForLogs(1);
		expect(entry).toMatchObject({
			hasError: true,
			unifiedFinishReason: "upstream_error",
			timeToFirstToken: null,
		});
		expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
		expect(Number(entry.cost)).toBe(0);
	});

	test.each([
		{ contentType: "audio/mpeg", payload: [{ error: "unavailable" }] },
		{
			contentType: "audio/pcm",
			payload: { error: "upstream \uFFFD unavailable" },
		},
		{ contentType: "text/plain", payload: [{ error: "unavailable" }] },
		{ contentType: "text/plain", payload: ["No audio"] },
		{ contentType: "application/octet-stream", payload: [0, false, null] },
	])(
		"a JSON payload labeled $contentType cannot be billed as audio: $payload",
		async ({ contentType, payload }) => {
			await seed();
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json(payload, {
					headers: { "Content-Type": contentType },
				}),
			);
			const res = await speak("azure/tts-1");
			expect(res.status).toBe(502);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
				timeToFirstToken: null,
			});
			expect(Number(entry.cost)).toBe(0);
		},
	);

	test.each(["application/json; charset=utf-8", "application/problem+json"])(
		"does not serve or bill a binary speech JSON error (%s)",
		async (contentType) => {
			await seed();
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json(
					{ error: { code: "server_error", message: "No audio" } },
					{ headers: { "Content-Type": contentType } },
				),
			);
			const res = await speak("azure/tts-1");
			expect(res.status).toBe(502);
			expect(await res.json()).toMatchObject({
				error: { type: "upstream_error" },
			});
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
				timeToFirstToken: null,
			});
			expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
			expect(Number(entry.cost)).toBe(0);
		},
	);

	test.each([false, true])(
		"delivers audio before upstream completion (SSE %s)",
		async (sse) => {
			await seed();
			let finish!: () => void;
			const gate = new Promise<void>((resolve) => {
				finish = resolve;
			});
			upstream(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(encode(sse ? delta("FIRST") : "FIRST"));
						await gate;
						controller.enqueue(encode(sse ? delta("SECOND") + done : "SECOND"));
						controller.close();
					},
				}),
				sse,
			);
			const pending = speak(sse ? "azure/gpt-4o-mini-tts" : "azure/tts-1");
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const response = await Promise.race([
					pending,
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() =>
								reject(
									new Error("Speech response buffered until upstream EOF"),
								),
							1500,
						);
					}),
				]);
				expect(response.status).toBe(200);
				expect(response.headers.has("Content-Length")).toBe(false);
				const reader = response.body!.getReader();
				expect(Buffer.from((await reader.read()).value!).toString()).toBe(
					"FIRST",
				);
				finish();
				let rest = "";
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) {
						break;
					}
					rest += Buffer.from(chunk.value).toString();
				}
				expect(rest).toBe("SECOND");
				const [log] = await waitForLogs(1);
				expect(log).toMatchObject({
					streamed: true,
					canceled: false,
					hasError: false,
					responseSize: 11,
				});
				if (sse) {
					expect(log).toMatchObject({
						promptTokens: "7",
						completionTokens: "42",
						estimatedCost: false,
					});
				}
			} finally {
				clearTimeout(timer);
				finish();
				await pending;
			}
		},
	);
	test("forwards native SSE events, adds the cost to the completion event and logs terminal usage", async () => {
		await seed();
		const payload = delta("FIRST") + done;
		const spy = upstream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encode(payload));
					controller.close();
				},
			}),
			true,
		);
		const response = await speak("azure/gpt-4o-mini-tts", {
			stream_format: "sse",
			response_format: "mp3",
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("text/event-stream");
		const text = await response.text();
		expect(text.startsWith(delta("FIRST"))).toBe(true);
		const doneEvent = JSON.parse(text.slice(delta("FIRST").length + 6));
		expect(doneEvent).toMatchObject({
			type: "speech.audio.done",
			usage: { input_tokens: 7, output_tokens: 42, total_tokens: 49 },
		});
		const speechCall = spy.mock.calls.find(([url]) =>
			String(url).endsWith("/audio/speech"),
		);
		expect(JSON.parse(String(speechCall?.[1]?.body))).toMatchObject({
			stream_format: "sse",
			response_format: "mp3",
		});
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			promptTokens: "7",
			completionTokens: "42",
			estimatedCost: false,
			streamed: true,
		});
	});

	test("retains string-only voice validation for legacy speech", async () => {
		await seed();
		const spy = vi.spyOn(globalThis, "fetch");
		const response = await speak("azure/tts-1", {
			voice: { id: "custom-voice" },
		});
		expect(response.status).toBe(400);
		expect(
			spy.mock.calls.some(([url]) => String(url).endsWith("/audio/speech")),
		).toBe(false);
	});

	test("re-frames legacy binary speech as SSE events without asking the upstream for SSE", async () => {
		await seed();
		const spy = upstream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encode("FIRST"));
					controller.enqueue(encode("SECOND"));
					controller.close();
				},
			}),
			false,
		);
		const input = "Hello legacy speech";
		const response = await speak("azure/tts-1", {
			input,
			stream_format: "sse",
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("text/event-stream");
		const text = await response.text();
		expect(text.startsWith(delta("FIRST") + delta("SECOND"))).toBe(true);
		const doneEvent = JSON.parse(
			text.slice((delta("FIRST") + delta("SECOND")).length + 6),
		);
		expect(doneEvent).toMatchObject({
			type: "speech.audio.done",
			usage: { input_characters: input.length },
		});
		const speechCall = spy.mock.calls.find(([url]) =>
			String(url).endsWith("/audio/speech"),
		);
		expect(JSON.parse(String(speechCall?.[1]?.body))).not.toHaveProperty(
			"stream_format",
		);
		const [log] = await waitForLogs(1);
		expect(Number(log.cost)).toBe(doneEvent.usage.cost);
	});

	test("disconnect drains native usage and bills authorized generation exactly once", async () => {
		await seed();
		let source!: ReadableStreamDefaultController<Uint8Array>;
		upstream(
			new ReadableStream({
				start(controller) {
					source = controller;
					controller.enqueue(encode(delta("FIRST")));
				},
			}),
			true,
		);
		const response = await speak();
		const reader = response.body!.getReader();
		await reader.read();
		await reader.cancel();
		source.enqueue(encode(delta("DISCARDED") + done));
		source.close();
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			canceled: true,
			finishReason: "canceled",
			responseSize: 5,
			promptTokens: "7",
			completionTokens: "42",
			estimatedCost: false,
		});
		expect(Number(logs[0].outputCost)).toBeGreaterThan(0);
	});
	test.each([false, true])(
		"a saturated speech buffer preserves uptime but omits timing (SSE %s)",
		async (sse) => {
			await seed();
			const audio = "x".repeat(256 * 1024);
			upstream(
				new ReadableStream({
					start(controller) {
						for (let i = 0; i < 6; i++) {
							controller.enqueue(encode(sse ? delta(audio) : audio));
						}
						if (sse) {
							controller.enqueue(encode(done));
						}
						controller.close();
					},
				}),
				sse,
			);
			const response = await speak(
				sse ? "azure/gpt-4o-mini-tts" : "azure/tts-1",
			);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect((await response.arrayBuffer()).byteLength).toBe(6 * audio.length);
			const [entry] = await waitForLogs(1);
			expect(entry.duration).toBeGreaterThanOrEqual(190);
			expect(entry).toMatchObject({
				routingMetadata: { providerTimingUnavailable: true },
				timeToFirstToken: null,
				hasError: false,
				canceled: false,
				unifiedFinishReason: "completed",
				responseSize: 6 * audio.length,
			});
		},
	);

	test.each([false, true])(
		"a binary speech deadline while awaiting delivery is not an upstream timeout (full queue: %s)",
		async (full) => {
			await seed();
			const deadline = new AbortController();
			vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
			upstream(
				new ReadableStream({
					start(controller) {
						const audio = encode(full ? "x".repeat(256 * 1024) : "sample");
						for (let i = 0; i < 6; i++) {
							controller.enqueue(audio);
						}
						controller.close();
					},
				}),
				false,
			);
			const start = Date.now();
			const response = await speak("azure/tts-1");
			const reader = response.body!.getReader();
			await new Promise((resolve) => setTimeout(resolve, 25));
			const upstreamElapsed = Date.now() - start;
			await new Promise((resolve) => setTimeout(resolve, 200));
			deadline.abort(new DOMException("Delivery deadline", "TimeoutError"));
			await expect(reader.read()).rejects.toThrow("Delivery deadline");
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				canceled: true,
				unifiedFinishReason: "canceled",
				responseSize: 0,
			});
			if (full) {
				expect(entry.duration).toBeGreaterThanOrEqual(190);
			} else {
				expect(entry.duration).toBeLessThanOrEqual(upstreamElapsed);
			}
			expect(Number(entry.cost)).toBeGreaterThan(0);
		},
	);

	test("a delivery deadline after completed audio is not a provider timeout", async () => {
		await seed();
		const deadline = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		const canceled = vi.fn();
		upstream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encode(delta("FIRST") + delta("LAST") + done));
				},
				cancel: canceled,
			}),
			true,
		);
		const start = Date.now();
		const response = await speak();
		const reader = response.body!.getReader();
		await reader.read();
		await vi.waitFor(() => expect(canceled).toHaveBeenCalledOnce());
		const upstreamElapsed = Date.now() - start;
		await new Promise((resolve) => setTimeout(resolve, 200));
		deadline.abort(new DOMException("Delivery deadline", "TimeoutError"));
		await expect(reader.read()).rejects.toThrow("Delivery deadline");
		const [entry] = await waitForLogs(1);
		expect(entry).toMatchObject({
			canceled: true,
			unifiedFinishReason: "canceled",
			completionTokens: "42",
		});
		expect(entry.duration).toBeLessThanOrEqual(upstreamElapsed);
		expect(Number(entry.outputCost)).toBeGreaterThan(0);
	});

	test("a speech stream timeout counts as a provider failure", async () => {
		await seed();
		let source!: ReadableStreamDefaultController<Uint8Array>;
		upstream(
			new ReadableStream({
				start(controller) {
					source = controller;
					controller.enqueue(encode(delta("FIRST")));
				},
			}),
			true,
		);
		const response = await speak();
		const reader = response.body!.getReader();
		await reader.read();
		source.error(new DOMException("Speech timed out", "TimeoutError"));
		await expect(reader.read()).rejects.toThrow("Speech timed out");
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			hasError: true,
			canceled: false,
			finishReason: "timeout",
			unifiedFinishReason: "upstream_error",
			errorDetails: { statusCode: 504 },
		});
	});

	test("records truncated native usage as failed, estimated accounting", async () => {
		await seed();
		let source!: ReadableStreamDefaultController<Uint8Array>;
		upstream(
			new ReadableStream({
				start(controller) {
					source = controller;
					controller.enqueue(encode(delta("FIRST")));
				},
			}),
			true,
		);
		const response = await speak();
		expect(response.status).toBe(200);
		const reader = response.body!.getReader();
		expect(Buffer.from((await reader.read()).value!).toString()).toBe("FIRST");
		source.close();
		await expect(reader.read()).rejects.toThrow("before completion");
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			hasError: true,
			finishReason: "upstream_error",
			estimatedCost: true,
			promptTokens: null,
			completionTokens: null,
			responseSize: 5,
		});
		expect(Number(log.inputCost)).toBeGreaterThan(0);
	});

	test("resets a served response that truncates, without an unhandled error log", async () => {
		await seed();
		let source!: ReadableStreamDefaultController<Uint8Array>;
		upstream(
			new ReadableStream({
				start(controller) {
					source = controller;
					controller.enqueue(encode(delta("FIRST")));
				},
			}),
			true,
		);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const server = serve({ fetch: app.fetch, port: 0 });
		try {
			await new Promise((resolve) => server.once("listening", resolve));
			const { port } = server.address() as AddressInfo;
			let audio = "";
			const outcome = await new Promise<string>((resolve) => {
				const req = request(
					`http://127.0.0.1:${port}/v1/audio/speech`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer test-token-speech-stream",
						},
					},
					(res) => {
						res.once("data", () => source.close());
						res.on("data", (chunk: Buffer) => (audio += chunk.toString()));
						res.on("end", () => resolve(res.complete ? "complete" : "reset"));
						res.on("error", () => resolve("reset"));
					},
				);
				req.on("error", () => resolve("reset"));
				req.end(
					JSON.stringify({
						model: "azure/gpt-4o-mini-tts",
						input: "Hello streaming audio",
					}),
				);
			});
			expect(outcome).toBe("reset");
			expect(audio).toBe("FIRST");
			const [log] = await waitForLogs(1);
			expect(log).toMatchObject({
				hasError: true,
				canceled: false,
				finishReason: "upstream_error",
				estimatedCost: true,
			});
			expect(errors).not.toHaveBeenCalled();
		} finally {
			server.close();
		}
	});

	test("records zero delivered bytes when native usage truncates before consumption", async () => {
		await seed();
		upstream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encode(delta("FIRST")));
					controller.close();
				},
			}),
			true,
		);
		const response = await speak();
		expect(response.status).toBe(200);
		const [log] = await waitForLogs(1);
		await expect(response.arrayBuffer()).rejects.toThrow("before completion");
		expect(log).toMatchObject({
			hasError: true,
			finishReason: "upstream_error",
			estimatedCost: true,
			promptTokens: null,
			completionTokens: null,
			responseSize: 0,
		});
		expect(Number(log.inputCost)).toBeGreaterThan(0);
	});

	test("character-priced cancellation retains accepted input billing", async () => {
		await seed();
		upstream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encode("FIRST"));
				},
			}),
			false,
		);
		const response = await speak("azure/tts-1");
		const reader = response.body!.getReader();
		await reader.read();
		await reader.cancel();
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			canceled: true,
			responseSize: 5,
			estimatedCost: false,
		});
		expect(Number(log.inputCost)).toBeGreaterThan(0);
	});
}

describe("native speech streaming", speechStreamingTests);
