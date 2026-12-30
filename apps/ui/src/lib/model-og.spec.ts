import { beforeEach, describe, expect, it, vi } from "vitest";

import { models } from "@llmgateway/models";

import { findPublicModelDefinition } from "./airside-model-fallback";
import { fetchModelDiscounts, fetchProviders } from "./fetch-models";
import {
	getModelOgData,
	formatModelOgPricing,
	getCheapestOgMapping,
} from "./model-og";

import type { ModelDefinition } from "@llmgateway/models";
import type { ApiProvider } from "@llmgateway/shared/components";

vi.mock("./airside-model-fallback", () => ({
	findPublicModelDefinition: vi.fn(),
}));
vi.mock("./fetch-models", () => ({
	fetchProviders: vi.fn(),
	fetchModelDiscounts: vi.fn(),
}));

const liveModel: ModelDefinition = {
	id: "approved-airside-model",
	name: "Approved model",
	family: "mistral",
	providers: [
		{
			providerId: "mistral",
			externalId: "approved-airside-model",
			inputPrice: "9e-6",
			outputPrice: "18e-6",
			streaming: true,
		},
	],
};
const liveProvider: ApiProvider = {
	id: "mistral",
	name: "Approved provider",
	createdAt: "2026-09-08T00:00:00Z",
	description: null,
	cancellation: null,
	color: null,
	website: null,
	announcement: null,
	status: "active",
};

describe("model OG data", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(findPublicModelDefinition).mockResolvedValue(liveModel);
		vi.mocked(fetchProviders).mockResolvedValue([liveProvider]);
		vi.mocked(fetchModelDiscounts).mockResolvedValue([]);
	});

	it.each([
		{ modelId: "gpt-4o", providerId: "openai" },
		{ modelId: "gpt-image-2", providerId: "openai" },
		{ modelId: "gpt-4o", providerId: "mistral" },
		{ modelId: "gpt-image-2", providerId: "mistral" },
		{ modelId: "approved-airside-model", providerId: "mistral" },
	] as const)(
		"keeps API pricing for $modelId on $providerId",
		async ({ modelId, providerId }) => {
			const expected = {
				...liveModel,
				id: modelId,
				providers: liveModel.providers.map((mapping) => ({
					...mapping,
					providerId,
				})),
			};
			vi.mocked(findPublicModelDefinition).mockResolvedValue(expected);

			const result = await getModelOgData(modelId, providerId);

			expect(result.model).toBe(expected);
			expect(result.providers).toEqual([liveProvider]);
			expect(findPublicModelDefinition).toHaveBeenCalledWith(modelId);
			expect(fetchModelDiscounts).toHaveBeenCalledWith(modelId, 60);
		},
	);

	it.each([
		"gpt-image-2.5-sunburst",
		"gpt-image-2.5-flare",
		"gpt-image-2.6-sunburst",
		"gpt-image-2.6-flare",
	])("uses the catalogue snapshot for %s on OpenAI", async (modelId) => {
		const result = await getModelOgData(modelId, "openai");

		expect(result.model?.id).toBe(modelId);
		expect(result.model?.providers[0]?.providerId).toBe("openai");
		expect(result.providers).toEqual([]);
		expect(findPublicModelDefinition).not.toHaveBeenCalled();
		expect(fetchProviders).not.toHaveBeenCalled();
		expect(fetchModelDiscounts).toHaveBeenCalledWith(modelId, false);
	});

	it.each([
		"gpt-image-2.5-sunburst",
		"gpt-image-2.5-flare",
		"gpt-image-2.6-sunburst",
		"gpt-image-2.6-flare",
	])("keeps additional AirSide mappings live for %s", async (modelId) => {
		const expected = { ...liveModel, id: modelId };
		vi.mocked(findPublicModelDefinition).mockResolvedValue(expected);

		const result = await getModelOgData(modelId, "mistral");

		expect(result.model).toBe(expected);
		expect(result.providers).toEqual([liveProvider]);
		expect(fetchModelDiscounts).toHaveBeenCalledWith(modelId, 60);
	});

	it("reflects API fare updates on subsequent loads", async () => {
		const updatedModel = {
			...liveModel,
			providers: liveModel.providers.map((mapping) => ({
				...mapping,
				outputPrice: "12e-6",
			})),
		};
		vi.mocked(findPublicModelDefinition)
			.mockResolvedValueOnce(liveModel)
			.mockResolvedValueOnce(updatedModel);

		const before = await getModelOgData(liveModel.id, "mistral");
		const after = await getModelOgData(liveModel.id, "mistral");

		expect(before.model?.providers[0]?.outputPrice).toBe("18e-6");
		expect(after.model?.providers[0]?.outputPrice).toBe("12e-6");
	});
});

