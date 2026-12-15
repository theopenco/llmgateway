import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { buildAwsEventStreamMessage } from "./test-utils/mock-openai-server.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

function combine(...frames: Uint8Array[]): Uint8Array {
	const buffer = new Uint8Array(
		frames.reduce((size, frame) => size + frame.length, 0),
	);
	let offset = 0;
	for (const frame of frames) {
		buffer.set(frame, offset);
		offset += frame.length;
	}
	return buffer;
}

function mockUpstream(chunks: (Uint8Array | Error)[]) {
	let reads = 0;
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				const chunk = chunks[reads++];
				if (chunk instanceof Error) {
					throw chunk;
				}
				if (chunk) {
					controller.enqueue(chunk);
				} else {
					controller.close();
				}
			},
			cancel,
		},
		{ highWaterMark: 0 },
	);
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response(body, {
			headers: { "content-type": "application/vnd.amazon.eventstream" },
		}),
	);
	return { cancel, reads: () => reads };
}

async function startStream(): Promise<Response> {
	const res = await app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer test-token",
			"x-no-fallback": "true",
		},
		body: JSON.stringify({
			// Still served through Converse, which streams AWS EventStream frames.
			model: "aws-bedrock/claude-sonnet-4-5",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		}),
	});
	expect(res.status).toBe(200);
	return res;
}

async function requestStream(): Promise<string> {
	return await (await startStream()).text();
}

function expectSingleErrorBeforeDone(text: string) {
	expect(text.match(/event: error/g)).toHaveLength(1);
	expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
	expect(text.indexOf("event: error")).toBeLessThan(
		text.indexOf("data: [DONE]"),
	);
	expect(
		text
			.trim()
			.split(/\r?\n\r?\n/)
			.at(-1),
	).toContain("data: [DONE]");
}

