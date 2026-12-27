// A raw HTTP/1.1 client over a plain socket. Both gateways must receive byte-identical requests and
// the harness must see byte-identical responses, so nothing here may add, reorder or fold a header.
import net from "node:net";

export const HOST_HEADER = "gateway.parity.test";

/** Serialises one request. `headers` is an ordered list of [name, value]. */
export function encodeRequest({ method = "POST", path, headers, body }) {
	const lines = [`${method} ${path} HTTP/1.1`];
	for (const [name, value] of headers) {
		lines.push(`${name}: ${value}`);
	}
	const head = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
	return body === undefined ? head : Buffer.concat([head, Buffer.from(body)]);
}

/** Incremental response parser: feed bytes, read `responses`. */
class ResponseParser {
	constructor(methods) {
		this.methods = methods;
		this.buffer = Buffer.alloc(0);
		this.responses = [];
		this.current = null;
	}

	push(bytes) {
		this.buffer = Buffer.concat([this.buffer, bytes]);
		while (this.step()) {}
	}

	step() {
		if (!this.current) {
			const end = this.buffer.indexOf("\r\n\r\n");
			if (end === -1) {
				return false;
			}
			const [statusLine, ...rest] = this.buffer
				.subarray(0, end)
				.toString("latin1")
				.split("\r\n");
			this.buffer = this.buffer.subarray(end + 4);
			const headers = rest.map((line) => {
				const colon = line.indexOf(":");
				return [line.slice(0, colon), line.slice(colon + 1).trim()];
			});
			const status = Number(statusLine.split(" ")[1]);
			const get = (name) =>
				headers.find(([n]) => n.toLowerCase() === name)?.[1];
			const response = {
				statusLine,
				status,
				headers,
				parts: [],
				framing: "none",
				complete: false,
				trailingBytes: 0,
			};
			if (status >= 100 && status < 200) {
				response.complete = true;
				this.responses.push({
					...response,
					body: Buffer.alloc(0),
					interim: true,
				});
				return true;
			}
			const method =
				this.methods[this.responses.filter((r) => !r.interim).length];
			if (method === "HEAD" || status === 204 || status === 304) {
				this.finish(response);
				return true;
			}
			if (get("transfer-encoding")?.toLowerCase() === "chunked") {
				response.framing = "chunked";
			} else if (get("content-length") !== undefined) {
				response.framing = "length";
				response.length = Number(get("content-length"));
			} else {
				response.framing = "close";
			}
			this.current = response;
		}
		const response = this.current;
		if (response.framing === "length") {
			if (this.buffer.length < response.length) {
				return false;
			}
			response.parts.push(this.buffer.subarray(0, response.length));
			this.buffer = this.buffer.subarray(response.length);
			this.finish(response);
			return true;
		}
		if (response.framing === "chunked") {
			const lineEnd = this.buffer.indexOf("\r\n");
			if (lineEnd === -1) {
				return false;
			}
			const size = Number.parseInt(
				this.buffer.subarray(0, lineEnd).toString("latin1"),
				16,
			);
			if (Number.isNaN(size)) {
				response.badFraming = true;
				this.finish(response);
				return false;
			}
			if (this.buffer.length < lineEnd + 2 + size + 2) {
				return false;
			}
			if (size > 0) {
				response.parts.push(
					this.buffer.subarray(lineEnd + 2, lineEnd + 2 + size),
				);
			}
			this.buffer = this.buffer.subarray(lineEnd + 2 + size + 2);
			if (size === 0) {
				this.finish(response);
			}
			return true;
		}
		return false;
	}

	finish(response) {
		response.complete = true;
		response.body = Buffer.concat(response.parts);
		this.responses.push(response);
		this.current = null;
	}

	/** Bytes of the response being received, decoded as far as they go. */
	partialBody() {
		return this.current ? Buffer.concat(this.current.parts) : Buffer.alloc(0);
	}

