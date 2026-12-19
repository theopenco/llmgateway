import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "./test-utils/test-helpers.js";

const FIRST = "deepinfra/gemma-4-31b-it";
const SECOND = "deepinfra/gemma-4-26b-a4b-it";
const TOKEN = "model-fallback-token";

type Behavior = "ok" | "fail" | "fail-after-output";

function sseChunk(model: string, delta: object, finish: string | null) {
	return `data: ${JSON.stringify({
		id: "chatcmpl-fallback",
		object: "chat.completion.chunk",
		created: 1,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
		...(finish
			? { usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }
			: {}),
	})}\n\n`;
}

/** Upstream mock keyed on the upstream model id; returns the ids it was called with. */
function mockUpstream(behaviors: Record<string, Behavior>) {
	const calls: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		const body = JSON.parse(String(init?.body ?? "{}"));
		const model: string = body.model;
		calls.push(model);
		const behavior = behaviors[model] ?? "ok";
		if (behavior === "fail") {
			return Response.json(
				{ error: { message: "upstream down", type: "server_error" } },
				{ status: 500 },
			);
		}
		if (!body.stream) {
			return Response.json({
				id: "chatcmpl-fallback",
				object: "chat.completion",
				created: 1,
				model,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: `from ${model}` },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
			});
		}
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(
					encoder.encode(
						sseChunk(
							model,
							{ role: "assistant", content: `from ${model}` },
							null,
						),
					),
				);
				if (behavior === "fail-after-output") {
					await new Promise((resolve) => setTimeout(resolve, 50));
					controller.error(new Error("connection reset"));
					return;
				}
				controller.enqueue(encoder.encode(sseChunk(model, {}, "stop")));
				controller.enqueue(encoder.encode("data: [DONE]\n\n"));
				controller.close();
			},
		});
		return new Response(stream, {
			headers: { "content-type": "text/event-stream" },
		});
	});
	return calls;
}

async function send(body: object, requestId: string) {
	return await app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${TOKEN}`,
			"x-request-id": requestId,
		},
		body: JSON.stringify({
			messages: [{ role: "user", content: `hi ${requestId}` }],
			...body,
		}),
	});
}

describe("ordered model fallback (models)", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		vi.stubEnv("LLM_DEEPINFRA_API_KEY", "deepinfra-test");
		await harness.setProjectMode("credits");
		await db.insert(tables.apiKey).values({
			id: "model-fallback-key",
			description: "model fallback test key",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	test("serves the first model when it succeeds", async () => {
		const calls = mockUpstream({});
		const res = await send({ models: [FIRST, SECOND] }, "mf-first-ok");

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.choices[0].message.content).toBe("from google/gemma-4-31b-it");
		expect(calls).toEqual(["google/gemma-4-31b-it"]);
	});

	test("tries the next model when the first fails before output", async () => {
		const calls = mockUpstream({ "google/gemma-4-31b-it": "fail" });
		const res = await send(
			{ model: FIRST, models: [SECOND] },
			"mf-first-fails",
		);

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.choices[0].message.content).toBe(
			"from google/gemma-4-26b-a4b-it",
		);
		expect(json.model).toContain("gemma-4-26b-a4b-it");
		expect(calls.at(-1)).toBe("google/gemma-4-26b-a4b-it");

		const served = await waitForLogByRequestId("mf-first-fails-m1");
		expect(served.usedModel).toContain("gemma-4-26b-a4b-it");
		const failed = await waitForLogByRequestId("mf-first-fails");
		expect(failed.usedModel).toContain("gemma-4-31b-it");
		expect(failed.hasError).toBe(true);
	});

	test("streams the next model when the first fails before output", async () => {
		const calls = mockUpstream({ "google/gemma-4-31b-it": "fail" });
		const res = await send(
			{ models: [FIRST, SECOND], stream: true },
			"mf-stream-fails",
		);

		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain("from google/gemma-4-26b-a4b-it");
		expect(text).not.toContain("event: error");
		expect(calls.at(-1)).toBe("google/gemma-4-26b-a4b-it");
	});

	test("does not fall back once output was streamed", async () => {
		const calls = mockUpstream({
			"google/gemma-4-31b-it": "fail-after-output",
		});
		const res = await send(
			{ models: [FIRST, SECOND], stream: true },
			"mf-stream-mid-fail",
		);

		const text = await res.text();
		expect(text).toContain("from google/gemma-4-31b-it");
		expect(text).not.toContain("gemma-4-26b-a4b-it");
		expect(calls).not.toContain("google/gemma-4-26b-a4b-it");
	});

	test("returns a gateway rejection without trying the next model", async () => {
		const calls = mockUpstream({});
		await harness.setOrganizationCredits("0");
		const requests = vi.spyOn(app, "request");
		const res = await send({ models: [FIRST, SECOND] }, "mf-no-credits");

		expect(res.ok).toBe(false);
		expect(calls).toEqual([]);
		// The caller's request and one hop: the second model never ran.
		expect(requests).toHaveBeenCalledTimes(2);
	});

	test.each([
		{ name: "not an array", models: FIRST },
		{ name: "empty", models: [] },
		{ name: "empty id", models: [""] },
		{ name: "more than three", models: [FIRST, SECOND, FIRST, SECOND] },
		{ name: "prompt model", models: [SECOND], model: "@prompt/greeting" },
	])("rejects invalid models ($name) with 400", async (body) => {
		const calls = mockUpstream({});
		const { name: _name, ...fields } = body;
		const res = await send(fields, "mf-invalid");

		expect(res.status).toBe(400);
		expect(calls).toEqual([]);
	});
});
