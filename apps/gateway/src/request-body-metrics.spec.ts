import { once } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import {
	gatewayRequestBodyBytes,
	gatewayRequestBodyInflightBytes,
	gatewayRequestBodyUncollectedBytes,
} from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import {
	requestBodyAcceptedMiddleware,
	requestBodyMetricsMiddleware,
} from "./middleware/request-body-metrics.js";
import { MAX_BODY_BYTES } from "./middleware/request-body.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import {
	resetFailOnceCounter,
	resetMockCheckpoints,
	waitForMockCheckpoint,
} from "./test-utils/mock-openai-server.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

import type { ServerTypes } from "./vars.js";
import type { ServerType } from "@hono/node-server";

const KEY = { Authorization: "Bearer real-token" };
const JSON_TYPE = { "Content-Type": "application/json" };
const MIB = 1024 * 1024;

async function gaugeValue(gauge: typeof gatewayRequestBodyInflightBytes) {
	return (await gauge.get()).values[0]?.value ?? 0;
}

/** What the histogram holds, as `endpoint result: count bytes`. */
async function counted(): Promise<string[]> {
	const { values } = await gatewayRequestBodyBytes.get();
	const read = (name: string) =>
		new Map(
			values
				.filter((value) => value.metricName === name)
				.map(({ labels, value }) => [
					`${labels.endpoint} ${labels.result}`,
					value,
				]),
		);
	const sums = read("gateway_request_body_bytes_sum");
	return [...read("gateway_request_body_bytes_count")].map(
		([labels, count]) => `${labels}: ${count} ${sums.get(labels)}`,
	);
}

function chatBody(content: string, extra: object = {}): string {
	return JSON.stringify({
		model: "together-ai/glm-4.7",
		messages: [{ role: "user", content }],
		...extra,
	});
}

