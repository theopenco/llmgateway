import { describe, expect, test } from "vitest";

import { bytedanceModels } from "./models/bytedance.js";

import type { ProviderModelMapping, ModelDefinition } from "./models.js";

function mapping(id: string): ProviderModelMapping {
	const model = bytedanceModels.find((candidate) => candidate.id === id);
	const provider = model?.providers[0];
	if (!provider) {
		throw new Error(`Missing Seedance mapping: ${id}`);
	}
	return provider;
}

describe("Seedance pricing", () => {
	test.each([
		[
			"seedance-2-6",
			{
				default_without_video: "11.7e-6",
				default_with_video: "7e-6",
				"1080p_without_video": "12.8e-6",
				"1080p_with_video": "7.7e-6",
				"4k_without_video": "5.2e-6",
				"4k_with_video": "3.2e-6",
			},
		],
		[
			"seedance-2-6-flash",
			{
				default_without_video: "4.7e-6",
				default_with_video: "2.8e-6",
				"1080p_without_video": "4.2e-6",
				"1080p_with_video": "2.5e-6",
			},
		],
		[
			"seedance-2-5",
			{
				default_without_video: "10.7e-6",
				default_with_video: "6.4e-6",
				"1080p_without_video": "11.7e-6",
				"1080p_with_video": "7e-6",
				"4k_without_video": "4.7e-6",
				"4k_with_video": "2.9e-6",
			},
		],
		[
			"seedance-2-5-flash",
			{ default_without_video: "7e-6", default_with_video: "4.3e-6" },
		],
		[
			"seedance-2-0",
			{
				default_without_video: "7e-6",
				default_with_video: "4.3e-6",
				"1080p_without_video": "7.7e-6",
				"1080p_with_video": "4.7e-6",
				"4k_without_video": "4e-6",
				"4k_with_video": "2.4e-6",
			},
		],
		[
			"seedance-2-0-fast",
			{ default_without_video: "5.6e-6", default_with_video: "3.3e-6" },
		],
		[
			"seedance-2-0-mini",
			{ default_without_video: "3.5e-6", default_with_video: "2.1e-6" },
		],
		["seedance-1-5-pro", { default_audio: "2.4e-6", default_video: "1.2e-6" }],
	])("declares exact token rates for %s", (id, prices) => {
		expect(mapping(id as string).videoOutputPrice).toEqual(prices);
	});

	test("keeps per-second figures as unrounded no-video estimates", () => {
		// Tokens per second at 24 fps: 1280x720, 1920x1080, 3840x2160 / 1024.
		expect(mapping("seedance-2-6").perSecondPrice).toEqual({
			default_audio: "0.25272",
			default_video: "0.25272",
			"1080p_audio": "0.62208",
			"1080p_video": "0.62208",
			"4k_audio": "1.01088",
			"4k_video": "1.01088",
		});
		expect(mapping("seedance-2-6-flash").perSecondPrice).toEqual({
			default_audio: "0.10152",
			default_video: "0.10152",
			"1080p_audio": "0.20412",
			"1080p_video": "0.20412",
		});
		expect(mapping("seedance-2-5").perSecondPrice).toMatchObject({
			default_audio: "0.23112",
			"480p_audio": "0.10280025",
			"1080p_audio": "0.56862",
			"4k_audio": "0.91368",
		});
		// Tokens per second: 864x496 (2.0 series 480p) and 3840x2160 at 24 fps.
		expect(mapping("seedance-2-0").perSecondPrice).toMatchObject({
			"480p_audio": "0.070308",
			"1080p_audio": "0.37422",
			"4k_audio": "0.7776",
		});
		expect(mapping("seedance-2-0-fast").perSecondPrice).toEqual({
			default_audio: "0.12096",
			default_video: "0.12096",
			"480p_audio": "0.0562464",
			"480p_video": "0.0562464",
		});
		expect(mapping("seedance-2-0-mini").perSecondPrice?.["480p_audio"]).toBe(
			"0.035154",
		);
		expect(mapping("seedance-1-5-pro").perSecondPrice?.["1080p_audio"]).toBe(
			"0.11664",
		);
	});

	test("retires Seedance 1.5 Pro on the announced date", () => {
		expect(mapping("seedance-1-5-pro").deactivatedAt).toEqual(
			new Date("2026-11-11T09:00:00Z"),
		);
	});
});

// BytePlus Seedance 2.x limits: resolutions per model, six ratios each.
describe("Seedance 2.x capabilities", () => {
	test.each([
		["seedance-2-6", 30, ["720p", "1080p", "4k"]],
		["seedance-2-6-flash", 10, ["720p", "1080p"]],
		["seedance-2-5", 30, ["480p", "720p", "1080p", "4k"]],
		["seedance-2-5-flash", 10, ["480p", "720p"]],
		["seedance-2-0", 9, ["480p", "720p", "1080p", "4k"]],
		["seedance-2-0-fast", 9, ["480p", "720p"]],
		["seedance-2-0-mini", 9, ["480p", "720p"]],
	] as const)("%s", (id, maxInputImages, resolutions) => {
		const provider = mapping(id);
		expect(provider.maxInputImages).toBe(maxInputImages);
		const sizes = provider.supportedVideoSizes ?? [];
		const firstSizes = {
			"480p": [
				"854x480",
				"480x854",
				"752x560",
				"640x640",
				"560x752",
				"992x432",
			],
			"720p": ["1280x720", "720x1280", "1112x834", "960x960", "834x1112"],
			"1080p": ["1920x1080", "1080x1920", "1664x1248", "1440x1440"],
			"4k": ["3840x2160", "2160x3840", "3326x2494", "2880x2880", "4398x1886"],
		};
		for (const [resolution, expected] of Object.entries(firstSizes)) {
			const offered = (resolutions as readonly string[]).includes(resolution);
			for (const size of expected) {
				expect(sizes.includes(size), `${id} ${size}`).toBe(offered);
			}
		}
	});
});

// The worker falls back to the per-second list price when usage never arrives.
test("every ByteDance video mapping declares token billing and a list-price fallback", () => {
	const definitions: readonly ModelDefinition[] = bytedanceModels;
	for (const model of definitions) {
		if (!model.output?.includes("video")) {
			continue;
		}
		for (const provider of model.providers) {
			expect(provider.videoOutputPrice).toBeDefined();
			expect(provider.perSecondPrice).toBeDefined();
		}
	}
});
