import { describe, expect, it } from "vitest";

import {
	describeAuditLogMetadata,
	formatAuditLogValue,
	humanizeAuditLogField,
} from "./audit-log-details";

describe("describeAuditLogMetadata", () => {
	it("returns nothing for empty metadata", () => {
		expect(describeAuditLogMetadata(null)).toEqual({ title: null, lines: [] });
		expect(describeAuditLogMetadata({ actorType: "user" })).toEqual({
			title: null,
			lines: [],
		});
	});

	it("renders old → new changes", () => {
		expect(
			describeAuditLogMetadata({
				resourceName: "Acme",
				changes: {
					plan: { old: "free", new: "enterprise" },
					seats: { old: null, new: 10 },
				},
			}),
		).toEqual({
			title: "Acme",
			lines: [
				{ label: "Plan", value: "free → enterprise" },
				{ label: "Seats", value: "none → 10" },
			],
		});
	});

	it("renders legacy previous/new pairs and skips unchanged ones", () => {
		expect(
			describeAuditLogMetadata({
				previousName: "Acme",
				newName: "Acme",
				previousPlan: "free",
				newPlan: "enterprise",
				previousPlanExpiresAt: null,
				newPlanExpiresAt: "2027-01-15T00:00:00.000Z",
			}).lines,
		).toEqual([
			{ label: "Plan", value: "free → enterprise" },
			{ label: "Plan expires at", value: "none → 2027-01-15" },
		]);
	});

	it("falls back to raw changes that are not a field map", () => {
		expect(describeAuditLogMetadata({ changes: ["plan"] }).lines).toEqual([
			{ label: "Changes", value: '["plan"]' },
		]);
	});

	it("lists remaining fields", () => {
		expect(
			describeAuditLogMetadata({
				targetUserEmail: "admin@example.com",
				previousStatus: "active",
				blockReason: "abuse",
				actorType: "user",
			}),
		).toEqual({
			title: "admin@example.com",
			lines: [
				{ label: "Previous status", value: "active" },
				{ label: "Block reason", value: "abuse" },
			],
		});
	});
});

describe("formatAuditLogValue", () => {
	it("formats scalars and objects without truncating", () => {
		expect(formatAuditLogValue(false)).toBe("false");
		expect(formatAuditLogValue(["a", "b"])).toBe('["a","b"]');
		expect(formatAuditLogValue("2027-01-15T12:30:00.000Z")).toBe(
			"2027-01-15T12:30:00.000Z",
		);
		expect(formatAuditLogValue("x".repeat(200))).toHaveLength(200);
	});
});

describe("humanizeAuditLogField", () => {
	it("splits camelCase and keeps acronyms", () => {
		expect(humanizeAuditLogField("apiKeyLimit")).toBe("API key limit");
		expect(humanizeAuditLogField("cancelledSubscriptionIds")).toBe(
			"Cancelled subscription IDs",
		);
		expect(humanizeAuditLogField("sso_auto_join")).toBe("SSO auto join");
	});
});
