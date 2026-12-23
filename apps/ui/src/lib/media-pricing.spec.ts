import { describe, expect, it } from "vitest";

import { models } from "@llmgateway/models";

import {
	buildMediaFacts,
	buildMediaPricingNotes,
	describeMediaPricing,
	listMediaOffers,
	startingMediaPrice,
} from "./media-pricing";
import { buildModelFaqs } from "./model-faq";

import type { MediaOfferSource } from "./media-pricing";
import type { ModelDefinition } from "@llmgateway/models";

function catalogueModel(id: string): ModelDefinition {
	const model = (models as readonly ModelDefinition[]).find(
		(candidate) => candidate.id === id,
	);
	if (!model) {
		throw new Error(`Missing model: ${id}`);
	}
	return model;
}

function offersOf(id: string, discounts: Record<string, string> = {}) {
	const model = catalogueModel(id);
	return listMediaOffers(
		id,
		model.output,
		model.providers.map((provider): MediaOfferSource => ({
			...provider,
			discount: discounts[provider.providerId],
			providerInfo: { name: provider.providerId },
		})),
	);
}

describe("listMediaOffers", () => {
	it("ranks providers by their highest price when the lowest is equal", () => {
		const { id, output, providers } = catalogueModel("gemini-nano-banana-2.1");
		const names = (sources: MediaOfferSource[]) =>
			listMediaOffers(id, output, sources).map(({ name }) => name);
		const expected = ["google-ai-studio", "google-vertex"];
		expect(names(providers)).toEqual(expected);
		expect(names([...providers].reverse())).toEqual(expected);
	});
});

describe("describeMediaPricing", () => {
	it("states one price when every provider charges the same", () => {
		expect(describeMediaPricing("Model", offersOf("gemini-3-pro-image"))).toBe(
			"Model costs $0.134 per image at 1K and 2K and $0.24 at 4K. Each reference image adds $0.00112. The provider bills tokens, so these are estimates.",
		);
	});

	it("names the providers when their prices differ", () => {
		const text = describeMediaPricing(
			"Model",
			offersOf("gemini-nano-banana-2.1"),
		);
		expect(text).toBe(
			"On google-ai-studio: Model costs $0.0336 per image at 1K, $0.0504 at 2K, and $0.0756 at 4K. On google-vertex: Model costs $0.0336 per image at 1K, $0.0504 at 2K, and $0.1134 at 4K. Each reference image adds $0.00168. The provider bills tokens, so these are estimates.",
		);
	});

	it("names the provider a discount applies to", () => {
		const text = describeMediaPricing(
			"Model",
			offersOf("gpt-image-2", { openai: "0.1" }),
		);
		expect(text).toContain("On openai: Model costs $0.0042 to $0.3853");
		expect(text).toContain("On azure: Model costs $0.0047 to $0.4282");
	});

	it("leaves cached rates out of a token-only sentence", () => {
		const offers = listMediaOffers(
			"model",
			["image"],
			[
				{
					providerId: "acme",
					inputPrice: "5e-6",
					cachedInputPrice: "1e-6",
					imageInputPrice: "8e-6",
					cachedImageInputPrice: "2e-6",
					imageOutputPrice: "30e-6",
				},
			],
		);
		expect(describeMediaPricing("Model", offers)).toBe(
			"Model is billed by tokens: $5.00 per 1M text input tokens, $8.00 per 1M image input tokens, and $30.00 per 1M image output tokens. Each image's token count depends on its size and quality.",
		);
	});
});

describe("startingMediaPrice", () => {
	it.each([
		["seedance-2-6", "From $0.253 per second"],
		["kling-v3-0", "From $0.084 per second"],
		["seedream-5-5", "From $0.02 per image"],
		["seedream-5-0-flash", "$0.018 per image"],
		["gemini-3-pro-image", "From $0.134 per image"],
	])("prices a compact card for %s", (id, expected) => {
		expect(startingMediaPrice(offersOf(id))).toBe(expected);
	});

	it("has none for other models", () => {
		expect(startingMediaPrice(offersOf("gpt-4o-mini"))).toBeNull();
	});
});

