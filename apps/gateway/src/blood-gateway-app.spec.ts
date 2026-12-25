import { once } from "node:events";
import { createServer, request } from "node:http";

import { createAdaptorServer } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { LOG_QUEUE, redisClient } from "@llmgateway/cache";
import { db, eq, invalidateBloodGatewayCache, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { bloodGateway } from "./lib/blood-gateway.js";
import { createClientSecret } from "./realtime/client-secrets.js";
import { attachRealtimeServer } from "./realtime/server.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

import type { RealtimeServer } from "./realtime/server.js";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";

// The app reads the variable when it is imported, so the port is fixed here.
const { bloodPort } = vi.hoisted(() => {
	const port = 21_700 + (Number(process.env.VITEST_POOL_ID) || 0);
	process.env.BLOOD_GATEWAY_URL = `http://127.0.0.1:${port}`;
	return { bloodPort: port };
});

const OPTED_IN = "opted-in-token";
const OTHER = "other-token";

async function listen(server: Server, port = 0): Promise<number> {
	server.listen(port, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
}

/** Everything in Redis that is no cached query: counters, slots, queues. */
async function countersInRedis(): Promise<string[]> {
	const keys = await redisClient.keys("*");
	return keys.filter((key) => !/^(drizzle|swr):/.test(key));
}

describe("the whole gateway with a Blood gateway", () => {
	createGatewayApiTestHarness();

	let blood: Server;
	let sockets: WebSocketServer;
	let upgrades: IncomingMessage[];
	let front: Server;
	let realtime: RealtimeServer;
	let port: number;

	beforeEach(async () => {
		await db
			.update(tables.organization)
			.set({ bloodGatewayEnabled: true })
			.where(eq(tables.organization.id, "org-id"));
		await db.insert(tables.organization).values({
			id: "other-org",
			name: "Other",
			billingEmail: "other@example.com",
		});
		await db.insert(tables.project).values({
			id: "other-project",
			name: "Other",
			organizationId: "other-org",
		});
		await db.insert(tables.apiKey).values(
			[
				[OPTED_IN, "project-id"],
				[OTHER, "other-project"],
			].map(([token, projectId]) => ({
				id: token,
				...hashApiKeyForStorage(token),
				projectId,
				createdBy: "user-id",
				description: token,
			})),
		);

		blood = createServer((_req, res) => res.end("blood"));
		sockets = new WebSocketServer({ noServer: true });
		upgrades = [];
		blood.on("upgrade", (req, socket, head) => {
			upgrades.push(req);
			if (req.url?.includes("refuse")) {
				socket.end(
					"HTTP/1.1 402 Payment Required\r\nContent-Length: 5\r\n\r\nmoney",
				);
				return;
			}
			sockets.handleUpgrade(req, socket, head, (ws) => {
				ws.on("message", (data, isBinary) =>
					ws.send(data, { binary: isBinary }),
				);
				ws.send("hello");
			});
		});
		await listen(blood, bloodPort);

		front = createAdaptorServer({ fetch: app.fetch }) as Server;
		realtime = attachRealtimeServer(front);
		port = await listen(front);

		await invalidateBloodGatewayCache();
		await bloodGateway!.refresh();
	});

	afterEach(() => {
		for (const client of sockets.clients) {
			client.terminate();
		}
		for (const server of [front, blood]) {
			server.closeAllConnections();
			server.close();
		}
	});

	async function chat(token: string, headers: Record<string, string> = {}) {
		return await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				...headers,
			},
			body: JSON.stringify({ model: "no-such-model", messages: [] }),
		});
	}

	test("counts and logs nothing for a request it passes on", async () => {
		const before = await countersInRedis();
		const forwarded = await chat(OPTED_IN);
		expect(await forwarded.text()).toBe("blood");
		expect(forwarded.headers.get("x-llmgateway-gateway")).toBe("blood");
		expect(forwarded.headers.get("x-request-id")).toBeNull();
		expect(await countersInRedis()).toEqual(before);

		// The same request does leave traces when it is served here.
		for (const response of [
			await chat(OTHER),
			await chat(OPTED_IN, { "x-llmgateway-passed-on": "blood" }),
		]) {
			expect(response.status).toBe(400);
			expect(response.headers.get("x-llmgateway-gateway")).toBeNull();
		}
		const after = await countersInRedis();
		expect(after.some((key) => key.includes("rate_limit"))).toBe(true);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(2);
	});

	function open(
		path = "/v1/realtime?model=x",
		options: { token?: string; protocols?: string[]; passedOn?: boolean } = {},
	) {
		const ws = new WebSocket(
			`ws://127.0.0.1:${port}${path}`,
			options.protocols ?? [],
			{
				headers: {
					...(options.token && { Authorization: `Bearer ${options.token}` }),
					...(options.passedOn && { "x-llmgateway-passed-on": "blood" }),
				},
			},
		);
		ws.on("error", () => undefined);
		return ws;
	}

	async function refusal(ws: WebSocket) {
		const [, res] = (await once(ws, "unexpected-response")) as [
			unknown,
			IncomingMessage,
		];
		let body = "";
		for await (const chunk of res) {
			body += chunk;
		}
		return {
			status: res.statusCode,
			gateway: res.headers["x-llmgateway-gateway"],
			body,
		};
	}

	test.each(["/v1/realtime?model=x", "/v1/live/sessions?model=x"])(
		"tunnels %s both ways",
		async (path) => {
			const ws = open(path, { token: OPTED_IN });
			const messages = [] as string[];
			ws.on("message", (data) => messages.push(String(data)));
			const opened = once(ws, "open");
			const [response] = (await once(ws, "upgrade")) as [IncomingMessage];
			await opened;
			expect(response.headers["x-llmgateway-gateway"]).toBe("blood");
			expect(upgrades[0].url).toBe(path);
			expect(upgrades[0].headers.authorization).toBe(`Bearer ${OPTED_IN}`);

			const large = "x".repeat(300_000);
			ws.send("ping");
			ws.send(large);
			await vi.waitFor(() =>
				expect(messages).toEqual(["hello", "ping", large]),
			);
			expect(realtime.sessionCount()).toBe(1);

			for (const client of sockets.clients) {
				client.close(4001, "enough");
			}
			const [code, reason] = await once(ws, "close");
			expect([code, String(reason)]).toEqual([4001, "enough"]);
			await vi.waitFor(() => expect(realtime.sessionCount()).toBe(0));
		},
	);

	test("a client that leaves closes the other side", async () => {
		const ws = open(undefined, { token: OPTED_IN });
		await once(ws, "open");
		const [other] = sockets.clients;
		ws.terminate();
		await once(other, "close");
		await vi.waitFor(() => expect(realtime.sessionCount()).toBe(0));
	});

	test("a shutdown ends what is still open", async () => {
		const ws = open(undefined, { token: OPTED_IN });
		await once(ws, "open");
		realtime.stopAccepting();
		expect(await refusal(open(undefined, { token: OPTED_IN }))).toMatchObject({
			status: 503,
			gateway: undefined,
		});
		realtime.closeAll(1001, "server_shutdown");
		await once(ws, "close");
	});

	test("finds the organization of a client secret", async () => {
		const secretOf = async (token: string) => {
			const { value } = await createClientSecret({
				token,
				model: "x",
				sessionType: "realtime",
				transcriptionModel: null,
				instructions: null,
				voice: null,
				source: null,
				safetyIdentifier: null,
				ttlSeconds: 60,
			});
			return ["realtime", `openai-insecure-api-key.${value}`];
		};
		const protocols = await secretOf(OPTED_IN);
		const ws = open(undefined, { protocols });
		await once(ws, "open");
		expect(upgrades[0].headers["sec-websocket-protocol"]).toBe(
			protocols.join(","),
		);
		ws.terminate();

		const other = await refusal(
			open(undefined, { protocols: await secretOf(OTHER) }),
		);
		expect(other.gateway).toBeUndefined();
		const unknown = await refusal(
			open(undefined, {
				protocols: ["realtime", "openai-insecure-api-key.ek_unknown"],
			}),
		);
		expect(unknown).toMatchObject({ status: 401, gateway: undefined });
		expect(upgrades).toHaveLength(1);
	});

	test("passes a refusal on, and refuses others here", async () => {
		expect(
			await refusal(open("/v1/realtime?refuse=1", { token: OPTED_IN })),
		).toEqual({ status: 402, gateway: "blood", body: "money" });
		expect(upgrades).toHaveLength(1);

		for (const options of [
			{ token: OTHER },
			{ token: OPTED_IN, passedOn: true },
		]) {
			const answer = await refusal(open(undefined, options));
			expect(answer.gateway).toBeUndefined();
		}
		expect(upgrades).toHaveLength(1);
	});

	test("serves an upgrade here when nobody listens", async () => {
		blood.closeAllConnections();
		blood.close();
		const answer = await refusal(open(undefined, { token: OPTED_IN }));
		expect(answer.status).toBeGreaterThanOrEqual(400);
		expect(answer.gateway).toBeUndefined();
	});

	test("an upgrade of a broken connection is answered with 502", async () => {
		blood.removeAllListeners("upgrade");
		blood.on("upgrade", (_req, socket) => socket.destroy());
		const req = request({
			host: "127.0.0.1",
			port,
			path: "/v1/realtime?model=x",
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				Authorization: `Bearer ${OPTED_IN}`,
			},
		}).end();
		const [res] = (await once(req, "response")) as [IncomingMessage];
		expect(res.statusCode).toBe(502);
		res.resume();
	});
});
