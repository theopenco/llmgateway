import { describe, expect, it } from "vitest";

import { isRetiredModelPreference } from "./model-preferences";

import type { ApiModel } from "./fetch-models";

const now = new Date("2026-12-15T00:00:00Z");

function model(
	id: string,
	mappings: { providerId: string; deactivatedAt: string | null }[],
) {
	return { id, mappings } as Pick<ApiModel, "id" | "mappings">;
}

const models = [
	model("gpt-5-mini", [
		{ providerId: "openai", deactivatedAt: "2026-12-10T00:00:00Z" },
		{ providerId: "azure", deactivatedAt: "2027-02-09T00:00:00Z" },
	]),
	model("old", [
		{ providerId: "openai", deactivatedAt: "2026-01-01T00:00:00Z" },
	]),
];

describe("isRetiredModelPreference", () => {
	it.each([
		["openai/gpt-5-mini", true],
		["openai/gpt-5-mini:us", true],
		["old", true],
		["azure/gpt-5-mini", false],
		["gpt-5-mini", false],
		["openai/unknown", false],
		["custom/gpt-5-mini", false],
	])("%s -> %s", (value, retired) => {
		expect(isRetiredModelPreference(value, models, now)).toBe(retired);
	});

	it("keeps preferences when the catalogue is unavailable", () => {
		expect(isRetiredModelPreference("openai/gpt-5-mini", [], now)).toBe(false);
	});
});
