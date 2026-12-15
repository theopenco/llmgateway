import { useMemo } from "react";

import { useAppConfig } from "@/lib/config";

import {
	DEV_PLAN_PRICES,
	type DevPlanTier,
	getDevPlanCarriedInCredits,
} from "@llmgateway/shared";

import type { PlanOption } from "./types";

export function getPlans(credits: Record<DevPlanTier, number>): PlanOption[] {
	return [
		{
			name: "Lite",
			price: DEV_PLAN_PRICES.lite,
			usage: credits.lite,
			description: "For occasional coding",
			tier: "lite",
		},
		{
			name: "Pro",
			price: DEV_PLAN_PRICES.pro,
			usage: credits.pro,
			description: "For daily development",
			tier: "pro",
			popular: true,
		},
		{
			name: "Max",
			price: DEV_PLAN_PRICES.max,
			usage: credits.max,
			description: "For power users",
			tier: "max",
		},
	];
}

export function usePlans(): PlanOption[] {
	const { devPlanCredits } = useAppConfig();
	return useMemo(() => getPlans(devPlanCredits), [devPlanCredits]);
}

/**
 * Carry-over or upgrade rollover included in this cycle's allowance, so the
 * dashboard can explain a limit above the plan's base allotment. Legacy annual
 * cycles hold a yearly limit and have no carry-over.
 */
export function getCycleCarriedIn(
	plans: PlanOption[],
	status: {
		devPlan?: string | null;
		devPlanCycle?: string | null;
		devPlanCreditsLimit?: string | null;
	},
): number {
	if (status.devPlanCycle === "annual") {
		return 0;
	}
	const plan = plans.find((p) => p.tier === status.devPlan);
	return plan
		? getDevPlanCarriedInCredits(plan.usage, status.devPlanCreditsLimit)
		: 0;
}
