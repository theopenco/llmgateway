import { Decimal } from "decimal.js";

import {
	getSupportedServiceTiers,
	type ProviderModelMapping,
} from "@llmgateway/models";

import type { maxPriceSchema } from "@/chat/schemas/completions.js";
import type { z } from "@hono/zod-openapi";

function highestRate(
	base: string | undefined,
	variants: (string | undefined)[],
	multiplier: number,
): Decimal | undefined {
	if (base === undefined) {
		return undefined;
	}
	let highest = new Decimal(0);
	for (const rate of [base, ...variants]) {
		if (rate === undefined) {
			continue;
		}
		if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(rate)) {
			return undefined;
		}
		const price = new Decimal(rate);
		if (!price.isFinite()) {
			return undefined;
		}
		if (price.gt(highest)) {
			highest = price;
		}
	}
	// A provider can serve a flex request at standard rates.
	return multiplier > 1 ? highest.times(multiplier) : highest;
}

export function priceWithinCeiling(
	mapping: ProviderModelMapping,
	model: string,
	ceiling: z.infer<typeof maxPriceSchema>,
	tier: string | null,
): boolean {
	if (
		mapping.providerId === "llmgateway" ||
		mapping.pricingTiers?.length ||
		mapping.peakPricing ||
		mapping.perSecondPrice ||
		mapping.perImagePrice ||
		mapping.perImagePriceByPixels ||
		mapping.perInputImagePrice ||
		mapping.videoOutputPrice ||
		mapping.inputCharacterPrice ||
		mapping.inputAudioHourPrice ||
		mapping.inputTextItemPrice ||
		mapping.ocrPagePrice
	) {
		return false;
	}
	const multiplier = tier
		? getSupportedServiceTiers(model, mapping.providerId, mapping.region).find(
				(t) => t.id === tier,
			)?.multiplier
		: 1;
	if (
		multiplier === undefined ||
		!Number.isFinite(multiplier) ||
		multiplier <= 0
	) {
		return false;
	}
	const input = highestRate(
		mapping.inputPrice,
		[
			mapping.cachedInputPrice,
			mapping.cacheReadInputPrice,
			mapping.cacheWriteInputPrice,
			mapping.cacheWriteInputPrice1h,
			mapping.inputAudioPrice,
			mapping.cachedInputAudioPrice,
			mapping.imageInputPrice,
			mapping.cachedImageInputPrice,
		],
		multiplier,
	);
	const output = highestRate(
		mapping.outputPrice,
		[mapping.imageOutputPrice, mapping.outputAudioPrice],
		multiplier,
	);
	return (
		input !== undefined &&
		output !== undefined &&
		(ceiling.input === undefined || input.lte(ceiling.input)) &&
		(ceiling.output === undefined || output.lte(ceiling.output))
	);
}
