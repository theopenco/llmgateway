import { convertToModelMessages } from "ai";
import { describe, expect, it } from "vitest";

import { parseStoredImages } from "@/lib/stored-parts";

describe("saved chat images", () => {
	it.each(["user", "assistant"] as const)(
		"keeps a saved %s image usable in the next model request",
		async (role) => {
			const url = "data:image/webp;base64,UklGRg==";
			const parts = parseStoredImages(
				JSON.stringify([{ type: "image_url", image_url: { url } }]),
			);
			const messages = await convertToModelMessages([
				{ role, parts },
				{
					role: "user",
					parts: [{ type: "text", text: "Describe it" }],
				},
			]);
			expect(messages[0]?.content).toMatchObject([
				{
					type: "file",
					mediaType: "image/webp",
					data: { type: "url", url: new URL(url) },
				},
			]);
		},
	);

	it("skips missing URLs and keeps remote and legacy base64 images in order", () => {
		const remote = "https://example.com/image.png";
		expect(
			parseStoredImages(
				JSON.stringify([
					{},
					{ image_url: { url: remote } },
					{ image_url: { url: "" } },
					{ image_url: { url: "https://[" } },
					{ image_url: { url: "iVBORw0KGgo=" } },
				]),
			),
		).toEqual([
			{ type: "file", mediaType: "image/png", url: remote },
			{
				type: "file",
				mediaType: "image/png",
				url: "data:image/png;base64,iVBORw0KGgo=",
			},
		]);
	});
});
