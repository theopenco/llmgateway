import { once } from "node:events";
import { createServer, request } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { BloodGateway, createBloodGateway } from "@/lib/blood-gateway.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import {
	BLOOD_GATEWAY_SETTING_ID,
	cdb,
	db,
	eq,
	invalidateBloodGatewayCache,
	tables,
} from "@llmgateway/db";
import { gatewayBloodForwardsTotal } from "@llmgateway/instrumentation/metrics";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { bloodGatewayMiddleware, isForwardablePath } from "./blood-gateway.js";

import type { ServerTypes } from "@/vars.js";
import type {
	IncomingHttpHeaders,
	IncomingMessage,
	OutgoingHttpHeaders,
	RequestListener,
	RequestOptions,
	Server,
} from "node:http";
import type { AddressInfo } from "node:net";

const pod = vi.hoisted(() => ({ isFull: false }));
vi.mock("@/lib/backpressure.js", async (load) => ({
	...(await load<object>()),
	isPodFull: () => pod.isFull,
}));

const OPTED_IN = "opted-in-token";
const OTHER = "other-token";

interface Answer {
	status: number;
	headers: IncomingHttpHeaders;
	rawHeaders: string[];
	trailers: NodeJS.Dict<string>;
	body: Buffer;
}

type Options = Omit<RequestOptions, "headers"> & {
	headers?: OutgoingHttpHeaders;
};

function signal() {
	let resolve!: (value?: unknown) => void;
	const happened = new Promise((done) => {
		resolve = done;
	});
	return { happened, resolve };
}

const cleanups: (() => unknown)[] = [];

