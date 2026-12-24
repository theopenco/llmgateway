import { once } from "node:events";
import { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { serve } from "@hono/node-server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import { app } from "./app.js";

import type { HttpBindings, ServerType } from "@hono/node-server";

const json = JSON.stringify({ model: "m", input: "a".repeat(9_000) });

/**
 * Sends the chunks over a real socket, disconnects, and only then hands the
 * request to the gateway, as when a middleware is still waiting on a lookup.
 */
async function sendAndDisconnect(
	chunks: string[],
	headers: string[] = [],
): Promise<Response> {
	const size = chunks.join("").length;
	const client = new Socket();
	client.setNoDelay(true);
	let server: ServerType | undefined;
	try {
		return await new Promise<Response>((resolve, reject) => {
			const handle = async (request: Request, env: HttpBindings) => {
				while (env.incoming.readableLength < size) {
					await sleep(1);
				}
				const closed = once(env.outgoing, "close");
				client.destroy();
				await closed;
				return await app.fetch(request, env);
			};
			const send = async (port: number) => {
				client.connect(port, "127.0.0.1");
				await once(client, "connect");
				client.write(
					[
						"POST /v1/embeddings HTTP/1.1",
						"Host: localhost",
						"Content-Type: application/json",
						`Content-Length: ${json.length}`,
						...headers,
						"\r\n",
					].join("\r\n"),
				);
				for (const chunk of chunks) {
					// Separate packets, so the server buffers separate chunks.
					await sleep(20);
					client.write(chunk);
				}
			};
			server = serve(
				{
					port: 0,
					fetch: async (request, env) => {
						const response = handle(request, env as HttpBindings);
						response.then(resolve, reject);
						return await response;
					},
				},
				(info) => {
					send(info.port).catch(reject);
				},
			);
		});
	} finally {
		client.destroy();
		server?.close();
	}
}

describe("client disconnects before its body is read", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.each<[string, string[], string[]]>([
		[
			"a complete body in several chunks",
			[json.slice(0, 4_000), json.slice(4_000)],
			[],
		],
		["a partial body", [json.slice(0, 4_000)], []],
		[
			"a partial compressed body",
			[json.slice(0, 4_000)],
			["Content-Encoding: gzip"],
		],
	])("answers 499 to %s", async (_, chunks, headers) => {
		const error = vi.spyOn(logger, "error");

		const response = await sendAndDisconnect(chunks, headers);

		expect(response.status).toBe(499);
		expect(error).not.toHaveBeenCalled();
	});

	test("still answers 500 to a body error while the client is connected", async () => {
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		const request = new Request("http://localhost/v1/embeddings", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: json,
		});
		vi.spyOn(request, "text").mockRejectedValue(
			new TypeError("Body is unusable"),
		);

		const response = await app.request(request);

		expect(response.status).toBe(500);
		expect(error).toHaveBeenCalledOnce();
	});
});
