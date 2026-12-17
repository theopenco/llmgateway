import { beforeEach, describe, expect, test, vi } from "vitest";

import { models } from "@llmgateway/models";

import type * as ProcessImageUrlModule from "./process-image-url.js";
import type { OpenAIRequestBody } from "@llmgateway/models";

const processImageUrl = vi.hoisted(() => vi.fn());

vi.mock("./process-image-url.js", async () => {
	const actual = await vi.importActual<typeof ProcessImageUrlModule>(
		"./process-image-url.js",
	);
	return { ...actual, processImageUrl };
});

const { prepareRequestBody } = await import("./prepare-request-body.js");

type ErnieRequestBody = OpenAIRequestBody & {
	chat_template_kwargs?: Record<string, boolean>;
};

interface ByteDanceImageRequest {
	model: string;
	prompt: string;
	size?: string;
	image?: string | string[];
	background?: string;
	output_format?: string;
	seed?: number;
}

const MODEL_ID = "ernie-4.5-vl-424b-a47b";
const EXTERNAL_ID = "baidu/ernie-4.5-vl-424b-a47b";

async function prepare(options: {
	content: unknown;
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "max";
}) {
	// Derive supportsReasoning from the catalog the same way chat.ts does, so a
	// regression in the mapping can't silently drop the thinking flag.
	const mapping = models
		.find((m) => m.id === MODEL_ID)
		?.providers.find((p) => p.providerId === "novita");

	return (await prepareRequestBody(
		"novita",
		MODEL_ID,
		null,
		EXTERNAL_ID,
		[{ role: "user", content: options.content }] as Parameters<
			typeof prepareRequestBody
		>[4],
		false, // stream
		undefined, // temperature
		undefined, // max_tokens
		undefined, // top_p
		undefined, // frequency_penalty
		undefined, // presence_penalty
		undefined, // response_format
		undefined, // tools
		undefined, // tool_choice
		options.reasoningEffort,
		mapping?.reasoning === true,
	)) as ErnieRequestBody;
}

function imagePart(url: string) {
	return { type: "image_url", image_url: { url } };
}

async function prepareSeedream(
	content: unknown,
	imageConfig: Parameters<typeof prepareRequestBody>[20] = { image_size: "1K" },
	model = "seedream-5-0-pro",
	externalId = "dola-seedream-5-0-pro-260628",
) {
	return (await prepareRequestBody(
		"bytedance",
		model,
		null,
		externalId,
		[{ role: "user", content }] as Parameters<typeof prepareRequestBody>[4],
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		false,
		false,
		20,
		null,
		undefined,
		imageConfig,
		undefined,
		true,
	)) as unknown as ByteDanceImageRequest;
}

describe("prepareRequestBody - Seedream image editing", () => {
	test("the Seedream 5.0 Pro mapping accepts image input", () => {
		const mapping = models
			.find((m) => m.id === "seedream-5-0-pro")
			?.providers.find((p) => p.providerId === "bytedance");

		expect(mapping?.vision).toBe(true);
	});

	test("forwards one reference image in ByteDance's scalar format", async () => {
		const requestBody = await prepareSeedream([
			imagePart("data:image/png;base64,aGVsbG8="),
			{ type: "text", text: "Keep the subject and change the background" },
		]);

		expect(requestBody).toEqual({
			model: "dola-seedream-5-0-pro-260628",
			prompt: "Keep the subject and change the background",
			size: "1K",
			image: "data:image/png;base64,aGVsbG8=",
		});
	});

	test("forwards multiple reference images as an array", async () => {
		const requestBody = await prepareSeedream([
			{ type: "text", text: "Combine the subjects from both images" },
			imagePart("https://example.com/first.png"),
			imagePart("data:image/jpeg;base64,d29ybGQ="),
		]);

		expect(requestBody.image).toEqual([
			"https://example.com/first.png",
			"data:image/jpeg;base64,d29ybGQ=",
		]);
	});

	test("forwards Seedream 5.5 background, output format, and seed", async () => {
		const requestBody = await prepareSeedream(
			"A sticker of a red apple",
			{
				image_size: "2K",
				background: "transparent",
				output_format: "png",
				seed: 42,
			},
			"seedream-5-5",
			"dola-seedream-5-5-261028",
		);

		expect(requestBody).toEqual({
			model: "dola-seedream-5-5-261028",
			prompt: "A sticker of a red apple",
			size: "2K",
			background: "transparent",
			output_format: "png",
			seed: 42,
		});
	});

	test("drops output options Seedream 5.5 rejects and other Seedream models", async () => {
		const unsupported = await prepareSeedream(
			"A red apple",
			{ background: "semi_transparent", output_format: "webp" },
			"seedream-5-5",
			"dola-seedream-5-5-261028",
		);
		expect(unsupported).not.toHaveProperty("background");
		expect(unsupported).not.toHaveProperty("output_format");

		const pro = await prepareSeedream("A red apple", {
			background: "transparent",
			output_format: "jpeg",
			seed: 1,
		});
		expect(pro).toEqual({
			model: "dola-seedream-5-0-pro-260628",
			prompt: "A red apple",
		});
	});
});

