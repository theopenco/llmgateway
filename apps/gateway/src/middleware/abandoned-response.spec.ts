import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { streamSSE, waitForPendingWork } from "@/lib/pending-work.js";

import { abandonedResponseMiddleware } from "./abandoned-response.js";

import type { ServerTypes } from "@/vars.js";
import type { ServerType } from "@hono/node-server";

describe("abandonedResponseMiddleware", () => {
	let server: ServerType;
	let url = "";
	let written = 0;

	beforeAll(async () => {
		const app = new Hono<ServerTypes>();
		app.use("*", abandonedResponseMiddleware);
		app.get("/:delay", async (c) => {
			await new Promise((resolve) =>
				setTimeout(resolve, Number(c.req.param("delay"))),
			);
			return streamSSE(c, async (stream) => {
				for (let i = 0; i < 20; i++) {
					await stream.writeSSE({ data: String(i) });
					written++;
				}
			});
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
		const abort = new AbortController();
		const response = fetch(`${url}/100`, { signal: abort.signal });
		setTimeout(() => abort.abort(), 30);
		await expect(response).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(await waitForPendingWork(2000)).toBe(0);
		expect(written).toBe(20);
	});

	test("a client that stays gets the whole stream", async () => {
		const text = await (await fetch(`${url}/0`)).text();
		expect(text.match(/data: /g)).toHaveLength(20);
	});
});
