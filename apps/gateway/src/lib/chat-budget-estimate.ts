import { Decimal } from "decimal.js";

import {
	getSupportedServiceTiers,
	type ProviderModelMapping,
	type ProviderRequestBody,
} from "@llmgateway/models";

import { CodedHTTPException } from "./error-response.js";

export interface ChatBudgetAttempt {
	model: string;
	mapping: ProviderModelMapping | undefined;
	body: ProviderRequestBody | FormData;
	choices: number;
}

function unpriceable(): never {
	throw new CodedHTTPException(400, {
		code: "chat_budget_unpriceable",
		message:
			"Strict chat budgets require a priced text request with a bounded output. Choose a text model and set max_tokens.",
	});
}

function price(value: string | number | undefined): Decimal {
	if (value === undefined) {
		return unpriceable();
	}
	const amount = new Decimal(value);
	if (!amount.isFinite() || amount.isNegative()) {
		return unpriceable();
	}
	return amount;
}

function outputLimit(
	body: ProviderRequestBody,
	mapping: ProviderModelMapping,
): number {
	const request = body as {
		max_tokens?: number;
		max_completion_tokens?: number;
		max_output_tokens?: number;
		generationConfig?: { maxOutputTokens?: number };
		inferenceConfig?: { maxTokens?: number };
	};
	const tokens =
		request.max_completion_tokens ??
		request.max_output_tokens ??
		request.max_tokens ??
		request.generationConfig?.maxOutputTokens ??
		request.inferenceConfig?.maxTokens ??
		mapping.maxOutput;
	if (
		!tokens ||
		!Number.isSafeInteger(tokens) ||
		tokens < 1 ||
		(mapping.maxOutput !== undefined && tokens > mapping.maxOutput)
	) {
		return unpriceable();
	}
	return tokens;
}

export function estimateChatBudget(attempt: ChatBudgetAttempt | null): Decimal {
	if (!attempt?.mapping || attempt.body instanceof FormData) {
		return unpriceable();
	}
	const { mapping, model, choices, body } = attempt;
	if (
		mapping.imageGenerations ||
		mapping.imageOutputPrice ||
		mapping.perImagePrice ||
		mapping.perSecondPrice ||
		!Number.isSafeInteger(choices) ||
		choices < 1
	) {
		return unpriceable();
	}

	// Price the actual outgoing prompt (including tools and injected context)
	// at one token per UTF-8 byte, without assuming a discount or cache hit.
	const bytes = Buffer.byteLength(JSON.stringify(body));
	let input = price(mapping.inputPrice);
	let output = price(mapping.outputPrice);
	for (const tier of [mapping, ...(mapping.pricingTiers ?? [])]) {
		input = Decimal.max(
			input,
			price(tier.inputPrice),
			price(tier.cachedInputPrice ?? 0),
			price(tier.cacheReadInputPrice ?? 0),
			price(tier.cacheWriteInputPrice ?? 0),
			price(tier.cacheWriteInputPrice1h ?? 0),
		);
		output = Decimal.max(output, price(tier.outputPrice));
		if (tier.peakPricing) {
			for (const period of [tier.peakPricing.peak, tier.peakPricing.offPeak]) {
				input = Decimal.max(
					input,
					price(period.inputPrice),
					price(period.cachedInputPrice ?? 0),
				);
				output = Decimal.max(output, price(period.outputPrice));
			}
		}
	}
	const multiplier = Decimal.max(
		1,
		...getSupportedServiceTiers(model, mapping.providerId, mapping.region).map(
			(tier) => price(tier.multiplier),
		),
		...Object.values(mapping.serviceTierMultipliers ?? {}).map(price),
	);
	const outputTokens = output.isZero() ? 0 : outputLimit(body, mapping);
	const tokens = input
		.times(bytes)
		.plus(output.times(outputTokens).times(choices));
	const estimate = tokens
		.times(multiplier)
		.plus(price(mapping.requestPrice ?? 0))
		.plus(price(mapping.contentFilterPrice ?? 0));
	if (!estimate.isFinite()) {
		return unpriceable();
	}
	return estimate;
}
