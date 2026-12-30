import Decimal from "decimal.js";

import { isMappingDeactivated } from "@llmgateway/shared/deactivation";

import { getModelAudioConfig } from "./audio-gen";

import type { ApiModel, ApiModelProviderMapping } from "@/lib/fetch-models";

export function estimateImageCost(
	mapping: ApiModelProviderMapping | undefined,
	size = "1K",
	quality?: string,
) {
	if (
		!mapping ||
		mapping.status !== "active" ||
		isMappingDeactivated(mapping)
	) {
		return null;
	}
	const rates = mapping.perImagePrice;
	const normalized = size.trim().toLowerCase();
	const dimensions = normalized.match(/^(\d+)\s*[x*]\s*(\d+)$/);
	const large =
		normalized === "2k" ||
		(dimensions &&
			Math.max(Number(dimensions[1]), Number(dimensions[2])) > 1536);
	const resolution = large ? "2k" : "1k";
	const areaRate = dimensions
		? mapping.perImagePriceByPixels?.find(
				({ upToPixels }) =>
					Number(dimensions[1]) * Number(dimensions[2]) <= upToPixels,
			)?.price
		: undefined;
	const requested = quality?.trim().toLowerCase();
	const level =
		requested === "low" || requested === "high" ? requested : "medium";
	const tier =
		(mapping.providerId === "xai"
			? rates?.[`${level}/${resolution}`]
			: undefined) ??
		areaRate ??
		rates?.[size] ??
		rates?.[size.toUpperCase()] ??
		rates?.default;
	const tokens = mapping.imageOutputTokensByResolution;
	const output =
		tokens?.[size] ??
		(size === "1K" ? tokens?.["1024x1024"] : undefined) ??
		tokens?.default;
	const base = tier
		? new Decimal(tier)
		: new Decimal(mapping.requestPrice ?? 0).plus(
				new Decimal(mapping.imageOutputPrice ?? 0).mul(output ?? 0),
			);
	if (!base.isFinite() || base.lte(0)) {
		return null;
	}
	return {
		base: base.toNumber(),
		discounted: base
			.mul(new Decimal(1).minus(mapping.discount ?? 0))
			.toNumber(),
	};
}

export function getMinImageCostEstimate(
	mappings: ApiModelProviderMapping[],
	size?: string,
	quality?: string,
): { base: number; discounted: number } | null {
	let best: { base: number; discounted: number } | null = null;
	for (const m of mappings) {
		const est = estimateImageCost(m, size, quality);
		if (!est) {
			continue;
		}
		if (!best || est.discounted < best.discounted) {
			best = est;
		}
	}
	return best;
}

export function formatImageCost(cost: number): string {
	if (cost >= 0.01) {
		return `$${cost.toFixed(3)}`;
	}
	if (cost >= 0.001) {
		return `$${cost.toFixed(4)}`;
	}
	return `$${cost.toFixed(5)}`;
}
export function studioRate(
	models: ApiModel[],
	selected: string[],
	sizeOf?: string | ((selection: string) => string),
	count = 1,
	quality?: string,
) {
	let total = new Decimal(0);
	for (const selection of selected) {
		const size = typeof sizeOf === "function" ? sizeOf(selection) : sizeOf;
		const [provider, id] = selection.includes("/")
			? selection.split("/")
			: [undefined, selection];
		const mappings =
			models
				.find((model) => model.id === id)
				?.mappings.filter(
					(m) =>
						(!provider || m.providerId === provider) &&
						m.status === "active" &&
						!isMappingDeactivated(m),
				) ?? [];
		if (!mappings.length) {
			return null;
		}
		if (size) {
			const rate = getMinImageCostEstimate(mappings, size, quality);
			if (!rate) {
				return null;
			}
			total = total.plus(new Decimal(rate.discounted).mul(count));
		} else {
			const prices = mappings.map((m) =>
				new Decimal(m.requestPrice ?? 0).mul(
					new Decimal(1).minus(m.discount ?? 0),
				),
			);
			if (prices.some((n) => n.lte(0))) {
				return null;
			}
			total = total.plus(Decimal.min(...prices));
		}
	}
	return total.gt(0) ? formatImageCost(total.toNumber()) : null;
}

const audioPrice = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 8,
});
export function formatAudioCost(cost: number) {
	return cost > 0 && cost < 0.00000001
		? "<$0.00000001"
		: audioPrice.format(cost);
}
export function estimateAudioCost(
	models: ApiModel[],
	selected: string[],
	prompt: string,
	speed: number,
	instructions = "",
) {
	const input = prompt.trim();
	if (!input || !selected.length) {
		return null;
	}
	const words = input.split(/\s+/).length;
	const seconds = Math.max(words / 2.5, input.length / 15, 1);
	let total = new Decimal(0);
	for (const selection of selected) {
		const [provider, id] = selection.includes("/")
			? selection.split("/")
			: [undefined, selection];
		const mappings =
			models
				.find((model) => model.id === id)
				?.mappings.filter(
					(m) =>
						(!provider || m.providerId === provider) &&
						m.status === "active" &&
						!isMappingDeactivated(m),
				) ?? [];
		if (!mappings.length) {
			return null;
		}
		const config = getModelAudioConfig(selection);
		const effectiveSpeed =
			config.supportsSpeed && config.availableSpeeds.includes(speed)
				? speed
				: 1;
		const inputTokens = Math.ceil(
			(input.length +
				(config.supportsInstructions ? instructions.trim().length : 0)) /
				4,
		);
		const prices = mappings.map((mapping) => {
			const fixed = new Decimal(mapping.requestPrice ?? 0);
			if (
				mapping.inputCharacterPrice !== undefined &&
				mapping.inputCharacterPrice !== null
			) {
				return fixed.plus(
					new Decimal(mapping.inputCharacterPrice).times(input.length),
				);
			}
			const tokensPerSecond = mapping.providerId === "openai" ? 20 : 25;
			const outputTokens = Math.ceil(
				(seconds * tokensPerSecond) / effectiveSpeed,
			);
			return fixed
				.plus(new Decimal(mapping.inputPrice ?? 0).times(inputTokens))
				.plus(
					new Decimal(
						mapping.outputAudioPrice ?? mapping.outputPrice ?? 0,
					).times(outputTokens),
				);
		});
		if (prices.some((n) => !n.isFinite() || n.lte(0))) {
			return null;
		}
		total = total.plus(Decimal.min(...prices));
	}
	return formatAudioCost(total.toNumber());
}
