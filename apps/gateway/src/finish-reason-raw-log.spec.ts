import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

// Mistral stops with `model_length` and Z.ai with `sensitive`. Clients get the
// OpenAI values, while the log row keeps the provider's raw reason in both the
// streaming and the non-streaming path.
describe("non-standard finish reasons", () => {
	createGatewayApiTestHarness();

	let server: Server;
	let baseUrl = "";

	function completion(model: string, finishReason: string, content: string) {
		return {
			id: "chatcmpl-raw-finish",
			object: "chat.completion",
			created: 1_700_000_000,
			model,
			choices: [
				{
					index: 0,
					message: { role: "assistant", content },
					finish_reason: finishReason,
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
		};
	}

	function stream(model: string, finishReason: string, content: string) {
		const chunk = (delta: object, finish: string | null) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-raw-finish",
				object: "chat.completion.chunk",
				created: 1_700_000_000,
				model,
				choices: [{ index: 0, delta, finish_reason: finish }],
			})}\n\n`;
		const usage = `data: ${JSON.stringify({
			id: "chatcmpl-raw-finish",
			object: "chat.completion.chunk",
			created: 1_700_000_000,
			model,
			choices: [],
			usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
		})}\n\n`;
		return (
			chunk({ role: "assistant", content }, null) +
			chunk({}, finishReason) +
			usage +
			"data: [DONE]\n\n"
		);
	}

	beforeAll(async () => {
		server = createServer((req, res) => {
			let raw = "";
			req.on("data", (part) => {
				raw += part;
			});
			req.on("end", () => {
				const body = JSON.parse(raw) as { model: string; stream?: boolean };
				const finishReason = body.model.startsWith("glm")
					? "sensitive"
					: "model_length";
				const content = finishReason === "sensitive" ? "" : "1, 2, 3";
				if (body.stream) {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(stream(body.model, finishReason, content));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(completion(body.model, finishReason, content)));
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

	async function setup(provider: string) {
		await db.insert(tables.apiKey).values({
			id: "raw-finish-key",
			...hashApiKeyForStorage("raw-finish-token"),
			projectId: "project-id",
			description: "Raw finish reason",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: `${provider}-raw-finish-key`,
			...encryptProviderKeyForStorage(
				"mock-provider-key",
				`${provider}-raw-finish-key`,
				"org-id",
			),
			provider,
			organizationId: "org-id",
			baseUrl,
		});
	}

	test.each([
		["mistral", "mistral/ministral-3b-2512", false, "length", "model_length"],
		["mistral", "mistral/ministral-3b-2512", true, "length", "model_length"],
		["zai", "zai/glm-4.7-flashx", false, "content_filter", "sensitive"],
		["zai", "zai/glm-4.7-flashx", true, "content_filter", "sensitive"],
	])(
		"%s (%s, stream %s) returns %s and logs %s",
		async (provider, model, streamed, clientReason, loggedReason) => {
			await setup(provider);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer raw-finish-token",
					"x-no-fallback": "true",
					"x-no-cache": "true",
				},
				body: JSON.stringify({
					model,
					stream: streamed,
					messages: [{ role: "user", content: "Count to three." }],
				}),
			});
			expect(res.status).toBe(200);

			const text = await res.text();
			const finishReasons = streamed
				? text
						.split("\n")
						.filter(
							(line) => line.startsWith("data: ") && line !== "data: [DONE]",
						)
						.flatMap(
							(line) =>
								(
									JSON.parse(line.slice(6)) as {
										choices?: { finish_reason?: string | null }[];
									}
								).choices ?? [],
						)
						.map((choice) => choice.finish_reason)
						.filter((reason) => reason !== null && reason !== undefined)
				: (
						JSON.parse(text) as { choices: { finish_reason: string }[] }
					).choices.map((choice) => choice.finish_reason);
			expect(finishReasons).toEqual([clientReason]);

			const logs = await waitForLogs(1);
			expect(logs[0].streamed).toBe(streamed);
			expect(logs[0].finishReason).toBe(loggedReason);
			expect(logs[0].unifiedFinishReason).toBe(
				clientReason === "length" ? "length_limit" : "content_filter",
			);
		},
	);
});
