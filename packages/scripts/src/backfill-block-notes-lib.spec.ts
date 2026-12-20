import { describe, expect, it } from "vitest";

import {
	formatBackfillAction,
	parseBackfillEntries,
	planBlockBackfill,
} from "./backfill-block-notes-lib.js";

import type { BackfillOrganizationState } from "./backfill-block-notes-lib.js";

const blocked: BackfillOrganizationState = {
	id: "org-blocked",
	status: "deleted",
	blockReason: "internal wording",
	hasOpenBlock: false,
	blockedMemberIds: ["u1", "u2"],
};

const state = new Map<string, BackfillOrganizationState>([
	[blocked.id, blocked],
	["org-active", { ...blocked, id: "org-active", status: "active" }],
	["org-recorded", { ...blocked, id: "org-recorded", hasOpenBlock: true }],
	[
		"org-review",
		{
			...blocked,
			id: "org-review",
			status: "inactive",
			blockReason: "child_safety_review",
		},
	],
]);

describe("planBlockBackfill", () => {
	it("creates a record and swaps in the neutral reason", () => {
		const [action] = planBlockBackfill(
			[
				{
					organizationId: "org-blocked",
					category: "content_policy",
					internalComment: " secret detail ",
					customerReason: "Content that violates our Terms of Use",
				},
			],
			state,
		);
		expect(action).toEqual({
			kind: "create",
			organizationId: "org-blocked",
			category: "content_policy",
			internalComment: "secret detail",
			deactivatedUserIds: ["u1", "u2"],
			previousReason: "internal wording",
			newReason: "Content that violates our Terms of Use",
		});
		// The dry-run line never prints the comment itself.
		expect(formatBackfillAction(action!)).not.toContain("secret");
		expect(formatBackfillAction(action!)).toContain("comment=13 chars");
	});

	it("skips what it must not touch", () => {
		const kinds = planBlockBackfill(
			[
				{ organizationId: "org-active", category: "other", internalComment: "x" },
				{
					organizationId: "org-recorded",
					category: "other",
					internalComment: "x",
				},
				{ organizationId: "org-gone", category: "other", internalComment: "x" },
				{ organizationId: "org-blocked", category: "nope", internalComment: "x" },
				{ organizationId: "org-blocked", category: "other", internalComment: " " },
				{
					organizationId: "org-blocked",
					category: "other",
					internalComment: "x",
					customerReason: "free text",
				},
				{ organizationId: "org-review", category: "other", internalComment: "x" },
			],
			state,
		).map((action) => action.kind);
		expect(kinds).toEqual([
			"not-blocked",
			"has-record",
			"missing",
			"invalid",
			"invalid",
			"invalid",
			"child-safety",
		]);
	});

	it("refuses duplicates and oversized comments", () => {
		const actions = planBlockBackfill(
			[
				{ organizationId: "org-blocked", category: "other", internalComment: "x" },
				{ organizationId: "org-blocked", category: "other", internalComment: "y" },
				{
					organizationId: "org-recorded",
					category: "other",
					internalComment: "a".repeat(4001),
				},
			],
			state,
		);
		expect(actions.map((action) => action.kind)).toEqual([
			"create",
			"invalid",
			"invalid",
		]);
	});

	it("parses the input file", () => {
		expect(
			parseBackfillEntries(
				'[{"organizationId":"a","category":"other","internalComment":"c"}]',
			),
		).toEqual([{ organizationId: "a", category: "other", internalComment: "c" }]);
		expect(() => parseBackfillEntries("{}")).toThrow();
	});
});
