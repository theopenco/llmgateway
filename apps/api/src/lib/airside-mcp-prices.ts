import { Decimal } from "decimal.js";
import { z } from "zod";

export const priceUnits = {
	tokenPriceUnit: "USD per million tokens",
	perRequestPriceUnit: "USD per request",
};

const MAX_PRICE_FACTOR = 10;
const fields = [
	"inputPerMillion",
	"outputPerMillion",
	"cachedInputPerMillion",
	"perRequest",
] as const;
const comparablePrice = z.object({
	inputPerMillion: z.string().nullish(),
	outputPerMillion: z.string().nullish(),
	cachedInputPerMillion: z.string().nullish(),
	perRequest: z.string().nullish(),
});
const prices = comparablePrice.extend({
	regions: z.array(comparablePrice.extend({ region: z.string() })).optional(),
});

export function priceChanges(currentPrices: unknown, proposedPrices: unknown) {
	const live = prices.nullish().parse(currentPrices);
	const proposed = prices.parse(proposedPrices);
	const changes = [];
	for (const next of [
		{ region: null, ...proposed },
		...(proposed.regions ?? []),
	]) {
		const prior =
			live?.regions?.find(({ region }) => region === next.region) ?? live;
		for (const field of fields) {
			const current = new Decimal(prior?.[field] ?? live?.[field] ?? 0);
			const proposedPrice = new Decimal(next[field] ?? proposed[field] ?? 0);
			if (
				current.gt(proposedPrice.mul(MAX_PRICE_FACTOR)) ||
				proposedPrice.gt(current.mul(MAX_PRICE_FACTOR))
			) {
				changes.push({
					region: next.region,
					field,
					current: current.toFixed(),
					proposed: proposedPrice.toFixed(),
				});
			}
		}
	}
	return changes;
}
