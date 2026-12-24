import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { createServer as createTcpServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
	cutResponseBody,
	limitResponseBody,
	ResponseTooLargeError,
} from "./limit-response.js";

import type { AddressInfo } from "node:net";

const CHUNK = Buffer.alloc(16 * 1024, "a");
const LIMIT = 64 * 1024;
const MEGABYTE = 1024 * 1024;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function serve(handler: RequestListener) {
	const closed: Promise<unknown>[] = [];
	const server = createServer((request, response) => {
		closed.push(once(response, "close"));
		handler(request, response);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	const { port } = server.address() as AddressInfo;
	return {
		fetch: () => fetch(`http://127.0.0.1:${port}/`),
		/** Resolves once every connection has ended, here only by the client. */
		closed: () => Promise.all(closed),
	};
}

/** Sends until the client goes away. */
function endless(status = 200): RequestListener {
	return (_request, response) => {
		response.writeHead(status, { "content-type": "application/json" });
		const send = () => {
			while (!response.destroyed && response.write(CHUNK)) {
				// Fills the socket buffer.
			}
		};
		response.on("drain", send);
		send();
	};
}

describe("limitResponseBody", () => {
	it("fails a body that never ends and closes its connection", async () => {
		const server = await serve(endless());
		const response = limitResponseBody(await server.fetch(), LIMIT);
		await expect(response.text()).rejects.toThrow(ResponseTooLargeError);
		await server.closed();
	});

	it("fails a body declared too large without reading it", async () => {
		const server = await serve((_request, response) => {
			response.writeHead(200, { "content-length": String(LIMIT + 1) });
			response.flushHeaders();
		});
		const response = limitResponseBody(await server.fetch(), LIMIT);
		await expect(response.json()).rejects.toThrow(ResponseTooLargeError);
		await server.closed();
	});

	it("passes on what fits, with its status and headers", async () => {
		const server = await serve((_request, response) => {
			response.writeHead(201, "Made", { "x-request-id": "req-1" });
			response.end(Buffer.alloc(LIMIT, "b"));
		});
		const response = limitResponseBody(await server.fetch(), LIMIT);
		expect(response.status).toBe(201);
		expect(response.statusText).toBe("Made");
		expect(response.headers.get("x-request-id")).toBe("req-1");
		expect(await response.text()).toBe("b".repeat(LIMIT));
	});

	it("cuts an error body so that its message still arrives", async () => {
		const server = await serve(endless(400));
		const response = limitResponseBody(await server.fetch(), 8 * MEGABYTE);
		expect(response.status).toBe(400);
		expect((await response.text()).length).toBe(MEGABYTE);
		await server.closed();
	});

	it("reads a failed download as failed, not as too large", async () => {
		const server = await serve((_request, response) => {
			response.writeHead(200, { "content-length": "100" });
			response.write("a");
			setTimeout(() => response.destroy(), 20);
		});
		const response = limitResponseBody(await server.fetch(), LIMIT);
		await expect(response.text()).rejects.not.toBeInstanceOf(
			ResponseTooLargeError,
		);
	});

	it("closes the connection when the reader stops", async () => {
		const server = await serve(endless());
		const response = limitResponseBody(await server.fetch(), 8 * MEGABYTE);
		const reader = response.body!.getReader();
		await reader.read();
		await reader.cancel();
		await server.closed();
	});

	it("lets go of a refused body that nobody reads", async () => {
		const server = await serve((_request, response) => {
			response.writeHead(200, { "content-length": String(LIMIT + 1) });
			response.flushHeaders();
		});
		const response = limitResponseBody(await server.fetch(), LIMIT);
		await response.body!.cancel();
		await server.closed();
	});

	it("accepts a response without a body", () => {
		const empty = new Response(null, { status: 204 });
		expect(limitResponseBody(empty, LIMIT)).toBe(empty);
	});

	it.each([
		["999 Odd", 599, "Odd"],
		["200 成功", 200, ""],
		["200 Très bien", 200, expect.any(String)],
	])("accepts the status line %s", async (line, status, statusText) => {
		const server = createTcpServer((socket) => {
			socket.end(`HTTP/1.1 ${line}\r\ncontent-length: 2\r\n\r\nok`);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const { port } = server.address() as AddressInfo;
		const response = limitResponseBody(
			await fetch(`http://127.0.0.1:${port}`),
			LIMIT,
		);
		server.close();
		expect(response).toMatchObject({ status, statusText });
		expect(await response.text()).toBe("ok");
	});
});

describe("cutResponseBody", () => {
	it("keeps the start of a successful body", async () => {
		const server = await serve(endless());
		const response = cutResponseBody(await server.fetch(), 100);
		expect(await response.text()).toBe("a".repeat(100));
		await server.closed();
	});

	it("does not wait for more once it is full", async () => {
		const server = await serve((_request, response) => {
			response.write("a".repeat(100));
		});
		const response = cutResponseBody(await server.fetch(), 100);
		expect(await response.text()).toBe("a".repeat(100));
		await server.closed();
	});
});
