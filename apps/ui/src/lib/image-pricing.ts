import { isMappingDeactivated } from "@llmgateway/shared/deactivation";
import {
	getMediaPriceRange,
	getMediaPricing,
} from "@llmgateway/shared/media-pricing";

import type { ApiModel, ApiModelProviderMapping } from "./fetch-models";

export interface ImageModelRow {
	id: string;
	name: string;
	family: string;
	providerCount: number;
	/** Lowest price of one generated image across active providers, in USD. */
	fromPrice: number | null;
}

/** Lowest price of one generated image on a mapping; null when only token rates are known. */
export function mappingImagePrice(
	mapping: ApiModelProviderMapping,
): number | null {
	const pricing = getMediaPricing(mapping, ["image"]);
	return (pricing && getMediaPriceRange(pricing)?.min) ?? null;
}

/** Image models that can be routed today, cheapest first; unpriced ones last. */
export function buildImageModelRows(
	models: readonly ApiModel[],
	now: Date = new Date(),
): ImageModelRow[] {
	const rows: ImageModelRow[] = [];
	for (const model of models) {
		if (!model.output?.includes("image")) {
			continue;
		}
		const active = model.mappings.filter(
			(mapping) => !isMappingDeactivated(mapping, now),
		);
		if (active.length === 0) {
			continue;
		}
		const prices = active
			.map(mappingImagePrice)
			.filter((price): price is number => price !== null);
		rows.push({
			id: model.id,
			name: model.name ?? model.id,
			family: model.family,
			providerCount: new Set(active.map((mapping) => mapping.providerId)).size,
			fromPrice: prices.length > 0 ? Math.min(...prices) : null,
		});
	}
	return rows.sort((a, b) => {
		if (a.fromPrice === null || b.fromPrice === null) {
			if (a.fromPrice === b.fromPrice) {
				return a.name.localeCompare(b.name);
			}
			return a.fromPrice === null ? 1 : -1;
		}
		return a.fromPrice - b.fromPrice || a.name.localeCompare(b.name);
	});
}

export function formatImagePrice(price: number): string {
	return `$${parseFloat(price.toFixed(4))}`;
}
