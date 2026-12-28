import { createServer } from "node:http";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { Server } from "node:http";

const TOKEN = "real-token-no-image";

interface SseEvent {
	event?: string;
	data: any;
}

async function readSse(res: Response): Promise<SseEvent[]> {
	const text = await res.text();
	const events: SseEvent[] = [];
	for (const block of text.split(/\r?\n\r?\n/)) {
		let event: string | undefined;
		const dataLines: string[] = [];
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith("event:")) {
				event = line.slice(6).trim();
			} else if (line.startsWith("data:")) {
				dataLines.push(line.slice(5).trimStart());
			}
		}
		const raw = dataLines.join("\n");
		if (!raw || raw === "[DONE]") {
			continue;
		}
		events.push({ event, data: JSON.parse(raw) });
	}
	return events;
}

/**
 * Google answers an image model that produced no image with a 200 and
 * finishReason NO_IMAGE. It is an ordinary served answer: 200, no error, and
 * nothing billed (AI Studio leaves the input unbilled for a finishReason
 * other than STOP/MAX_TOKENS/CONTINUATION/SAFETY). It is never cached.
 */
describe("a NO_IMAGE answer", () => {
	createGatewayApiTestHarness();
	let upstream: Server;
	let upstreamUrl = "";
	let upstreamCalls = 0;
	let thoughtsTokenCount = 0;

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				upstreamCalls++;
				const reply = {
					candidates: [
						{
							content: { role: "model", parts: [] },
							finishReason: "NO_IMAGE",
							index: 0,
						},
					],
					usageMetadata: {
						promptTokenCount: 1000,
						totalTokenCount: 1000,
						...(thoughtsTokenCount > 0 && {
							thoughtsTokenCount,
							candidatesTokenCount: thoughtsTokenCount,
							totalTokenCount: 1000 + thoughtsTokenCount,
						}),
					},
				};
				if (!req.url?.includes("streamGenerateContent")) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify(reply));
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify(reply)}\n\n`);
				res.write("data: [DONE]\n\n");
				res.end();
			});
		});
		await new Promise<void>((resolve) => {
			upstream.listen(0, "127.0.0.1", resolve);
		});
		const address = upstream.address();
		if (!address || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		upstreamUrl = `http://127.0.0.1:${address.port}`;
	});

	afterAll(() => {
		upstream.closeAllConnections();
		upstream.close();
	});

	beforeEach(async () => {
		upstreamCalls = 0;
		thoughtsTokenCount = 0;
		await db.insert(tables.apiKey).values({
			id: "token-id-no-image",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "no-image-google-ai-studio",
			...encryptProviderKeyForStorage(
				"test-key",
				"no-image-google-ai-studio",
				"org-id",
			),
			provider: "google-ai-studio",
			organizationId: "org-id",
			baseUrl: upstreamUrl,
		});
	});

	const chat = (stream: boolean, content: string, requestId: string) =>
		app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3.1-flash-image",
				stream,
				messages: [{ role: "user", content }],
			}),
		});

	test("non-streaming: 200, finish_reason stop, cost 0, no error", async () => {
		const res = await chat(false, "what is the capital of France?", "noimg-1");
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.choices[0].finish_reason).toBe("stop");

		const log = await waitForLogs(1);
		expect(log).toHaveLength(1);
		expect(log[0].hasError).toBe(false);
		expect(log[0].finishReason).toBe("NO_IMAGE");
		expect(log[0].cost).not.toBeNull();
		expect(Number(log[0].cost)).toBe(0);
		expect(log[0].cached).toBe(false);
	});

	test("non-streaming: thinking tokens on a NO_IMAGE answer are not billed", async () => {
		// Gemini reports thoughtsTokenCount beside a NO_IMAGE finishReason. The
		// unary answer produced nothing, so thinking is no output either.
		thoughtsTokenCount = 150;
		const res = await chat(
			false,
			"what is the capital of France?",
			"noimg-think",
		);
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.choices[0].finish_reason).toBe("stop");

		const log = await waitForLogs(1);
		expect(log).toHaveLength(1);
		expect(log[0].hasError).toBe(false);
		expect(log[0].cost).not.toBeNull();
		expect(Number(log[0].cost)).toBe(0);
	});

	test("streaming: 200, no error event, finish_reason stop, cost 0", async () => {
		const res = await chat(true, "what is the capital of France?", "noimg-2");
		expect(res.status).toBe(200);
		const events = await readSse(res);
		expect(events.some((e) => e.event === "error" || e.data?.error)).toBe(
			false,
		);
		const finishReasons = events
			.flatMap((e) => (Array.isArray(e.data?.choices) ? e.data.choices : []))
			.map((c: { finish_reason?: unknown }) => c.finish_reason)
			.filter((r: unknown) => typeof r === "string");
		expect(finishReasons).toContain("stop");

		const log = await waitForLogs(1);
		expect(log).toHaveLength(1);
		expect(log[0].hasError).toBe(false);
		expect(log[0].cost).not.toBeNull();
		expect(Number(log[0].cost)).toBe(0);
	});

	test("non-streaming: the empty answer is never stored in the response cache", async () => {
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		// setCache is a no-op under NODE_ENV=test.
		const originalNodeEnv = process.env.NODE_ENV;
		try {
			process.env.NODE_ENV = "development";
			const first = await chat(
				false,
				"what is the capital of France?",
				"noimg-3a",
			);
			expect(first.status).toBe(200);
			await first.json();
		} finally {
			process.env.NODE_ENV = originalNodeEnv;
		}
		await waitForLogs(1);

		const second = await chat(
			false,
			"what is the capital of France?",
			"noimg-3b",
		);
		expect(second.status).toBe(200);
		expect(second.headers.get("x-llmgateway-cache")).toBeNull();
		// Served fresh from the provider again, not replayed from the cache.
		expect(upstreamCalls).toBe(2);
		const logs = await waitForLogs(2);
		expect(logs.filter((row) => row.cached)).toHaveLength(0);
	});

	test("streaming: the empty answer is never stored in the stream cache", async () => {
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		const originalNodeEnv = process.env.NODE_ENV;
		try {
			process.env.NODE_ENV = "development";
			const first = await chat(
				true,
				"what is the capital of France?",
				"noimg-4a",
			);
			expect(first.status).toBe(200);
			await first.text();
		} finally {
			process.env.NODE_ENV = originalNodeEnv;
		}
		await waitForLogs(1);

		const second = await chat(
			true,
			"what is the capital of France?",
			"noimg-4b",
		);
		expect(second.status).toBe(200);
		expect(second.headers.get("x-llmgateway-cache")).toBeNull();
		await second.text();
		expect(upstreamCalls).toBe(2);
	});
});
