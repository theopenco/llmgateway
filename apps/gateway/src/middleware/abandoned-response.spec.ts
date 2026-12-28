import { EventEmitter, once } from "node:events";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { streamSSE, waitForPendingWork } from "@/lib/pending-work.js";

import { abandonedResponseMiddleware } from "./abandoned-response.js";

import type { ServerTypes } from "@/vars.js";
import type { HttpBindings, ServerType } from "@hono/node-server";
import type { Context } from "hono";

describe("abandonedResponseMiddleware", () => {
	let server: ServerType;
	let url = "";
	let written = 0;
	const events = new EventEmitter();

	beforeAll(async () => {
		const app = new Hono<ServerTypes>();
		app.use("*", abandonedResponseMiddleware);
		const answer = (c: Context<ServerTypes>) =>
			streamSSE(c, async (stream) => {
				events.emit("stream started");
				for (let i = 0; i < 20; i++) {
					await stream.writeSSE({ data: String(i) });
					written++;
				}
			});
		app.get("/stay", answer);
		app.get("/leave", async (c) => {
			const { outgoing } = c.env as unknown as HttpBindings;
			const clientLeft = once(outgoing, "close");
			events.emit("request arrived");
			await clientLeft;
			return answer(c);
		});
		url = await new Promise<string>((resolve) => {
			server = serve({ fetch: app.fetch, port: 0 }, (info) =>
				resolve(`http://localhost:${info.port}`),
			);
		});
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	test("a stream finishes after the client left before it started", async () => {
		written = 0;
		const requestArrived = once(events, "request arrived");
		const streamStarted = once(events, "stream started");
		const abort = new AbortController();
		const response = expect(
			fetch(`${url}/leave`, { signal: abort.signal }),
		).rejects.toThrow();
		await requestArrived;
		abort.abort();
		await response;
		await streamStarted;
		expect(await waitForPendingWork(2000)).toBe(0);
		expect(written).toBe(20);
	});

	test("a client that stays gets the whole stream", async () => {
		const text = await (await fetch(`${url}/stay`)).text();
		expect(text.match(/data: /g)).toHaveLength(20);
	});
});
