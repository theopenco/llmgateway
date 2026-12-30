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
const schedule = comparablePrice.extend({
	regions: z.array(comparablePrice.extend({ region: z.string() })).optional(),
});

export function priceImpact(currentPrices: unknown, proposedPrices: unknown) {
	const current = schedule.nullish().parse(currentPrices);
	const proposed = schedule.parse(proposedPrices);
	const regions = new Set([
		null,
		...(current?.regions?.map(({ region }) => region) ?? []),
		...(proposed.regions?.map(({ region }) => region) ?? []),
	]);
	const changes = [];
	const removedRegions = [];
	for (const region of regions) {
		const before = current?.regions?.find((entry) => entry.region === region);
		const after = proposed.regions?.find((entry) => entry.region === region);
		if (before && !after) {
			removedRegions.push({ region, ...effectiveRegion(current, before) });
		}
		for (const field of fields) {
			const old = before?.[field] ?? current?.[field] ?? null;
			const next = after?.[field] ?? proposed[field] ?? null;
			const large =
				old !== null && next !== null
					? new Decimal(old).gt(new Decimal(next).mul(MAX_PRICE_FACTOR)) ||
						new Decimal(next).gt(new Decimal(old).mul(MAX_PRICE_FACTOR))
					: old !== next;
			if (large) {
				changes.push({ region, field, current: old, proposed: next });
			}
		}
	}
	return { currentPricing: current ?? null, removedRegions, changes };
}

type Schedule = z.infer<typeof schedule>;
const effectiveRegion = (
	current: Schedule | null | undefined,
	region: z.infer<typeof comparablePrice>,
) =>
	Object.fromEntries(
		fields.map((field) => [field, region[field] ?? current?.[field] ?? null]),
	);

export function regionPricing(prices: unknown, region: string) {
	const current = schedule.nullish().parse(prices);
	const entry = current?.regions?.find((row) => row.region === region);
	return entry ? effectiveRegion(current, entry) : null;
}