describe("model card rates", () => {
	const base = {
		providerId: "openai",
		externalId: "model",
		streaming: true,
		inputPrice: "4e-6",
		outputPrice: "16e-6",
	} as const;
	it("distinguishes discounted audio, text and image tokens for realtime models", () => {
		const prices = formatModelOgPricing(
			{
				realtime: true,
				...base,
				inputAudioPrice: "32e-6",
				outputAudioPrice: "64e-6",
				imageInputPrice: "5e-6",
			},
			["text", "audio"],
			"0.25",
		);
		for (const label of [
			"Audio input $24",
			"Audio output $48",
			"Text input $3",
			"Text output $12",
			"Image input $3.75",
			"/ 1M tokens",
		]) {
			expect(prices).toContain(label);
		}
	});
	it("distinguishes transcription inputs and does not invent an audio output", () => {
		const prices = formatModelOgPricing({ ...base, inputAudioPrice: "6e-6" }, [
			"transcription",
		]);
		expect(prices).toContain("Audio input $6");
		expect(prices).toContain("Text output $16");
		expect(prices).not.toContain("Audio output");
	});
	it("does not repeat the speech output price as a text price", () => {
		const prices = formatModelOgPricing(
			{ ...base, outputAudioPrice: base.outputPrice },
			["audio"],
		);
		expect(prices).toContain("Audio output $16");
		expect(prices).not.toContain("Text output");
	});
	it("keeps duration pricing for audio billed by the hour", () => {
		expect(
			formatModelOgPricing(
				{
					...base,
					inputPrice: "0",
					outputPrice: "0",
					inputAudioHourPrice: "1.02",
				},
				["transcription"],
			),
		).toBe("$1.02 / hour");
	});
	it("shows both scheduled rates, not a time-sensitive snapshot or the flat base", () => {
		const prices = formatModelOgPricing(
			{
				...base,
				peakPricing: {
					hoursUtc: [[1, 4]],
					offPeakDaysUtc: [0, 6],
					peak: { inputPrice: "2e-6", outputPrice: "6e-6" },
					offPeak: { inputPrice: "1e-6", outputPrice: "3e-6" },
				},
			},
			["text"],
			"0.25",
		);
		expect(prices).toContain("Off-peak: $0.75 in · $2.25 out / 1M tokens");
		expect(prices).toContain("Peak: $1.5 in · $4.5 out / 1M tokens");
		expect(prices).not.toContain("$12");
	});
	it("preserves plain text and tiered prices", () => {
		expect(formatModelOgPricing(base, ["text"])).toBe(
			"Input $4 · Output $16 / 1M tokens",
		);
		const tier = {
			name: "short",
			upToTokens: 1024,
			inputPrice: base.inputPrice,
			outputPrice: base.outputPrice,
		};
		expect(
			formatModelOgPricing(
				{
					...base,
					pricingTiers: [tier, { ...tier, name: "long", upToTokens: Infinity }],
				},
				["text"],
			),
		).toMatch(/^From /);
	});
	it("does not convert a flat per-image charge into a token price", () => {
		expect(
			formatModelOgPricing({ ...base, imageInputPrice: "0.00553" }, ["text"]),
		).toBe("Input $4 · Output $16 / 1M tokens");
	});
});

