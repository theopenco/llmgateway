import type { ModelDefinition } from "@llmgateway/models";

/**
 * Checks if a model is truly free (has free flag AND no per-request, per-image, or per-second pricing)
 */
export function isModelTrulyFree(modelInfo: ModelDefinition): boolean {
	if (!modelInfo.free) {
		return false;
	}
	return !modelInfo.providers.some((provider) => {
		const hasRequestPrice =
			provider.requestPrice !== undefined && Number(provider.requestPrice) > 0;
		const hasPerSecondPrice = Object.values(provider.perSecondPrice ?? {}).some(
			(price) => Number(price) > 0,
		);
		const hasPerImagePrice = Object.values(provider.perImagePrice ?? {}).some(
			(price) => Number(price) > 0,
		);
		return hasRequestPrice || hasPerSecondPrice || hasPerImagePrice;
	});
}

// Every catalogue price field names "Price" (`imageOutputPrice`,
// `cacheWriteInputPrice1h`, `perImagePrice`, `pricingTiers[].inputPrice`,
// `perImagePriceByPixels[].price`, `regions[].outputPrice`, ...). Walking the
// whole mapping keeps a newly added price unit from slipping past the
// exemption; a number under such a key that is not a price only errs towards
// enforcing the limits.
const PRICE_KEY = /price/i;

function hasPositivePrice(value: unknown, isPrice: boolean): boolean {
	if (typeof value === "string" || typeof value === "number") {
		return isPrice && Number(value) > 0;
	}
	if (Array.isArray(value)) {
		return value.some((item) => hasPositivePrice(item, isPrice));
	}
	if (typeof value === "object" && value !== null && !(value instanceof Date)) {
		return Object.entries(value).some(([key, entry]) =>
			hasPositivePrice(entry, isPrice || PRICE_KEY.test(key)),
		);
	}
	return false;
}

function charges(provider: ModelDefinition["providers"][number]): boolean {
	// Router placeholders (`auto`, `smart`) carry no price of their own; the
	// model they resolve to does.
	return (
		provider.providerId === "llmgateway" || hasPositivePrice(provider, false)
	);
}

/**
 * Checks if a request can never cost money: every provider that could serve it
 * (the routed one and any fallback) prices every unit at zero.
 *
 * This is the question the usage limits ask, so it cannot lean on the `free`
 * flag alone: a catalog entry flagged free may still charge per image, and a
 * zero-priced provider may have a paid fallback behind it.
 */
export function isZeroCostModel(
	modelInfo: ModelDefinition,
	served?: ModelDefinition["providers"][number],
): boolean {
	const now = Date.now();
	// The mapping the request is dispatched to always counts, even if the
	// catalog retired it while routing ran: it can still charge. The others
	// count when they could still be selected, as a fallback would be.
	const isServed = (provider: ModelDefinition["providers"][number]) =>
		served !== undefined &&
		(provider === served ||
			(provider.providerId === served.providerId &&
				provider.region === served.region));
	const candidates = modelInfo.providers.filter(
		(provider) =>
			isServed(provider) ||
			!provider.deactivatedAt ||
			new Date(provider.deactivatedAt).getTime() > now,
	);
	if (candidates.length === 0 || (served !== undefined && charges(served))) {
		return false;
	}
	return !candidates.some(charges);
}
