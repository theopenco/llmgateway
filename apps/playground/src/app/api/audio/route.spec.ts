import { afterEach, expect, test, vi } from "vitest";

import { POST } from "./route";

vi.mock("@/lib/getUser", () => ({
	getUser: vi.fn().mockResolvedValue({ id: "user" }),
}));
vi.mock("@/lib/playground-key", () => ({
	resolvePlaygroundKey: vi.fn().mockResolvedValue("test-token"),
}));
vi.mock("@llmgateway/shared/gateway-url", () => ({
	getGatewayApiBaseUrl: () => "https://gateway.example/v1",
}));

afterEach(() => vi.restoreAllMocks());
function request() {
	return new Request("http://localhost/api/audio", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			input: "Hello",
			voice: "onyx",
			model: "gpt-4o-mini-tts",
			response_format: "mp3",
		}),
	});
}
function stream(events: object[]) {
	return new Response(
		events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
		{ headers: { "content-type": "text/event-stream; charset=utf-8" } },
	);
}
test.each([0, 0.000032])(
	"requests speech usage and keeps the billed clip cost %s with independently padded audio chunks",
	async (cost) => {
		const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			stream([
				{ type: "speech.audio.delta", audio: "YQ==" },
				{ type: "speech.audio.delta", audio: "YmM=" },
				{ type: "speech.audio.done", usage: { cost } },
			]),
		);
		const response = await POST(request());
		expect(upstream).toHaveBeenCalledOnce();
		expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toMatchObject({
			stream_format: "sse",
			voice: "onyx",
		});
		expect(await response.json()).toEqual({
			audio: { base64: "YWJj", mediaType: "audio/mpeg" },
			cost,
		});
	},
);
test("an interrupted speech stream does not save partial audio as a completed clip", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		stream([{ type: "speech.audio.delta", audio: "YQ==" }]),
	);
	expect((await POST(request())).status).toBe(502);
});
test("binary gateway responses never invent a charge", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response("abc", { headers: { "content-type": "audio/wav" } }),
	);
	expect(await (await POST(request())).json()).toEqual({
		audio: { base64: "YWJj", mediaType: "audio/wav" },
	});
});

test("omitted speech format uses the same WAV default for request and playback", async () => {
	const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		stream([
			{ type: "speech.audio.delta", audio: "YQ==" },
			{ type: "speech.audio.done", usage: { cost: 0 } },
		]),
	);
	const response = await POST(
		new Request("http://localhost/api/audio", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input: "Hello", model: "gemini-3.8-flash-tts" }),
		}),
	);
	expect(
		JSON.parse(String(upstream.mock.calls[0][1]?.body)).response_format,
	).toBe("wav");
	expect(await response.json()).toMatchObject({
		audio: { mediaType: "audio/wav" },
	});
});

test("returns the priced clip on the terminal event without waiting for the connection to close", async () => {
	const data = await stream([
		{ type: "speech.audio.delta", audio: "YQ==" },
		{ type: "speech.audio.done", usage: { cost: 0.00006 } },
	]).text();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(data));
		},
	});
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response(body, { headers: { "content-type": "text/event-stream" } }),
	);
	expect(await (await POST(request())).json()).toMatchObject({
		audio: { base64: "YQ==" },
		cost: 0.00006,
	});
}, 2000);

test.each([
	["lyria-2", undefined, "audio/wav"],
	["together-ai/qwen3-tts-1.7b", undefined, "audio/mpeg"],
	["together-ai/qwen3-tts-1.7b", "wav", "audio/wav"],
	["gpt-4o-mini-tts", "pcm", "audio/pcm"],
])("keeps playback types for %s", async (model, format, mediaType) => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		stream([
			{ type: "speech.audio.delta", audio: "YQ==" },
			{ type: "speech.audio.done", usage: { cost: 0 } },
		]),
	);
	const response = await POST(
		new Request("http://localhost/api/audio", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input: "Hello", model, response_format: format }),
		}),
	);
	expect(await response.json()).toMatchObject({ audio: { mediaType } });
});
