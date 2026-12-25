import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { batchProcessLogs, processLogQueue } from "worker";

import { LOG_QUEUE, publishToQueue, redisClient } from "@llmgateway/cache";
import { db, eq, tables, toIndexedText } from "@llmgateway/db";
import {
	JSON_DEPTH_MESSAGE,
	jsonContainsNul,
	MAX_REQUEST_BODY_BYTES,
	NUL_CHARACTER_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

const headers = {
	"Content-Type": "application/json",
	Authorization: "Bearer test-token",
};

async function readError(response: Response): Promise<string> {
	const body: unknown = await response.json();
	return JSON.stringify(body);
}

describe("NUL characters in requests", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		await redisClient.del(LOG_QUEUE);
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
	});

	afterEach(async () => {
		await db
			.delete(tables.lock)
			.where(eq(tables.lock.key, "credit_processing"));
	});

	async function credits(): Promise<Decimal> {
		const org = await db.query.organization.findFirst({
			where: { id: { eq: "org-id" } },
		});
		return new Decimal(org!.credits);
	}

	async function queueBilledLog(id: string): Promise<void> {
		await publishToQueue(LOG_QUEUE, {
			id,
			requestId: id,
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "token-id",
			duration: 1,
			requestedModel: "gpt-4o-mini",
			usedModel: "openai/gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 0,
			cost: 1,
			mode: "credits",
			usedMode: "credits",
		});
	}

	test("rejects an oversized declaration before reading or authentication", async () => {
		const request = new Request("http://localhost/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(MAX_REQUEST_BODY_BYTES + 1),
			},
			body: "{}",
		});
		const response = await app.request(request);

		expect(response.status).toBe(413);
		expect(request.bodyUsed).toBe(false);
	});

	// Both impose lower route-specific limits and need the unread body.
	test.each([
		["/v1/internal/airside/inference", 403],
		["/v1/files", 415],
	])("leaves a streamed body to %s", async (path, status) => {
		const response = await app.request(path, {
			method: "POST",
			headers,
			body: new Blob(["{}"]).stream(),
			duplex: "half",
		} as RequestInit);

		expect(response.status).toBe(status);
	});

	test.each([
		"/v1/chat/completions",
		"/v1/messages",
		"/v1/responses",
		"/v1/embeddings",
		"/v1/moderations",
		"/v1/rerank",
		"/v1/search",
		"/v1/ocr",
		"/v1/images/generations",
		"/v1/images/edits",
		"/v1/audio/speech",
		"/v1/videos",
		"/v1/decisions",
		"/v1/systemone",
		"/v1/batches",
		"/v1/conversations",
		"/v1/realtime/client_secrets",
		"/v1/ai/language-model",
		"/mcp",
	])("%s answers 400", async (path) => {
		const response = await app.request(path, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: "text-embedding-3-small",
				input: "Hello",
				metadata: { nested: [{ key: "a\0b" }] },
			}),
		});
		expect(response.status).toBe(400);
		expect(await readError(response)).toContain("NUL character");
	});

	test.each(["/v1/chat/completions", "/v1/images/generations", "/v1/ocr"])(
		"%s answers 400 to a deeply nested body",
		async (path) => {
			const response = await app.request(path, {
				method: "POST",
				headers,
				body: `{"model":"m","extra":${"[".repeat(300)}${"]".repeat(300)}}`,
			});
			expect(response.status).toBe(400);
			expect(await readError(response)).toContain("nested too deeply");
		},
	);

	test("long request ids stay different and are echoed as stored", async () => {
		const start = randomBytes(6_000).toString("base64");
		const ids = await Promise.all(
			["1", "2", "2"].map(async (end) => {
				const response = await app.request("/v1/embeddings", {
					method: "POST",
					headers: { ...headers, "x-request-id": start + end },
					body: "{}",
				});
				return response.headers.get("x-request-id");
			}),
		);
		expect(ids[0]).toHaveLength(512);
		expect(ids[1]).toHaveLength(512);
		expect(ids[0]).not.toBe(ids[1]);
		expect(ids[1]).toBe(ids[2]);
	});

	test.each<[string, string, RequestInit]>([
		["an object key", "/v1/embeddings", { body: '{"a\\u0000":1}' }],
		[
			"a compressed body",
			"/v1/embeddings",
			{
				headers: { ...headers, "Content-Encoding": "gzip" },
				body: gzipSync('{"model":"a\\u0000"}'),
			},
		],
		[
			"a body with a mixed content type",
			"/v1/embeddings",
			{
				headers: {
					...headers,
					"Content-Type": "application/json; multipart/form-data",
				},
				body: '{"model":"a\\u0000"}',
			},
		],
		["the query", "/v1/embeddings?user=a%00", { body: "{}" }],
	])("rejects one in %s", async (_, path, init) => {
		const response = await app.request(path, {
			method: "POST",
			headers,
			...init,
		});
		expect(response.status).toBe(400);
		expect(await readError(response)).toContain("NUL character");
	});

	test("answers 415 without reading the body", async () => {
		const request = new Request("http://localhost/v1/embeddings", {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/octet-stream" },
			body: "a\\u0000",
		});
		const response = await app.request(request);
		expect(response.status).toBe(415);
		expect(request.bodyUsed).toBe(false);
	});

	test.each([10, 10_000])(
		"logs a rejected body with %i more levels than its limit",
		async (levels) => {
			const depth = 256 + levels;
			const response = await app.request("/v1/chat/completions", {
				method: "POST",
				headers,
				body: `{"model":"m","messages":${"[".repeat(depth)}${"]".repeat(depth)}}`,
			});
			expect(response.status).toBe(400);
			expect(await processLogQueue()).toBe(1);
			expect(await db.query.log.findMany()).toMatchObject([
				{
					requestedModel: "m",
					errorDetails: { statusCode: 400, responseText: JSON_DEPTH_MESSAGE },
				},
			]);
		},
	);

	test("rejects one in the prompt of an image edit form", async () => {
		const body = new FormData();
		body.append("prompt", "a\0b");
		body.append(
			"image",
			new File(["a\0b"], "image.png", { type: "image/png" }),
		);
		const response = await app.request("/v1/images/edits", {
			method: "POST",
			headers: { Authorization: headers.Authorization },
			body,
		});
		expect(response.status).toBe(400);
		expect(await readError(response)).toContain("NUL character");
	});

	test("rejects one in a transcription form field", async () => {
		const body = new FormData();
		body.append("model", "xai/grok-stt-2-0");
		body.append("keyterm", "b\0");
		body.append("file", new File(["a\0b"], "audio.mp3"));
		const response = await app.request("/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: headers.Authorization },
			body,
		});
		expect(response.status).toBe(400);
		expect(await readError(response)).toContain("NUL character");
	});

	test("accepts the escape sequence as plain text", async () => {
		const response = await app.request("/v1/embeddings", {
			method: "POST",
			headers,
			body: JSON.stringify({ model: "unknown-model", input: "\\u0000" }),
		});
		expect(response.status).toBe(400);
		expect(await readError(response)).not.toContain("NUL character");
	});

	test.each([
		["/v1/embeddings", { input: "Hello" }],
		["/v1/chat/completions", { messages: [{ role: "user", content: "Hi" }] }],
		["/v1/responses", { input: "Hello" }],
		["/v1/moderations", { input: "Hello" }],
		["/v1/images/generations", { prompt: "Hello" }],
		["/v1/videos", { prompt: "Hello" }],
	])("%s logs a rejected long model name shortened", async (path, values) => {
		const model = "m".repeat(1_000_000);
		const response = await app.request(path, {
			method: "POST",
			headers: { ...headers, "Content-Encoding": "gzip" },
			body: gzipSync(JSON.stringify({ model, ...values })),
		});
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(response.status).toBeLessThan(500);
		await queueBilledLog("neighbour");

		const messages = await redisClient.lrange(LOG_QUEUE, 0, -1);
		expect(messages).toHaveLength(2);
		for (const message of messages) {
			expect(message.length).toBeLessThan(20_000);
		}
		expect(await processLogQueue()).toBe(2);
		const logs = await db.query.log.findMany();
		expect(logs.find((log) => log.hasError)?.requestedModel).toBe(
			toIndexedText(model),
		);
	});

	test("logs a rejected request and stores every queued row", async () => {
		const before = await credits();
		await queueBilledLog("first");
		const response = await app.request("/v1/embeddings", {
			method: "POST",
			headers: {
				...headers,
				"x-request-id": randomBytes(6_000).toString("base64"),
			},
			body: JSON.stringify({ model: "a\0b", input: "Hello", user: "c\0" }),
		});
		expect(response.status).toBe(400);
		await queueBilledLog("second");
		for (const message of await redisClient.lrange(LOG_QUEUE, 0, -1)) {
			expect(jsonContainsNul(message)).toBe(false);
		}

		expect(await processLogQueue()).toBe(3);

		const logs = await db.query.log.findMany();
		expect(logs).toHaveLength(3);
		expect(logs.find((log) => log.hasError)).toMatchObject({
			requestedModel: "ab",
			params: { safety_identifier: "c" },
			cost: 0,
			errorDetails: { statusCode: 400, responseText: NUL_CHARACTER_MESSAGE },
		});
		await batchProcessLogs();
		expect(before.minus(await credits()).toNumber()).toBe(2);
	});
});
