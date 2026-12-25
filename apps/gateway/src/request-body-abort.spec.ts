import { once } from "node:events";
import { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { serve } from "@hono/node-server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import { app } from "./app.js";

import type * as OrgRateLimit from "./lib/org-rate-limit.js";
import type { HttpBindings, ServerType } from "@hono/node-server";

vi.mock("./lib/org-rate-limit.js", async (importOriginal) => ({
	...(await importOriginal<typeof OrgRateLimit>()),
	resolveOrganizationIdForToken: async (token: string) =>
		token === "usable-key" ? "org-id" : null,
}));

const json = JSON.stringify({ model: "m", input: "a".repeat(9_000) });

/**
 * Sends the chunks over a real socket, disconnects, and only then hands the
 * request to the gateway, as when a middleware is still waiting on a lookup.
 */
async function sendAndDisconnect(
	chunks: string[],
	headers: string[] = [],
): Promise<Response> {
	const client = new Socket();
	let server: ServerType | undefined;
	try {
		return await new Promise<Response>((resolve, reject) => {
			const handle = async (
				request: Request,
				{ incoming, outgoing }: HttpBindings,
			) => {
				let sent = 0;
				for (const chunk of chunks) {
					client.write(chunk);
					sent += chunk.length;
					// Wait for each chunk, so the server buffers them separately.
					while (incoming.readableLength < sent) {
						await sleep(1);
					}
				}
				const closed = once(outgoing, "close");
				client.destroy();
				await closed;
				return await app.fetch(request);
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
				({ port }) => {
					client.on("error", reject);
					client.connect(port, "127.0.0.1", () => {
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
					});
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
			["Content-Encoding: gzip", "Authorization: Bearer usable-key"],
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
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(json.length),
			},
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
