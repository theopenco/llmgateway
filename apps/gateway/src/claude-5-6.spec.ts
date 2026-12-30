import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const MODELS = ["claude-opus-5-6", "claude-sonnet-5-6"] as const;
const SCHEMA_FAILURES = MODELS.flatMap((model) => [
	{ model, output: "cut-off", text: '{"name":"Jo' },
	{ model, output: "no", text: null },
]);

describe("Claude Opus 5.6 and Sonnet 5.6", () => {
	const harness = createGatewayApiTestHarness();
	let previousEnvKey: string | undefined;

	beforeEach(async () => {
		previousEnvKey = process.env.LLM_ANTHROPIC_API_KEY;
		delete process.env.LLM_ANTHROPIC_API_KEY;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await cdb.insert(tables.providerKey).values({
			id: "managed-anthropic",
			provider: "anthropic",
			...encryptProviderKeyForStorage("sk-ant", "managed-anthropic", null),
			managed: true,
			organizationId: null,
		});
		await harness.setProjectMode("credits");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		if (previousEnvKey === undefined) {
			delete process.env.LLM_ANTHROPIC_API_KEY;
		} else {
			process.env.LLM_ANTHROPIC_API_KEY = previousEnvKey;
		}
	});

	function mockUpstream(
		stopReason: string,
		text: string | null,
	): Record<string, unknown>[] {
		const bodies: Record<string, unknown>[] = [];
		const usage = { input_tokens: 1000, output_tokens: 100 };
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = JSON.parse(init?.body as string) as Record<string, unknown>;
			bodies.push(body);
			const message = {
				id: "msg_5_6",
				type: "message",
				role: "assistant",
				model: body.model,
			};
			if (!body.stream) {
				return Response.json({
					...message,
					content: text === null ? [] : [{ type: "text", text }],
					stop_reason: stopReason,
					usage,
				});
			}
			const events = [
				{ type: "message_start", message: { ...message, content: [], usage } },
				...(text === null
					? []
					: [
							{
								type: "content_block_start",
								index: 0,
								content_block: { type: "text", text: "" },
							},
							{
								type: "content_block_delta",
								index: 0,
								delta: { type: "text_delta", text },
							},
							{ type: "content_block_stop", index: 0 },
						]),
				{ type: "message_delta", delta: { stop_reason: stopReason }, usage },
				{ type: "message_stop" },
			];
			return new Response(
				events
					.map(
						(event) =>
							`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
					)
					.join(""),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		return bodies;
	}

	function post(path: string, body: Record<string, unknown>) {
		return app.request(path, {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});
	}

	const schemaRequest = (
		model: string,
		stream: boolean,
		content = "Extract the name",
	) => ({
		model: `anthropic/${model}`,
		stream,
		messages: [{ role: "user", content }],
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "contact",
				schema: {
					type: "object",
					properties: { name: { type: "string" } },
					required: ["name"],
				},
			},
		},
	});

	test.each(MODELS)(
		"%s sends no setting that the model rejects",
		async (model) => {
			const bodies = mockUpstream("end_turn", "Done");

			const res = await post("/v1/chat/completions", {
				model: `anthropic/${model}`,
				messages: [{ role: "user", content: "Look up the weather" }],
				reasoning_effort: "max",
				temperature: 0.2,
				top_p: 0.5,
				tools: [
					{
						type: "function",
						function: {
							name: "weather",
							parameters: { type: "object", properties: {} },
						},
					},
				],
				tool_choice: "required",
			});

			expect(res.status).toBe(200);
			expect(bodies).toHaveLength(1);
			expect(bodies[0]).toMatchObject({
				model,
				thinking: { type: "adaptive" },
				output_config: { effort: "max" },
			});
			expect(bodies[0]).not.toHaveProperty("temperature");
			expect(bodies[0]).not.toHaveProperty("top_p");
			expect(bodies[0]).not.toHaveProperty("tool_choice");
		},
	);

	test.each(MODELS)(
		"%s rejects a conversation that ends on an assistant turn",
		async (model) => {
			const bodies = mockUpstream("end_turn", "Done");

			const res = await post("/v1/chat/completions", {
				model: `anthropic/${model}`,
				messages: [
					{ role: "user", content: "Write JSON" },
					{ role: "assistant", content: "{" },
				],
			});

			expect(res.status).toBe(400);
			expect(bodies).toHaveLength(0);
		},
	);

	test.each(SCHEMA_FAILURES)(
		"$model reports a schema failure with $output output as length",
		async ({ model, text }) => {
			const bodies = mockUpstream("schema_enforcement_failed", text);

			const res = await post(
				"/v1/chat/completions",
				schemaRequest(model, false),
			);

			expect(res.status).toBe(200);
			expect((await res.json()).choices[0].finish_reason).toBe("length");
			expect(bodies).toHaveLength(1);
			const [log] = await waitForLogs(1);
			expect(log).toMatchObject({
				hasError: false,
				finishReason: "schema_enforcement_failed",
				unifiedFinishReason: "length_limit",
			});
			expect(log.cost).toBeCloseTo(
				model === "claude-opus-5-6" ? 0.006 : 0.003,
				10,
			);
		},
	);

	test.each(SCHEMA_FAILURES)(
		"$model streams a schema failure with $output output as length",
		async ({ model, text }) => {
			const bodies = mockUpstream("schema_enforcement_failed", text);

			const res = await post(
				"/v1/chat/completions",
				schemaRequest(model, true),
			);

			expect(res.status).toBe(200);
			const reasons = (await res.text())
				.split("\n")
				.filter((line) => line.startsWith("data: {"))
				.map((line) => JSON.parse(line.slice(6)).choices?.[0]?.finish_reason)
				.filter(Boolean);
			expect(reasons).toEqual(["length"]);
			expect(bodies).toHaveLength(1);
			const [log] = await waitForLogs(1);
			expect(log.unifiedFinishReason).toBe("length_limit");
		},
	);

	test.each(
		SCHEMA_FAILURES.flatMap((failure) => [
			{ ...failure, stream: false },
			{ ...failure, stream: true },
		]),
	)(
		"$model retries a schema failure with $output output upstream (stream: $stream)",
		async ({ model, text, stream }) => {
			await db
				.update(tables.project)
				.set({ cachingEnabled: true })
				.where(eq(tables.project.id, "project-id"));
			// The response cache does not write under NODE_ENV=test.
			vi.stubEnv("NODE_ENV", "development");
			const request = schemaRequest(model, stream, randomUUID());
			const send = async () => {
				const res = await post("/v1/chat/completions", request);
				expect(res.status).toBe(200);
				return await res.text();
			};

			const failed = mockUpstream("schema_enforcement_failed", text);
			await send();
			expect(failed).toHaveLength(1);
			await waitForLogs(1);

			const retried = mockUpstream("end_turn", '{"name":"Joan"}');
			expect(await send()).toContain("Joan");
			expect(retried).toHaveLength(1);
			await waitForLogs(2);

			expect(await send()).toContain("Joan");
			expect(retried).toHaveLength(1);
		},
	);

	test.each(MODELS)(
		"%s ends a schema failure on the Messages API as max_tokens",
		async (model) => {
			mockUpstream("schema_enforcement_failed", '{"name":"Jo');

			const res = await post("/v1/messages", {
				model: `anthropic/${model}`,
				max_tokens: 1024,
				messages: [{ role: "user", content: "Extract the name" }],
				output_config: {
					format: {
						type: "json_schema",
						schema: {
							type: "object",
							properties: { name: { type: "string" } },
							required: ["name"],
							additionalProperties: false,
						},
					},
				},
			});

			expect(res.status).toBe(200);
			expect((await res.json()).stop_reason).toBe("max_tokens");
		},
	);
});
