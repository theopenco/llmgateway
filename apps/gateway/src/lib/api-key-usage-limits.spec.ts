import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertApiKeyWithinUsageLimits,
	assertMemberProjectAccess,
	assertMemberWithinBudget,
	assertProjectWithinBudget,
} from "./api-key-usage-limits.js";
import * as mockCachedQueries from "./cached-queries.js";

vi.mock("./cached-queries.js", () => ({
	findOrganizationById: vi.fn(),
	findUserOrganizationBudget: vi.fn(),
	getMemberKeyUsage: vi.fn(),
	getMemberPeriodSpend: vi.fn(),
	getProjectLifetimeSpend: vi.fn(),
	getProjectPeriodSpend: vi.fn(),
	memberHasEffectiveProjectAccess: vi.fn(),
}));

const baseApiKey = {
	id: "key-1",
	createdAt: new Date("2026-03-29T00:00:00.000Z"),
	updatedAt: new Date("2026-03-29T00:00:00.000Z"),
	tokenHash: "token-hash",
	tokenMasked: "token•••••",
	description: "Test key",
	status: "active" as const,
	deactivatedByRole: null,
	keyType: "user" as const,
	kind: "regular" as const,
	endCustomerWalletId: null,
	expiresAt: null,
	usageLimit: null,
	usage: "0",
	periodUsageLimit: null,
	periodUsageDurationValue: null,
	periodUsageDurationUnit: null,
	currentPeriodUsage: "0",
	currentPeriodStartedAt: null,
	projectId: "project-1",
	createdBy: "user-1",
	providerCompliancePolicy: null,
};

beforeEach(() => {
	vi.clearAllMocks();
});

describe("assertApiKeyWithinUsageLimits", () => {
	it("allows keys without any configured limits", () => {
		expect(() => assertApiKeyWithinUsageLimits(baseApiKey)).not.toThrow();
	});

	it("lets a zero-cost request through a spent key", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					usageLimit: "5",
					usage: "5",
					periodUsageLimit: "5",
					currentPeriodUsage: "5",
				},
				{ free: true },
			),
		).not.toThrow();
	});

	it("still enforces the key expiry on a zero-cost request", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					expiresAt: new Date("2026-03-29T09:00:00.000Z"),
				},
				{ free: true },
				new Date("2026-03-29T12:00:00.000Z"),
			),
		).toThrowError(/has expired/);
	});

	it("blocks when the lifetime usage limit is reached", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits({
				...baseApiKey,
				usageLimit: "5",
				usage: "5",
			}),
		).toThrowError(/reached its usage limit/);
	});

	it("blocks when the current period usage limit is reached", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					periodUsageLimit: "3",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "day",
					currentPeriodUsage: "3",
					currentPeriodStartedAt: new Date("2026-03-29T09:00:00.000Z"),
				},
				new Date("2026-03-29T12:00:00.000Z"),
			),
		).toThrowError(/current period usage limit/);
	});

	it("blocks when the key's TTL has passed", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					expiresAt: new Date("2026-03-29T09:00:00.000Z"),
				},
				new Date("2026-03-29T12:00:00.000Z"),
			),
		).toThrowError(/has expired/);
	});

	it("allows keys whose TTL is still in the future", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					expiresAt: new Date("2026-03-29T15:00:00.000Z"),
				},
				new Date("2026-03-29T12:00:00.000Z"),
			),
		).not.toThrow();
	});

	it("ignores TTL for non-developer key types", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					keyType: "end_user_customer",
					expiresAt: new Date("2026-03-29T09:00:00.000Z"),
				},
				new Date("2026-03-29T12:00:00.000Z"),
			),
		).not.toThrow();
	});

	it("treats expired periods as reset", () => {
		expect(() =>
			assertApiKeyWithinUsageLimits(
				{
					...baseApiKey,
					periodUsageLimit: "3",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "hour",
					currentPeriodUsage: "3",
					currentPeriodStartedAt: new Date("2026-03-29T09:00:00.000Z"),
				},
				new Date("2026-03-29T10:00:00.000Z"),
			),
		).not.toThrow();
	});
});

