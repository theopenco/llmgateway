import {
	expandAllProviderRegions,
	models,
	type ModelDefinition,
	type ProviderModelMapping,
} from "@llmgateway/models";
import { isMappingDeactivated } from "@llmgateway/shared/deactivation";
import {
	getMediaPriceRange,
	getMediaPricing,
	getTextInputLabel,
	takesDiscounts,
} from "@llmgateway/shared/media-pricing";

import { findPublicModelDefinition } from "./airside-model-fallback";
import {
	applyDiscount,
	getEffectiveProviderDiscount,
	type DiscountData,
	perMillion,
} from "./discount";
import { fetchModelDiscounts, fetchProviders } from "./fetch-models";
import { prerenderedModelOgMappings } from "./model-og-params";

function mappingPrice(
	mapping: ProviderModelMapping,
	amount: number,
	discount?: string,
) {
	return isMappingDeactivated(mapping)
		? amount
		: applyDiscount(amount, discount);
}

export function getModelOgStaticParams() {
	return prerenderedModelOgMappings.map((mapping) => ({ ...mapping }));
}

export async function getModelOgData(modelId: string, providerId: string) {
	const prerendered = prerenderedModelOgMappings.some(
		(mapping) => mapping.name === modelId && mapping.provider === providerId,
	);
	const staticModel: ModelDefinition | undefined = prerendered
		? models.find((model) => model.id === modelId)
		: undefined;
	const [model, providers, discounts] = await Promise.all([
		prerendered ? staticModel : findPublicModelDefinition(modelId),
		prerendered
			? []
			: fetchProviders().catch((error: unknown) => {
					console.error(
						"Failed to fetch providers for OpenGraph image:",
						error,
					);
					return [];
				}),
		fetchModelDiscounts(modelId, prerendered ? false : 60),
	]);

	return { model, providers, discounts };
}

/** Cheapest routable mapping across providers and regions, after discounts.
 * Pass `providerId` to pick the cheapest region of one provider. */
export function getCheapestOgMapping(
	model: ModelDefinition,
	discounts: DiscountData[],
	providerId?: string,
): ProviderModelMapping | undefined {
	const mappings = expandAllProviderRegions(model.providers).filter(
		(mapping) => !providerId || mapping.providerId === providerId,
	);
	const active = mappings.filter((mapping) => !isMappingDeactivated(mapping));
	const candidates = active.length > 0 ? active : mappings;
	const applicable = takesDiscounts(model.output) ? discounts : [];
	const tokenCost = (mapping: ProviderModelMapping) =>
		mappingPrice(
			mapping,
			Number(mapping.inputPrice ?? 0) + Number(mapping.outputPrice ?? 0),
			getEffectiveProviderDiscount(applicable, mapping.providerId, model.id),
		);
	const priced = candidates.filter((mapping) => tokenCost(mapping) > 0);

	if (priced.length === 0) {
		return candidates[0];
	}

	return priced.reduce((cheapest, mapping) =>
		tokenCost(mapping) < tokenCost(cheapest) ? mapping : cheapest,
	);
}

const dollars = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 0,
	maximumSignificantDigits: 5,
});

