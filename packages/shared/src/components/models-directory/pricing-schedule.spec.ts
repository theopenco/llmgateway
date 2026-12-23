import { describe, expect, it, test } from "vitest";

import {
	compareSortValues,
	effectiveTokenPrice,
	formatLocalPeakWindows,
	formatPeakPricingSchedule,
	getInputAudioHourPrice,
	getInputCharacterPricePer1K,
	getMaxPerSecondPrice,
	getMinPerSecondPrice,
	unitPriceRange,
} from "./pricing-schedule";

import type { ApiModelProviderMapping } from "./api-types";

const deepSeekPeakPricing = {
	peak: {
		inputPrice: "0.44e-6",
		outputPrice: "1.32e-6",
		cachedInputPrice: "0.014e-6",
	},
	offPeak: {
		inputPrice: "0.22e-6",
		outputPrice: "0.66e-6",
		cachedInputPrice: "0.007e-6",
	},
	hoursUtc: [
		[1, 4],
		[6, 10],
	],
	offPeakDaysUtc: [0, 6],
} satisfies NonNullable<ApiModelProviderMapping["peakPricing"]>;

describe("formatPeakPricingSchedule", () => {
	it("formats the schedule in UTC", () => {
		expect(formatPeakPricingSchedule(deepSeekPeakPricing)).toEqual({
			peakDays: "Monday–Friday",
			offPeakDays: "Saturday and Sunday",
			peakHours: "01:00–04:00 and 06:00–10:00",
		});
	});
});

describe("formatLocalPeakWindows", () => {
	it.each([
		[0, "Monday–Friday, 01:00–04:00 and 06:00–10:00"],
		[480, "Monday–Friday, 09:00–12:00 and 14:00–18:00"],
		[330, "Monday–Friday, 06:30–09:30 and 11:30–15:30"],
		[-480, "Sunday–Thursday, 17:00–20:00 and 22:00–02:00 next day"],
		[-120, "Sunday–Thursday, 23:00–02:00 next day; Monday–Friday, 04:00–08:00"],
	])("shifts peak windows to UTC%i minutes", (offset, expected) => {
		expect(formatLocalPeakWindows(deepSeekPeakPricing, offset)).toBe(expected);
	});
});

describe("effectiveTokenPrice", () => {
	test('free "0" is 0 not null', () => {
		expect(effectiveTokenPrice("0", null)).toBe(0);
		expect(effectiveTokenPrice("0", "0.5")).toBe(0);
	});
	test("null/undefined/empty is null", () => {
		expect(effectiveTokenPrice(null, null)).toBeNull();
		expect(effectiveTokenPrice(undefined, null)).toBeNull();
		expect(effectiveTokenPrice("", null)).toBeNull();
	});
	test("discount 50% halves price", () => {
		expect(effectiveTokenPrice("0.000012", "0.5")).toBe(6);
	});
	test("100% discount is 0 not null", () => {
		expect(effectiveTokenPrice("0.000012", "1")).toBe(0);
		expect(effectiveTokenPrice("0.000012", "1.0000")).toBe(0);
	});
	test("bad discount is ignored", () => {
		expect(effectiveTokenPrice("0.000012", "1.5")).toBe(12);
		expect(effectiveTokenPrice("0.000012", "-0.2")).toBe(12);
	});
	test("negative raw is null", () => {
		expect(effectiveTokenPrice("-1", null)).toBeNull();
	});
});

describe("compareSortValues", () => {
	test("null always last", () => {
		expect(compareSortValues(null, 1, "asc")).toBe(1);
		expect(compareSortValues(1, null, "asc")).toBe(-1);
		expect(compareSortValues(null, 1, "desc")).toBe(1);
		expect(compareSortValues(1, null, "desc")).toBe(-1);
		expect(compareSortValues(null, null, "asc")).toBe(0);
	});
	test("free 0 sorts before priced", () => {
		expect(compareSortValues(0, 1e-6, "asc")).toBeLessThan(0);
		expect(compareSortValues(0, 1e-6, "desc")).toBeGreaterThan(0);
	});
	test("Array.sort null bottom both dirs", () => {
		const nums = [5, null as number | null, 0, 3];
		expect([...nums].sort((a, b) => compareSortValues(a, b, "asc"))).toEqual([
			0,
			3,
			5,
			null,
		]);
		expect([...nums].sort((a, b) => compareSortValues(a, b, "desc"))).toEqual([
			5,
			3,
			0,
			null,
		]);
	});
	test("strings", () => {
		expect(compareSortValues(null, "a", "asc")).toBe(1);
		expect(compareSortValues("b", "a", "asc")).toBeGreaterThan(0);
		expect(compareSortValues("a", "b", "asc")).toBeLessThan(0);
	});
});

