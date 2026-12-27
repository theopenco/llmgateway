import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchChatProvider } from "./google-interactions.js";

import type { ProviderRequestBody } from "@llmgateway/models";

const URL_STREAM =
	"https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?key=k&alt=sse";
const body = { input: [], store: false } as unknown as ProviderRequestBody;

function mockFetch(response: Response) {
	const mock = vi.fn(async (_url: string | URL | Request) => response);
	vi.stubGlobal("fetch", mock);
	return mock;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("fetchChatProvider", () => {
	it("re-frames a stream whose events are split across chunks", async () => {
		const events = [
			{ event_type: "step.start", step: { type: "model_output" } },
			{ event_type: "step.delta", delta: { type: "text", text: "Grüße" } },
			{
				event_type: "interaction.completed",
				interaction: { status: "completed" },
			},
		]
			.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`)
			.join("");
		const bytes = new TextEncoder().encode(`${events}data: [DONE]\n\n`);
		const mock = mockFetch(
			new Response(
				new ReadableStream({
					start(controller) {
						for (let i = 0; i < bytes.length; i += 7) {
							controller.enqueue(bytes.slice(i, i + 7));
						}
						controller.close();
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);

		const response = await fetchChatProvider(
			"google-ai-studio",
			body,
			URL_STREAM,
			{ method: "POST" },
		);
		const chunks = (await response.text())
			.trim()
			.split("\n\n")
			.map((frame) => JSON.parse(frame.replace("data: ", "")));

		expect(String(mock.mock.calls[0]![0])).toBe(
			"https://generativelanguage.googleapis.com/v1beta/interactions?key=k",
		);
		expect(chunks[0].candidates[0].content.parts).toEqual([{ text: "Grüße" }]);
		expect(chunks[1].candidates[0].finishReason).toBe("STOP");
		expect(chunks).toHaveLength(2);
	});

	it("fails a stream whose event never ends", async () => {
		vi.stubEnv("MAX_STREAMING_BUFFER_MB", "1");
		mockFetch(
			new Response(`data: {"${"x".repeat(1024 * 1024)}`, {
				headers: { "content-type": "text/event-stream" },
			}),
		);
		const response = await fetchChatProvider(
			"google-ai-studio",
			body,
			URL_STREAM,
		);
		await expect(response.text()).rejects.toThrow("too large");
	});

	it("passes an error through unchanged", async () => {
		mockFetch(Response.json({ error: { message: "nope" } }, { status: 400 }));
		const response = await fetchChatProvider(
			"google-ai-studio",
			body,
			URL_STREAM,
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: { message: "nope" } });
	});

	it("leaves every other request alone", async () => {
		const mock = mockFetch(Response.json({ ok: true }));
		await fetchChatProvider(
			"google-ai-studio",
			{ contents: [] } as unknown as ProviderRequestBody,
			URL_STREAM,
		);
		await fetchChatProvider(
			"openai",
			body,
			"https://api.openai.com/v1/responses",
		);
		expect(mock.mock.calls.map(([url]) => String(url))).toEqual([
			URL_STREAM,
			"https://api.openai.com/v1/responses",
		]);
	});
});
