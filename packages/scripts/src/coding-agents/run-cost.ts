import { Decimal } from "decimal.js";

import { models, type ProviderModelMapping } from "@llmgateway/models";

/**
 * Tokens one CLI used per scenario, rounded up from the highest of the recorded
 * runs. `cancel`, `fault` and `fallback` were not recorded; they are guesses.
 */
const TOKENS: Record<string, { input: number; output: number }> = {
	session: { input: 300_000, output: 2_000 },
	image: { input: 25_000, output: 500 },
	"large-context": { input: 300_000, output: 500 },
	reasoning: { input: 35_000, output: 5_000 },
	cancel: { input: 100_000, output: 5_000 },
	fault: { input: 100_000, output: 5_000 },
	fallback: { input: 100_000, output: 5_000 },
};

/** The dearest price per token a model id, pinned or bare, can be billed at. */
function highestPrices(
	modelId: string,
): { input: Decimal; output: Decimal } | null {
	const inputs: string[] = [];
	const outputs: string[] = [];
	for (const model of models) {
		for (const mapping of model.providers as readonly ProviderModelMapping[]) {
			if (
				modelId !== model.id &&
				modelId !== `${mapping.providerId}/${model.id}`
			) {
				continue;
			}
			if (mapping.inputPrice && mapping.outputPrice) {
				inputs.push(mapping.inputPrice);
				outputs.push(mapping.outputPrice);
			}
		}
	}
	return inputs.length
		? { input: Decimal.max(...inputs), output: Decimal.max(...outputs) }
		: null;
}

/**
 * What a run costs at list price without any prompt caching, in USD. Null when
 * a model or scenario is unknown. An estimate, not a limit.
 */
export function estimateRunCost(run: {
	clis: string[];
	models: string[];
	scenarios: string[];
}): Decimal | null {
	let total = new Decimal(0);
	for (const model of run.models) {
		const prices = highestPrices(model);
		for (const scenario of run.scenarios) {
			const tokens = TOKENS[scenario];
			if (!prices || !tokens) {
				return null;
			}
			const perCli = prices.input
				.times(tokens.input)
				.plus(prices.output.times(tokens.output));
			total = total.plus(perCli.times(run.clis.length));
		}
	}
	return total;
}
