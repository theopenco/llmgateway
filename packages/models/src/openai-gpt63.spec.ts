import { describe, expect, it } from "vitest";

import { supportsOpenAIExplicitPromptCache } from "./helpers.js";
import { models } from "./models.js";

const short = {
	inputPrice: "8.0e-6",
	outputPrice: "40.0e-6",
	cachedInputPrice: "0.4e-6",
	cacheWriteInputPrice: "10.0e-6",
};

const long = {
	inputPrice: "16.0e-6",
	outputPrice: "60.0e-6",
	cachedInputPrice: "0.8e-6",
	cacheWriteInputPrice: "20.0e-6",
};

describe("GPT-6.3 Astra", () => {
	const model = models.find((entry) => entry.id === "gpt-6.3-astra");
	const mapping = model?.providers.find(
		(entry) => entry.providerId === "openai",
	);

	it("routes supported capabilities through the Responses API", () => {
		expect(model).toMatchObject({ name: "GPT-6.3 Astra", family: "openai" });
		expect(mapping).toMatchObject({
			externalId: "gpt-6.3-astra",
			contextSize: 1050000,
			maxOutput: 128000,
			streaming: true,
			vision: true,
			tools: true,
			supportsResponsesApi: true,
			jsonOutput: true,
			jsonOutputSchema: true,
			reasoning: true,
			reasoningOutput: "omit",
			reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
			reasoningModes: ["standard", "pro"],
			supportedToolChoices: ["auto", "none", "required", "function"],
			serviceTiers: ["priority"],
			serviceTierMultipliers: { priority: 2 },
		});
		expect(mapping).not.toHaveProperty("audio");
	});

	it("uses the published short- and long-context cache rates", () => {
		expect(mapping).toMatchObject({
			...short,
			pricingTiers: [
				{ upToTokens: 272000, ...short },
				{ upToTokens: Infinity, ...long },
			],
		});
		expect(supportsOpenAIExplicitPromptCache("gpt-6.3-astra")).toBe(true);
	});
});
