import { describe, expect, it } from "vitest";

import { models } from "./models.js";
import { isLiveMapping } from "./providers.js";

import type { ModelDefinition } from "./models.js";

const catalogue: readonly ModelDefinition[] = models;

function mapping(modelId: string, providerId: string) {
	return catalogue
		.find((model) => model.id === modelId)
		?.providers.find((entry) => entry.providerId === providerId);
}

describe("Tencent TokenHub January 2027 retirements", () => {
	const deprecatedAt = new Date("2026-12-07");

	it.each([
		["kimi-k2.6", "2027-01-06T16:00:00.000Z"],
		["kimi-k2.7-code", "2027-01-06T16:00:00.000Z"],
		["kimi-k2.7-code-highspeed", "2027-01-06T16:00:00.000Z"],
		["step-5-preview", "2027-01-02T16:00:00.000Z"],
	])("retires tencent/%s at Beijing midnight (%s)", (modelId, deactivation) => {
		const deactivatedAt = new Date(deactivation);
		const tencent = mapping(modelId, "tencent");

		expect(tencent).toBeDefined();
		expect(tencent?.externalId).toBe(modelId);
		expect(tencent?.deprecatedAt).toEqual(deprecatedAt);
		expect(tencent?.deactivatedAt).toEqual(deactivatedAt);
		// Deprecation only steers routing; requests keep working until the
		// deactivation instant.
		expect(
			isLiveMapping(
				{ ...tencent!, deprecatedAt: undefined },
				new Date(deactivatedAt.getTime() - 1),
			),
		).toBe(true);
		expect(isLiveMapping(tencent!, deactivatedAt)).toBe(false);
	});

	it.each([
		["kimi-k2.6", "2027-01-06T16:00:00.000Z"],
		["kimi-k2.7-code", "2027-01-06T16:00:00.000Z"],
		["kimi-k2.7-code-highspeed", "2027-01-06T16:00:00.000Z"],
	])(
		"keeps every other %s mapping on its own dates",
		(modelId, deactivation) => {
			const others =
				catalogue
					.find((model) => model.id === modelId)
					?.providers.filter((entry) => entry.providerId !== "tencent") ?? [];

			expect(others.length).toBeGreaterThan(0);
			for (const other of others) {
				expect(other.deactivatedAt?.toISOString(), other.providerId).not.toBe(
					deactivation,
				);
				expect(other.deprecatedAt, other.providerId).not.toEqual(deprecatedAt);
			}
		},
	);
});

describe("Tencent TokenHub DeepSeek V4.1 Flash retirement", () => {
	const deprecatedAt = new Date("2026-12-21");
	const deactivatedAt = new Date("2027-01-21T16:00:00.000Z");

	it("retires tencent/deepseek-v4.1-flash at Beijing midnight 2027-01-22", () => {
		const tencent = mapping("deepseek-v4.1-flash", "tencent");

		expect(tencent).toBeDefined();
		expect(tencent?.externalId).toBe("deepseek-v4.1-flash");
		expect(tencent?.deprecatedAt).toEqual(deprecatedAt);
		expect(tencent?.deactivatedAt).toEqual(deactivatedAt);
		expect(
			isLiveMapping(
				{ ...tencent!, deprecatedAt: undefined },
				new Date(deactivatedAt.getTime() - 1),
			),
		).toBe(true);
		expect(
			isLiveMapping({ ...tencent!, deprecatedAt: undefined }, deactivatedAt),
		).toBe(false);
	});

	it("keeps every other deepseek-v4.1-flash mapping on its own dates", () => {
		const others =
			catalogue
				.find((model) => model.id === "deepseek-v4.1-flash")
				?.providers.filter((entry) => entry.providerId !== "tencent") ?? [];

		expect(others.length).toBeGreaterThan(0);
		for (const other of others) {
			expect(other.deactivatedAt, other.providerId).not.toEqual(deactivatedAt);
			expect(other.deprecatedAt, other.providerId).not.toEqual(deprecatedAt);
		}
	});
});