describe("prepareRequestBody - requiresBase64Images", () => {
	beforeEach(() => {
		processImageUrl.mockReset();
	});

	test("the ERNIE 4.5 VL mapping opts in", () => {
		const mapping = models
			.find((m) => m.id === MODEL_ID)
			?.providers.find((p) => p.providerId === "novita");

		expect(mapping?.vision).toBe(true);
		expect(mapping?.requiresBase64Images).toBe(true);
	});

	test("inlines a remote image URL as a data URL", async () => {
		processImageUrl.mockResolvedValue({
			data: "aGVsbG8=",
			mimeType: "image/png",
		});

		const requestBody = await prepare({
			content: [
				{ type: "text", text: "describe this image" },
				imagePart("https://example.com/logo.png"),
			],
		});

		expect(processImageUrl).toHaveBeenCalledWith(
			"https://example.com/logo.png",
			false,
			20,
			null,
		);
		expect(requestBody.messages[0].content).toEqual([
			{ type: "text", text: "describe this image" },
			imagePart("data:image/png;base64,aGVsbG8="),
		]);
	});

	test("keeps image detail when inlining a remote image URL", async () => {
		processImageUrl.mockResolvedValue({
			data: "aGVsbG8=",
			mimeType: "image/png",
		});

		const requestBody = await prepare({
			content: [
				{
					type: "image_url",
					image_url: { url: "https://example.com/logo.png", detail: "low" },
				},
			],
		});

		expect(requestBody.messages[0].content).toEqual([
			{
				type: "image_url",
				image_url: { url: "data:image/png;base64,aGVsbG8=", detail: "low" },
			},
		]);
	});

	test("sends an http URL through the guarded fetch instead of forwarding it", async () => {
		// The SSRF guard inside processImageUrl is what enforces https-only, so
		// the contract this test pins is that plain http never bypasses it and is
		// never handed to the provider to fetch on our behalf.
		processImageUrl.mockRejectedValue(new Error("Content URL must use https"));

		await expect(
			prepare({ content: [imagePart("http://cdn.example.com/logo.png")] }),
		).rejects.toThrow("Content URL must use https");

		expect(processImageUrl).toHaveBeenCalledWith(
			"http://cdn.example.com/logo.png",
			false,
			20,
			null,
		);
	});

	test("leaves a data URL untouched and never refetches it", async () => {
		const dataUrl = "data:image/png;base64,aGVsbG8=";

		const requestBody = await prepare({
			content: [{ type: "text", text: "hi" }, imagePart(dataUrl)],
		});

		expect(processImageUrl).not.toHaveBeenCalled();
		expect(requestBody.messages[0].content).toEqual([
			{ type: "text", text: "hi" },
			imagePart(dataUrl),
		]);
	});

	test("leaves plain string content untouched", async () => {
		const requestBody = await prepare({ content: "hi" });

		expect(processImageUrl).not.toHaveBeenCalled();
		expect(requestBody.messages[0].content).toBe("hi");
	});
});

