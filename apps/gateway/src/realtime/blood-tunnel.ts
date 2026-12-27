import { ANSWERED_BY_HEADER } from "@/lib/blood-forward.js";

import { gatewayBloodForwardsTotal } from "@llmgateway/instrumentation/metrics";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const HEAD_END = "\r\n\r\n";
const MAX_HEAD_BYTES = 64 * 1024;
/** Longer than the Blood gateway waits for a provider before it answers. */
const HANDSHAKE_TIMEOUT_MS = 60_000;

function upgradeHead(req: IncomingMessage): string {
	const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
	for (let i = 0; i < req.rawHeaders.length; i += 2) {
		lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
	}
	return lines.join("\r\n") + HEAD_END;
}

/**
 * Hands a WebSocket upgrade to the Blood gateway and joins both connections.
 * Only the head of the answer is touched, to say which gateway gave it.
 * `onClosed` runs once, with whether any answer reached the client.
 */
export function tunnelUpgrade(
	req: IncomingMessage,
	client: Duplex,
	head: Buffer,
	upstream: Duplex,
	onClosed: (answered: boolean) => void,
	handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
): { close: () => void } {
	let answered = false;
	let clientLeft = client.destroyed;
	let received = Buffer.alloc(0);
	const deadline = setTimeout(() => upstream.destroy(), handshakeTimeoutMs);

	const onHead = (chunk: Buffer) => {
		received = Buffer.concat([received, chunk]);
		if (!received.includes(HEAD_END)) {
			if (received.length > MAX_HEAD_BYTES) {
				upstream.destroy();
			}
			return;
		}
		upstream.off("data", onHead);
		clearTimeout(deadline);
		answered = true;
		const statusEnd = received.indexOf("\r\n") + 2;
		client.write(received.subarray(0, statusEnd));
		client.write(`${ANSWERED_BY_HEADER}: blood\r\n`);
		client.write(received.subarray(statusEnd));
		upstream.pipe(client);
	};

	client.once("close", () => {
		clientLeft = true;
		upstream.destroy();
	});
	// After the last bytes have gone out; a client may never close by itself.
	upstream.once("end", () => {
		if (answered) {
			client.end(() => client.destroy());
		}
	});
	upstream.on("error", () => upstream.destroy());
	upstream.once("close", () => {
		clearTimeout(deadline);
		if (answered && !client.writableEnded) {
			client.destroy();
		}
		const outcome = clientLeft && !answered ? "client_closed" : "failed";
		gatewayBloodForwardsTotal.inc({
			transport: "websocket",
			outcome: answered ? "answered" : outcome,
		});
		onClosed(answered || clientLeft);
	});

	if (clientLeft) {
		upstream.destroy();
	} else {
		upstream.on("data", onHead);
		upstream.write(upgradeHead(req), "latin1");
		upstream.write(head);
		client.pipe(upstream);
	}

	return {
		close: () => {
			client.destroy();
			upstream.destroy();
		},
	};
}