describe("video and session pricing", () => {
	const base = {
		providerId: "google-ai-studio",
		externalId: "model",
		streaming: true,
		videoGenerations: true,
		perSecondPrice: { "360p": "0.02", "720p": "0.04" },
	} as const;
	it.each([
		["12e-6", "$12"],
		["17.5e-6", "$17.5"],
	])(
		"separates video, prompt and non-video output rates for %s",
		(videoOutputPrice, expected) => {
			const prices = formatModelOgPricing(
				{
					...base,
					inputPrice: "1.5e-6",
					outputPrice: "9e-6",
					videoOutputPrice,
				},
				["video"],
			);
			expect(prices).toContain("Estimate from $0.02 / second");
			expect(prices).toContain("Input $1.5");
			expect(prices).toContain(`Video output ${expected} / 1M tokens`);
			expect(prices).toContain("Non-video output & reasoning $9 / 1M tokens");
		},
	);
	it.each([
		["grok-imagine-video-1-5", "$0.08", "required"],
		["grok-imagine-video-1-5-preview", "$0.08", "required"],
		["grok-imagine-video-1-5-lite", "$0.02", "optional"],
	])(
		"shows the per-image charge alongside duration pricing for %s",
		(id, price, requirement) => {
			const model: ModelDefinition = models.find((entry) => entry.id === id)!;
			const mapping = model.providers.find(
				(entry) => entry.providerId === "xai",
			)!;
			const prices = formatModelOgPricing(
				mapping,
				model.output,
				undefined,
				model.imageInputRequired,
			);
			expect(prices).toBe(
				`From ${price} / second\n+ $0.01 / input image (${requirement})`,
			);
		},
	);
	it("keeps video cards at list price, which video jobs are billed at", () => {
		const prices = formatModelOgPricing(
			{
				...base,
				inputPrice: "1.5e-6",
				outputPrice: "9e-6",
				videoOutputPrice: "12e-6",
			},
			["video"],
			"0.2",
		);
		expect(prices).toBe(
			[
				"Estimate from $0.02 / second",
				"Input $1.5 · Video output $12 / 1M tokens",
				"Non-video output & reasoning $9 / 1M tokens",
			].join("\n"),
		);
	});
	it("does not say from when every clip costs the same", () => {
		const model: ModelDefinition = models.find(
			({ id }) => id === "muse-video-2.0",
		)!;
		expect(formatModelOgPricing(model.providers[0], model.output)).toBe(
			"$0.08 / second",
		);
	});
	it("shows the range of resolution-specific video rates", () => {
		const prices = formatModelOgPricing(
			{
				...base,
				videoOutputPrice: {
					default_with_video: "4e-6",
					default_without_video: "8e-6",
				},
			},
			["video"],
		);
		expect(prices).toContain("Video output $4–$8 / 1M tokens");
		expect(prices).not.toContain("Non-video output");
	});
	it("ignores discounts when picking a video model's cheapest provider", () => {
		const mapping = { ...base, inputPrice: "2e-6", outputPrice: "2e-6" };
		const model: ModelDefinition = {
			...liveModel,
			output: ["video"],
			providers: [
				{ ...mapping, providerId: "google-vertex" },
				{ ...mapping, providerId: "openai", inputPrice: "3e-6" },
			],
		};
		const discount = {
			id: "test",
			provider: "openai",
			model: null,
			discountPercent: "0.50",
			createdAt: "2026-01-01",
			expiresAt: null,
			reason: null,
		};
		expect(getCheapestOgMapping(model, [discount])?.providerId).toBe(
			"google-vertex",
		);
		expect(
			getCheapestOgMapping({ ...model, output: ["text"] }, [discount])
				?.providerId,
		).toBe("openai");
	});
	it("shows text items alongside the audio session rate, not as tokens", () => {
		const mapping = {
			...base,
			videoGenerations: false,
			inputAudioHourPrice: "4.80",
			inputTextItemPrice: "0.004",
			inputPrice: "0",
			outputPrice: "0",
		};
		expect(formatModelOgPricing(mapping, ["text", "audio"])).toBe(
			"$4.8 / hour · $0.004 / text input",
		);
	});
});

describe("image pricing", () => {
	const card = (modelId: string, providerId: string, discount?: string) => {
		const model: ModelDefinition = models.find(({ id }) => id === modelId)!;
		const mapping = model.providers.find(
			(provider) => provider.providerId === providerId,
		)!;
		return formatModelOgPricing(mapping, model.output, discount);
	};
	it("adds the reference image charge", () => {
		expect(card("seedream-5-5", "bytedance")).toBe(
			"From $0.02 / image\n+ $0.008 / reference image",
		);
		expect(card("seedream-5-0-pro", "bytedance", "0.5")).toBe(
			"From $0.0225 / image\n+ $0.0015 / reference image after the first",
		);
	});
	it("estimates the price of an image billed by tokens", () => {
		expect(card("gemini-3-pro-image", "google-vertex")).toMatch(
			/^Estimate from \$0\.1344 \/ image\nText input /,
		);
		expect(card("gemini-3.1-flash-lite-image", "google-vertex")).toMatch(
			/^Estimate \$0\.0336 \/ image\n/,
		);
		expect(card("gemini-2.5-flash-image", "google-ai-studio")).toContain(
			"Text and image input $0.3",
		);
	});
});

describe("model card availability", () => {
	const retired = {
		...liveModel.providers[0],
		deactivatedAt: new Date("2020-01-01"),
	};
	it("does not apply discounts to retired deployments", () => {
		expect(formatModelOgPricing(retired, ["text"], "0.1")).toBe(
			"Input $9 · Output $18 / 1M tokens",
		);
	});
	it("uses base rates to rank a fully deactivated fallback", () => {
		const other = {
			...retired,
			providerId: "openai" as const,
			inputPrice: "8e-6",
		};
		const discount = {
			id: "test",
			provider: retired.providerId,
			model: null,
			discountPercent: "0.50",
			createdAt: "2026-01-01",
			expiresAt: null,
			reason: null,
		};
		expect(
			getCheapestOgMapping({ ...liveModel, providers: [retired, other] }, [
				discount,
			])?.providerId,
		).toBe(other.providerId);
	});
	it("keeps scheduled deployments eligible until the date passes", () => {
		const future = { ...retired, deactivatedAt: new Date("2099-01-01") };
		expect(formatModelOgPricing(future, ["text"], "0.1")).toBe(
			"Input $8.1 · Output $16.2 / 1M tokens",
		);
	});
});
