import { describe, expect, it } from "vitest";

import {
	addApiKeyPeriodDuration,
	apiKeyPeriodDurationMaxValues,
	getApiKeyCurrentPeriodState,
	getHourlyBudgetWindowStart,
	isValidApiKeyPeriodDuration,
} from "./api-key-period-limit.js";

describe("api-key-period-limit", () => {
	it("validates supported duration ranges", () => {
		expect(isValidApiKeyPeriodDuration(1, "hour")).toBe(true);
		expect(
			isValidApiKeyPeriodDuration(apiKeyPeriodDurationMaxValues.month, "month"),
		).toBe(true);
		expect(isValidApiKeyPeriodDuration(0, "hour")).toBe(false);
		expect(
			isValidApiKeyPeriodDuration(
				apiKeyPeriodDurationMaxValues.week + 1,
				"week",
			),
		).toBe(false);
	});

	it("adds month durations using calendar months", () => {
		const startedAt = new Date("2026-01-31T00:00:00.000Z");

		const next = addApiKeyPeriodDuration(startedAt, 1, "month");

		expect(next.toISOString()).toBe("2026-02-28T00:00:00.000Z");
	});

	it("returns zero usage when no active period has started", () => {
		const state = getApiKeyCurrentPeriodState({
			periodUsageLimit: "10",
			periodUsageDurationValue: 1,
			periodUsageDurationUnit: "day",
			currentPeriodUsage: "4.2",
			currentPeriodStartedAt: null,
		});

		expect(state).toEqual({
			isConfigured: true,
			isExpired: false,
			usage: "0",
			startedAt: null,
			resetAt: null,
		});
	});

	it("resets expired periods in memory", () => {
		const state = getApiKeyCurrentPeriodState(
			{
				periodUsageLimit: "10",
				periodUsageDurationValue: 1,
				periodUsageDurationUnit: "hour",
				currentPeriodUsage: "9.5",
				currentPeriodStartedAt: new Date("2026-03-29T09:00:00.000Z"),
			},
			new Date("2026-03-29T10:00:00.000Z"),
		);

		expect(state).toEqual({
			isConfigured: true,
			isExpired: true,
			usage: "0",
			startedAt: null,
			resetAt: null,
		});
	});

	it("returns the active period usage and reset time", () => {
		const state = getApiKeyCurrentPeriodState(
			{
				periodUsageLimit: "10",
				periodUsageDurationValue: 2,
				periodUsageDurationUnit: "day",
				currentPeriodUsage: "3.25",
				currentPeriodStartedAt: new Date("2026-03-29T09:00:00.000Z"),
			},
			new Date("2026-03-30T09:00:00.000Z"),
		);

		expect(state.isConfigured).toBe(true);
		expect(state.isExpired).toBe(false);
		expect(state.usage).toBe("3.25");
		expect(state.startedAt?.toISOString()).toBe("2026-03-29T09:00:00.000Z");
		expect(state.resetAt?.toISOString()).toBe("2026-03-31T09:00:00.000Z");
	});

	it("spans exactly the period's hourly buckets ending at the current hour", () => {
		const now = new Date("2026-06-15T10:59:00.000Z");

		// A one-hour window is just the current bucket, not the previous one.
		expect(getHourlyBudgetWindowStart(1, "hour", now).toISOString()).toBe(
			"2026-06-15T10:00:00.000Z",
		);
		expect(getHourlyBudgetWindowStart(3, "hour", now).toISOString()).toBe(
			"2026-06-15T08:00:00.000Z",
		);
		expect(getHourlyBudgetWindowStart(1, "day", now).toISOString()).toBe(
			"2026-06-14T11:00:00.000Z",
		);
		// The start only moves when the hour rolls over, so earlier buckets drop
		// out of the window and the budget frees up again.
		expect(
			getHourlyBudgetWindowStart(
				1,
				"day",
				new Date("2026-06-15T11:00:00.000Z"),
			).toISOString(),
		).toBe("2026-06-14T12:00:00.000Z");
	});

	it("uses UTC hours regardless of the process time zone", () => {
		const previousTz = process.env.TZ;
		try {
			// Half-hour offset: the window still starts on a UTC hour.
			process.env.TZ = "Asia/Kolkata";
			expect(
				getHourlyBudgetWindowStart(
					1,
					"hour",
					new Date("2026-06-15T10:40:00.000Z"),
				).toISOString(),
			).toBe("2026-06-15T10:00:00.000Z");
			// A DST change day in New York still spans 24 hourly buckets.
			process.env.TZ = "America/New_York";
			expect(
				getHourlyBudgetWindowStart(
					1,
					"day",
					new Date("2026-03-08T12:30:00.000Z"),
				).toISOString(),
			).toBe("2026-03-07T13:00:00.000Z");
		} finally {
			if (previousTz === undefined) {
				delete process.env.TZ;
			} else {
				process.env.TZ = previousTz;
			}
		}
	});
});
