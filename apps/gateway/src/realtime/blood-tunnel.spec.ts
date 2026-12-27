import { once } from "node:events";
import { connect, createServer } from "node:net";

import { afterEach, expect, test, vi } from "vitest";

import { tunnelUpgrade } from "./blood-tunnel.js";

import type { IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";

const cleanups: (() => unknown)[] = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) {
		cleanup();
	}
});

/** Both ends of a connection. */
async function pair(): Promise<[Socket, Socket]> {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const near = connect((server.address() as AddressInfo).port, "127.0.0.1");
	const [far] = (await once(server, "connection")) as [Socket];
	cleanups.push(
		() => near.destroy(),
		() => far.destroy(),
		() => server.close(),
	);
	return [near, far];
}

const upgrade = {
	method: "GET",
	url: "/v1/realtime",
	httpVersion: "1.1",
	rawHeaders: ["Upgrade", "websocket"],
} as IncomingMessage;

async function tunnel(handshakeTimeoutMs: number) {
	const [client, browser] = await pair();
	const [upstream, blood] = await pair();
	const onClosed = vi.fn();
	tunnelUpgrade(
		upgrade,
		client,
		Buffer.alloc(0),
		upstream,
		onClosed,
		handshakeTimeoutMs,
	);
	const [head] = (await once(blood, "data")) as [Buffer];
	expect(head.toString()).toContain("GET /v1/realtime HTTP/1.1\r\n");
	return { browser, blood, onClosed };
}

test("gives up on a handshake that is never answered", async () => {
	const { browser, blood, onClosed } = await tunnel(100);
	await once(blood, "close");
	await vi.waitFor(() => {
		expect(onClosed).toHaveBeenCalledExactlyOnceWith(false);
	});
	// The caller still has to hear why.
	expect(browser.readyState).toBe("open");
});

test("a session may last longer than its handshake", async () => {
	const { browser, blood, onClosed } = await tunnel(100);
	blood.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
	const [answer] = (await once(browser, "data")) as [Buffer];
	expect(answer.toString()).toContain("x-llmgateway-gateway: blood\r\n");
	await new Promise((resolve) => setTimeout(resolve, 200));
	blood.write("still here");
	const [later] = (await once(browser, "data")) as [Buffer];
	expect(later.toString()).toBe("still here");
	expect(onClosed).not.toHaveBeenCalled();
});