describe("unitPriceRange", () => {
	const mapping = (overrides: Partial<ApiModelProviderMapping>) =>
		({
			modelId: "model",
			providerId: "acme",
			...overrides,
		}) as ApiModelProviderMapping;

	test("spans the discounted flat tiers of an image model", () => {
		expect(
			unitPriceRange(
				mapping({
					perImagePrice: { "1K": "0.04", "2K": "0.075" },
					discount: "0.5",
				}),
				"perImagePrice",
				["image"],
			),
		).toEqual({ min: 0.02, max: 0.0375 });
	});
	test("covers image models billed per request or by tokens", () => {
		expect(
			unitPriceRange(mapping({ requestPrice: "0.018" }), "perImagePrice", [
				"text",
				"image",
			]),
		).toEqual({ min: 0.018, max: 0.018 });
		expect(
			unitPriceRange(
				mapping({
					imageOutputPrice: "60e-6",
					imageOutputTokensByResolution: { "0.5K": 747, "4K": 2520 },
				}),
				"perImagePrice",
				["text", "image"],
			),
		).toEqual({ min: 0.0448, max: 0.1512 });
	});
	test("a request price is not an image price on other models", () => {
		expect(
			unitPriceRange(mapping({ requestPrice: "0.005" }), "perImagePrice", [
				"search",
			]),
		).toBeNull();
	});
	test("a unit only matches its own kind of model", () => {
		const clip = mapping({ perSecondPrice: { default: "0.1" } });
		expect(unitPriceRange(clip, "perSecondPrice", ["video"])).toEqual({
			min: 0.1,
			max: 0.1,
		});
		expect(unitPriceRange(clip, "perImagePrice", ["video"])).toBeNull();
	});
	test("resolves the hour field", () => {
		expect(
			unitPriceRange(
				mapping({ inputAudioHourPrice: "4.80" }),
				"inputAudioHourPrice",
				["transcription"],
			),
		).toEqual({ min: 4.8, max: 4.8 });
	});
});

describe("getMinPerSecondPrice / getMaxPerSecondPrice", () => {
	test("discounted min and max", () => {
		const mapping = { perSecondPrice: { a: "0.2", b: "0.4" }, discount: "0.5" };
		expect(getMinPerSecondPrice(mapping)).toBe(0.1);
		expect(getMaxPerSecondPrice(mapping)).toBe(0.2);
	});
	test("rounds float noise to display precision", () => {
		expect(
			getMinPerSecondPrice({
				perSecondPrice: { a: "0.0467" },
				discount: "0.5",
			}),
		).toBe(0.02335);
	});
});

describe("getInputCharacterPricePer1K", () => {
	test("discount applied, per 1K chars", () => {
		expect(
			getInputCharacterPricePer1K({
				inputCharacterPrice: "110e-6",
				discount: "0.6",
			}),
		).toBe(0.044);
	});
	test("matches the displayed value exactly", () => {
		expect(getInputCharacterPricePer1K({ inputCharacterPrice: "15e-6" })).toBe(
			0.015,
		);
	});
	test("free 0", () => {
		expect(getInputCharacterPricePer1K({ inputCharacterPrice: "0" })).toBe(0);
	});
});

describe("getInputAudioHourPrice", () => {
	test("returns the hourly price", () => {
		expect(getInputAudioHourPrice({ inputAudioHourPrice: "0.27" })).toBe(0.27);
	});
	test("discount applied, matches displayed value exactly", () => {
		expect(
			getInputAudioHourPrice({ inputAudioHourPrice: "1.02", discount: "0.1" }),
		).toBe(0.918);
	});
	test("missing, empty or invalid is null", () => {
		expect(getInputAudioHourPrice({})).toBeNull();
		expect(getInputAudioHourPrice({ inputAudioHourPrice: null })).toBeNull();
		expect(getInputAudioHourPrice({ inputAudioHourPrice: "" })).toBeNull();
		expect(getInputAudioHourPrice({ inputAudioHourPrice: "soon" })).toBeNull();
	});
	test("free 0 is 0 not null", () => {
		expect(getInputAudioHourPrice({ inputAudioHourPrice: "0" })).toBe(0);
	});
});