describe("request body metrics", () => {
	const harness = createGatewayApiTestHarness();
	let server: ServerType;
	let url: string;

	beforeAll(async () => {
		server = serve({ fetch: app.fetch, port: 0 });
		await once(server, "listening");
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	beforeEach(async () => {
		resetFailOnceCounter();
		resetMockCheckpoints();
		gatewayRequestBodyBytes.reset();
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values(
			["first", "second"].map((id) => ({
				id,
				...encryptProviderKeyForStorage(`${id}-token`, id, "org-id"),
				provider: "together-ai",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			})),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	const post = async (
		body: BodyInit,
		{ path = "/v1/chat/completions", headers = {}, signal }: PostOptions = {},
	) =>
		await fetch(`${url}${path}`, {
			method: "POST",
			headers: { ...KEY, ...JSON_TYPE, ...headers },
			body,
			signal,
			duplex: "half",
		} as RequestInit);

	/** Waits for the body to be counted: its connection closes after the answer. */
	async function expectCounted(...expected: string[]) {
		await vi.waitFor(async () => expect(await counted()).toEqual(expected), {
			timeout: 5000,
		});
		expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(0);
	}

	/** Writes to a raw socket, for what `fetch` refuses to send. */
	async function sendRaw(head: string[], body = ""): Promise<Socket> {
		const socket = connect(Number(new URL(url).port), "127.0.0.1");
		socket.on("error", () => {});
		await once(socket, "connect");
		socket.write([...head, "Host: localhost", "\r\n"].join("\r\n") + body);
		return socket;
	}

	test.each([false, true])(
		"counts an answered request once (stream: %s)",
		async (stream) => {
			const body = chatBody("hello", { stream });
			const response = await post(body);
			expect(response.status).toBe(200);
			await response.text();
			await expectCounted(`chat_completions answered: 1 ${body.length}`);
		},
	);

	test.each([false, true])(
		"counts a request the provider fails once (stream: %s)",
		async (stream) => {
			const body = chatBody("TRIGGER_ERROR", { stream });
			await (await post(body)).text();
			await expectCounted(`chat_completions answered: 1 ${body.length}`);
		},
	);

	test("counts a request that is retried on another key once", async () => {
		const body = chatBody("TRIGGER_FAIL_ONCE");
		const response = await post(body);
		expect(response.status).toBe(200);
		await response.text();
		expect(await waitForLogs(2)).toHaveLength(2);
		await expectCounted(`chat_completions answered: 1 ${body.length}`);
	});

	test("counts a request that times out once", async () => {
		vi.stubEnv("AI_TIMEOUT_MS", "100");
		const body = chatBody("TRIGGER_TIMEOUT_1000");
		const response = await post(body);
		expect(response.status).toBeGreaterThanOrEqual(500);
		await response.text();
		await expectCounted(`chat_completions answered: 1 ${body.length}`);
	});

	test.each([
		["TRIGGER_TIMEOUT", "TRIGGER_TIMEOUT_1000", false],
		["TRIGGER_STALLED_STREAM", "TRIGGER_STALLED_STREAM", true],
	])(
		"counts a request the client cancels once (%s)",
		async (checkpoint, content, stream) => {
			const body = chatBody(content, { stream });
			const controller = new AbortController();
			const reached = waitForMockCheckpoint(checkpoint);
			const pending = post(body, { signal: controller.signal });
			await reached;
			expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(
				body.length,
			);
			controller.abort();
			await pending.then((response) => response.text()).catch(() => {});
			await expectCounted(`chat_completions canceled: 1 ${body.length}`);
		},
	);

	test("counts an upload the client gives up once", async () => {
		const socket = await sendRaw(
			[
				"POST /v1/chat/completions HTTP/1.1",
				"Content-Type: application/json",
				"Content-Length: 1000",
			],
			"{",
		);
		await vi.waitFor(async () =>
			expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(1000),
		);
		socket.destroy();
		await expectCounted("chat_completions canceled: 1 1000");
	});

	test.each([
		["chunked", ["Transfer-Encoding: chunked"], "4000\r\n", 16 * 1024],
		[
			"compressed",
			["Content-Encoding: gzip", "Content-Length: 200000"],
			"",
			200_000,
		],
	])(
		"counts a %s upload the client gives up as canceled",
		async (_, headers, frame, size) => {
			const socket = await sendRaw(
				[
					"POST /v1/chat/completions HTTP/1.1",
					"Content-Type: application/json",
					"Authorization: Bearer real-token",
					...headers,
				],
				`${frame}${"a".repeat(16 * 1024)}`,
			);
			await vi.waitFor(async () =>
				expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(size),
			);
			// Past the key lookup, so that the body is being read.
			await sleep(200);
			socket.destroy();
			await expectCounted(`chat_completions canceled: 1 ${size}`);
		},
	);

	test("counts a pipelined request whose connection closes first", async () => {
		const body = chatBody("TRIGGER_TIMEOUT_1000");
		const reached = waitForMockCheckpoint("TRIGGER_TIMEOUT");
		const request = [
			"POST /v1/chat/completions HTTP/1.1",
			"Host: localhost",
			"Content-Type: application/json",
			"Authorization: Bearer real-token",
			`Content-Length: ${body.length}`,
			`\r\n${body}`,
		].join("\r\n");
		const socket = connect(Number(new URL(url).port), "127.0.0.1");
		socket.on("error", () => {});
		await once(socket, "connect");
		socket.write(request + request);
		await reached;
		await sleep(100);
		expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(
			2 * body.length,
		);
		socket.destroy();
		await expectCounted(`chat_completions canceled: 2 ${2 * body.length}`);
	});

	test("counts an answer the client stops reading as canceled", async () => {
		const large = new Hono<ServerTypes>();
		large.use("*", requestBodyMetricsMiddleware);
		large.use("*", requestBodyAcceptedMiddleware);
		large.post("*", (c) => c.text("a".repeat(20 * MIB)));
		const other = serve({ fetch: large.fetch, port: 0 });
		await once(other, "listening");
		try {
			const { port } = other.address() as AddressInfo;
			const socket = connect(port, "127.0.0.1");
			socket.pause();
			socket.on("error", () => {});
			socket.write(
				"POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}",
			);
			await vi.waitFor(async () =>
				expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(2),
			);
			await sleep(100);
			socket.destroy();
			await expectCounted("chat_completions canceled: 1 2");
		} finally {
			await new Promise((resolve) => other.close(resolve));
		}
	});

	test.each<[string, string, number, Record<string, string>]>([
		["a body that is not valid", "{", 400, KEY],
		["a small body without a key", chatBody("hello"), 401, {}],
	])("counts %s once", async (_, body, status, headers) => {
		const response = await fetch(`${url}/v1/chat/completions`, {
			method: "POST",
			headers: { ...JSON_TYPE, ...headers },
			body,
		});
		expect(response.status).toBe(status);
		await response.text();
		await expectCounted(`chat_completions answered: 1 ${body.length}`);
	});

	test.each([
		["without a key", [], 70_000, 401],
		[
			"with a key",
			["Authorization: Bearer real-token"],
			MAX_BODY_BYTES + 1,
			413,
		],
		[
			"far beyond the limit",
			["Authorization: Bearer real-token"],
			Number.MAX_SAFE_INTEGER,
			413,
		],
	])(
		"counts a body declared too large %s as refused",
		async (_, headers, size, status) => {
			const socket = await sendRaw([
				"POST /v1/chat/completions HTTP/1.1",
				"Content-Type: application/json",
				`Content-Length: ${size}`,
				...headers,
			]);
			const [answer] = (await once(socket, "data")) as [Buffer];
			expect(answer.toString()).toContain(`HTTP/1.1 ${status}`);
			socket.destroy();
			await expectCounted(
				`chat_completions refused: 1 ${Math.min(size, MAX_BODY_BYTES + 1)}`,
			);
		},
	);

	test("counts a chunked body that grows too large once, and stays at zero", async () => {
		const socket = await sendRaw([
			"POST /v1/chat/completions HTTP/1.1",
			"Content-Type: application/json",
			"Transfer-Encoding: chunked",
		]);
		const chunk = "a".repeat(16 * 1024);
		let answered = false;
		socket.once("data", () => (answered = true));
		while (!answered) {
			socket.write(`4000\r\n${chunk}\r\n`);
			await sleep(1);
		}
		for (let i = 0; i < 20; i++) {
			socket.write(`4000\r\n${chunk}\r\n`);
			await sleep(1);
		}
		socket.destroy();
		await vi.waitFor(async () => {
			const [entry, ...others] = await counted();
			expect(others).toEqual([]);
			expect(entry).toMatch(/^chat_completions refused: 1 \d+$/);
			expect(Number(entry.split(" ").at(-1))).toBeGreaterThan(64 * 1024);
		});
		expect(await gaugeValue(gatewayRequestBodyInflightBytes)).toBe(0);
	});

	test("counts a chunked body with the size that arrived", async () => {
		const body = chatBody("a".repeat(200_000));
		const response = await post(new Blob([body]).stream());
		expect(response.status).toBe(200);
		await response.text();
		await expectCounted(`chat_completions answered: 1 ${body.length}`);
	});

	test("counts a compressed body with its decoded size", async () => {
		const body = chatBody("a".repeat(200_000));
		const response = await post(gzipSync(body), {
			headers: { "Content-Encoding": "gzip" },
		});
		expect(response.status).toBe(200);
		await response.text();
		await expectCounted(`chat_completions answered: 1 ${body.length}`);
	});

	test("counts a body that cannot be decoded as refused", async () => {
		const response = await post("not gzip", {
			headers: { "Content-Encoding": "gzip" },
		});
		expect(response.status).toBe(400);
		await response.text();
		await expectCounted("chat_completions refused: 1 8");
	});

	test("counts an endpoint that forwards in process once, as itself", async () => {
		const body = chatBody("hello", { max_tokens: 10 });
		const response = await post(body, { path: "/v1/messages" });
		expect(response.status).toBe(200);
		await response.text();
		await expectCounted(`messages answered: 1 ${body.length}`);
	});

	test("never uses a path as it was sent", async () => {
		await (await post("{}", { path: "/v1/made-up/secret-id" })).text();
		await expectCounted("other answered: 1 2");
	});

	test("does not count requests without a body", async () => {
		await (await fetch(`${url}/v1/models`)).text();
		await (
			await fetch(`${url}/v1/responses/id/cancel`, {
				method: "POST",
				headers: KEY,
			})
		).text();
		await sleep(50);
		await expectCounted();
	});

	test("answers as before when measuring fails", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(gatewayRequestBodyInflightBytes, "inc").mockImplementation(() => {
			throw new Error("broken metric");
		});
		for (const body of [
			chatBody("hello"),
			new Blob([chatBody("a".repeat(200_000))]).stream(),
		]) {
			const response = await post(body);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				choices: [{ finish_reason: "stop" }],
			});
		}
		expect(warn).toHaveBeenCalledWith(
			"Failed to measure a request body",
			expect.any(Error),
		);
	});

	describe("bodies not collected yet", () => {
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as (options?: { type: "minor" }) => void;

		async function collect(expected: number) {
			await vi.waitFor(
				async () => {
					gc();
					expect(await gaugeValue(gatewayRequestBodyUncollectedBytes)).toBe(
						expected,
					);
				},
				{ timeout: 5000, interval: 50 },
			);
		}

		test("return to zero after a collection", async () => {
			const inc = vi.spyOn(gatewayRequestBodyUncollectedBytes, "inc");
			await collect(0);
			const body = chatBody("a".repeat(2 * MIB));
			for (const stream of [false, true]) {
				const response = await post(chatBody("a".repeat(2 * MIB), { stream }));
				expect(response.status).toBe(200);
				await response.text();
			}
			await vi.waitFor(() => expect(inc).toHaveBeenCalledTimes(2));
			expect(inc.mock.calls[0]?.[0]).toBeGreaterThan(body.length);
			await collect(0);
		});

		test("stay while something refers to the request", async () => {
			await collect(0);
			const kept: unknown[] = [];
			const spy = vi.spyOn(gatewayRequestBodyUncollectedBytes, "inc");
			const keeping = new Hono<ServerTypes>();
			keeping.use("*", requestBodyMetricsMiddleware);
			keeping.use("*", requestBodyAcceptedMiddleware);
			keeping.post("/v1/chat/completions", async (c) => {
				await c.req.text();
				kept.push(c.req);
				return c.text("ok");
			});
			const other = serve({ fetch: keeping.fetch, port: 0 });
			await once(other, "listening");
			try {
				const { port } = other.address() as AddressInfo;
				const body = "a".repeat(2 * MIB);
				const response = await fetch(
					`http://127.0.0.1:${port}/v1/chat/completions`,
					{ method: "POST", body },
				);
				await response.text();
				await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(body.length));
				// Collections of the young generation alone must not count it out either.
				gc({ type: "minor" });
				gc({ type: "minor" });
				gc();
				await sleep(50);
				expect(await gaugeValue(gatewayRequestBodyUncollectedBytes)).toBe(
					body.length,
				);
				kept.length = 0;
				await collect(0);
			} finally {
				await new Promise((resolve) => other.close(resolve));
			}
		});
	});
});

interface PostOptions {
	path?: string;
	headers?: Record<string, string>;
	signal?: AbortSignal;
}