describe("assertMemberProjectAccess", () => {
	it("rejects a user key outside effective project access", async () => {
		vi.mocked(
			mockCachedQueries.memberHasEffectiveProjectAccess,
		).mockResolvedValue(false);

		await expect(
			assertMemberProjectAccess(baseApiKey, "org-1"),
		).rejects.toMatchObject({ status: 403 });
	});

	it("refuses as retryable when the access read is unavailable", async () => {
		vi.mocked(
			mockCachedQueries.memberHasEffectiveProjectAccess,
		).mockRejectedValue(new Error("database unavailable"));

		await expect(
			assertMemberProjectAccess(baseApiKey, "org-1"),
		).rejects.toMatchObject({
			status: 503,
			message: expect.not.stringContaining("database unavailable"),
		});
	});

	it("retains platform and end-user key exemptions", async () => {
		await assertMemberProjectAccess(
			{ ...baseApiKey, keyType: "platform_publishable" },
			"org-1",
		);
		await assertMemberProjectAccess(
			{ ...baseApiKey, keyType: "end_user_customer" },
			"org-1",
		);

		expect(
			mockCachedQueries.memberHasEffectiveProjectAccess,
		).not.toHaveBeenCalled();
	});
});

describe("assertMemberWithinBudget", () => {
	const noDefaults = {
		defaultDeveloperMaxApiKeys: null,
		defaultDeveloperUsageLimit: null,
		defaultDeveloperPeriodUsageLimit: null,
		defaultDeveloperPeriodUsageDurationValue: null,
		defaultDeveloperPeriodUsageDurationUnit: null,
		maxApiKeyLifetimeDays: null,
	};
	const member = {
		role: "developer" as const,
		maxApiKeys: null,
		usageLimit: "10",
		periodUsageLimit: "20",
		periodUsageDurationValue: 1,
		periodUsageDurationUnit: "week" as const,
		teamBudget: {
			maxApiKeys: null,
			usageLimit: "5",
			periodUsageLimit: "3",
			periodUsageDurationValue: 1,
			periodUsageDurationUnit: "day" as const,
		},
	};

	beforeEach(() => {
		vi.mocked(mockCachedQueries.findUserOrganizationBudget).mockResolvedValue(
			member,
		);
		vi.mocked(mockCachedQueries.findOrganizationById).mockResolvedValue(
			noDefaults as Awaited<
				ReturnType<typeof mockCachedQueries.findOrganizationById>
			>,
		);
		vi.mocked(mockCachedQueries.getMemberKeyUsage).mockResolvedValue({
			keyIds: ["key-1"],
			lifetimeUsage: 0,
		});
	});

	it("enforces the team lifetime ceiling independently", async () => {
		vi.mocked(mockCachedQueries.getMemberKeyUsage).mockResolvedValue({
			keyIds: ["key-1"],
			lifetimeUsage: 5,
		});

		await expect(assertMemberWithinBudget("user-1", "org-1")).rejects.toThrow(
			/team total spend budget/,
		);
	});

	it("checks different team and member rolling windows separately", async () => {
		vi.mocked(mockCachedQueries.getMemberPeriodSpend).mockImplementation(
			async (_organizationId, _userId, _keyIds, unit) =>
				unit === "day" ? 2 : 20,
		);

		await expect(assertMemberWithinBudget("user-1", "org-1")).rejects.toThrow(
			/member period spend budget/,
		);
		expect(mockCachedQueries.getMemberPeriodSpend).toHaveBeenCalledTimes(2);
	});

	it("fails open when budget data is unavailable", async () => {
		vi.mocked(mockCachedQueries.findUserOrganizationBudget).mockRejectedValue(
			new Error("database unavailable"),
		);

		await expect(
			assertMemberWithinBudget("user-1", "org-1"),
		).resolves.toBeUndefined();
	});
});

