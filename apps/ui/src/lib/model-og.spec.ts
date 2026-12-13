import { beforeEach, describe, expect, it, vi } from "vitest";

import { findPublicModelDefinition } from "./airside-model-fallback";
import { fetchModelDiscounts, fetchProviders } from "./fetch-models";
import { getModelOgData, formatModelOgPricing } from "./model-og";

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