export function formatModelOgPricing(
	mapping: ProviderModelMapping,
	output: ModelDefinition["output"],
	discount?: string,
	imageInputRequired?: boolean,
) {
	const applicable = takesDiscounts(output) ? discount : undefined;
	const rate = (amount: number) =>
		dollars.format(mappingPrice(mapping, amount, applicable));
	if (mapping.ocr && Number(mapping.ocrPagePrice) > 0) {
		return `${rate(Number(mapping.ocrPagePrice) * 1000)} / 1K pages`;
	}
	if (Number(mapping.inputCharacterPrice) > 0) {
		return `${rate(Number(mapping.inputCharacterPrice) * 1000)} / 1K chars`;
	}
	const prices: string[] = [];
	if (Number(mapping.inputAudioHourPrice) > 0) {
		prices.push(`${rate(Number(mapping.inputAudioHourPrice))} / hour`);
	}
	if (Number(mapping.inputTextItemPrice) > 0) {
		prices.push(`${rate(Number(mapping.inputTextItemPrice))} / text input`);
	}
	const video = mapping.videoGenerations ?? output?.includes("video");
	const perSecond = video && mapping.perSecondPrice;
	const perImage = mapping.imageGenerations && mapping.perImagePrice;
	const amounts = Object.values(perSecond || perImage || {})
		.map(Number)
		.filter(Number.isFinite);
	const videoRates =
		typeof mapping.videoOutputPrice === "string"
			? [mapping.videoOutputPrice]
			: Object.values(mapping.videoOutputPrice ?? {});
	const videoAmounts = videoRates
		.map(perMillion)
		.filter((value) => value !== null);
	if (amounts.length) {
		const unit = perSecond ? "second" : "image";
		const varies = new Set(amounts).size > 1;
		const prefix = videoAmounts.length
			? varies
				? "Estimate from "
				: "Estimate "
			: varies
				? "From "
				: "";
		prices.push(`${prefix}${rate(Math.min(...amounts))} / ${unit}`);
	}
	const metersImages = !amounts.length && Number(mapping.imageOutputPrice) > 0;
	const imagePricing = metersImages
		? getMediaPricing({ ...mapping, modelId: mapping.externalId }, output)
		: null;
	const imageRange = imagePricing && getMediaPriceRange(imagePricing);
	if (imageRange && !video) {
		prices.push(
			`Estimate ${imageRange.min < imageRange.max ? "from " : ""}${rate(imageRange.min)} / image`,
		);
	}
	if (Number(mapping.perInputImagePrice) > 0) {
		prices.push(
			`+ ${rate(Number(mapping.perInputImagePrice))} / reference image${mapping.freeInputImages ? " after the first" : ""}`,
		);
	}
	if (video && Number(mapping.imageInputPrice) > 0) {
		const requirement = imageInputRequired ? "required" : "optional";
		prices.push(
			`+ ${rate(Number(mapping.imageInputPrice))} / input image (${requirement})`,
		);
	}
	if (Number(mapping.requestPrice) > 0) {
		prices.push(`${rate(Number(mapping.requestPrice))} / request`);
	}
	if (videoAmounts.length) {
		const min = Math.min(...videoAmounts);
		const max = Math.max(...videoAmounts);
		const outputPrice = min === max ? rate(min) : `${rate(min)}–${rate(max)}`;
		const input = perMillion(mapping.inputPrice);
		const inputLabel = input === null ? "" : `Input ${rate(input)} · `;
		prices.push(`${inputLabel}Video output ${outputPrice} / 1M tokens`);
		const otherOutput = perMillion(mapping.outputPrice);
		if (otherOutput !== null && otherOutput > 0) {
			prices.push(
				`Non-video output & reasoning ${rate(otherOutput)} / 1M tokens`,
			);
		}
		return prices.join("\n");
	}
	const prefix = (mapping.pricingTiers?.length ?? 0) > 1 ? "From " : "";
	const schedule =
		mapping.pricingTiers?.[0]?.peakPricing ?? mapping.peakPricing;
	if (schedule) {
		const pair = ({ inputPrice, outputPrice }: typeof schedule.peak) =>
			`${prefix}${rate(Number(inputPrice) * 1e6)} in · ${rate(Number(outputPrice) * 1e6)} out / 1M tokens`;
		return [
			...prices,
			`Off-peak: ${pair(schedule.offPeak)}`,
			`Peak: ${pair(schedule.peak)}`,
		].join("\n");
	}
	const audio =
		mapping.inputAudioPrice !== undefined ||
		mapping.outputAudioPrice !== undefined;
	const image = mapping.imageOutputPrice !== undefined;
	const speechOnly =
		output?.length === 1 &&
		output[0] === "audio" &&
		mapping.outputAudioPrice !== undefined;
	const tokenRow = (rates: Record<string, string | number | undefined>) =>
		Object.entries(rates)
			.flatMap(([label, amount]) => {
				const value = perMillion(amount);
				return value === null || (prices.length > 0 && value === 0)
					? []
					: [`${label} ${rate(value)}`];
			})
			.join(" · ");
	const rows =
		audio || image
			? [
					tokenRow({
						[image ? getTextInputLabel(mapping) : "Text input"]:
							mapping.inputPrice,
						"Text output":
							!speechOnly && Number(mapping.outputPrice) > 0
								? mapping.outputPrice
								: undefined,
					}),
					tokenRow({
						"Audio input": mapping.inputAudioPrice,
						"Audio output": mapping.outputAudioPrice,
					}),
					tokenRow({
						"Image input":
							image || mapping.realtime ? mapping.imageInputPrice : undefined,
						"Image output": mapping.imageOutputPrice,
					}),
				]
			: [tokenRow({ Input: mapping.inputPrice, Output: mapping.outputPrice })];
	const tokens = rows.filter(Boolean).join(audio ? "\n" : " · ");
	if (tokens && !mapping.ocr) {
		prices.push(`${prefix}${tokens} / 1M tokens`);
	}
	return prices.join(video || output?.includes("image") ? "\n" : " · ");
}
