import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Many tests play a provider by replacing `fetch`. The gateway under test sends all it wants from the outside
 * to this relay, which asks the `fetch` of the test's process for it.
 */
const NOT_PASSED_ON = new Set([
	...["host", "connection", "keep-alive", "transfer-encoding", "expect"],
	...["content-length", "proxy-connection", "upgrade"],
]);
/** `fetch` has decoded the body already. */
const NOT_ANSWERED = new Set([
	...["content-encoding", "content-length", "transfer-encoding"],
	...["connection", "keep-alive"],
]);

let server: Server | undefined;

/** Asked of the machine once by a process that sends spans. The process of a test sends none and has nobody ask. */
const PROJECT = "http://169.254.169.254/computeMetadata/v1/project/project-id";

async function read(request: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

/** Tests look into the body the way the gateway in their own process would have passed it. */
async function asGiven(type: string, body: Buffer): Promise<BodyInit> {
	if (type.startsWith("multipart/form-data")) {
		return await new Response(new Uint8Array(body), {
			headers: { "content-type": type },
		}).formData();
	}
	return /json|text|urlencoded/.test(type)
		? body.toString("utf8")
		: new Uint8Array(body);
}

async function relay(
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const given = request.url ?? "/";
	const url = given.startsWith("/")
		? decodeURIComponent(given.slice(1))
		: given;
	if (url === PROJECT) {
		response.writeHead(404).end();
		return;
	}
	const body = await read(request);
	const type = request.headers["content-type"] ?? "";
	const headers: Record<string, string> = {};
	for (let i = 0; i < request.rawHeaders.length; i += 2) {
		const name = request.rawHeaders[i].toLowerCase();
		// `fetch` writes a boundary of its own.
		const isBoundary =
			name === "content-type" && type.startsWith("multipart/form-data");
		if (!isBoundary && !NOT_PASSED_ON.has(name)) {
			headers[request.rawHeaders[i]] = request.rawHeaders[i + 1];
		}
	}
	const left = new AbortController();
	response.once("close", () => left.abort());
	// The one of this moment: a test puts its own in the place of it.
	const ask = Reflect.get(globalThis, "fetch") as typeof fetch;
	const answer = await ask(url, {
		method: request.method,
		headers,
		...(body.length > 0 && { body: await asGiven(type, body) }),
		redirect: "manual",
		signal: left.signal,
	});
	response.statusCode = answer.status;
	const isAsSent = !answer.headers.has("content-encoding");
	for (const [name, value] of answer.headers) {
		if (
			!NOT_ANSWERED.has(name.toLowerCase()) ||
			(isAsSent && name.toLowerCase() === "content-length")
		) {
			response.appendHeader(name, value);
		}
	}
	response.flushHeaders();
	if (!answer.body) {
		response.end();
		return;
	}
	const reader = answer.body.getReader();
	// Some tests have a `fetch` that takes no notice of the signal.
	response.once("close", () => {
		reader.cancel().catch(() => undefined);
	});
	await pipeline(apart(reader), response);
}

/** The chunks of a test's stream mean something, and small ones that are written at once would arrive as one. */
async function* apart(reader: ReadableStreamDefaultReader<Uint8Array>) {
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			return;
		}
		yield value;
		if (value.length < 16_384) {
			await pause(2);
		}
	}
}

export async function relayPort(): Promise<number> {
	if (!server) {
		const created = createServer((request, response) => {
			// A `fetch` that fails is a connection that breaks.
			relay(request, response).catch(() => request.socket.destroy());
		});
		await new Promise<void>((resolve) => {
			created.listen(0, "127.0.0.1", resolve);
		});
		created.unref();
		server = created;
	}
	return (server.address() as AddressInfo).port;
}
