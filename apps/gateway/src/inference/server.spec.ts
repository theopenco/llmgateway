import { on, once } from "node:events";
import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";

import { app } from "@/app.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { attachGatewayWebSockets } from "@/realtime/server.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	sdkToken,
	seedGatewaySdkSession,
} from "@/test-utils/gateway-sdk-session.js";
import { inferencePaths } from "@/test-utils/gateway-security-paths.js";
import {
	resetMockCheckpoints,
	waitForMockCheckpoint,
} from "@/test-utils/mock-openai-server.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { waitForSwrMirrorWrites } from "@llmgateway/cache";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { InferenceSocketServer } from "./server.js";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const chatPath = "/v1/chat/completions";
const auth = { Authorization: "Bearer test-token" };
function chat(id: string, content = "Hello", stream = false) {
	return {
		type: "request",
		id,
		path: chatPath,
		body: {
			model:
				content === "TRIGGER_PEEK_ABORT"
					? "llmgateway/custom"
					: "openai/gpt-4o-mini",
			messages: [{ role: "user", content }],
			stream,
		},
	};
}

interface Reply {
	type: string;
	id: string | null;
	status?: number;
	headers?: Record<string, string>;
	data?: string;
	body?: unknown;
}

describe("ordinary inference over WebSocket", () => {
	const harness = createGatewayApiTestHarness();
	const clients = new Set<WebSocket>();
	let server: Server;
	let inference: InferenceSocketServer;
	let url: string;

	beforeEach(async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		vi.stubEnv("GATEWAY_CORS_ORIGINS", "https://deployment.example");
		vi.stubEnv("REALTIME_ENABLED", "true");
		resetMockCheckpoints();
		await db.insert(tables.apiKey).values({
			id: "token-id",
			description: "Inference socket",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
		});
		for (const provider of ["openai", "llmgateway"]) {
			const id = `provider-${provider}`;
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("test-provider-key", id, "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			});
		}
		server = createServer();
		inference = new InferenceSocketServer();
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		for (const client of clients) {
			client.terminate();
		}
		clients.clear();
		inference.drain(0);
		await new Promise((resolve) => server.close(resolve));
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		expect(await waitForPendingWork(5000)).toBe(0);
	});

	async function connect(
		headers: Record<string, string> = auth,
		path = "/v1/inference",
	) {
		const client = new WebSocket(url + path, {
			headers: { "x-no-fallback": "true", "x-no-cache": "true", ...headers },
		});
		clients.add(client);
		await once(client, "open");
		const events = on(client, "message", { close: ["close"] });
		return {
			client,
			send: (frame: unknown) => client.send(JSON.stringify(frame)),
			async receive(): Promise<Reply> {
				const { value, done } = await events.next();
				if (done) {
					throw new Error("Unexpected WebSocket close");
				}
				return JSON.parse(String(value[0]));
			},
		};
	}

	test("authenticates upgrades without query credentials or subprotocols and preserves realtime", async () => {
		attachGatewayWebSockets(server, { realtime: true, inference });
		expect(server.listenerCount("upgrade")).toBe(1);
		await expect(connect({})).rejects.toThrow("401");
		await expect(connect({ "x-api-key": "invalid" })).rejects.toThrow("401");
		await expect(connect(auth, "/v1/inference?token=invalid")).rejects.toThrow(
			"404",
		);
		await expect(
			connect({ ...auth, "sec-websocket-protocol": "realtime" }),
		).rejects.toThrow("400");
		await expect(
			connect({ ...auth, Origin: "https://denied.example" }),
		).rejects.toThrow("403");
		await expect(
			connect({}, "/v1/realtime?model=gpt-realtime-mini"),
		).rejects.toThrow("401");
		await expect(connect(auth, "/v1/unknown")).rejects.toThrow("404");
	});

	test("keeps inference disabled on a realtime-only listener", async () => {
		attachGatewayWebSockets(server, { realtime: true });
		await expect(connect()).rejects.toThrow("404");
	});

	test("reuses the connection for chat and embeddings with distinct request ids, usage and logs", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		await expect(connect({}, "/v1/realtime")).rejects.toThrow("404");
		const socket = await connect({
			"x-api-key": "test-token",
			"x-request-id": "upgrade",
		});
		socket.send(chat("a"));
		const first = await socket.receive();
		expect(first).toMatchObject({
			type: "response",
			id: "a",
			status: 200,
			body: {
				choices: [{ finish_reason: "stop" }],
				usage: { prompt_tokens: 10, completion_tokens: 20 },
			},
		});
		socket.send({
			type: "request",
			id: "b",
			path: "/v1/embeddings",
			body: { model: "openai/text-embedding-3-small", input: "Hello" },
		});
		const second = await socket.receive();
		expect(second).toMatchObject({
			type: "response",
			id: "b",
			status: 200,
			body: { data: [{ object: "embedding" }] },
		});
		const logs = await waitForLogs(2);
		expect(logs).toHaveLength(2);
		expect(new Set(logs.map((entry) => entry.requestId)).size).toBe(2);
		expect(
			logs.every(
				(entry) =>
					entry.apiKeyId === "token-id" && entry.requestId !== "upgrade",
			),
		).toBe(true);
		expect(
			logs.some(
				(entry) =>
					Number(entry.completionTokens) === 20 &&
					Number(entry.promptTokens) === 10,
			),
		).toBe(true);
	});

	test("keeps whole SSE events, final usage and concurrent responses separate", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		socket.send(chat("stream", "Stream me", true));
		socket.send(chat("json", "Ordinary"));
		const streamed: Reply[] = [];
		let json: Reply | undefined;
		while (!json || streamed.at(-1)?.type !== "end") {
			const reply = await socket.receive();
			if (reply.id === "json") {
				json = reply;
			} else {
				expect(reply.id).toBe("stream");
				expect(reply.type).not.toBe("error");
				streamed.push(reply);
			}
		}
		expect(json).toMatchObject({ type: "response", status: 200 });
		expect(streamed[0]).toMatchObject({ type: "start", status: 200 });
		expect(streamed.at(-2)).toMatchObject({ type: "event", data: "[DONE]" });
		const chunks = streamed.slice(1, -2).map((reply) => {
			expect(reply.type).toBe("event");
			return JSON.parse(reply.data!);
		});
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks).toContainEqual(
			expect.objectContaining({
				usage: expect.objectContaining({ total_tokens: 30 }),
			}),
		);
		expect(await waitForLogs(2)).toHaveLength(2);
	});

	test("rejects malformed, deeply nested and non-inference frames without leaking overrides", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		const invalid = [
			"{",
			JSON.stringify({
				...chat("a"),
				headers: {
					Authorization: "Bearer invalid",
					Origin: "https://allowed.example",
				},
			}),
			JSON.stringify({ ...chat("b"), path: "/v1/key" }),
			JSON.stringify({ ...chat("c"), path: "/v1/chat/completions?other=1" }),
			JSON.stringify({
				...chat("d"),
				body: { x: JSON.parse(`${"[".repeat(150)}0${"]".repeat(150)}`) },
			}),
		];
		for (const text of invalid) {
			socket.client.send(text);
			expect(await socket.receive()).toMatchObject({
				type: "error",
				id: null,
				code: "invalid_frame",
			});
		}
		socket.send(chat("ok"));
		expect(await socket.receive()).toMatchObject({ id: "ok", status: 200 });
		socket.send(chat("ok"));
		expect(await socket.receive()).toMatchObject({
			id: null,
			code: "duplicate_id",
		});
		expect(await waitForLogs()).toHaveLength(1);
	});

	test("rechecks the key after revocation on the very next request", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		socket.send(chat("before"));
		expect(await socket.receive()).toMatchObject({ status: 200 });
		await waitForSwrMirrorWrites();
		await cdb
			.update(tables.apiKey)
			.set({ status: "inactive" })
			.where(eq(tables.apiKey.id, "token-id"));
		await waitForSwrMirrorWrites();
		socket.send(chat("after", "Denied"));
		expect(await socket.receive()).toMatchObject({ id: "after", status: 401 });
	});

	test("keeps credit gates and ordinary request validation ahead of provider calls", async () => {
		await harness.setProjectMode("credits");
		await harness.setOrganizationCredits("0");
		const upstream = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("No provider expected"));
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		socket.send({ ...chat("invalid"), body: {} });
		expect(await socket.receive()).toMatchObject({
			id: "invalid",
			status: 400,
		});
		socket.send(chat("blocked"));
		expect(await socket.receive()).toMatchObject({
			id: "blocked",
			status: 402,
		});
		expect(upstream).not.toHaveBeenCalled();
	});

	test("uses only the configured IP header across every inference path", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			id: "socket-ip",
			apiKeyId: "token-id",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
		attachGatewayWebSockets(server, { realtime: false, inference });
		const missing = await connect({ ...auth, "x-forwarded-for": "192.0.2.1" });
		for (const path of [chatPath, "/v1/embeddings", "/v1/rerank"]) {
			const endpoint = inferencePaths.find((entry) => entry.path === path)!;
			missing.send({
				type: "request",
				id: path.split("/").at(-1),
				path,
				body: endpoint.body,
			});
			const reply = await missing.receive();
			expect(reply.status).toBe(403);
			expect(JSON.stringify(reply.body)).toContain(
				"Client IP could not be determined",
			);
		}
		const allowed = await connect({
			...auth,
			"x-client-ip": "192.0.2.1",
			"x-forwarded-for": "198.51.100.1",
		});
		allowed.send(chat("ok"));
		expect(await allowed.receive()).toMatchObject({ status: 200 });
	});

	test("passes an accepted deployment Origin to the wallet's project policy", async () => {
		await seedGatewaySdkSession();
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect({
			Authorization: `Bearer ${sdkToken}`,
			Origin: "https://deployment.example",
		});
		socket.send(chat("origin"));
		const reply = await socket.receive();
		expect(reply.status).toBe(403);
		expect(JSON.stringify(reply.body)).toContain(
			"Origin not allowed for this project",
		);
	});

	test("holds the pod slot while streaming, cancels just that id and frees the slot", async () => {
		vi.stubEnv("GATEWAY_MAX_INFLIGHT_REQUESTS", "1");
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		const peek = waitForMockCheckpoint("TRIGGER_PEEK_ABORT");
		socket.send(chat("pending", "TRIGGER_PEEK_ABORT", true));
		await peek;
		expect(await socket.receive()).toMatchObject({
			type: "start",
			id: "pending",
		});
		socket.send(chat("shed"));
		expect(await socket.receive()).toMatchObject({
			id: "shed",
			status: 529,
			headers: { "retry-after": "1" },
		});
		socket.send({ type: "cancel", id: "pending" });
		expect(await socket.receive()).toMatchObject({
			id: "pending",
			code: "canceled",
		});
		expect(await waitForPendingWork(5000)).toBe(0);
		socket.send(chat("next"));
		expect(await socket.receive()).toMatchObject({ id: "next", status: 200 });
		expect(
			(await waitForLogs(2)).filter((entry) => entry.canceled),
		).toHaveLength(1);
	});

	test.each(["disconnect", "buffer limit"])(
		"aborts upstream work on %s",
		async (reason) => {
			attachGatewayWebSockets(server, { realtime: false, inference });
			const socket = await connect();
			const peek = waitForMockCheckpoint("TRIGGER_PEEK_ABORT");
			socket.send(chat("pending", "TRIGGER_PEEK_ABORT", true));
			await peek;
			expect(await socket.receive()).toMatchObject({ type: "start" });
			const closed = once(socket.client, "close");
			if (reason === "disconnect") {
				socket.client.terminate();
			} else {
				vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockReturnValue(
					2 * 1024 * 1024,
				);
				socket.client.send("{");
			}
			await closed;
			const logs = await waitForLogs();
			expect(logs).toHaveLength(1);
			expect(logs[0].canceled).toBe(true);
		},
		15000,
	);

	test("preserves fragmented UTF-8 and multiline SSE boundaries, not private headers", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		const bytes = new TextEncoder().encode(
			': heartbeat\r\n\r\ndata: {"text":\r\ndata: "café"}\r\n\r\ndata: [DONE]\n\n',
		);
		vi.spyOn(app, "request").mockResolvedValueOnce(
			new Response(
				new ReadableStream({
					start(controller) {
						for (const byte of bytes) {
							controller.enqueue(Uint8Array.of(byte));
						}
						controller.close();
					},
				}),
				{
					headers: {
						"content-type": "text/event-stream",
						"set-cookie": "private",
					},
				},
			),
		);
		socket.send(chat("split", "Stream", true));
		expect(await socket.receive()).toEqual({
			type: "start",
			id: "split",
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		expect(await socket.receive()).toEqual({
			type: "event",
			id: "split",
			data: '{"text":\n"café"}',
		});
		expect(await socket.receive()).toMatchObject({ data: "[DONE]" });
		expect(await socket.receive()).toEqual({ type: "end", id: "split" });
	});

	test("sheds excessive concurrency without queueing or corrupting admitted replies", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		const socket = await connect();
		for (const id of ["a", "b", "c", "d", "e"]) {
			socket.send(chat(id, `TRIGGER_DELAYED_BODY ${id}`));
		}
		expect(await socket.receive()).toMatchObject({
			id: "e",
			type: "error",
			code: "busy",
		});
		const ids = [];
		for (let i = 0; i < 4; i++) {
			const reply = await socket.receive();
			expect(reply.status).toBe(200);
			ids.push(reply.id);
		}
		expect(ids.sort()).toEqual(["a", "b", "c", "d"]);
		expect(await waitForLogs(4)).toHaveLength(4);
	});

	test("closes on oversized or binary messages before dispatch", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		const dispatch = vi.spyOn(app, "request");
		const { client } = await connect();
		const limit = 1024 * 1024;
		client.send("x".repeat(limit + 1));
		expect((await once(client, "close"))[0]).toBe(1009);
		const binary = await connect();
		binary.client.send(Buffer.from("{}"));
		expect((await once(binary.client, "close"))[0]).toBe(1003);
		expect(dispatch).not.toHaveBeenCalled();
	});

	test("caps project connections and rejects upgrades during shutdown", async () => {
		attachGatewayWebSockets(server, { realtime: false, inference });
		for (let index = 0; index < 8; index++) {
			await connect();
		}
		await expect(connect()).rejects.toThrow("429");
		inference.drain(1000);
		await expect(connect()).rejects.toThrow("503");
	});
});