describe("buildMediaPricingNotes", () => {
	it("attributes a rule only some providers have", () => {
		const notes = buildMediaPricingNotes(
			offersOf("gemini-nano-banana-2.1"),
			undefined,
		);
		expect(notes[0]).toBe(
			"google-ai-studio: Web search adds $0.014 per search.",
		);
		expect(notes).toContain(
			"Without a size, an image costs the same as at 1K.",
		);
		expect(notes.at(-1)).toContain("`usage.cost`");
	});

	it("says what a request without a size costs", () => {
		const notes = (id: string) =>
			buildMediaPricingNotes(offersOf(id), undefined).join("\n");
		expect(notes("minimax-h3-image")).toContain("the same as at 4K");
		expect(notes("seedream-5-0-pro")).toContain("at most $0.09");
		expect(notes("gpt-image-2")).toContain("the provider picks them");
	});

	it("only claims an input charge where one exists", () => {
		const notes = (id: string) =>
			buildMediaPricingNotes(offersOf(id), undefined).join("\n");
		expect(notes("gemini-3-pro-image")).toContain("add input tokens");
		expect(notes("hy-image-v3.5-preview")).toContain(
			"Prompts and reference images are free.",
		);
		expect(notes("hy-image-v3.5-preview")).not.toContain("add input tokens");
	});

	it("covers the charges outside the table", () => {
		expect(
			buildMediaPricingNotes(offersOf("gpt-image-2.6-flare"), undefined).join(
				"\n",
			),
		).toContain("SVG output also bills the tokens of the model that writes");
	});
});

describe("buildMediaFacts", () => {
	const audio = (id: string) =>
		buildMediaFacts(offersOf(id)).find(({ label }) => label === "Audio");

	it("says how audio changes the price", () => {
		expect(audio("veo-3.1-generate-preview")?.hint).toBe("silent costs less");
		// At 4K both cost the same.
		expect(audio("kling-v3-0-omni")?.hint).toBe("silent can cost less");
		expect(audio("seedance-2-5")?.hint).toBe("same price");
	});

	it("does not state one provider's audio support as the model's", () => {
		const clip = {
			supportedVideoSizes: ["1280x720"],
			perSecondPrice: { default: "0.1" },
		};
		const offers = listMediaOffers(
			"clip",
			["video"],
			[
				{ ...clip, providerId: "acme", supportsVideoAudio: false },
				{ ...clip, providerId: "globex", supportsVideoAudio: true },
			],
		);
		expect(buildMediaFacts(offers)).toContainEqual({
			label: "Audio",
			value: "Varies",
			hint: "by provider",
		});
	});
});

describe("media answers in the FAQ", () => {
	const answers = (model: ModelDefinition, discount?: string) =>
		Object.fromEntries(
			buildModelFaqs(
				model,
				model.providers.map((provider) => ({
					...provider,
					discount: provider.providerId === "openai" ? discount : undefined,
					providerInfo: { name: provider.providerId },
				})),
			).map(({ question, answer }) => [question, answer]),
		);

	it("names the provider behind each price", () => {
		const model = catalogueModel("gemini-nano-banana-2.1");
		const answer = answers(model)[`How much does ${model.name} cost?`];
		expect(answer).toContain("On google-ai-studio:");
		expect(answer).toContain("$0.1134 at 4K");
	});

	it("groups clip lengths by resolution and input", () => {
		const lengths = (id: string) => {
			const model = catalogueModel(id);
			return answers(model)[`How long can ${model.name} videos be?`];
		};
		expect(lengths("minimax-hailuo-2-3")).toBe(
			"Clips can be 6 or 10 seconds long at 720p or 768p, and 6 seconds long at 1080p.",
		);
		expect(lengths("luma-ray-3-2")).toContain(
			"With a first frame, clips are 5 seconds long.",
		);
	});
});
