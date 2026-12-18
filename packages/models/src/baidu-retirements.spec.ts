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

describe("Baidu Qianfan December 2026 retirements", () => {
	const deprecatedAt = new Date("2026-12-17");
	const deactivatedAt = new Date("2026-12-30T16:00:00.000Z");

	it.each(["glm-5.1", "glm-5.2"])(
		"retires baidu/%s at Beijing midnight on 2026-12-31",
		(modelId) => {
			const baidu = mapping(modelId, "baidu");

			expect(baidu).toBeDefined();
			expect(baidu?.externalId).toBe(modelId);
			expect(baidu?.deprecatedAt).toEqual(deprecatedAt);
			expect(baidu?.deactivatedAt).toEqual(deactivatedAt);
			// Deprecation only steers routing; requests keep working until the
			// deactivation instant.
			expect(
				isLiveMapping(
					{ ...baidu!, deprecatedAt: undefined },
					new Date(deactivatedAt.getTime() - 1),
				),
			).toBe(true);
			expect(isLiveMapping(baidu!, deactivatedAt)).toBe(false);
		},
	);

	it.each(["glm-5.1", "glm-5.2"])(
		"keeps every other %s mapping on its own dates",
		(modelId) => {
			const others =
				catalogue
					.find((model) => model.id === modelId)
					?.providers.filter((entry) => entry.providerId !== "baidu") ?? [];

			expect(others.length).toBeGreaterThan(0);
			for (const other of others) {
				expect(other.deactivatedAt, other.providerId).not.toEqual(
					deactivatedAt,
				);
				expect(other.deprecatedAt, other.providerId).not.toEqual(deprecatedAt);
			}
		},
	);
});
