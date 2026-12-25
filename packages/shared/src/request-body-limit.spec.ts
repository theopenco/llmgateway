import { describe, expect, it } from "vitest";

import { limitRequestBody } from "./request-body-limit.js";

const tooLarge = () => new Error("body too large");

function streamedRequest(
	chunks: Uint8Array[],
	headers?: HeadersInit,
): { canceled: () => boolean; request: Request } {
	let index = 0;
	let wasCanceled = false;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[index++];
			if (chunk) {
				controller.enqueue(chunk);
			} else {
				controller.close();
			}
		},
		cancel() {
			wasCanceled = true;
		},
	});
	return {
		canceled: () => wasCanceled,
		request: new Request("http://localhost/body", {
			method: "POST",
			headers,
			body,
			duplex: "half",
		} as RequestInit),
	};
}

describe("limitRequestBody", () => {
	it("accepts a streamed body exactly at the limit", async () => {
		const { request } = streamedRequest(
			[
				new TextEncoder().encode("he"),
				new TextEncoder().encode("llo"),
			],
			{ "content-length": "5" },
		);
		const limited = limitRequestBody(request, 5, tooLarge);

		expect(await limited.text()).toBe("hello");
	});

	it("rejects an oversized declared length without reading", () => {
		const { request } = streamedRequest([new Uint8Array([1])], {
			"content-length": "6",
		});

		expect(() => limitRequestBody(request, 5, tooLarge)).toThrow(
			"body too large",
		);
		expect(request.bodyUsed).toBe(false);
	});

	it.each([undefined, "1"])(
		"rejects and cancels a streamed body with declaration %s",
		async (contentLength) => {
			const { canceled, request } = streamedRequest(
				[new Uint8Array(3), new Uint8Array(3)],
				contentLength ? { "content-length": contentLength } : undefined,
			);
			const limited = limitRequestBody(request, 5, tooLarge);

			await expect(limited.arrayBuffer()).rejects.toThrow("body too large");
			expect(canceled()).toBe(true);
		},
	);

	it("leaves requests without bodies unchanged", () => {
		const request = new Request("http://localhost/body", {
			headers: { "content-length": "999" },
		});

		expect(limitRequestBody(request, 5, tooLarge)).toBe(request);
	});
});
