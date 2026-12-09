import { describe, expect, it } from "vitest";

import { isNonBillableLog } from "./log-process-event.js";

describe("isNonBillableLog", () => {
	it.each([
		[{}, true],
		[
			{ cost: 0, billingCost: "0", dataStorageCost: "0", webSearchCost: 0 },
			true,
		],
		[{ cost: null, billingCost: null }, true],
		[{ cost: 0.000001 }, false],
		[{ billingCost: "0.5" }, false],
		[{ dataStorageCost: "0.0001" }, false],
		[{ webSearchCost: 0.01 }, false],
		[{ cost: 0, realtimeSessionId: "session-id" }, false],
		[{ dataStorageCost: "not-a-number" }, false],
		[{ cost: Number.NaN }, false],
	])("%o -> %s", (fields, expected) => {
		expect(isNonBillableLog(fields)).toBe(expected);
	});
});