async function listen(server: Server, port = 0): Promise<number> {
	server.listen(port, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	return (server.address() as AddressInfo).port;
}

const standIn = async (listener: RequestListener, port?: number) =>
	await listen(createServer(listener), port);

/** This gateway, reduced to the middleware in front of a route that says so. */
async function front(
	bloodPort: number,
	protocol = "http",
	silenceTimeoutMs?: number,
) {
	const gateway = new BloodGateway(
		new URL(`${protocol}://127.0.0.1:${bloodPort}`),
		silenceTimeoutMs,
	);
	await gateway.refresh();
	const app = new Hono<ServerTypes>();
	app.use("*", bloodGatewayMiddleware(gateway));
	app.all("*", async (c) => c.text(`here:${await c.req.text()}`));
	const server = serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
	await once(server, "listening");
	cleanups.push(() => {
		(server as Server).closeAllConnections();
		server.close();
		return gateway.close();
	});
	const { port } = server.address() as AddressInfo;
	const start = (options: Options) =>
		request({
			host: "127.0.0.1",
			port,
			agent: false,
			method: "POST",
			path: "/v1/chat/completions",
			...options,
			headers: { Authorization: `Bearer ${OPTED_IN}`, ...options.headers },
		});
	const send = async (options: Options = {}, body?: string) =>
		await read(start(options).end(body));
	return { gateway, start, send };
}

async function read(req: ReturnType<typeof request>): Promise<Answer> {
	const [res] = (await once(req, "response")) as [IncomingMessage];
	const chunks: Buffer[] = [];
	for await (const chunk of res) {
		chunks.push(chunk as Buffer);
	}
	return {
		status: res.statusCode!,
		headers: res.headers,
		rawHeaders: res.rawHeaders,
		trailers: res.trailers,
		body: Buffer.concat(chunks),
	};
}

async function bodyOf(req: IncomingMessage): Promise<string> {
	let body = "";
	for await (const chunk of req) {
		body += chunk;
	}
	return body;
}

async function outcomes(): Promise<Record<string, number>> {
	const { values } = await gatewayBloodForwardsTotal.get();
	return Object.fromEntries(
		values.map(({ labels, value }) => [String(labels.outcome), value]),
	);
}

describe("isForwardablePath", () => {
	test.each([
		["/v1/chat/completions", true],
		["/v1/ai/language-model", true],
		["/v4/ai/language-model", true],
		["/mcp", true],
		["/v1/video-assets/jobs/x/content", false],
		["/", false],
		["/livez", false],
		["/v1", false],
		["/v2/chat", false],
		["/oauth/token", false],
		["/openapi.json", false],
	])("%s: %s", (path, expected) => {
		expect(isForwardablePath(path)).toBe(expected);
	});
});

test("no usable BLOOD_GATEWAY_URL means no forwarding", () => {
	expect(createBloodGateway(undefined)).toBeNull();
	expect(createBloodGateway(" ")).toBeNull();
	expect(createBloodGateway("blood:4001")).toBeNull();
	expect(createBloodGateway("http://blood:4001")).not.toBeNull();
	vi.stubEnv("GATEWAY_REGION", "eu");
	expect(createBloodGateway("http://blood:4001")).toBeNull();
	vi.unstubAllEnvs();
});

describe("Blood gateway middleware", () => {
	createGatewayApiTestHarness();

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
		await invalidateBloodGatewayCache();
		gatewayBloodForwardsTotal.reset();
	});

	afterEach(async () => {
		pod.isFull = false;
		vi.useRealTimers();
		vi.unstubAllEnvs();
		for (const cleanup of cleanups.splice(0).reverse()) {
			await cleanup();
		}
	});

	test("passes request and answer on as they are", async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		let seen: { url?: string; method?: string; raw: string[]; body: string };
		const { send } = await front(
			await standIn(async (req, res) => {
				seen = {
					url: req.url,
					method: req.method,
					raw: req.rawHeaders,
					body: await bodyOf(req),
				};
				res.writeHead(418, "I'm a teapot", [
					["Set-Cookie", "a=1"],
					["Set-Cookie", "b=2"],
					["X-Odd", "caf\u00e9"],
					["Connection", "keep-alive, X-Hop"],
					["X-Hop", "1"],
				] as never);
				// Joined to text, Node would send the head as UTF-8.
				res.write(Buffer.alloc(0));
				res.end("short and stout");
			}),
		);
		const answer = await send(
			{
				method: "PATCH",
				path: "/v1/anything/%E2%9C%93?a=1&b=%20&a=2",
				headers: {
					Host: "api.example.com",
					"X-Client-Ip": "203.0.113.7",
					"X-Mixed-Case": "Kept",
					Connection: "close, X-Client-Ip, X-Secret-Hop, Authorization",
					"X-Secret-Hop": "1",
					TE: "trailers",
				},
			},
			"b\u00f6dy",
		);

		expect(seen!).toMatchObject({
			url: "/v1/anything/%E2%9C%93?a=1&b=%20&a=2",
			method: "PATCH",
			body: "b\u00f6dy",
		});
		expect(seen!.raw).toEqual(
			expect.arrayContaining([
				"X-Mixed-Case",
				"Kept",
				"203.0.113.7",
				"api.example.com",
				`Bearer ${OPTED_IN}`,
			]),
		);
		expect(seen!.raw).not.toContain("X-Secret-Hop");
		expect(seen!.raw).not.toContain("TE");

		expect(answer.status).toBe(418);
		expect(answer.body.toString()).toBe("short and stout");
		expect(answer.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
		expect(answer.headers["x-odd"]).toBe("caf\u00e9");
		expect(answer.headers["x-hop"]).toBeUndefined();
		expect(answer.headers["x-llmgateway-gateway"]).toBe("blood");
		expect(await outcomes()).toEqual({ answered: 1 });
	});

	test("serves everybody else, and what carries no key, here", async () => {
		let reached = 0;
		const { send } = await front(
			await standIn((_req, res) => {
				reached++;
				res.end("blood");
			}),
		);
		for (const options of [
			{ headers: { Authorization: `Bearer ${OTHER}` } },
			{ headers: { Authorization: "Bearer unknown" } },
			{ headers: { Authorization: "" } },
			{ path: "/v1/video-assets/jobs/x/content?token=y" },
			{ path: "/openapi.json" },
		]) {
			const answer = await send(options, "body");
			expect(answer.body.toString()).toBe("here:body");
			expect(answer.headers["x-llmgateway-gateway"]).toBeUndefined();
		}
		expect(reached).toBe(0);

		const byApiKeyHeader = await send({
			headers: { Authorization: "", "x-api-key": OPTED_IN },
		});
		expect(byApiKeyHeader.body.toString()).toBe("blood");
	});

	test("the master switch stops all of it", async () => {
		const { gateway, send } = await front(
			await standIn((_req, res) => res.end("blood")),
		);
		expect((await send()).body.toString()).toBe("blood");
		await db
			.insert(tables.systemSetting)
			.values({ id: BLOOD_GATEWAY_SETTING_ID, enabled: false });
		await invalidateBloodGatewayCache();
		await gateway.refresh();
		expect(gateway.active).toBe(false);
		expect((await send()).body.toString()).toBe("here:");

		await db.update(tables.systemSetting).set({ enabled: true });
		await invalidateBloodGatewayCache();
		await gateway.refresh();
		expect((await send()).body.toString()).toBe("blood");
	});

	test("nobody is opted in once the list is too old", async () => {
		const { gateway, send } = await front(
			await standIn((_req, res) => res.end("blood")),
		);
		vi.useFakeTimers({ now: Date.now() + 360_000, toFake: ["Date"] });
		expect(gateway.active).toBe(false);
		expect((await send()).body.toString()).toBe("here:");
		await gateway.refresh();
		expect((await send()).body.toString()).toBe("blood");
	});

	test("a list that cannot be read is not taken from a stale copy", async () => {
		const { gateway } = await front(await standIn(() => {}));
		await invalidateBloodGatewayCache();
		const select = vi.spyOn(cdb, "select").mockImplementation(() => {
			throw new Error("away");
		});
		await expect(gateway.refresh()).rejects.toThrow("away");
		select.mockRestore();
	});

	test("forwards no more at a time than this pod serves", async () => {
		vi.stubEnv("GATEWAY_MAX_INFLIGHT_REQUESTS", "1");
		const reached = signal();
		const release = signal();
		const { gateway, send } = await front(
			await standIn(async (_req, res) => {
				reached.resolve();
				await release.happened;
				res.end("blood");
			}),
		);
		const first = send();
		await reached.happened;
		expect((await send()).body.toString()).toBe("here:");
		release.resolve();
		expect((await first).body.toString()).toBe("blood");
		expect((await send()).body.toString()).toBe("blood");

		// A WebSocket takes a place as well, until it is closed.
		const socket = await gateway.connect();
		expect(await gateway.connect()).toBeNull();
		expect((await send()).body.toString()).toBe("here:");
		socket!.destroy();
		await once(socket!, "close");
		expect((await send()).body.toString()).toBe("blood");
	});

	test("a full pod looks up no key it does not know", async () => {
		const { send } = await front(
			await standIn((_req, res) => res.end("blood")),
		);
		pod.isFull = true;
		expect((await send()).body.toString()).toBe("here:");
		pod.isFull = false;
		expect((await send()).body.toString()).toBe("blood");
		pod.isFull = true;
		expect((await send()).body.toString()).toBe("blood");
	});

	test("a peer that never answers ends in a 502", async () => {
		let reached = 0;
		const { send } = await front(
			await standIn(() => {
				reached++;
			}),
			"http",
			300,
		);
		const answer = await send({}, "body");
		expect(answer.status).toBe(502);
		expect(answer.headers["x-llmgateway-gateway"]).toBe("blood");
		expect(reached).toBe(1);
		expect(await outcomes()).toEqual({ failed: 1 });
	});

	test("streams an answer event by event", async () => {
		let next = signal();
		const { start } = await front(
			await standIn(async (_req, res) => {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.flushHeaders();
				for (let i = 0; i < 3; i++) {
					// Held until the client has the event before.
					await next.happened;
					next = signal();
					res.write(`data: ${i}\n\n`);
				}
				res.end("data: [DONE]\n\n");
			}),
		);
		const req = start({}).end("{}");
		// The head arrives before any event does.
		const [res] = (await once(req, "response")) as [IncomingMessage];
		expect(res.headers["content-type"]).toBe("text/event-stream");
		const events: string[] = [];
		next.resolve();
		for await (const chunk of res) {
			events.push(String(chunk));
			next.resolve();
		}
		expect(events.slice(0, 2)).toEqual(["data: 0\n\n", "data: 1\n\n"]);
		expect(events.slice(2).join("")).toBe("data: 2\n\ndata: [DONE]\n\n");
	});

	test("streams an upload as it comes", async () => {
		const first = signal();
		const { start } = await front(
			await standIn(async (req, res) => {
				req.once("data", (chunk) => first.resolve(String(chunk)));
				res.end(await bodyOf(req));
			}),
		);
		const req = start({});
		req.write("one,");
		expect(await first.happened).toBe("one,");
		const answer = await read(req.end("two"));
		expect(answer.body.toString()).toBe("one,two");
	});

	test("does not touch a compressed answer", async () => {
		const compressed = gzipSync("x".repeat(100_000));
		const { send } = await front(
			await standIn((_req, res) => {
				res.writeHead(200, {
					"Content-Encoding": "gzip",
					"Content-Length": compressed.length,
				});
				res.end(compressed);
			}),
		);
		const answer = await send({ headers: { "Accept-Encoding": "gzip" } });
		expect(answer.headers["content-encoding"]).toBe("gzip");
		expect(answer.headers["content-length"]).toBe(String(compressed.length));
		expect(answer.body.equals(compressed)).toBe(true);
		expect(gunzipSync(answer.body)).toHaveLength(100_000);
	});

	test("handles HEAD, 204, 304, trailers and Expect", async () => {
		const { send, start } = await front(
			await standIn(async (req, res) => {
				if (req.method === "HEAD") {
					res.writeHead(200, { "Content-Length": 1234 }).end();
				} else if (req.url === "/v1/204") {
					res.writeHead(204).end();
				} else if (req.url === "/v1/304") {
					res.writeHead(304, { ETag: '"x"' }).end();
				} else {
					res.writeHead(200, { Trailer: "X-Sum" });
					res.write(await bodyOf(req));
					res.addTrailers({ "X-Sum": "42" });
					res.end();
				}
			}),
		);
		const head = await send({ method: "HEAD", path: "/v1/models" });
		expect(head.status).toBe(200);
		expect(head.headers["content-length"]).toBe("1234");
		const empty = await send({ method: "DELETE", path: "/v1/204" });
		expect(empty.status).toBe(204);
		const unchanged = await send({ method: "GET", path: "/v1/304" });
		expect(unchanged.status).toBe(304);
		expect(unchanged.headers.etag).toBe('"x"');

		const req = start({ headers: { Expect: "100-continue" } });
		req.flushHeaders();
		await once(req, "continue");
		const answer = await read(req.end("expected"));
		expect(answer.body.toString()).toBe("expected");
		expect(answer.trailers).toEqual({ "x-sum": "42" });
	});

	test("a client that leaves ends the request on the other side", async () => {
		const arrived = signal();
		const ended = signal();
		const { start } = await front(
			await standIn((_req, res) => {
				res.write("some");
				res.once("close", () => ended.resolve());
				arrived.resolve();
			}),
		);
		const req = start({}).end("{}");
		await once(req, "response");
		await arrived.happened;
		req.on("error", () => undefined).destroy();
		await ended.happened;
		await vi.waitFor(async () =>
			expect(await outcomes()).toEqual({ client_closed: 1 }),
		);
	});

	test("a broken answer reaches the client as broken, once", async () => {
		let reached = 0;
		const { start, send } = await front(
			await standIn((req, res) => {
				reached++;
				if (req.url === "/v1/silent") {
					req.socket.destroy();
					return;
				}
				res.write("half", () => req.socket.destroy());
			}),
		);
		await expect(read(start({}).end("{}"))).rejects.toThrow();
		expect(reached).toBe(1);

		const silent = await send({ path: "/v1/silent" }, "{}");
		expect(silent.status).toBe(502);
		expect(silent.headers["x-llmgateway-gateway"]).toBe("blood");
		expect(reached).toBe(2);
		expect(await outcomes()).toEqual({ failed: 2 });
	});

	test("an answer that does not wait for the upload arrives", async () => {
		const { start } = await front(
			await standIn((_req, res) => {
				res.writeHead(413, { Connection: "close" });
				res.end("too large");
			}),
		);
		const req = start({ headers: { "Content-Length": "1000000" } });
		req.on("error", () => undefined);
		req.write("x".repeat(1000));
		const answer = await read(req);
		expect(answer.status).toBe(413);
		expect(answer.body.toString()).toBe("too large");
	});

	test("serves here while nobody listens, and pauses after a few", async () => {
		const port = await listen(createServer());
		await cleanups.pop()!();
		const { send } = await front(port);
		for (let i = 0; i < 5; i++) {
			const answer = await send({}, `body ${i}`);
			expect(answer.body.toString()).toBe(`here:body ${i}`);
			expect(answer.headers["x-llmgateway-gateway"]).toBeUndefined();
		}
		expect(await outcomes()).toEqual({ unreachable: 3, paused: 2 });

		// Back, but not tried before the pause is over.
		await standIn((_req, res) => res.end("blood"), port);
		expect((await send()).body.toString()).toBe("here:");
		vi.useFakeTimers({ now: Date.now() + 6_000, toFake: ["Date"] });
		expect((await send()).body.toString()).toBe("blood");
		expect((await send()).body.toString()).toBe("blood");
	});

	test("gives up on a connection that is not answered", async () => {
		// It takes the connection and never says a word of TLS.
		const silent = createTcpServer((socket) => {
			cleanups.push(() => socket.destroy());
		}).listen(0, "127.0.0.1");
		cleanups.push(() => silent.close());
		await once(silent, "listening");
		const { port } = silent.address() as AddressInfo;
		const { send } = await front(port, "https");
		const startedAt = Date.now();
		expect((await send({}, "body")).body.toString()).toBe("here:body");
		expect(Date.now() - startedAt).toBeGreaterThan(1_500);
		expect(Date.now() - startedAt).toBeLessThan(4_000);
		expect(await outcomes()).toEqual({ unreachable: 1 });
	});
});
