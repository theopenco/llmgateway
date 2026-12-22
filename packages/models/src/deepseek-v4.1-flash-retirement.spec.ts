import { describe, expect, it } from "vitest";

import { models } from "./models.js";
import { expandAllProviderRegions } from "./region-helpers.js";
import { getVirtualModelTarget } from "./virtual-models.js";

import type { ModelDefinition } from "./models.js";

const catalogue: readonly ModelDefinition[] = models;
const deactivatedAt = new Date("2027-01-21T16:00:00.000Z");

const model = catalogue.find((entry) => entry.id === "deepseek-v4.1-flash")!;
const mappings = expandAllProviderRegions(model.providers);

function servingAt(now: Date) {
	return mappings.filter(
		(mapping) => !mapping.deactivatedAt || mapping.deactivatedAt > now,
	);
}

describe("unsuffixed DeepSeek V4.1 Flash retirement", () => {
	it("keeps every remaining mapping serving until the deactivation instant", () => {
		const serving = servingAt(new Date(deactivatedAt.getTime() - 1));
		expect(new Set(serving.map((mapping) => mapping.providerId))).toEqual(
			new Set([
				"tencent",
				"alibaba",
				"deepinfra",
				"fireworks",
				"together-ai",
				"novita",
				"baidu",
				"inference.net",
			]),
		);
	});

	it("stays eligible for automatic routing until then", () => {
		// A past deprecatedAt takes a mapping out of dynamic routes and smart
		// lists, which fail when the model is their only one.
		for (const mapping of mappings) {
			if (
				mapping.providerId !== "tencent" &&
				mapping.providerId !== "deepseek"
			) {
				expect(mapping.deprecatedAt, mapping.providerId).toEqual(deactivatedAt);
			}
		}
	});

	it("leaves no mapping, regional ones included, after it", () => {
		expect(servingAt(deactivatedAt)).toEqual([]);
	});

	it("offers a latest alias on a model that keeps serving", () => {
		const target = getVirtualModelTarget("deepseek-v4.1-flash-latest");
		expect(target?.id).not.toBe(model.id);
		expect(
			target?.providers.some(
				(mapping) =>
					!mapping.deactivatedAt || mapping.deactivatedAt > deactivatedAt,
			),
		).toBe(true);
	});
});