describe("prepareRequestBody - ERNIE 4.5 VL thinking", () => {
	test("turns thinking on via the chat-template flag", async () => {
		const requestBody = await prepare({
			content: "hi",
			reasoningEffort: "medium",
		});

		expect(requestBody.chat_template_kwargs).toEqual({
			enable_thinking: true,
		});
		// Novita suppresses reasoning entirely when reasoning_effort arrives
		// alongside the flag, so the mapping's supportedParameters must keep it out.
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("leaves thinking off for reasoning_effort none", async () => {
		const requestBody = await prepare({
			content: "hi",
			reasoningEffort: "none",
		});

		// The mapping publishes no `reasoningEfforts`, so "none" is dropped before
		// the flag is derived. That lands on the same upstream behaviour the flag
		// would have produced — ERNIE thinks only when told to.
		expect(requestBody.chat_template_kwargs).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("leaves the upstream default (thinking off) when no effort is requested", async () => {
		const requestBody = await prepare({ content: "hi" });

		expect(requestBody.chat_template_kwargs).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});
});

describe("prepareRequestBody - Azure Grok remote images", () => {
	beforeEach(() => {
		processImageUrl.mockReset();
	});
	test.each(["azure"] as const)(
		"inlines remote images through the guarded fetch on %s",
		async (provider) => {
			processImageUrl.mockResolvedValue({
				data: "aGVsbG8=",
				mimeType: "image/png",
			});
			const requestBody = (await prepareRequestBody(
				provider,
				"grok-4-1-fast-reasoning",
				null,
				"grok-4-1-fast-reasoning",
				[
					{
						role: "user",
						content: [
							{ type: "text", text: "describe this image" },
							{ type: "text", text: "" },
							imagePart("https://example.com/logo.png"),
						],
					},
				] as Parameters<typeof prepareRequestBody>[4],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
			)) as OpenAIRequestBody;
			expect(processImageUrl).toHaveBeenCalledWith(
				"https://example.com/logo.png",
				false,
				20,
				null,
			);
			expect(requestBody.messages[0].content).toEqual(
				expect.arrayContaining([imagePart("data:image/png;base64,aGVsbG8=")]),
			);
		},
	);
});

describe("prepareRequestBody - Muse Image 2", () => {
	beforeEach(() => {
		processImageUrl.mockReset();
	});

	async function prepareMuseImage2(
		content: unknown,
		imageConfig: Parameters<typeof prepareRequestBody>[20],
	) {
		return await prepareRequestBody(
			"meta",
			"muse-image-2.0",
			null,
			"muse-image-2.0",
			[{ role: "user", content }] as Parameters<typeof prepareRequestBody>[4],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			imageConfig,
			undefined,
			true,
		);
	}

	test("sends an Images API body with a custom size, n and output format", async () => {
		const requestBody = await prepareMuseImage2("A lighthouse at dawn", {
			image_size: "1000x700",
			n: 2,
			output_format: "png",
			image_quality: "high",
		});

		expect(requestBody).toEqual({
			model: "muse-image-2.0",
			prompt: "A lighthouse at dawn",
			size: "1000x700",
			n: 2,
			output_format: "png",
		});
	});

	test.each(["1280X720", "1280*720"])(
		"normalizes size %s to WIDTHxHEIGHT",
		async (imageSize) => {
			const requestBody = await prepareMuseImage2("A harbor", {
				image_size: imageSize,
			});

			expect(requestBody).toMatchObject({ size: "1280x720" });
		},
	);

	test("inlines remote and data URL reference images through the guarded fetch", async () => {
		processImageUrl
			.mockResolvedValueOnce({ data: "aGVsbG8=", mimeType: "image/png" })
			.mockResolvedValueOnce({ data: "d29ybGQ=", mimeType: "image/webp" });

		const requestBody = await prepareMuseImage2(
			[
				{ type: "text", text: "The cat from @Image1 in the room from @Image2" },
				imagePart("https://example.com/cat.png"),
				imagePart("data:image/webp;base64,d29ybGQ="),
			],
			{ image_size: "1536x1024" },
		);

		expect(processImageUrl.mock.calls).toEqual([
			["https://example.com/cat.png", false, 20, null],
			["data:image/webp;base64,d29ybGQ=", false, 20, null],
		]);
		expect(requestBody).toEqual({
			model: "muse-image-2.0",
			prompt: "The cat from @Image1 in the room from @Image2",
			images: [
				{ image_url: "data:image/png;base64,aGVsbG8=" },
				{ image_url: "data:image/webp;base64,d29ybGQ=" },
			],
			size: "1536x1024",
		});
	});

	test("rejects more reference images than the mapping accepts before fetching any", async () => {
		const images = (count: number) => [
			{ type: "text", text: "Combine them" },
			...Array.from({ length: count }, (_, index) =>
				imagePart(`https://example.com/${index}.png`),
			),
		];
		processImageUrl.mockResolvedValue({
			data: "aGVsbG8=",
			mimeType: "image/png",
		});

		await expect(prepareMuseImage2(images(11), {})).rejects.toThrow(
			"muse-image-2.0 accepts at most 10 input images",
		);
		expect(processImageUrl).not.toHaveBeenCalled();

		await expect(prepareMuseImage2(images(10), {})).resolves.toMatchObject({
			images: Array(10).fill({ image_url: "data:image/png;base64,aGVsbG8=" }),
		});
	});
});