describe("AWS EventStream framing", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"test-provider-key",
				"provider-key-id",
				"org-id",
			),
			provider: "aws-bedrock",
			organizationId: "org-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each(["undersized", "oversized headers", "header field overrun"])(
		"aborts %s without reading more upstream bytes",
		async (kind) => {
			const invalid = new Uint8Array(18);
			const view = new DataView(invalid.buffer);
			if (kind === "oversized headers") {
				view.setUint32(0, 18);
				view.setUint32(4, 3);
			} else if (kind === "header field overrun") {
				view.setUint32(0, 18);
				view.setUint32(4, 2);
				invalid[12] = 3;
			}
			const upstream = mockUpstream([invalid, new Uint8Array(16)]);
			const text = await requestStream();
			expectSingleErrorBeforeDone(text);
			expect(text).toContain("malformed_event_stream");
			expect(upstream.cancel).toHaveBeenCalledOnce();
			expect(upstream.reads()).toBe(1);
			const [log] = await waitForLogs(1);
			expect(log.finishReason).toBe("upstream_error");
			expect(log.errorDetails?.statusCode).toBe(502);
		},
	);

	it.each([16, 2048])(
		"delivers a valid prefix before rejecting a %i-byte tail",
		async (tailLength) => {
			vi.stubEnv("MAX_STREAMING_BUFFER_MB", "0.001");
			mockUpstream([
				combine(
					buildAwsEventStreamMessage("contentBlockDelta", {
						delta: { text: "hello" },
						contentBlockIndex: 0,
					}),
					new Uint8Array(tailLength),
				),
			]);
			const text = await requestStream();
			expectSingleErrorBeforeDone(text);
			expect(text).toContain("malformed_event_stream");
			expect(text).toContain('"content":"hello"');
			expect(text.indexOf('"content":"hello"')).toBeLessThan(
				text.indexOf("event: error"),
			);
		},
	);

	it.each([5, 15])(
		"rejects %i pending metadata bytes at EOF after messageStop",
		async (size) => {
			const metadata = buildAwsEventStreamMessage("metadata", {
				usage: { inputTokens: 3, outputTokens: 4 },
			});
			mockUpstream([
				buildAwsEventStreamMessage("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { text: "valid prefix" },
				}),
				buildAwsEventStreamMessage("messageStop", { stopReason: "end_turn" }),
				metadata.slice(0, size),
			]);
			const body = await requestStream();
			expect(body).toContain("valid prefix");
			expectSingleErrorBeforeDone(body);
			expect(body).toContain("malformed_event_stream");
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
			expect(Number(entry.cost)).toBe(0);
		},
	);

	it("a malformed JSON payload fails after a valid prefix even before messageStop", async () => {
		const broken = buildAwsEventStreamMessage("contentBlockDelta", {
			delta: { text: "lost" },
		});
		broken[broken.length - 5] = 123;
		mockUpstream([
			combine(
				buildAwsEventStreamMessage("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { text: "valid prefix" },
				}),
				broken,
				buildAwsEventStreamMessage("messageStop", { stopReason: "end_turn" }),
			),
		]);
		const text = await requestStream();
		expectSingleErrorBeforeDone(text);
		expect(text).toContain("valid prefix");
		expect(text).not.toContain('"finish_reason":"stop"');
		const [entry] = await waitForLogs(1);
		expect(entry).toMatchObject({
			hasError: true,
			unifiedFinishReason: "upstream_error",
		});
		expect(Number(entry.cost)).toBe(0);
	});

	it("preserves a provider exception without emitting errors after DONE", async () => {
		mockUpstream([
			combine(
				buildAwsEventStreamMessage("modelStreamErrorException", {
					message: "upstream failed",
					originalStatusCode: 503,
				}),
				new Uint8Array(16),
			),
		]);
		const text = await requestStream();
		expectSingleErrorBeforeDone(text);
		expect(text).toContain("modelStreamErrorException");
		expect(text).not.toContain("malformed_event_stream");
		const [log] = await waitForLogs(1);
		expect(log.errorDetails?.statusCode).toBe(503);
	});

	it("caps an incomplete binary frame using the streaming buffer limit", async () => {
		vi.stubEnv("MAX_STREAMING_BUFFER_MB", "0.001");
		try {
			const incomplete = new Uint8Array(2048);
			new DataView(incomplete.buffer).setUint32(0, 0xffffffff);
			const upstream = mockUpstream([incomplete, incomplete]);
			const text = await requestStream();
			expectSingleErrorBeforeDone(text);
			expect(text).toContain("buffer_overflow");
			expect(upstream.cancel).toHaveBeenCalledOnce();
			expect(upstream.reads()).toBe(1);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("a failed Bedrock read preserves frames queued behind the first write", async () => {
		const first = buildAwsEventStreamMessage("contentBlockDelta", {
			contentBlockIndex: 0,
			delta: { text: "first" },
		});
		const second = buildAwsEventStreamMessage("contentBlockDelta", {
			contentBlockIndex: 0,
			delta: { text: "queued" },
		});
		const upstream = mockUpstream([first, second, new TypeError("terminated")]);
		const response = await startStream();
		await vi.waitFor(() => expect(upstream.reads()).toBe(3));
		const body = await response.text();
		expect(body).toContain("queued");
		expectSingleErrorBeforeDone(body);
	});

	it("rejects Bedrock usage and messageStop without output or a stop reason", async () => {
		mockUpstream([
			buildAwsEventStreamMessage("messageStart", { role: "assistant" }),
			buildAwsEventStreamMessage("messageStop", {}),
			buildAwsEventStreamMessage("metadata", {
				usage: { inputTokens: 2, outputTokens: 5, totalTokens: 7 },
			}),
		]);
		expectSingleErrorBeforeDone(await requestStream());
		const [log] = await waitForLogs(1);
		expect(log.unifiedFinishReason).toBe("upstream_error");
	});

	it.each([1, 0.1])(
		"excludes stalled delivery from Bedrock timings with a %s MB queue",
		async (bufferMb) => {
			vi.stubEnv("MAX_STREAMING_BUFFER_MB", String(bufferMb));
			const upstream = mockUpstream([
				buildAwsEventStreamMessage("messageStart", { role: "assistant" }),
				buildAwsEventStreamMessage("contentBlockStart", {
					contentBlockIndex: 1,
					start: { toolUse: { toolUseId: "tool-1", name: "search" } },
				}),
				...Array.from({ length: 2 }, () =>
					buildAwsEventStreamMessage("contentBlockDelta", {
						contentBlockIndex: 1,
						delta: { toolUse: { input: "x".repeat(70 * 1024) } },
					}),
				),
				buildAwsEventStreamMessage("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { text: "hello" },
				}),
				buildAwsEventStreamMessage("messageStop", { stopReason: "end_turn" }),
			]);
			const start = Date.now();
			const res = await startStream();
			await vi.waitFor(() =>
				expect(upstream.reads()).toBeGreaterThanOrEqual(4),
			);
			if (bufferMb === 1) {
				await vi.waitFor(() => expect(upstream.reads()).toBe(7));
			} else {
				expect(upstream.reads()).toBeLessThan(7);
			}
			const pausedAt = Date.now();
			await new Promise((resolve) => setTimeout(resolve, 300));
			const resumedAt = Date.now();
			expect(await res.text()).toContain("hello");
			const upstreamElapsed = Date.now() - start - (resumedAt - pausedAt);
			const [entry] = await waitForLogs(1);
			expect(entry.hasError).toBe(false);
			if (bufferMb === 1) {
				expect(entry.timeToFirstToken).toBeLessThanOrEqual(upstreamElapsed);
				expect(entry.duration).toBeLessThanOrEqual(upstreamElapsed);
			} else {
				expect(entry.timeToFirstToken).toBeNull();
				expect(entry.duration).toBeGreaterThanOrEqual(290);
				expect(entry.routingMetadata).toMatchObject({
					providerTimingUnavailable: true,
				});
			}
		},
	);

	it("waits for incomplete frames and closes a valid stream normally", async () => {
		const delta = buildAwsEventStreamMessage("contentBlockDelta", {
			delta: { text: "hello" },
			contentBlockIndex: 0,
		});
		mockUpstream([
			delta.slice(0, 7),
			delta.slice(7),
			buildAwsEventStreamMessage("messageStop", { stopReason: "end_turn" }),
		]);
		const text = await requestStream();
		expect(text).toContain('"content":"hello"');
		expect(text).not.toContain("event: error");
		expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
	});
});
