import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

// OpenAI-compatible providers may send a tool call's id before its name. The
// /v1/messages translation used to open the tool_use block on the first delta,
// so Anthropic clients got a tool_use with an empty name.
describe("/v1/messages streaming tool name", () => {
	createGatewayApiTestHarness();

	let server: Server;
	let baseUrl = "";

	const chunk = (delta: unknown, finishReason: string | null = null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-tool-name",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o-mini",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`;
	const sse = [
		chunk({
			role: "assistant",
			content: null,
			tool_calls: [
				{
					index: 0,
					id: "call_time",
					type: "function",
					function: { arguments: "" },
				},
			],
		}),
		chunk({ tool_calls: [{ index: 0, function: { name: "get_time" } }] }),
		chunk({
			tool_calls: [{ index: 0, function: { arguments: '{"tz":' } }],
		}),
		chunk({
			tool_calls: [{ index: 0, function: { arguments: '"UTC"}' } }],
		}),
		chunk({}, "tool_calls"),
		`data: ${JSON.stringify({
			id: "chatcmpl-tool-name",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o-mini",
			choices: [],
			usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
		})}\n\n`,
		"data: [DONE]\n\n",
	].join("");

	beforeAll(async () => {
		server = createServer((req, res) => {
			req.on("data", () => {});
			req.on("end", () => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(sse);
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

	function parseEvents(text: string): Array<Record<string, any>> {
		return text
			.split("\n")
			.filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
			.map((line) => JSON.parse(line.slice(6)));
	}

	test("starts the tool_use block once the name arrives", async () => {
		await db.insert(tables.apiKey).values({
			id: "tool-name-key",
			...hashApiKeyForStorage("tool-name-token"),
			projectId: "project-id",
			description: "Tool name",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "openai-tool-name-key",
			...encryptProviderKeyForStorage(
				"mock-provider-key",
				"openai-tool-name-key",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl,
		});

		const res = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer tool-name-token",
				"x-no-fallback": "true",
				"x-no-cache": "true",
			},
			body: JSON.stringify({
				model: "openai/gpt-4o-mini",
				max_tokens: 64,
				stream: true,
				messages: [{ role: "user", content: "What time is it?" }],
				tools: [
					{
						name: "get_time",
						description: "Time lookup",
						input_schema: {
							type: "object",
							properties: { tz: { type: "string" } },
						},
					},
				],
			}),
		});
		expect(res.status).toBe(200);

		const events = parseEvents(await res.text());
		const toolStarts = events.filter(
			(e) =>
				e.type === "content_block_start" &&
				e.content_block?.type === "tool_use",
		);
		expect(toolStarts).toHaveLength(1);
		expect(toolStarts[0].content_block).toMatchObject({
			id: "call_time",
			name: "get_time",
		});

		const input = events
			.filter(
				(e) =>
					e.type === "content_block_delta" &&
					e.index === toolStarts[0].index &&
					e.delta?.type === "input_json_delta",
			)
			.map((e) => e.delta.partial_json)
			.join("");
		expect(JSON.parse(input)).toEqual({ tz: "UTC" });
	});
});
