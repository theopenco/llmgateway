import { serve } from "@hono/node-server";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { randomToken } from "@llmgateway/shared/random";

import { app } from "./app.js";
import { waitForPendingWork } from "./lib/pending-work.js";
import {
	resetMockCheckpoints,
	startMockServer,
	stopMockServer,
	waitForMockCheckpoint,
} from "./test-utils/mock-openai-server.js";
import {
	clearCache,
	waitForLogByRequestId,
} from "./test-utils/test-helpers.js";

import type { ServerType } from "@hono/node-server";

// These tests exercise *real* client cancellation: the gateway is served over
// an actual HTTP socket so that aborting the client request closes the socket
// and fires the handler's `c.req.raw.signal`. The in-process `app.request()`
// harness used elsewhere does not surface the client abort to the handler, so
// cancellation cannot be tested there.
describe("client cancellation logging", () => {
	let mockServerUrl: string;
	let gatewayServer: ServerType;
	let gatewayUrl: string;

	async function setupFixtures() {
		await db
			.insert(tables.user)
			.values({ id: "user-id", name: "user", email: "user" })
			.onConflictDoNothing();
		await db
			.insert(tables.organization)
			.values({
				id: "org-id",
				name: "Test Organization",
				billingEmail: "user",
				plan: "pro",
				retentionLevel: "retain",
				credits: "100.00",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.userOrganization)
			.values({
				id: "user-org-id",
				userId: "user-id",
				organizationId: "org-id",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.project)
			.values({
				id: "project-id",
				name: "Test Project",
				organizationId: "org-id",
				mode: "api-keys",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.apiKey)
			.values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			})
			.onConflictDoNothing();
		// llmgateway provider has cancellation: true, so requestCanBeCanceled is
		// true and the abort propagates to the upstream request.
		await db
			.insert(tables.providerKey)
			.values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"sk-test-key",
					"provider-key-id",
					"org-id",
				),
				provider: "llmgateway",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			})
			.onConflictDoNothing();
	}

	async function resetState() {
		await clearCache();
		await db.delete(tables.log);
		await db.delete(tables.providerKey);
		await db.delete(tables.apiKey);
		await db.delete(tables.project);
		await db.delete(tables.userOrganization);
		await db.delete(tables.organization);
		await db.delete(tables.user);
	}

	beforeAll(async () => {
		mockServerUrl = await startMockServer();
		gatewayUrl = await new Promise<string>((resolve) => {
			gatewayServer = serve({ fetch: app.fetch, port: 0 }, (info) =>
				resolve(`http://localhost:${info.port}`),
			);
		});
	});

	afterAll(async () => {
		stopMockServer();
		await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
	});

	beforeEach(async () => {
		resetMockCheckpoints();
		await resetState();
		await setupFixtures();
	});

	// Give the gateway a beat to move past the checkpoint (e.g. from the fetch
	// settling into res.text()/res.json()) before aborting. Any earlier or later
	// abort ordering still logs `canceled: true`, so this only biases toward the
	// specific path each test targets — it is not load-bearing for correctness.
	function settle() {
		return new Promise((resolve) => setTimeout(resolve, 50));
	}

	// Pin the gateway's request id (it honors x-request-id) so each test can
	// wait for exactly its own log row instead of counting all rows in the
	// table, which is brittle against any stray row from another request.
	function postChat(
		content: string,
		signal: AbortSignal,
		requestId: string,
		options?: { stream?: boolean },
	) {
		return fetch(`${gatewayUrl}/v1/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "llmgateway/custom",
				messages: [{ role: "user", content }],
				...(options?.stream ? { stream: true } : {}),
			}),
			signal,
		});
	}

	test("disconnect during initial stream inspection is canceled", async () => {
		const requestId = crypto.randomUUID();
		const controller = new AbortController();
		const peek = waitForMockCheckpoint("TRIGGER_PEEK_ABORT");
		const pending = postChat(
			"TRIGGER_PEEK_ABORT",
			controller.signal,
			requestId,
			{ stream: true },
		);
		await peek;
		await settle();
		controller.abort();
		await pending.catch(() => {});
		await expectCanceledLog(requestId);
	}, 15000);

	// /v1/messages and /v1/responses run the chat handler through an in-process
	// app.request() hop; the caller's disconnect must reach that inner request.
	test.each(["/v1/messages", "/v1/responses"] as const)(
		"disconnect mid-stream on %s cancels the inner chat request",
		async (path) => {
			const requestId = crypto.randomUUID();
			const controller = new AbortController();
			const stalled = waitForMockCheckpoint("TRIGGER_STALLED_STREAM");
			const content = `TRIGGER_STALLED_STREAM ${randomToken()}`;
			const pending = fetch(`${gatewayUrl}${path}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-request-id": requestId,
				},
				body: JSON.stringify(
					path === "/v1/messages"
						? {
								model: "llmgateway/custom",
								stream: true,
								max_tokens: 100,
								messages: [{ role: "user", content }],
							}
						: { model: "llmgateway/custom", stream: true, input: content },
				),
				signal: controller.signal,
			});
			await stalled;
			await settle();
			controller.abort();
			await pending.catch(() => {});
			await expectCanceledLog(requestId);
		},
		15000,
	);

	test("a /v1/responses stream canceled by the client is not stored", async () => {
		const requestId = crypto.randomUUID();
		const controller = new AbortController();
		const res = await fetch(`${gatewayUrl}/v1/responses`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "llmgateway/custom",
				stream: true,
				input: `TRIGGER_STALLED_STREAM ${randomToken()}`,
			}),
			signal: controller.signal,
		});
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let text = "";
		let responseId: string | undefined;
		while (!responseId) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			text += decoder.decode(value, { stream: true });
			responseId = /"id":"(resp_[^"]+)"/.exec(text)?.[1];
		}
		expect(responseId).toBeDefined();
		controller.abort();
		await reader.read().catch(() => {});
		await expectCanceledLog(requestId);
		// Storage runs in the outer stream callback, after the inner log row.
		expect(await waitForPendingWork(5000)).toBe(0);

		const stored = await fetch(`${gatewayUrl}/v1/responses/${responseId}`, {
			headers: { Authorization: "Bearer real-token" },
		});
		expect(stored.status).toBe(404);
	}, 15000);

	test.each([
		["TRIGGER_NO_STREAM_BODY", 502, "upstream_error"],
		["TRIGGER_5XX_BODY_HANG", 500, "upstream_error"],
		["TRIGGER_5XX_BODY_DROP", 500, "upstream_error"],
		["TRIGGER_4XX_BODY_DROP", 400, "client_error"],
	] as const)(
		"logs one failed attempt for %s",
		async (trigger, statusCode, reason) => {
			const requestId = crypto.randomUUID();
			vi.stubEnv("AI_STREAMING_TIMEOUT_MS", "1000");
			try {
				const res = await postChat(
					trigger,
					new AbortController().signal,
					requestId,
					{ stream: true },
				);
				expect(res.status).toBe(200);
				const body = await res.text();
				expect(body).toContain("[DONE]");
				const entry = await waitForLogByRequestId(requestId, 3000);
				expect(entry).toMatchObject({
					hasError: true,
					canceled: false,
					unifiedFinishReason: reason,
					errorDetails: { statusCode },
				});
				expect(
					await db.query.log.findMany({
						where: { requestId: { eq: requestId } },
					}),
				).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
			}
		},
		15000,
	);

	test("preserves a non-streaming bad request when the provider drops its body", async () => {
		const requestId = crypto.randomUUID();
		const res = await postChat(
			"TRIGGER_4XX_BODY_DROP",
			new AbortController().signal,
			requestId,
		);
		expect(res.status).toBe(400);
		await res.text();
		const entry = await waitForLogByRequestId(requestId);
		expect(entry).toMatchObject({
			unifiedFinishReason: "client_error",
			errorDetails: { statusCode: 400 },
			retried: false,
		});
	});

	test("includes slow non-streaming error responses in attempt duration", async () => {
		const requestId = crypto.randomUUID();
		const res = await postChat(
			"TRIGGER_DELAYED_5XX",
			new AbortController().signal,
			requestId,
		);
		expect(res.status).toBe(500);
		await res.text();
		const entry = await waitForLogByRequestId(requestId);
		expect(entry.duration).toBeGreaterThanOrEqual(340);
	});

	test("a client disconnect after an explicit stream failure cannot erase it", async () => {
		const requestId = crypto.randomUUID();
		const controller = new AbortController();
		const failed = waitForMockCheckpoint("TRIGGER_HOLD_AFTER_FAILURE");
		const pending = postChat(
			"TRIGGER_HOLD_AFTER_FAILURE",
			controller.signal,
			requestId,
			{ stream: true },
		);
		await failed;
		await settle();
		controller.abort();
		await Promise.allSettled([pending]);
		const entry = await waitForLogByRequestId(requestId);
		expect(entry).toMatchObject({
			canceled: false,
			hasError: true,
			unifiedFinishReason: "upstream_error",
		});
		expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
	}, 30000);

	test("includes a delayed success body in non-streaming duration", async () => {
		const requestId = `timed-body-${crypto.randomUUID()}`;
		const res = await postChat(
			`TRIGGER_DELAYED_BODY ${randomToken()}`,
			new AbortController().signal,
			requestId,
		);
		expect(res.status).toBe(200);
		await res.text();
		const entry = await waitForLogByRequestId(requestId);
		expect(entry.hasError).toBe(false);
		expect(entry.duration).toBeGreaterThanOrEqual(340);
	});

	test("counts a streaming buffer overflow as a gateway error", async () => {
		vi.stubEnv("MAX_STREAMING_BUFFER_MB", "0.00001");
		try {
			const requestId = `overflow-${crypto.randomUUID()}`;
			const res = await postChat(
				randomToken(),
				new AbortController().signal,
				requestId,
				{ stream: true },
			);
			expect(await res.text()).toContain("buffer_overflow");
			const entry = await waitForLogByRequestId(requestId);
			expect(entry.hasError).toBe(true);
			expect(entry.unifiedFinishReason).toBe("gateway_error");
		} finally {
			vi.unstubAllEnvs();
		}
	}, 15000);

	test("a stop event cannot hide malformed upstream stream data", async () => {
		const requestId = `bad-sse-${crypto.randomUUID()}`;
		const res = await postChat(
			`TRIGGER_BAD_SSE_JSON ${randomToken()}`,
			new AbortController().signal,
			requestId,
			{ stream: true },
		);
		expect(await res.text()).toContain("[DONE]");
		const entry = await waitForLogByRequestId(requestId);
		expect(entry.hasError).toBe(true);
		expect(entry.unifiedFinishReason).toBe("upstream_error");
	});

	test("counts timeout after streaming starts as an upstream error", async () => {
		vi.stubEnv("AI_STREAMING_TIMEOUT_MS", "1500");
		try {
			const requestId = `timed-stream-${crypto.randomUUID()}`;
			const res = await postChat(
				`TRIGGER_STALLED_STREAM ${randomToken()}`,
				new AbortController().signal,
				requestId,
				{ stream: true },
			);
			expect(await res.text()).toContain("upstream_timeout");
			const entry = await waitForLogByRequestId(requestId);
			expect(entry.hasError).toBe(true);
			expect(entry.unifiedFinishReason).toBe("upstream_error");
		} finally {
			vi.unstubAllEnvs();
		}
	}, 15000);

	// Wait for this request's canceled log and assert its shape. The long
	// deadline (well past waitForLogs' 10s default) absorbs slow CI runners and
	// the log worker's internal insert retry backoff, which can delay a queued
	// log by tens of seconds; each test's vitest timeout is sized above it.
	async function expectCanceledLog(requestId: string) {
		const log = await waitForLogByRequestId(requestId, 60000);
		expect(log.canceled).toBe(true);
		expect(log.finishReason).toBe("canceled");
		expect(log.hasError).toBe(false);
		expect(log.errorDetails).toBeNull();
		// Exactly one row for this request: a canceled request must not also
		// produce a second (e.g. error) log entry.
		const logs = await db.query.log.findMany({
			where: { requestId: { eq: requestId } },
		});
		expect(logs.length).toBe(1);
	}

	test(
		"abort before the upstream responds is logged as canceled, not an error",
		{ timeout: 90000 },
		async () => {
			const controller = new AbortController();
			const requestId = `cancel-mid-fetch-${crypto.randomUUID()}`;
			// Mock delays 5s before sending any response; abort lands while the
			// gateway is awaiting the upstream fetch. The checkpoint resolves once
			// the mock has received the gateway's upstream request and started its
			// delay, so the abort verifiably lands mid-fetch instead of racing a
			// fixed sleep against slow CI runners.
			const upstreamRequestReceived = waitForMockCheckpoint("TRIGGER_TIMEOUT");
			const requestPromise = postChat(
				`TRIGGER_TIMEOUT_5000 ${randomToken()}`,
				controller.signal,
				requestId,
			);
			await upstreamRequestReceived;
			controller.abort();

			await expect(requestPromise).rejects.toThrow();

			await expectCanceledLog(requestId);
		},
	);

	test(
		"abort while reading the response body is logged as canceled, not an error",
		{ timeout: 90000 },
		async () => {
			const controller = new AbortController();
			const requestId = `cancel-body-read-${crypto.randomUUID()}`;
			// Mock returns 200 headers + a partial body, then hangs without
			// finishing it. The abort lands while the gateway is awaiting
			// res.json(), exercising the body-read cancellation path. The
			// checkpoint resolves once the mock has flushed the partial body, so
			// the gateway verifiably has the upstream request in flight before the
			// abort fires.
			const partialBodyFlushed = waitForMockCheckpoint("TRIGGER_BODY_HANG");
			const requestPromise = postChat(
				`TRIGGER_BODY_HANG ${randomToken()}`,
				controller.signal,
				requestId,
			);
			await partialBodyFlushed;
			await settle();
			controller.abort();

			await expect(requestPromise).rejects.toThrow();

			await expectCanceledLog(requestId);
		},
	);

	test(
		"abort while reading a non-OK error body is logged as canceled, not an error",
		{ timeout: 90000 },
		async () => {
			const controller = new AbortController();
			const requestId = `cancel-error-body-${crypto.randomUUID()}`;
			// Mock returns a 500 status + a partial error body, then hangs without
			// finishing it. The abort lands while the gateway is awaiting res.text()
			// on the error path, exercising the error-body cancellation path. The
			// checkpoint resolves once the mock has flushed the partial error body,
			// so the gateway verifiably has the upstream request in flight before
			// the abort fires.
			const partialBodyFlushed = waitForMockCheckpoint("TRIGGER_5XX_BODY_HANG");
			const requestPromise = postChat(
				`TRIGGER_5XX_BODY_HANG ${randomToken()}`,
				controller.signal,
				requestId,
			);
			await partialBodyFlushed;
			await settle();
			controller.abort();

			await expect(requestPromise).rejects.toThrow();

			await expectCanceledLog(requestId);
		},
	);

	test(
		"abort while reading a non-OK error body during streaming is logged as canceled",
		{ timeout: 90000 },
		async () => {
			const controller = new AbortController();
			const requestId = `cancel-stream-error-body-${crypto.randomUUID()}`;
			// Same 500 + hanging error body as the non-streaming test, but with
			// stream: true so the abort lands in the streaming handler's wrapped
			// error-body res.text() instead of the non-streaming one.
			const partialBodyFlushed = waitForMockCheckpoint("TRIGGER_5XX_BODY_HANG");
			const requestPromise = postChat(
				`TRIGGER_5XX_BODY_HANG ${randomToken()}`,
				controller.signal,
				requestId,
				{ stream: true },
			);
			await partialBodyFlushed;
			await settle();
			controller.abort();

			// The gateway may already have started the SSE response, in which case
			// the fetch promise resolved and the abort tears down the body read
			// instead of rejecting the promise. Either way the request is finished.
			await requestPromise.catch(() => {});

			await expectCanceledLog(requestId);
		},
	);
});
