import { Decimal } from "decimal.js";

import { resolveSelectionTokenRates } from "@llmgateway/actions";
import {
	getProviderDefinition,
	type ProviderModelMapping,
} from "@llmgateway/models";

/**
 * OpenRouter's `provider.max_price`: USD per million prompt and completion
 * tokens, per request, and per image.
 */
export interface MaxPrice {
	prompt?: number | string;
	completion?: number | string;
	request?: number | string;
	image?: number | string;
}

export interface MaxPriceCheck {
	limits: MaxPrice;
	/** Prompt size that selects a context-length pricing tier. */
	promptTokens?: number;
	/** Requested service tier; a dearer tier scales the token rates. */
	serviceTier?: string | null;
	now?: Date;
}

const TOKENS_PER_MILLION = 1_000_000;

function serviceTierMultiplier(
	mapping: ProviderModelMapping,
	tier: string | null | undefined,
): Decimal {
	if (!tier || !mapping.serviceTiers?.includes(tier)) {
		return new Decimal(1);
	}
	const multiplier =
		mapping.serviceTierMultipliers?.[tier] ??
		getProviderDefinition(mapping.providerId)?.serviceTiers?.find(
			(t) => t.id === tier,
		)?.multiplier ??
		1;
	// A discounted tier (flex) can still be served and billed at standard rates.
	return Decimal.max(1, multiplier);
}

function highestImagePrice(mapping: ProviderModelMapping): Decimal | undefined {
	const prices = [
		...Object.values(mapping.perImagePrice ?? {}),
		...(mapping.perImagePriceByPixels ?? []).map((band) => band.price),
		mapping.perInputImagePrice,
	].filter((price): price is string => price !== undefined);
	return prices.length > 0 ? Decimal.max(...prices) : undefined;
}

function exceeds(
	price: Decimal | undefined,
	limit: number | string | undefined,
): boolean {
	return limit !== undefined && price !== undefined && price.gt(limit);
}

/**
 * Whether a mapping charges more than the request's `max_price` allows. Token
 * rates resolve like provider selection (context tier, peak hours); a missing
 * price counts as zero, as on OpenRouter.
 */
export function exceedsMaxPrice(
	mapping: ProviderModelMapping,
	check: MaxPriceCheck,
): boolean {
	const { limits } = check;
	if (limits.prompt !== undefined || limits.completion !== undefined) {
		const rates = resolveSelectionTokenRates(
			mapping,
			check.now,
			check.promptTokens,
		);
		const scale = serviceTierMultiplier(mapping, check.serviceTier).times(
			TOKENS_PER_MILLION,
		);
		const perMillion = (rate: string | undefined) => scale.times(rate ?? "0");
		if (
			exceeds(perMillion(rates.inputPrice), limits.prompt) ||
			exceeds(perMillion(rates.outputPrice), limits.completion)
		) {
			return true;
		}
	}
	return (
		exceeds(
			mapping.requestPrice === undefined
				? undefined
				: new Decimal(mapping.requestPrice),
			limits.request,
		) || exceeds(highestImagePrice(mapping), limits.image)
	);
}
