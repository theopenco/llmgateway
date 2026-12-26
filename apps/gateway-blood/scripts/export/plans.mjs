/** What the plans of organizations say about models, for `src/plans.blood`. */
const { canUseModel } = await import(
	new URL("../../../gateway/dist/lib/enterprise.js", import.meta.url).href
);
const {
	DEV_PLAN_DAILY_PERCENT,
	DEV_PLAN_PREMIUM_WEEKLY_PERCENT,
	DEV_PLAN_PRICES,
	HIGH_COST_INPUT_PRICE,
	HIGH_COST_OUTPUT_PRICE,
	isChatPlanModelAllowed,
	isCodingModel,
	isPremiumModel,
} = await import(
	new URL("../../../../packages/shared/dist/index.js", import.meta.url).href
);

export const rules = {
	premiumInput: String(HIGH_COST_INPUT_PRICE),
	premiumOutput: String(HIGH_COST_OUTPUT_PRICE),
	tiers: Object.entries(DEV_PLAN_PRICES).map(([name, price]) => ({
		name,
		price,
		weekly: String(DEV_PLAN_PREMIUM_WEEKLY_PERCENT[name]),
		daily: String(DEV_PLAN_DAILY_PERCENT[name]),
	})),
};

/** The deployments that make a model a premium one. A discount only takes some of them away. */
const dearOnes = (model) =>
	model.providers.filter(
		({ inputPrice, outputPrice }) =>
			Number(inputPrice) >= HIGH_COST_INPUT_PRICE ||
			Number(outputPrice) >= HIGH_COST_OUTPUT_PRICE,
	);

export function describe(model) {
	const dear = dearOnes(model);
	if (dear.length > 0 !== isPremiumModel(model.id)) {
		throw new Error(`plans.blood does not see what makes ${model.id} premium`);
	}
	return {
		coding: isCodingModel(model),
		beyondStarter: !isChatPlanModelAllowed("starter", model.id),
		enterpriseOnly: !canUseModel(model, undefined),
		dear: dear.map(({ providerId, inputPrice, outputPrice }) => ({
			providerId,
			input: inputPrice ?? "0",
			output: outputPrice ?? "0",
		})),
	};
}