describe("assertProjectWithinBudget", () => {
	const noBudget = {
		id: "project-1",
		usageLimit: null,
		periodUsageLimit: null,
		periodUsageDurationValue: null,
		periodUsageDurationUnit: null,
	};
	const now = new Date("2026-03-29T12:30:00.000Z");

	it("skips the spend reads when no budget is set", async () => {
		await expect(
			assertProjectWithinBudget(noBudget, baseApiKey),
		).resolves.toBeUndefined();
		expect(mockCachedQueries.getProjectLifetimeSpend).not.toHaveBeenCalled();
		expect(mockCachedQueries.getProjectPeriodSpend).not.toHaveBeenCalled();
	});

	it("blocks with 401 once the all-time limit is reached", async () => {
		vi.mocked(mockCachedQueries.getProjectLifetimeSpend).mockResolvedValue(10);

		await expect(
			assertProjectWithinBudget({ ...noBudget, usageLimit: "10" }, baseApiKey),
		).rejects.toMatchObject({
			status: 401,
			code: "project_usage_limit_exceeded",
			message: "Unauthorized: LLMGateway project reached its usage limit.",
		});
		expect(mockCachedQueries.getProjectLifetimeSpend).toHaveBeenCalledWith(
			"project-1",
		);
	});

	it("allows requests below the all-time limit", async () => {
		vi.mocked(mockCachedQueries.getProjectLifetimeSpend).mockResolvedValue(
			9.99,
		);

		await expect(
			assertProjectWithinBudget({ ...noBudget, usageLimit: "10" }, baseApiKey),
		).resolves.toBeUndefined();
	});

	it("blocks once the current period limit is reached", async () => {
		vi.mocked(mockCachedQueries.getProjectPeriodSpend).mockResolvedValue(5);

		await expect(
			assertProjectWithinBudget(
				{
					...noBudget,
					periodUsageLimit: "5",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "day",
				},
				baseApiKey,
				now,
			),
		).rejects.toMatchObject({
			status: 401,
			code: "project_usage_limit_exceeded",
			message: expect.stringMatching(/current period usage limit/),
		});
		expect(mockCachedQueries.getProjectPeriodSpend).toHaveBeenCalledWith(
			"project-1",
			"day",
			1,
			now,
		);
	});

	it("allows requests again once the period's spend has rolled off", async () => {
		vi.mocked(mockCachedQueries.getProjectPeriodSpend).mockResolvedValue(0);

		await expect(
			assertProjectWithinBudget(
				{
					...noBudget,
					periodUsageLimit: "5",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "hour",
				},
				baseApiKey,
				now,
			),
		).resolves.toBeUndefined();
	});

	it("ignores a period limit without a complete duration", async () => {
		await expect(
			assertProjectWithinBudget(
				{ ...noBudget, periodUsageLimit: "5" },
				baseApiKey,
			),
		).resolves.toBeUndefined();
		expect(mockCachedQueries.getProjectPeriodSpend).not.toHaveBeenCalled();
	});

	it("lets zero-cost requests and end-user sessions through", async () => {
		vi.mocked(mockCachedQueries.getProjectLifetimeSpend).mockResolvedValue(50);
		const spent = { ...noBudget, usageLimit: "10" };

		await expect(
			assertProjectWithinBudget(spent, baseApiKey, { free: true }),
		).resolves.toBeUndefined();
		await expect(
			assertProjectWithinBudget(spent, {
				...baseApiKey,
				keyType: "end_user_customer",
			}),
		).resolves.toBeUndefined();
		expect(mockCachedQueries.getProjectLifetimeSpend).not.toHaveBeenCalled();
	});

	it("fails open when spend data is unavailable", async () => {
		vi.mocked(mockCachedQueries.getProjectLifetimeSpend).mockRejectedValue(
			new Error("database unavailable"),
		);

		await expect(
			assertProjectWithinBudget({ ...noBudget, usageLimit: "10" }, baseApiKey),
		).resolves.toBeUndefined();
	});
});
