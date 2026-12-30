import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

describe("/v1/messages sampling parameters", () => {
	createGatewayApiTestHarness();

	let server: Server;
	let baseUrl = "";
	let captured: Array<Record<string, unknown>> = [];

	beforeAll(async () => {
		server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				captured.push(JSON.parse(body));
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "msg_mock",
						type: "message",
						role: "assistant",
						model: "claude-sonnet-4-6",
						content: [{ type: "text", text: "Done." }],
						stop_reason: "end_turn",
						usage: { input_tokens: 9, output_tokens: 4 },
					}),
				);
			});
		});
		baseUrl = await new Promise<string>((resolve) => {
			server.listen(0, () => {
				const address = server.address();
				resolve(
					`http://localhost:${typeof address === "object" && address ? address.port : 0}`,
				);
			});
		});
	});

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
		});
	});

	async function setup() {
		captured = [];
		await db.insert(tables.apiKey).values({
			id: "sampling-key",
			...hashApiKeyForStorage("sampling-token"),
			projectId: "project-id",
			description: "Sampling",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "anthropic-sampling-key",
			...encryptProviderKeyForStorage(
				"mock-provider-key",
				"anthropic-sampling-key",
				"org-id",
			),
			provider: "anthropic",
			organizationId: "org-id",
			baseUrl,
		});
	}

	async function send(extra: Record<string, unknown>) {
		const res = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sampling-token",
				"x-no-fallback": "true",
				"x-no-cache": "true",
			},
			body: JSON.stringify({
				model: "anthropic/claude-sonnet-4-6",
				max_tokens: 64,
				messages: [{ role: "user", content: "Pick a word." }],
				...extra,
			}),
		});
		expect(res.status).toBe(200);
		return captured.at(-1)!;
	}

	test("forwards top_p to the provider", async () => {
		await setup();

		expect((await send({ top_p: 0.9 })).top_p).toBe(0.9);
		expect(await send({})).not.toHaveProperty("top_p");
	});
});
