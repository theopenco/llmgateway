import { describe, expect, test } from "vitest";

import { getCycleCarriedIn, getPlans } from "./plans";

const plans = getPlans({ lite: 58, pro: 158, max: 358 });

describe("getCycleCarriedIn", () => {
	test("returns the cycle limit above the plan's base allowance", () => {
		expect(
			getCycleCarriedIn(plans, {
				devPlan: "pro",
				devPlanCycle: "monthly",
				devPlanCreditsLimit: "232.50",
			}),
		).toBe(74.5);
	});

	test("is zero for a base-only cycle, no plan, or a legacy annual cycle", () => {
		expect(
			getCycleCarriedIn(plans, { devPlan: "pro", devPlanCreditsLimit: "158" }),
		).toBe(0);
		expect(
			getCycleCarriedIn(plans, { devPlan: "none", devPlanCreditsLimit: "50" }),
		).toBe(0);
		expect(
			getCycleCarriedIn(plans, {
				devPlan: "pro",
				devPlanCycle: "annual",
				devPlanCreditsLimit: "1896",
			}),
		).toBe(0);
	});
});
