import { createHash } from "node:crypto";

import { Decimal } from "decimal.js";

import type {
	pricingInputSchema,
	publicModelSchema,
} from "@/lib/airside-public.js";
import type { z } from "zod";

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

type Proposal = z.infer<typeof pricingInputSchema>;
type LivePrices = z.infer<typeof publicModelSchema>["pricing"];

export function priceWarning(
	listingId: string,
	live: LivePrices,
	proposed: Proposal,
	confirmed: string | undefined,
) {
	const changes = [];
	for (const next of [
		{ region: null, ...proposed },
		...(proposed.regions ?? []),
	]) {
		const prior =
			live?.regions.find(({ region }) => region === next.region) ?? live;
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
	if (!changes.length) {
		return;
	}
	const confirmation = createHash("sha256")
		.update(JSON.stringify([listingId, live, proposed]))
		.digest("hex");
	if (confirmed === confirmation) {
		return;
	}
	return {
		code: "price_confirmation_required",
		message:
			"A price changes by more than 10× or moves to or from zero. Nothing was filed. Ask the operator to confirm these exact prices and units before resubmitting.",
		...priceUnits,
		changes,
		confirmation,
	};
}
