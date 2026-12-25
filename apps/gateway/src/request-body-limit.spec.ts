import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync, zstdCompressSync } from "node:zlib";

import { serve } from "@hono/node-server";
import { beforeEach, describe, expect, test } from "vitest";
import { processLogQueue } from "worker";

import { LOG_QUEUE, redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import {
	MAX_BODY_BYTES,
	MAX_BODY_BYTES_WITHOUT_KEY,
} from "./middleware/request-body.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

const JSON_TYPE = "application/json";
const FORM_TYPE = "application/x-www-form-urlencoded";
const MULTIPART_TYPE = "multipart/form-data; boundary=x";
const CHUNK = new Uint8Array(16 * 1024).fill(0x61);
const UNUSABLE_KEYS = ["unknown-key", "inactive-key", "expired-key"];

describe("request body limits", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		await redisClient.del(LOG_QUEUE);
		await db.insert(tables.apiKey).values(
			[
				{ id: "active-key" },
				{ id: "inactive-key", status: "inactive" as const },
				{ id: "expired-key", expiresAt: new Date(0) },
			].map((key) => ({
				...key,
				...hashApiKeyForStorage(key.id),
				projectId: "project-id",
				createdBy: "user-id",
				description: "Test API Key",
			})),
		);
	});

	/** Sends too large a body in every way: declared, without an end, and compressed. */
	async function sendTooMuch(
		path: string,
		contentType: string,
		maxBytes: number,
		key?: string,
	) {
		const headers = {
			"Content-Type": contentType,
			...(key && { Authorization: `Bearer ${key}` }),
		};
		const sendEndless = async (extraHeaders: Record<string, string>) => {
			let read = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					read += CHUNK.byteLength;
					controller.enqueue(CHUNK);
				},
			});
			const response = await app.request(path, {
				method: "POST",
				headers: { ...headers, ...extraHeaders },
				body,
				duplex: "half",
			} as RequestInit);
			expect(read - maxBytes).toBeLessThan(4 * CHUNK.byteLength);
			return response;
		};

		const declared = new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { ...headers, "Content-Length": String(maxBytes + 1) },
			body: "{}",
		});
		const responses = [
			await app.request(declared),
			await sendEndless({}),
			await sendEndless({ "Content-Encoding": "gzip" }),
			await app.request(path, {
				method: "POST",
				headers: { ...headers, "Content-Encoding": "gzip" },
				body: gzipSync(Buffer.alloc(maxBytes + 1)),
			}),
		];
		expect(declared.bodyUsed).toBe(false);
		return responses.map(({ status }) => status);
	}

	test.each([
		["/v1/chat/completions", JSON_TYPE],
		["/v1/messages", JSON_TYPE],
		["/v4/ai/language-model", JSON_TYPE],
		["/v1/internal/airside/inference", JSON_TYPE],
		["/mcp", JSON_TYPE],
		["/oauth/token", FORM_TYPE],
		["/v1/files", MULTIPART_TYPE],
		["/v1/images/edits", MULTIPART_TYPE],
		["/v1/audio/transcriptions", MULTIPART_TYPE],
	])("%s takes 64 KiB without a usable key", async (path, contentType) => {
		for (const key of [undefined, ...UNUSABLE_KEYS]) {
			expect(
				await sendTooMuch(path, contentType, MAX_BODY_BYTES_WITHOUT_KEY, key),
			).toEqual([401, 401, 401, 401]);
		}
	});

	test("a compressed body needs a usable key, whatever its size", async () => {
		const statuses = [];
		for (const key of [...UNUSABLE_KEYS, "active-key"]) {
			const response = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": JSON_TYPE,
					"Content-Encoding": "br",
					Authorization: `Bearer ${key}`,
				},
				body: brotliCompressSync("{}"),
			});
			statuses.push(response.status);
		}
		expect(statuses).toEqual([401, 401, 401, 400]);
	});

	test.each([true, false])(
		"a body of 64 KiB is left to the route (declared: %s)",
		async (isDeclared) => {
			const body = "a".repeat(MAX_BODY_BYTES_WITHOUT_KEY);
			const headers = new Headers({ "Content-Type": JSON_TYPE });
			if (isDeclared) {
				headers.set("Content-Length", String(body.length));
			}
			const response = await app.request("/v1/chat/completions", {
				method: "POST",
				headers,
				body,
			});
			expect(response.status).toBe(400);
		},
	);

	test("a usable key sends more, however it is sent", async () => {
		const headers = {
			"Content-Type": JSON_TYPE,
			Authorization: "Bearer active-key",
		};
		const body = JSON.stringify({
			model: "no-such-model",
			messages: [{ role: "user", content: "a".repeat(1_000_000) }],
		});
		const requests: RequestInit[] = [
			{ headers: { ...headers, "Content-Length": String(body.length) }, body },
			{
				headers,
				body: new Blob([body]).stream(),
				duplex: "half",
			} as RequestInit,
			{
				headers: { ...headers, "Content-Encoding": "zstd" },
				body: zstdCompressSync(body),
			},
		];
		for (const request of requests) {
			const response = await app.request("/v1/chat/completions", {
				method: "POST",
				...request,
			});
			expect(await response.text()).toContain("no-such-model");
		}
	});

	test.each([
		["/v1/chat/completions", JSON_TYPE],
		["/v1/audio/transcriptions", MULTIPART_TYPE],
	])("%s answers 413 past 100 MiB and logs it", async (path, contentType) => {
		expect(
			await sendTooMuch(path, contentType, MAX_BODY_BYTES, "active-key"),
		).toEqual([413, 413, 413, 413]);
		expect(await processLogQueue()).toBe(4);
		for (const log of await db.query.log.findMany()) {
			expect(log.errorDetails).toMatchObject({
				statusCode: 413,
				responseText: `Request body exceeds ${MAX_BODY_BYTES} bytes`,
			});
		}
	});

	test.each([
		["POST", "Content-Length: 1000000000", 401],
		["POST", "Transfer-Encoding: chunked", 401],
		["TRACE", "Transfer-Encoding: chunked", 405],
	])(
		"a client that is still sending gets its answer: %s, %s",
		async (method, length, status) => {
			const server = serve({ fetch: app.fetch, port: 0 });
			try {
				await once(server, "listening");
				const { port } = server.address() as AddressInfo;
				const socket = connect(port, "127.0.0.1");
				const answer = once(socket, "data");
				socket.write(
					`${method} /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${JSON_TYPE}\r\n${length}\r\n\r\n`,
				);
				const chunk = Buffer.concat([
					Buffer.from("4000\r\n"),
					CHUNK,
					Buffer.from("\r\n"),
				]);
				const sending = setInterval(() => socket.write(chunk), 1);
				expect(String(await answer)).toContain(`HTTP/1.1 ${status} `);
				clearInterval(sending);
				socket.destroy();
			} finally {
				server.close();
			}
		},
	);
});
