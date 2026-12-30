import { beforeEach, describe, expect, it, vi } from "vitest";

import { readCanvasStream } from "@/lib/canvas-stream";

import { models, type ModelDefinition } from "@llmgateway/models";

import { POST } from "./route";

const chat = vi.hoisted(() => vi.fn());
const stream = vi.hoisted(() => ({ parts: [] as unknown[] }));

vi.mock("ai", () => ({
	streamText: () => ({
		fullStream: (async function* () {
			yield* stream.parts;
		})(),
	}),
}));
vi.mock("@/lib/playground-key", () => ({
	resolvePlaygroundKey: async () => "test-token",
}));
vi.mock("@/lib/getUser", () => ({ getUser: async () => ({ id: "user" }) }));
vi.mock("@llmgateway/ai-sdk-provider", () => ({
	createLLMGateway: () => ({ chat }),
}));
vi.mock("@llmgateway/canvas/catalog", () => ({
	catalog: { prompt: () => "" },
}));

function generate() {
	return POST(
		new Request("http://localhost/api/canvas/generate", {
			method: "POST",
			body: JSON.stringify({ prompt: "a pricing card" }),
		}),
	);
}

beforeEach(() => {
	stream.parts = [{ type: "text-delta", id: "t", text: "{}" }];
});

describe("canvas generate route", () => {
	it("streams the generated spec", async () => {
		stream.parts = [
			{ type: "start" },
			{ type: "text-delta", id: "t", text: '{"root":' },
			{ type: "text-delta", id: "t", text: '"card"}' },
			{ type: "finish" },
		];
		const response = await generate();
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('{"root":"card"}');
	});

	it("reports a failure before any text with its status", async () => {
		stream.parts = [
			{
				type: "error",
				// The shape of the AI SDK's APICallError.
				error: Object.assign(new Error("Payment Required"), {
					statusCode: 402,
					responseBody: JSON.stringify({
						error: {
							message: "Organization Ab12Cd34 has insufficient credits",
						},
					}),
				}),
			},
		];
		const response = await generate();
		expect(response.status).toBe(402);
		const body = (await response.json()) as { error: string };
		expect(body.error).not.toContain("Ab12Cd34");
	});

	it("ends the stream with the failure when generation breaks off after some text", async () => {
		stream.parts = [
			{ type: "text-delta", id: "t", text: '{"root":' },
			{ type: "error", error: new Error("Upstream closed") },
		];
		const response = await generate();
		expect(response.status).toBe(200);
		expect(readCanvasStream(await response.text())).toEqual({
			spec: '{"root":',
			failure: "Upstream closed",
		});
	});

	it("treats an empty generation as an error", async () => {
		stream.parts = [{ type: "start" }, { type: "finish" }];
		const response = await generate();
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({
			error:
				"The model returned an empty canvas. Try again or pick another model.",
		});
	});

	it("defaults to a model its pinned provider still serves", async () => {
		await generate();

		const [providerId, modelId] = String(chat.mock.calls[0]?.[0]).split("/");
		const model: ModelDefinition | undefined = models.find(
			(m) => m.id === modelId,
		);
		const mapping = model?.providers.find((p) => p.providerId === providerId);

		expect(mapping).toBeDefined();
		expect(!mapping?.deactivatedAt || mapping.deactivatedAt > new Date()).toBe(
			true,
		);
	});
});
