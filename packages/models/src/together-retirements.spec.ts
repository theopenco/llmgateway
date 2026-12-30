import { describe, expect, it } from "vitest";

import { reflectionModels } from "./models/reflection.js";
import { isLiveMapping } from "./providers.js";

import type { ModelDefinition } from "./models.js";

describe("Together AI December 2026 retirements", () => {
	it("retires together-ai/beam-1.0-501b-a23b on 2026-12-18", () => {
		const deactivatedAt = new Date("2026-12-18");
		const mapping = (reflectionModels as readonly ModelDefinition[])
			.find((model) => model.id === "beam-1.0-501b-a23b")
			?.providers.find((entry) => entry.providerId === "together-ai");

		expect(mapping).toBeDefined();
		expect(mapping?.deprecatedAt).toEqual(deactivatedAt);
		expect(mapping?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(mapping!, new Date(deactivatedAt.getTime() - 1))).toBe(
			true,
		);
		expect(isLiveMapping(mapping!, deactivatedAt)).toBe(false);
	});
});
