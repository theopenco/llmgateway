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

function charges(provider: ModelDefinition["providers"][number]): boolean {
	const above = (value: unknown) =>
		value !== undefined && value !== null && Number(value) > 0;
	return (
		above(provider.inputPrice) ||
		above(provider.outputPrice) ||
		above(provider.requestPrice) ||
		Object.values(provider.perSecondPrice ?? {}).some(above) ||
		Object.values(provider.perImagePrice ?? {}).some(above)
	);
}

/**
 * Checks if a request can never cost money: every provider that could serve it
 * (the routed one and any fallback) prices input, output and every per-request,
 * per-image and per-second unit at zero.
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
	if (candidates.length === 0) {
		return false;
	}
	return !candidates.some(charges);
}
