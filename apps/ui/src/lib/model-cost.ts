import { Decimal } from "decimal.js";

const TOKENS_PER_MILLION = 1e6;

export function formatUsd(value: number): string {
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: value < 1 ? 4 : 2,
	})}`;
}

export function workloadCost(
	model: { inputPrice: number; outputPrice: number },
	inputTokens: number,
	outputTokens: number,
): number {
	return new Decimal(inputTokens)
		.div(TOKENS_PER_MILLION)
		.mul(model.inputPrice)
		.plus(
			new Decimal(outputTokens).div(TOKENS_PER_MILLION).mul(model.outputPrice),
		)
		.toNumber();
}
