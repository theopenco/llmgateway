/**
 * What `/v1/decisions` and `/v1/systemone` need of a deployment: the format it is asked in, what its tokens cost, and which
 * input it takes.
 */
const { getDecisionWireFormat } = await import(
	new URL("../../../../packages/actions/dist/index.js", import.meta.url).href
);

export function describe(model, mapping) {
	if (!mapping.decisions) {
		return undefined;
	}
	return {
		wire: getDecisionWireFormat(mapping.providerId, model.family),
		model: mapping.externalId,
		inputPrice: mapping.inputPrice,
		cachedInputPrice: mapping.cachedInputPrice,
		cacheWriteInputPrice: mapping.cacheWriteInputPrice,
		requestPrice: mapping.requestPrice,
		tiers: mapping.pricingTiers?.map((tier) => ({
			name: tier.name,
			// The last one has no end.
			upTo: Number.isFinite(tier.upToTokens) ? tier.upToTokens : undefined,
			inputPrice: tier.inputPrice,
			cachedInputPrice: tier.cachedInputPrice,
			cacheWriteInputPrice: tier.cacheWriteInputPrice,
		})),
		seesPictures: mapping.vision || undefined,
		drawsBoxes: mapping.decisionBoxQuestions || undefined,
	};
}
