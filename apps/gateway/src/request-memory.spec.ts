import { once } from "node:events";
import { createServer } from "node:http";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { serve } from "@hono/node-server";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

import type * as providerRateLimit from "./lib/provider-rate-limit.js";
import type { ServerType } from "@hono/node-server";
import type { RequestListener, Server } from "node:http";
import type { AddressInfo } from "node:net";

const FULL_PROVIDER = "novita";

vi.mock("./lib/provider-rate-limit.js", async (importOriginal) => {
	const original = await importOriginal<typeof providerRateLimit>();
	return {
		...original,
		checkProviderRateLimit: async (
			...args: Parameters<typeof original.checkProviderRateLimit>
		) => ({
			...(await original.checkProviderRateLimit(...args)),
			...(args[1] === FULL_PROVIDER && { allowed: false, rateLimited: true }),
		}),
	};
});

const MIB = 1024 * 1024;
const BODY_BYTES = 4 * MIB;
const REQUESTS = 6;
const MODEL = "together-ai/glm-4.7";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

async function usedBytes(): Promise<number> {
	for (let i = 0; i < 3; i++) {
		gc();
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	const { heapUsed, external } = process.memoryUsage();
	return heapUsed + external;
}

const urlOf = (server: Server | ServerType) =>
	`http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const failure = (type: string) =>
	JSON.stringify({ error: { message: "made up failure", type } });

const answers = {
	refused: (_req, res) => {
		res.writeHead(400, { "content-type": "application/json" });
		res.end(failure("invalid_request_error"));
	},
	failed: (_req, res) => {
		res.writeHead(500, { "content-type": "application/json" });
		res.end(failure("server_error"));
	},
	failedInStream: (_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${failure("server_error")}\n\n`);
	},
	hungUp: (req) => {
		req.socket.destroy();
	},
	streamed: (_req, res) => {
		const chunk = (delta: object, finish_reason: string | null) =>
			`data: ${JSON.stringify({
				id: "id",
				object: "chat.completion.chunk",
				created: 1,
				model: "m",
				choices: [{ index: 0, delta, finish_reason }],
			})}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			`${chunk({ role: "assistant", content: "made up answer" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
		);
	},
} satisfies Record<string, RequestListener>;

// Needs a real socket: the server's own request object takes part in what can
// keep a finished request alive.
describe("memory of finished requests", () => {
	createGatewayApiTestHarness();
	let answer: RequestListener;
	let upstreamCalls = 0;
	const upstream = createServer((req, res) => {
		req.resume().on("end", () => {
			upstreamCalls++;
			answer(req, res);
		});
	});
	let gateway: ServerType;

	beforeAll(async () => {
		upstream.listen(0, "127.0.0.1");
		gateway = serve({ fetch: app.fetch, port: 0 });
		await Promise.all([
			once(upstream, "listening"),
			once(gateway, "listening"),
		]);
	});

	afterAll(async () => {
		await Promise.all(
			[upstream, gateway].map(
				(server) => new Promise((resolve) => server.close(resolve)),
			),
		);
	});

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"provider-key-id",
				"org-id",
			),
			provider: "together-ai",
			organizationId: "org-id",
			baseUrl: urlOf(upstream),
		});
	});

	async function send(size: number, body: object): Promise<string> {
		const response = await fetch(`${urlOf(gateway)}/v1/chat/completions`, {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: MODEL,
				messages: [{ role: "user", content: "a".repeat(size) }],
				...body,
			}),
		});
		return await response.text();
	}

	async function expectFree(body: object, says: string) {
		await send(1000, body);
		const before = await usedBytes();
		upstreamCalls = 0;
		for (let i = 0; i < REQUESTS; i++) {
			expect(await send(BODY_BYTES, body)).toContain(says);
		}
		expect(upstreamCalls).toBeGreaterThanOrEqual(REQUESTS);
		// In bodies. One that is still held costs about three.
		expect(((await usedBytes()) - before) / BODY_BYTES).toBeLessThan(2);
	}

	test.each<[keyof typeof answers, object, string]>([
		["streamed", { stream: true }, "made up answer"],
		["refused", { stream: true }, "made up failure"],
		["failed", { stream: true }, '"code":"upstream_error"'],
		["failedInStream", { stream: true }, "made up failure"],
		["hungUp", { stream: true }, '"code":"fetch_failed"'],
		[
			"failed",
			{ stream: true, models: ["together-ai/glm-5.3"] },
			'"code":"upstream_error"',
		],
		["refused", {}, "made up failure"],
		["failed", {}, '"code":"upstream_error"'],
		["hungUp", {}, '"code":"fetch_failed"'],
	])(
		"is free again: upstream %s, request %o",
		async (kind, body, says) => {
			answer = answers[kind];
			await expectFree(body, says);
		},
		60_000,
	);

	test.each([true, false])(
		"is free again: the only fallback has no capacity left (stream: %s)",
		async (stream) => {
			await db.insert(tables.providerKey).values({
				id: "fallback-key-id",
				...encryptProviderKeyForStorage(
					"sk-fallback-key",
					"fallback-key-id",
					"org-id",
				),
				provider: FULL_PROVIDER,
				organizationId: "org-id",
				baseUrl: urlOf(upstream),
			});
			answer = answers.failed;
			await expectFree(
				{ model: "glm-4.7", stream },
				'"code":"all_providers_failed"',
			);
		},
		60_000,
	);
});
