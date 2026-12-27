import { request as open } from "node:http";
import { Readable } from "node:stream";

import { gatewayPort } from "./gateway.js";

import type { IncomingMessage } from "node:http";

/** Headers of the connection, which a request inside the process never had. */
const OF_THE_CONNECTION = new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"date",
]);
const WITHOUT_BODY = new Set([101, 204, 205, 304]);

/** What the gateway answers a client that has left. Inside the process a test gets to see it. */
const HAS_LEFT = 499;

/** Ends quietly for a client that has left, as reading does inside the process. */
async function* readUntilLeft(answer: IncomingMessage, signal: AbortSignal) {
	try {
		for await (const chunk of answer) {
			yield chunk as Buffer;
		}
	} catch (error) {
		if (!signal.aborted) {
			throw error;
		}
	}
}

function send(
	request: Request,
	port: number,
	body: Buffer | Readable | null,
	signal: AbortSignal,
): Promise<IncomingMessage | undefined> {
	const url = new URL(request.url);
	const headers: Record<string, string> = { host: url.host };
	for (const [name, value] of request.headers) {
		headers[name] = value;
	}
	if (Buffer.isBuffer(body) && !("content-length" in headers)) {
		headers["content-length"] = String(body.length);
	}
	return new Promise((resolve, reject) => {
		const outgoing = open({
			host: "127.0.0.1",
			port,
			method: request.method,
			path: url.pathname + url.search,
			headers,
			agent: false,
		});
		let answer: IncomingMessage | undefined;
		const leave = () => {
			outgoing.destroy();
			// With bytes nobody has read yet, whoever reads the answer would wait for more otherwise.
			answer?.destroy();
			resolve(undefined);
		};
		if (signal.aborted) {
			leave();
			return;
		}
		signal.addEventListener("abort", leave, { once: true });
		outgoing.once("response", (first) => {
			answer = first;
			resolve(first);
		});
		outgoing.on("error", reject);
		if (body instanceof Readable) {
			body.pipe(outgoing);
		} else {
			outgoing.end(body ?? undefined);
		}
	});
}

/** What Hono's `app.request` does, for a gateway in another process. */
async function request(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	const target =
		typeof input === "string" && !/^https?:\/\//.test(input)
			? new URL(input, "http://localhost")
			: input;
	const wanted = new Request(target, init);
	const streamed = init?.body instanceof ReadableStream;
	let body: Buffer | Readable | null = null;
	if (wanted.body) {
		body = streamed
			? Readable.fromWeb(wanted.body as Parameters<typeof Readable.fromWeb>[0])
			: Buffer.from(await wanted.arrayBuffer());
	}
	// The signal of `wanted` only follows the caller's until `wanted` is collected as garbage.
	const signal =
		init?.signal ?? (input instanceof Request ? input.signal : wanted.signal);
	const answer = await send(wanted, await gatewayPort(), body, signal);
	if (!answer) {
		return new Response(null, { status: HAS_LEFT });
	}
	const headers = new Headers();
	for (let i = 0; i < answer.rawHeaders.length; i += 2) {
		if (!OF_THE_CONNECTION.has(answer.rawHeaders[i].toLowerCase())) {
			headers.append(answer.rawHeaders[i], answer.rawHeaders[i + 1]);
		}
	}
	const status = answer.statusCode ?? 0;
	if (wanted.method === "HEAD" || WITHOUT_BODY.has(status)) {
		answer.resume();
		return new Response(null, { status, headers });
	}
	const read = Readable.from(readUntilLeft(answer, signal), {
		objectMode: false,
	});
	return new Response(Readable.toWeb(read) as ReadableStream, {
		status,
		statusText: answer.statusMessage,
		headers,
	});
}

export const app = {
	request,
	fetch: async (wanted: Request) => await request(wanted),
};

/** Only one test asks for it, to pretend from inside that the gateway is not ready. */
export const healthChecker = { isReady: () => true };
