import { afterEach, describe, expect, test, vi } from "vitest";

import { resolvePlaygroundKey } from "@/lib/playground-key";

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

describe("video proxy", () => {
	test.each(["low", "high"])(
		"preserves %s reasoning, resolution, audio and frame inputs",
		async (effort) => {
			const body = {
				model: "fal-ai/flux-3-max",
				prompt: "A bird flies across the sky",
				seconds: 5,
				size: "1080x1920",
				audio: false,
				reasoning_effort: effort,
				image: { image_url: "https://example.com/start.png" },
				last_frame: { image_url: "https://example.com/end.png" },
			};
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(Response.json({ id: "v_123", status: "queued" }));
			const response = await POST(
				new Request("http://localhost/api/video", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"x-no-fallback": "true",
					},
					body: JSON.stringify(body),
				}),
			);
			expect(response.status).toBe(200);
			expect(upstream).toHaveBeenCalledOnce();
			const [url, init] = upstream.mock.calls[0];
			expect(url).toBe("https://gateway.example/v1/videos");
			expect(JSON.parse(String(init?.body))).toEqual(body);
			expect(new Headers(init?.headers).get("x-no-fallback")).toBe("true");
		},
	);

	test("rejects a malformed JSON body with 400 without calling the gateway", async () => {
		const upstream = vi.spyOn(globalThis, "fetch");
		const response = await POST(
			new Request("http://localhost/api/video", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{not json",
			}),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "Invalid JSON payload" });
		expect(upstream).not.toHaveBeenCalled();
	});

	test("rejects a non-string model before resolving a key", async () => {
		vi.mocked(resolvePlaygroundKey).mockClear();
		const upstream = vi.spyOn(globalThis, "fetch");
		const response = await POST(
			new Request("http://localhost/api/video", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: 17, prompt: "A bird" }),
			}),
		);
		expect(response.status).toBe(400);
		expect(resolvePlaygroundKey).not.toHaveBeenCalled();
		expect(upstream).not.toHaveBeenCalled();
	});
});
