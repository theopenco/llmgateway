import { describe, expect, it } from "vitest";

import {
	ACCOUNT_BLOCK_REASONS,
	accountBlockMessage,
	customerAuditMetadata,
	customerBlockReason,
	GENERAL_ACCOUNT_BLOCK_REASON,
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_CATEGORY_LABELS,
} from "./account-block.js";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "./child-safety-review.js";

// A reason as admins could type it before the fixed list.
const OLD_FREE_TEXT = "Flagged by the flagship providers";

describe("customer-visible block reasons", () => {
	it.each(ACCOUNT_BLOCK_REASONS)("shows %s as stored", (reason) => {
		expect(customerBlockReason(reason)).toBe(reason);
		for (const category of ORGANIZATION_BLOCK_CATEGORIES) {
			expect(reason).not.toBe(ORGANIZATION_BLOCK_CATEGORY_LABELS[category]);
			expect(reason).not.toContain(category);
		}
	});

	it.each([OLD_FREE_TEXT, "Payment fraud", "Chargeback on your last payment"])(
		"shows old free text as the general reason: %s",
		(text) => {
			expect(customerBlockReason(text)).toBe(
				"Activity that violates our Terms of Use",
			);
			expect(accountBlockMessage(text)).toBe(
				"Your account has been blocked. Reason: Activity that violates our Terms of Use",
			);
		},
	);

	it.each([null, undefined, "", "  "])(
		"keeps no reason as none: %j",
		(none) => {
			expect(customerBlockReason(none)).toBeNull();
			expect(accountBlockMessage(none, "fallback")).toBe("fallback");
		},
	);

	it("never shows the child-safety reason code", () => {
		expect(customerBlockReason(CHILD_SAFETY_REVIEW_BLOCK_REASON)).not.toContain(
			CHILD_SAFETY_REVIEW_BLOCK_REASON,
		);
		expect(accountBlockMessage(CHILD_SAFETY_REVIEW_BLOCK_REASON)).not.toContain(
			CHILD_SAFETY_REVIEW_BLOCK_REASON,
		);
	});

	it("cleans the reason in audit log metadata and nothing else", () => {
		expect(
			customerAuditMetadata({ blockReason: OLD_FREE_TEXT, memberCount: 2 }),
		).toEqual({ blockReason: GENERAL_ACCOUNT_BLOCK_REASON, memberCount: 2 });
		expect(customerAuditMetadata({ blockReason: null })).toEqual({
			blockReason: null,
		});
		expect(customerAuditMetadata({ name: "x" })).toEqual({ name: "x" });
		expect(customerAuditMetadata(null)).toBeNull();
	});

	it("replaces only the refusal reason that is about the person", () => {
		expect(
			customerAuditMetadata({
				reason: "organization_limit",
				operation: "create",
			}),
		).toEqual({ reason: "cannot_be_added", operation: "create" });
		for (const reason of ["seat_limit", "removed_member"]) {
			expect(customerAuditMetadata({ reason })).toEqual({ reason });
		}
	});
});
