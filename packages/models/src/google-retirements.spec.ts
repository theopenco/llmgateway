import { describe, expect, it } from "vitest";

import { deepseekModels } from "./models/deepseek.js";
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

describe("Google Vertex TTS retirements", () => {
	const mapping = (modelId: string, providerId: string) =>
		(googleModels as readonly ModelDefinition[])
			.find((entry) => entry.id === modelId)
			?.providers.find((entry) => entry.providerId === providerId);

	it.each([
		[
			"gemini-3.1-flash-tts-preview",
			"gemini-3.1-flash-tts-preview",
			"2027-02-28",
		],
		["gemini-2.5-pro-preview-tts", "gemini-2.5-pro-tts", "2027-06-15"],
	])(
		"retires google-vertex/%s (%s) on %s",
		(modelId, externalId, retirement) => {
			const vertex = mapping(modelId, "google-vertex");
			const deactivatedAt = new Date(retirement);

			expect(vertex?.externalId).toBe(externalId);
			expect(vertex?.deprecatedAt).toEqual(new Date("2026-12-09"));
			expect(vertex?.deactivatedAt).toEqual(deactivatedAt);
			expect(isLiveMapping(vertex!, new Date("2026-12-08"))).toBe(true);
			expect(isLiveMapping(vertex!, deactivatedAt)).toBe(false);
		},
	);

	it("keeps the google-vertex migration targets active", () => {
		for (const modelId of [
			"gemini-3.8-flash-tts",
			"gemini-3.8-flash-lite-tts",
		]) {
			const vertex = mapping(modelId, "google-vertex");

			expect(vertex).toBeDefined();
			expect(vertex?.deactivatedAt).toBeUndefined();
		}
	});
});

describe("Google Vertex Lyria retirements", () => {
	const mapping = (modelId: string, providerId: string) =>
		(googleModels as readonly ModelDefinition[])
			.find((entry) => entry.id === modelId)
			?.providers.find((entry) => entry.providerId === providerId);

	it("retires google-vertex/lyria-002 on January 28, 2027", () => {
		const vertex = mapping("lyria-002", "google-vertex");
		const deactivatedAt = new Date("2027-01-28");

		expect(vertex?.externalId).toBe("lyria-002");
		expect(vertex?.deprecatedAt).toEqual(new Date("2026-12-14"));
		expect(vertex?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(vertex!, new Date("2026-12-13"))).toBe(true);
		expect(isLiveMapping(vertex!, deactivatedAt)).toBe(false);
	});

	it("keeps the Lyria 3 migration target active", () => {
		const lyria3 = mapping("lyria-3-clip-preview", "google-ai-studio");

		expect(lyria3).toBeDefined();
		expect(lyria3?.deactivatedAt).toBeUndefined();
	});
});

describe("Vertex AI DeepSeek retirements", () => {
	const model = (deepseekModels as readonly ModelDefinition[]).find(
		(entry) => entry.id === "deepseek-v4.1-flash-1017",
	);
	const deactivatedAt = new Date("2027-01-03");

	it("retires vertex-openai/deepseek-v4.1-flash-1017 on January 3, 2027", () => {
		const vertex = model?.providers.find(
			(entry) => entry.providerId === "vertex-openai",
		);

		expect(vertex?.externalId).toBe(
			"deepseek-ai/deepseek-v4.1-flash-1017-maas",
		);
		expect(vertex?.deprecatedAt).toEqual(new Date("2026-12-25"));
		expect(vertex?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(vertex!, new Date("2026-12-24"))).toBe(true);
		// Deprecation only steers routing; requests naming it work until the date.
		expect(
			isLiveMapping(
				{ ...vertex!, deprecatedAt: undefined },
				new Date(deactivatedAt.getTime() - 1),
			),
		).toBe(true);
		expect(isLiveMapping(vertex!, deactivatedAt)).toBe(false);
	});

	it("keeps the model live on other providers", () => {
		expect(
			model?.providers.filter((entry) => isLiveMapping(entry, deactivatedAt))
				.length,
		).toBeGreaterThan(0);
	});
});
