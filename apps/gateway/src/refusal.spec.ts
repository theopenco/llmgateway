import { randomUUID } from "node:crypto";

import { beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import {
	MOCK_MIXED_TEXT,
	MOCK_REFUSAL,
} from "./test-utils/mock-openai-server.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

// gpt-5.5 is served over the Responses API, gpt-4o-mini over chat completions.
const MODELS = ["openai/gpt-5.5", "openai/gpt-4o-mini"] as const;
const TOKEN = "real-token-refusal";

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

function post(path: string, body: Record<string, unknown>) {
	return app.request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${TOKEN}`,
			"x-no-fallback": "true",
		},
		body: JSON.stringify(body),
	});
}

// Every prompt is unique so a cached entry from an earlier run never answers.
function refusalPrompt() {
	return `TRIGGER_REFUSAL ${randomUUID()}`;
}

function chatDeltas(events: SseEvent[]) {
	const choices = events.flatMap((e) =>
		Array.isArray(e.data?.choices) ? e.data.choices : [],
	);
	return {
		refusal: choices.map((c: any) => c.delta?.refusal ?? "").join(""),
		content: choices.map((c: any) => c.delta?.content ?? "").join(""),
		finishReasons: choices
			.map((c: any) => c.finish_reason)
			.filter((r: unknown) => typeof r === "string"),
	};
}

async function expectRefusalLog() {
	const logs = await waitForLogs(1);
	expect(logs.length).toBe(1);
	const log = logs[0];
	expect(log.hasError).toBe(false);
	expect(log.unifiedFinishReason).toBe("completed");
	expect(log.content).toBe(MOCK_REFUSAL);
	expect(Number(log.cost)).toBeGreaterThan(0);
}

const jsonSchemaFormat = {
	type: "json_schema",
	json_schema: {
		name: "answer",
		strict: true,
		schema: {
			type: "object",
			properties: { answer: { type: "string" } },
			required: ["answer"],
			additionalProperties: false,
		},
	},
};

describe("model refusals", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-refusal",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id-refusal",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"provider-key-id-refusal",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	describe.each(MODELS)("%s", (model) => {
		test("/v1/chat/completions returns message.refusal with null content", async () => {
			const res = await post("/v1/chat/completions", {
				model,
				messages: [{ role: "user", content: refusalPrompt() }],
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			const choice = json.choices[0];
			expect(choice.message.refusal).toBe(MOCK_REFUSAL);
			expect(choice.message.content).toBeNull();
			expect(choice.finish_reason).toBe("stop");
			expect(json.usage.cost).toBeGreaterThan(0);
			await expectRefusalLog();
		});

		test("/v1/chat/completions streams delta.refusal with no content", async () => {
			const res = await post("/v1/chat/completions", {
				model,
				stream: true,
				messages: [{ role: "user", content: refusalPrompt() }],
			});
			expect(res.status).toBe(200);
			const events = await readSse(res);
			expect(events.some((e) => e.event === "error" || e.data?.error)).toBe(
				false,
			);
			const deltas = chatDeltas(events);
			expect(deltas.refusal).toBe(MOCK_REFUSAL);
			expect(deltas.content).toBe("");
			expect(deltas.finishReasons).toContain("stop");
			await expectRefusalLog();
		});

		test.each([false, true])(
			"/v1/chat/completions keeps a json_schema refusal under response healing (stream: %s)",
			async (stream) => {
				const res = await post("/v1/chat/completions", {
					model,
					stream,
					response_format: jsonSchemaFormat,
					plugins: [{ id: "response-healing" }],
					messages: [{ role: "user", content: refusalPrompt() }],
				});
				expect(res.status).toBe(200);
				if (stream) {
					const deltas = chatDeltas(await readSse(res));
					expect(deltas.refusal).toBe(MOCK_REFUSAL);
					expect(deltas.content).toBe("");
				} else {
					const json = await res.json();
					expect(json.choices[0].message.refusal).toBe(MOCK_REFUSAL);
					expect(json.choices[0].message.content).toBeNull();
				}
				await expectRefusalLog();
			},
		);

		test("/v1/chat/completions replays a cached refusal", async () => {
			await db
				.update(tables.project)
				.set({ cachingEnabled: true })
				.where(eq(tables.project.id, "project-id"));
			const body = {
				model,
				messages: [{ role: "user", content: refusalPrompt() }],
			};
			// setCache is a no-op under NODE_ENV=test.
			const originalNodeEnv = process.env.NODE_ENV;
			try {
				process.env.NODE_ENV = "development";
				const first = await post("/v1/chat/completions", body);
				expect(first.status).toBe(200);
				await first.json();
			} finally {
				process.env.NODE_ENV = originalNodeEnv;
			}
			await waitForLogs(1);

			const second = await post("/v1/chat/completions", body);
			expect(second.status).toBe(200);
			expect(second.headers.get("x-llmgateway-cache")).toBe("HIT");
			const json = await second.json();
			expect(json.choices[0].message.refusal).toBe(MOCK_REFUSAL);
			expect(json.choices[0].message.content).toBeNull();

			const logs = await waitForLogs(2);
			const cachedLog = logs.find((log) => log.cached);
			expect(cachedLog?.content).toBe(MOCK_REFUSAL);
		});

		test("/v1/responses returns a refusal part and chains the turn", async () => {
			const res = await post("/v1/responses", {
				model,
				input: refusalPrompt(),
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.status).toBe("completed");
			const parts = json.output
				.filter((item: any) => item.type === "message")
				.flatMap((item: any) => item.content);
			expect(parts).toEqual([{ type: "refusal", refusal: MOCK_REFUSAL }]);
			await expectRefusalLog();

			// The stored refusal is replayed upstream as the assistant's text.
			const originalFetch = globalThis.fetch;
			const upstreamBodies: string[] = [];
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url =
						typeof input === "string"
							? input
							: input instanceof URL
								? input.toString()
								: input.url;
					if (url.startsWith(harness.mockServerUrl)) {
						upstreamBodies.push(String(init?.body ?? ""));
					}
					return await originalFetch(input as RequestInfo | URL, init);
				});
			try {
				const next = await post("/v1/responses", {
					model,
					input: "Why not?",
					previous_response_id: json.id,
				});
				expect(next.status).toBe(200);
				await next.json();
			} finally {
				fetchSpy.mockRestore();
			}
			expect(upstreamBodies.some((body) => body.includes(MOCK_REFUSAL))).toBe(
				true,
			);
		});

		test("/v1/responses streams refusal events only", async () => {
			const res = await post("/v1/responses", {
				model,
				stream: true,
				input: refusalPrompt(),
			});
			expect(res.status).toBe(200);
			const events = await readSse(res);
			const types = events.map((e) => e.data?.type);
			expect(types.some((t) => t?.startsWith("response.output_text"))).toBe(
				false,
			);
			expect(
				events
					.filter((e) => e.data?.type === "response.refusal.delta")
					.map((e) => e.data.delta)
					.join(""),
			).toBe(MOCK_REFUSAL);
			expect(
				events.find((e) => e.data?.type === "response.refusal.done")?.data
					.refusal,
			).toBe(MOCK_REFUSAL);
			const completed = events.find(
				(e) => e.data?.type === "response.completed",
			)?.data.response;
			expect(completed?.status).toBe("completed");
			expect(
				completed?.output
					.filter((item: any) => item.type === "message")
					.flatMap((item: any) => item.content),
			).toEqual([{ type: "refusal", refusal: MOCK_REFUSAL }]);
			await expectRefusalLog();

			const next = await post("/v1/responses", {
				model,
				input: "Why not?",
				previous_response_id: completed.id,
			});
			expect(next.status).toBe(200);
			await next.json();
		});

		test("/v1/messages returns the refusal as text with stop_reason refusal", async () => {
			const res = await post("/v1/messages", {
				model,
				max_tokens: 256,
				messages: [{ role: "user", content: refusalPrompt() }],
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.content).toEqual([{ type: "text", text: MOCK_REFUSAL }]);
			expect(json.stop_reason).toBe("refusal");
			await expectRefusalLog();
		});

		test("/v1/messages streams the refusal as text with stop_reason refusal", async () => {
			const res = await post("/v1/messages", {
				model,
				max_tokens: 256,
				stream: true,
				messages: [{ role: "user", content: refusalPrompt() }],
			});
			expect(res.status).toBe(200);
			const events = await readSse(res);
			expect(
				events
					.filter(
						(e) =>
							e.data?.type === "content_block_delta" &&
							e.data.delta?.type === "text_delta",
					)
					.map((e) => e.data.delta.text)
					.join(""),
			).toBe(MOCK_REFUSAL);
			expect(
				events.find((e) => e.data?.type === "message_delta")?.data.delta
					.stop_reason,
			).toBe("refusal");
			await expectRefusalLog();
		});
	});

	test("/v1/chat/completions replays an assistant refusal as its text", async () => {
		const originalFetch = globalThis.fetch;
		const upstreamBodies: string[] = [];
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.toString()
							: input.url;
				if (url.startsWith(harness.mockServerUrl)) {
					upstreamBodies.push(String(init?.body ?? ""));
				}
				return await originalFetch(input as RequestInfo | URL, init);
			});
		try {
			const res = await post("/v1/chat/completions", {
				model: "openai/gpt-4o-mini",
				messages: [
					{ role: "user", content: `Hi ${randomUUID()}` },
					{ role: "assistant", content: null, refusal: MOCK_REFUSAL },
					{ role: "user", content: "Why not?" },
				],
			});
			expect(res.status).toBe(200);
			await res.json();
		} finally {
			fetchSpy.mockRestore();
		}
		const upstream = JSON.parse(upstreamBodies[0] ?? "{}");
		const assistant = upstream.messages?.find(
			(message: { role: string }) => message.role === "assistant",
		);
		expect(JSON.stringify(assistant?.content)).toContain(MOCK_REFUSAL);
		expect(assistant).not.toHaveProperty("refusal");
	});

	// The Responses API orders a message's parts; both modes keep that order.
	describe.each([
		["TRIGGER_MIXED_REFUSAL_FIRST", ["refusal", "output_text"]],
		["TRIGGER_MIXED_TEXT_FIRST", ["output_text", "refusal"]],
	] as const)("%s", (trigger, order) => {
		const texts = order.map((type) =>
			type === "refusal" ? MOCK_REFUSAL : MOCK_MIXED_TEXT,
		);
		const prompt = () => `${trigger} ${randomUUID()}`;
		const messageParts = (output: any[]) =>
			output
				.filter((item) => item.type === "message")
				.flatMap((item) => item.content)
				.map((part: any) => part.type);

		test.each([false, true])(
			"/v1/responses keeps the order (stream: %s)",
			async (stream) => {
				const res = await post("/v1/responses", {
					model: "openai/gpt-5.5",
					stream,
					input: prompt(),
				});
				expect(res.status).toBe(200);
				const response = stream
					? (await readSse(res)).find(
							(e) => e.data?.type === "response.completed",
						)?.data.response
					: await res.json();
				expect(messageParts(response.output)).toEqual(order);
				const logs = await waitForLogs(1);
				expect(logs[0].content).toContain(`${MOCK_MIXED_TEXT}\n\n`);
			},
		);

		test.each([false, true])(
			"/v1/messages keeps the order (stream: %s)",
			async (stream) => {
				const res = await post("/v1/messages", {
					model: "openai/gpt-5.5",
					max_tokens: 256,
					stream,
					messages: [{ role: "user", content: prompt() }],
				});
				expect(res.status).toBe(200);
				const text = stream
					? (await readSse(res))
							.filter(
								(e) =>
									e.data?.type === "content_block_delta" &&
									e.data.delta?.type === "text_delta",
							)
							.map((e) => e.data.delta.text)
							.join("")
					: (await res.json()).content
							.map((block: { text: string }) => block.text)
							.join("");
				expect(text.indexOf(texts[0])).toBeLessThan(text.indexOf(texts[1]));
				expect(text.indexOf(texts[0])).toBeGreaterThanOrEqual(0);
			},
		);
	});

	test("a refusal-first order flag stays off public chat replies, fresh and cached", async () => {
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		const chatBody = {
			model: "openai/gpt-5.5",
			messages: [
				{
					role: "user",
					content: `TRIGGER_MIXED_REFUSAL_FIRST ${randomUUID()}`,
				},
			],
		};
		const responsesBody = {
			model: "openai/gpt-5.5",
			input: `TRIGGER_MIXED_REFUSAL_FIRST ${randomUUID()}`,
		};
		const messageParts = (json: any) =>
			json.output
				.filter((item: any) => item.type === "message")
				.flatMap((item: any) => item.content)
				.map((part: any) => part.type);
		// setCache is a no-op under NODE_ENV=test.
		const originalNodeEnv = process.env.NODE_ENV;
		try {
			process.env.NODE_ENV = "development";
			const fresh = await post("/v1/chat/completions", chatBody);
			expect(fresh.status).toBe(200);
			const freshJson = await fresh.json();
			expect(freshJson.choices[0].message.refusal).toBe(MOCK_REFUSAL);
			expect(freshJson.choices[0].message).not.toHaveProperty(
				"refusal_before_content",
			);
			const freshResponses = await post("/v1/responses", responsesBody);
			expect(freshResponses.status).toBe(200);
			expect(messageParts(await freshResponses.json())).toEqual([
				"refusal",
				"output_text",
			]);
		} finally {
			process.env.NODE_ENV = originalNodeEnv;
		}
		await waitForLogs(2);

		const cached = await post("/v1/chat/completions", chatBody);
		expect(cached.headers.get("x-llmgateway-cache")).toBe("HIT");
		const cachedJson = await cached.json();
		expect(cachedJson.choices[0].message.refusal).toBe(MOCK_REFUSAL);
		expect(cachedJson.choices[0].message).not.toHaveProperty(
			"refusal_before_content",
		);

		// The cached entry keeps the flag for /v1/responses.
		const cachedResponses = await post("/v1/responses", responsesBody);
		expect(cachedResponses.status).toBe(200);
		expect(messageParts(await cachedResponses.json())).toEqual([
			"refusal",
			"output_text",
		]);
		const logs = await waitForLogs(4);
		expect(logs.filter((log) => log.cached)).toHaveLength(2);
	});

	test("a tool-call-only answer logs null content", async () => {
		const originalFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.toString()
							: input.url;
				if (!url.startsWith(harness.mockServerUrl)) {
					return await originalFetch(input as RequestInfo | URL, init);
				}
				return new Response(
					JSON.stringify({
						id: "chatcmpl-tool",
						object: "chat.completion",
						created: Math.floor(Date.now() / 1000),
						model: "gpt-4o-mini",
						choices: [
							{
								index: 0,
								message: {
									role: "assistant",
									content: null,
									tool_calls: [
										{
											id: "call_1",
											type: "function",
											function: { name: "get_weather", arguments: "{}" },
										},
									],
								},
								finish_reason: "tool_calls",
							},
						],
						usage: {
							prompt_tokens: 10,
							completion_tokens: 5,
							total_tokens: 15,
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
		try {
			const res = await post("/v1/chat/completions", {
				model: "openai/gpt-4o-mini",
				messages: [{ role: "user", content: `Weather? ${randomUUID()}` }],
				tools: [
					{
						type: "function",
						function: {
							name: "get_weather",
							parameters: { type: "object", properties: {} },
						},
					},
				],
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.choices[0].message.tool_calls).toHaveLength(1);
		} finally {
			fetchSpy.mockRestore();
		}
		const logs = await waitForLogs(1);
		expect(logs[0].content).toBeNull();
	});
});
