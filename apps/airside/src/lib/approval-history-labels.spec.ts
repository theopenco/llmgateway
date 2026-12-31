import { expect, it } from "vitest";

import { approvalStatus, approvalTypeLabel } from "./approval-history-labels";

it.each(["future_value", "constructor", "__proto__"])(
	"renders %s as a neutral history entry",
	(value) => {
		expect(approvalTypeLabel(value)).toBe("Other request");
		expect(approvalStatus(value)).toEqual({
			label: "Unknown status",
			variant: "outline",
		});
	},
);
