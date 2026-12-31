import { describe, expect, it } from "vitest";

import {
	buildLivePriceSnapshot,
	liveUsageIncrement,
	normalizeLiveUsage,
	priceLiveUsage,
} from "./live-pricing.js";

describe("normalizeLiveUsage", () => {
	it("attributes a bare total to active time", () => {
		expect(normalizeLiveUsage({ seconds: 14 })).toEqual({
			ok: true,
			usage: { seconds: 14, activeSeconds: 14, pausedSeconds: 0 },
		});
	});

	it("fills in the missing half of the breakdown", () => {
		expect(normalizeLiveUsage({ seconds: 30, paused_seconds: 10 })).toEqual({
			ok: true,
			usage: { seconds: 30, activeSeconds: 20, pausedSeconds: 10 },
		});
		expect(normalizeLiveUsage({ seconds: 30, active_seconds: 25 })).toEqual({
			ok: true,
			usage: { seconds: 30, activeSeconds: 25, pausedSeconds: 5 },
		});
	});

	it("reads fractional seconds only where the provider reports them", () => {
		const raw = { seconds: 45.8, active_seconds: 41.8, paused_seconds: 4 };
		expect(normalizeLiveUsage(raw)).toEqual({
			ok: false,
			reason: "malformed seconds",
		});
		expect(normalizeLiveUsage(raw, true)).toEqual({
			ok: true,
			usage: { seconds: 45.8, activeSeconds: 41.8, pausedSeconds: 4 },
		});
		expect(
			normalizeLiveUsage(
				{ seconds: 10, active_seconds: 8.5, paused_seconds: 1 },
				true,
			),
		).toEqual({ ok: false, reason: "usage breakdown does not match seconds" });
	});

	it.each([
		[undefined, "missing usage object"],
		[{}, "missing seconds"],
		[{ seconds: -1 }, "malformed seconds"],
		[{ seconds: 1.5 }, "malformed seconds"],
		[{ seconds: "3" }, "malformed seconds"],
		[
			{ seconds: 10, active_seconds: 8, paused_seconds: 8 },
			"usage breakdown does not match seconds",
		],
		[
			{ seconds: 5, paused_seconds: 6 },
			"usage breakdown does not match seconds",
		],
	])("rejects %j", (raw, reason) => {
		expect(normalizeLiveUsage(raw)).toEqual({ ok: false, reason });
	});
});

describe("liveUsageIncrement", () => {
	it("bills only the increase over what was billed", () => {
		expect(
			liveUsageIncrement(
				{ seconds: 45, activeSeconds: 35, pausedSeconds: 10 },
				{ seconds: 30, activeSeconds: 26, pausedSeconds: 4 },
			),
		).toEqual({ activeSeconds: 9, pausedSeconds: 6 });
	});

	it("keeps fractional increases free of floating point noise", () => {
		expect(
			liveUsageIncrement(
				{ seconds: 12.11, activeSeconds: 12.11, pausedSeconds: 0 },
				{ seconds: 10.001, activeSeconds: 10.001, pausedSeconds: 0 },
			),
		).toEqual({ activeSeconds: 2.109, pausedSeconds: 0 });
	});

	it("never bills a snapshot at or below the billed total", () => {
		expect(
			liveUsageIncrement(
				{ seconds: 30, activeSeconds: 30, pausedSeconds: 0 },
				{ seconds: 30, activeSeconds: 30, pausedSeconds: 0 },
			),
		).toEqual({ activeSeconds: 0, pausedSeconds: 0 });
	});

	it("caps the paused share at the total increase", () => {
		expect(
			liveUsageIncrement(
				{ seconds: 31, activeSeconds: 20, pausedSeconds: 11 },
				{ seconds: 30, activeSeconds: 25, pausedSeconds: 5 },
			),
		).toEqual({ activeSeconds: 0, pausedSeconds: 1 });
	});
});

describe("priceLiveUsage", () => {
	const snapshot = buildLivePriceSnapshot({
		inputAudioHourPrice: "3",
		standbyAudioHourPrice: "1.2",
	});

	it("prices active and standby seconds at their hourly rates", () => {
		const result = priceLiveUsage(
			{ activeSeconds: 60, pausedSeconds: 30 },
			snapshot,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.activeCost.toString()).toBe("0.05");
		expect(result.standbyCost.toString()).toBe("0.01");
		expect(result.totalCost.toString()).toBe("0.06");
	});

	it("fails closed on standby time without a standby price", () => {
		expect(
			priceLiveUsage(
				{ activeSeconds: 0, pausedSeconds: 1 },
				buildLivePriceSnapshot({ inputAudioHourPrice: "3" }),
			),
		).toEqual({ ok: false, reason: "no price configured for standby time" });
	});

	it("fails closed on active time without an active price", () => {
		expect(priceLiveUsage({ activeSeconds: 1, pausedSeconds: 0 }, {})).toEqual({
			ok: false,
			reason: "no price configured for active time",
		});
	});
});