	/** Called when the socket closes: whatever is pending is final. */
	end() {
		if (this.current) {
			const response = this.current;
			if (response.framing !== "chunked") {
				response.parts.push(this.buffer);
			}
			response.body = Buffer.concat(response.parts);
			response.complete = response.framing === "close";
			this.responses.push(response);
			this.current = null;
		}
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens a connection. A load test nearby can use up the local ports for a while; that is waited out. */
export async function connect({ host, port }) {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const socket = net.connect({ host, port, noDelay: true });
		const failure = await new Promise((resolve) => {
			socket.once("connect", () => resolve(undefined));
			socket.once("error", resolve);
		});
		if (!failure) {
			return socket;
		}
		if (failure.code !== "EADDRNOTAVAIL" || Date.now() > deadline) {
			throw failure;
		}
		await sleep(500);
	}
}

const LONGEST_TO_ASK_MS = 5000;

/**
 * Runs a list of steps over one connection and returns the responses.
 * Steps: { write: Buffer, or a function that makes it of the responses so far }, { sleep: ms }, { expect: n } (wait until n responses arrived),
 * { hangUpAfter: { events | ms, early } } (destroy the socket mid-response), { end: true } (half close),
 * { stall: ms } (read nothing for that long), { beside: Buffer, method } (one request on a connection of its own).
 * What is written may be a function of the responses that have come, those beside at the end.
 * A client that leaves after so many ms stays longer on a busy machine: until the provider was asked, unless it is `early`.
 * `asked` tells how many requests the provider has had.
 */
export async function exchange({
	socket,
	steps,
	methods,
	timeoutMs = 20_000,
	open,
	asked = () => 0,
}) {
	const parser = new ResponseParser(methods);
	const startedAt = Date.now();
	let closed = false;
	let error;
	let wake = () => {};
	const changed = () => new Promise((resolve) => (wake = resolve));
	socket.on("data", (bytes) => {
		parser.push(bytes);
		wake();
	});
	socket.on("error", (cause) => {
		error = cause.code ?? cause.message;
		wake();
	});
	socket.on("close", () => {
		closed = true;
		wake();
	});
	const deadline = startedAt + timeoutMs;
	const until = async (ready) => {
		while (!ready() && !closed) {
			const left = deadline - Date.now();
			if (left <= 0) {
				return false;
			}
			await Promise.race([changed(), sleep(Math.min(left, 50))]);
		}
		return ready();
	};
	const settled = () => parser.responses.filter((r) => !r.interim).length;
	let timedOut = false;
	let hungUp = false;
	const others = [];
	let sentAt = startedAt;
	let askedBefore = 0;
	const written = (bytes) =>
		typeof bytes === "function"
			? bytes([...parser.responses, ...others])
			: bytes;
	for (const step of steps) {
		if (step.write) {
			sentAt = Date.now();
			askedBefore = asked();
			socket.write(written(step.write));
		} else if (step.beside) {
			const other = await exchange({
				socket: await open(),
				steps: [{ write: written(step.beside) }, { expect: 1 }],
				methods: [step.method ?? "POST"],
				timeoutMs,
			});
			others.push(...other.responses);
			timedOut ||= other.timedOut;
		} else if (step.run) {
			await step.run();
		} else if (step.sleep) {
			await sleep(step.sleep);
		} else if (step.stall) {
			socket.pause();
			await sleep(step.stall);
			socket.resume();
		} else if (step.end) {
			socket.end();
		} else if (step.expect !== undefined) {
			timedOut ||= !(await until(() => settled() >= step.expect)) && !closed;
		} else if (step.hangUpAfter) {
			const { events, ms, early = ms === 0 } = step.hangUpAfter;
			if (events === undefined && ms === undefined) {
				throw new Error("hangUpAfter wants { events } or { ms }");
			}
			if (events !== undefined) {
				await until(
					() =>
						settled() > 0 ||
						parser.partialBody().toString("utf8").split("\n\n").length > events,
				);
			}
			if (events === undefined && !early) {
				while (
					asked() === askedBefore &&
					settled() === 0 &&
					!closed &&
					Date.now() - sentAt < LONGEST_TO_ASK_MS
				) {
					await sleep(10);
				}
				await sleep(Math.max(ms - (Date.now() - sentAt), 50));
			} else if (ms) {
				await sleep(ms);
			}
			hungUp = true;
			socket.destroy();
			break;
		}
	}
	const serverClosed = closed;
	socket.destroy();
	parser.end();
	return {
		responses: [...parser.responses, ...others],
		extraBytes: parser.buffer.length,
		serverClosed,
		timedOut,
		hungUp,
		error,
	};
}
