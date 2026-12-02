import { describe, expect, it } from "vitest";

import { googleModels } from "./models/google.js";
import { isLiveMapping } from "./providers.js";

import type { ModelDefinition } from "./models.js";

describe("Google Gemini API retirements", () => {
	const model = (googleModels as readonly ModelDefinition[]).find(
		(entry) => entry.id === "gemini-4-argon",
	);
	const mapping = (providerId: string) =>
		model?.providers.find((entry) => entry.providerId === providerId);

	it("retires google-ai-studio/gemini-4-argon when it redirects on December 15, 2026", () => {
		const aiStudio = mapping("google-ai-studio");
		const deactivatedAt = new Date("2026-12-15T08:00:00Z");

		expect(aiStudio?.deprecatedAt).toEqual(new Date("2026-12-01"));
		expect(aiStudio?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(aiStudio!, new Date("2026-11-30"))).toBe(true);
		expect(isLiveMapping(aiStudio!, deactivatedAt)).toBe(false);
	});

	it("keeps google-vertex/gemini-4-argon active", () => {
		const vertex = mapping("google-vertex");

		expect(vertex).toBeDefined();
		expect(vertex?.deprecatedAt).toBeUndefined();
		expect(vertex?.deactivatedAt).toBeUndefined();
	});
});
