import { describe, expect, test } from "vitest";

import { models as catalogueModels } from "@llmgateway/models";

import {
	estimateVideoCostUsd,
	estimateVideoSelectionCostUsd,
	findVideoSize,
	getGoogleAiStudioVideoFileName,
	getSupportedVideoRequestOptions,
	getVideoOrientations,
	getVideoResolutions,
	getVideoSizeLabel,
	isMinimaxV2VideoModel,
	mergeVideoModelResults,
	parseGoogleAiStudioFileName,
	supportsVideoFrameInput,
	supportsVideoEndFrameInput,
	supportsVideoReferenceInput,
	supportsVideoReferenceVideoInput,
	estimateVideoInputDurationSeconds,
	supportsVideoReferenceAudioInput,
	supportsVideoReasoningEffort,
} from "./video-generation-config.js";

import type {
	VideoCatalogMapping,
	VideoCatalogModel,
	VideoModelResultSnapshot,
	VideoSize,
} from "./video-generation-config.js";
import type { ModelDefinition, ProviderModelMapping } from "@llmgateway/models";

const mapping: VideoCatalogMapping = {
	modelId: "veo-3.1-generate-preview",
	providerId: "google-vertex",
	region: "us",
	status: "active",
	deactivatedAt: null,
	supportedVideoSizes: ["1280x720"],
	supportedVideoDurationsSeconds: [4, 8],
	supportedVideoDurationsSecondsImageToVideo: [4, 8],
};

describe("video provider selection", () => {
	test("uses only the pinned region's constraints", () => {
		const model: VideoCatalogModel = {
			id: mapping.modelId,
			mappings: [
				mapping,
				{
					...mapping,
					region: "eu",
					supportedVideoSizes: ["1920x1080"],
					supportedVideoDurationsSeconds: [8],
				},
			],
		};
		expect(
			getSupportedVideoRequestOptions(
				[model],
				["google-vertex/veo-3.1-generate-preview:us"],
				"none",
			),
		).toEqual({ sizes: ["1280x720"], durations: [4, 8] });
		expect(
			supportsVideoFrameInput("google-vertex/veo-3.1-generate-preview:us"),
		).toBe(true);
	});

	test("does not offer requests supported only by retired mappings", () => {
		const model: VideoCatalogModel = {
			id: mapping.modelId,
			mappings: [
				{ ...mapping, status: "inactive" },
				{ ...mapping, deactivatedAt: "2000-01-01" },
			],
		};
		expect(
			getSupportedVideoRequestOptions([model], [mapping.modelId], "none"),
		).toEqual({ sizes: [], durations: [] });
	});
	test("offers every MiniMax H3 Max size and duration", () => {
		const model: VideoCatalogModel = {
			id: "minimax-h3-max",
			mappings: [
				{
					modelId: "minimax-h3-max",
					providerId: "minimax",
					status: "active",
					deactivatedAt: null,
					supportedVideoSizes: [
						"848x480",
						"854x480",
						"480x854",
						"1366x768",
						"768x1366",
					],
					supportedVideoDurationsSeconds: [
						5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
					],
					supportedVideoDurationsSecondsImageToVideo: null,
				},
			],
		};
		expect(
			getSupportedVideoRequestOptions([model], ["minimax-h3-max"], "frames"),
		).toEqual({
			sizes: ["848x480", "854x480", "480x854", "1366x768", "768x1366"],
			durations: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
		});
	});

	test("offers ending frames only when the provider accepts them", () => {
		expect(supportsVideoEndFrameInput("xai/grok-imagine-video-1-5")).toBe(
			false,
		);
		expect(supportsVideoEndFrameInput("minimax/minimax-hailuo-2-3")).toBe(
			false,
		);
		expect(supportsVideoEndFrameInput("minimax/minimax-h3-max")).toBe(true);
		expect(
			supportsVideoEndFrameInput("google-vertex/veo-3.1-generate-preview:us"),
		).toBe(true);
	});
});

describe("FLUX 3 Max", () => {
	const sizes: VideoSize[] = ["1280x720", "720x1280", "1920x1080", "1080x1920"];
	const durations = Array.from({ length: 16 }, (_, i) => i + 5);
	const flux: VideoCatalogModel = {
		id: "flux-3-max",
		mappings: [
			{
				...mapping,
				modelId: "flux-3-max",
				providerId: "fal-ai",
				supportedVideoSizes: sizes,
				supportedVideoDurationsSeconds: durations,
				supportedVideoDurationsSecondsImageToVideo: null,
			},
		],
	};

	test.each(["flux-3-max", "fal-ai/flux-3-max", "fal-ai/flux-3-max:us"])(
		"offers text and frame menus for %s",
		(modelId) => {
			for (const mode of ["none", "frames"] as const) {
				expect(
					getSupportedVideoRequestOptions([flux], [modelId], mode),
				).toEqual({ sizes, durations });
			}
			expect(getVideoResolutions(sizes)).toEqual(["720p", "1080p"]);
			for (const resolution of ["720p", "1080p"] as const) {
				expect(getVideoOrientations(sizes, resolution)).toEqual([
					"landscape",
					"portrait",
				]);
			}
			expect(supportsVideoFrameInput(modelId)).toBe(true);
			expect(supportsVideoEndFrameInput(modelId)).toBe(true);
			expect(supportsVideoReasoningEffort(modelId)).toBe(true);
			expect(supportsVideoReferenceInput(modelId)).toBe(false);
			expect(supportsVideoReferenceVideoInput(modelId)).toBe(false);
			expect(supportsVideoReferenceAudioInput(modelId)).toBe(false);
			expect(
				getSupportedVideoRequestOptions([flux], [modelId], "reference"),
			).toEqual({ sizes: [], durations: [] });
		},
	);

	test("matches canonical root and provider, never upstream ids", () => {
		for (const modelId of [
			"openai/flux-3-max",
			"fal-ai/blackforestlabs/flux-3-max",
			"fal-ai/other",
		]) {
			expect(supportsVideoFrameInput(modelId)).toBe(false);
			expect(supportsVideoEndFrameInput(modelId)).toBe(false);
			expect(supportsVideoReasoningEffort(modelId)).toBe(false);
		}
		for (const overrides of [{ providerId: "openai" }, { modelId: "other" }]) {
			const model = {
				...flux,
				mappings: [{ ...flux.mappings[0], ...overrides }],
			};
			expect(
				getSupportedVideoRequestOptions([model], [flux.id], "frames"),
			).toEqual({ sizes: [], durations: [] });
		}
	});
});

describe("Alibaba Wan 3.0", () => {
	const sizes: VideoSize[] = [
		"854x480",
		"480x854",
		"1280x720",
		"720x1280",
		"1920x1080",
		"1080x1920",
	];
	const durations = Array.from({ length: 29 }, (_, i) => i + 2);
	const wan = (modelId: string): VideoCatalogModel => ({
		id: modelId,
		mappings: [
			{
				...mapping,
				modelId,
				providerId: "alibaba",
				supportedVideoSizes: sizes,
				supportedVideoDurationsSeconds: durations,
				supportedVideoDurationsSecondsImageToVideo: null,
			},
		],
	});

	test.each(["wan-3-0-video", "alibaba/wan-3-0-video-prime"])(
		"offers text, frame and reference image menus for %s",
		(modelId) => {
			const model = wan(modelId.replace("alibaba/", ""));
			for (const mode of ["none", "frames", "reference"] as const) {
				expect(
					getSupportedVideoRequestOptions([model], [modelId], mode).sizes,
				).toEqual(sizes);
			}
			expect(supportsVideoFrameInput(modelId)).toBe(true);
			expect(supportsVideoEndFrameInput(modelId)).toBe(true);
			expect(supportsVideoReferenceInput(modelId)).toBe(true);
			expect(supportsVideoReferenceVideoInput(modelId)).toBe(false);
			expect(supportsVideoReferenceAudioInput(modelId)).toBe(false);
		},
	);

	test.each(["alibaba/happywan", "happywan-prime"])(
		"offers HappyWan the Wan 3.0 inputs for %s",
		(modelId) => {
			expect(supportsVideoFrameInput(modelId)).toBe(true);
			expect(supportsVideoEndFrameInput(modelId)).toBe(true);
			expect(supportsVideoReferenceInput(modelId)).toBe(true);
		},
	);

	test("offers HappyHorse a first frame and reference images only", () => {
		const model = wan("happyhorse-1-1");
		for (const mode of ["none", "frames", "reference"] as const) {
			expect(
				getSupportedVideoRequestOptions([model], ["happyhorse-1-1"], mode)
					.sizes,
			).toEqual(sizes);
		}
		expect(supportsVideoFrameInput("alibaba/happyhorse-1-1")).toBe(true);
		expect(supportsVideoEndFrameInput("alibaba/happyhorse-1-1")).toBe(false);
		expect(supportsVideoReferenceInput("happyhorse-1-0")).toBe(true);
		expect(supportsVideoReferenceVideoInput("happyhorse-1-0")).toBe(false);
	});

	test.each(["meta/muse-video-2.0", "muse-video-2.0"])(
		"offers Muse Video reference images and audio but no frames for %s",
		(modelId) => {
			expect(supportsVideoFrameInput(modelId)).toBe(false);
			expect(supportsVideoReferenceInput(modelId)).toBe(true);
			expect(supportsVideoReferenceAudioInput(modelId)).toBe(true);
			expect(supportsVideoReferenceVideoInput(modelId)).toBe(false);

			const model: VideoCatalogModel = {
				id: "muse-video-2.0",
				mappings: [
					{
						...mapping,
						modelId: "muse-video-2.0",
						providerId: "meta",
						supportedVideoSizes: ["1280x720", "720x1280"],
						supportedVideoDurationsSeconds: [4, 10, 30],
						supportedVideoDurationsSecondsImageToVideo: null,
					},
				],
			};
			const options = (mode: "none" | "frames" | "reference") =>
				getSupportedVideoRequestOptions([model], [modelId], mode);
			for (const mode of ["none", "reference"] as const) {
				expect(options(mode).sizes).toEqual(["1280x720", "720x1280"]);
				expect(options(mode).durations).toEqual([4, 10, 30]);
			}
			expect(options("frames").sizes).toEqual([]);
		},
	);

	test("keeps Wan 2.6 text-only", () => {
		expect(supportsVideoFrameInput("alibaba/wan-2-6-t2v")).toBe(false);
		expect(supportsVideoReferenceInput("alibaba/wan-2-6-t2v")).toBe(false);
		expect(
			getSupportedVideoRequestOptions(
				[wan("wan-2-6-t2v")],
				["wan-2-6-t2v"],
				"frames",
			),
		).toEqual({ sizes: [], durations: [] });
	});
});

describe("video size options", () => {
	const sizes: VideoSize[] = ["854x480", "848x480", "1280x720", "1080x1920"];

	test("lists resolutions and orientations offered by the sizes", () => {
		expect(getVideoResolutions(sizes)).toEqual(["480p", "720p", "1080p"]);
		expect(getVideoOrientations(sizes, "480p")).toEqual(["landscape"]);
		expect(getVideoOrientations(sizes, "1080p")).toEqual(["portrait"]);
		expect(getVideoOrientations(sizes, "4k")).toEqual([]);
	});

	test("prefers the canonical size when several share a resolution", () => {
		expect(findVideoSize(sizes, "480p", "landscape")).toBe("848x480");
		expect(findVideoSize(["854x480"], "480p", "landscape")).toBe("854x480");
		expect(findVideoSize(sizes, "720p", "portrait")).toBeUndefined();
	});
});

describe("540p, 2K, KLING 3.0 Omni, Luma Ray, and MiniMax H3", () => {
	test("orders and labels the new resolutions", () => {
		expect(
			getVideoResolutions(["2560x1440", "960x540", "1920x1080", "3840x2160"]),
		).toEqual(["540p", "1080p", "2k", "4k"]);
		expect(getVideoSizeLabel("1440x2560")).toBe("2K Portrait");
		expect(getVideoSizeLabel("960x540")).toBe("540p Landscape");
		expect(findVideoSize(["1366x768", "2560x1440"], "2k", "landscape")).toBe(
			"2560x1440",
		);
	});

	test("routes MiniMax H3 through the v2 API with frames", () => {
		expect(isMinimaxV2VideoModel("MiniMax-H3")).toBe(true);
		expect(supportsVideoFrameInput("minimax/minimax-h3")).toBe(true);
		expect(supportsVideoEndFrameInput("minimax/minimax-h3")).toBe(true);
	});

	test("enables frames and references on KLING 3.0 Omni and frames on Luma Ray", () => {
		expect(supportsVideoFrameInput("atlascloud/kling-v3-0-omni")).toBe(true);
		expect(supportsVideoReferenceInput("atlascloud/kling-v3-0-omni")).toBe(
			true,
		);
		expect(supportsVideoReferenceVideoInput("atlascloud/kling-v3-0-omni")).toBe(
			true,
		);
		expect(supportsVideoFrameInput("atlascloud/luma-ray-3-2")).toBe(true);
		expect(supportsVideoEndFrameInput("atlascloud/luma-ray-3-2")).toBe(true);
		expect(supportsVideoReferenceInput("atlascloud/luma-ray-3-2")).toBe(false);
		expect(supportsVideoReferenceInput("atlascloud/kling-v3-0")).toBe(false);
	});
});

describe("Gemini Omni 1.2 Flash", () => {
	const omni: VideoCatalogModel = {
		id: "gemini-omni-1.2-flash",
		mappings: [
			{
				modelId: "gemini-omni-1.2-flash",
				providerId: "google-ai-studio",
				status: "active",
				deactivatedAt: null,
				perSecondPrice: { "360p": "0.023172", "720p": "0.069504" },
				supportedVideoSizes: ["640x360", "1280x720"],
				supportedVideoDurationsSeconds: [
					3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
				],
				supportedVideoDurationsSecondsImageToVideo: [3, 4, 5, 6, 7, 8, 9, 10],
			},
		],
	};

	test("caps frame durations at 10 seconds and allows every input mode", () => {
		expect(
			getSupportedVideoRequestOptions([omni], [omni.id], "none").durations,
		).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
		expect(
			getSupportedVideoRequestOptions([omni], [omni.id], "frames").durations,
		).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
		const modelId = "google-ai-studio/gemini-omni-1.2-flash";
		expect(supportsVideoFrameInput(modelId)).toBe(true);
		expect(supportsVideoEndFrameInput(modelId)).toBe(true);
		expect(supportsVideoReferenceInput(modelId)).toBe(true);
		expect(supportsVideoReferenceVideoInput(modelId)).toBe(true);
		expect(supportsVideoReferenceAudioInput(modelId)).toBe(false);
		expect(
			supportsVideoReferenceInput("google-vertex/gemini-omni-1.2-flash"),
		).toBe(false);
		expect(estimateVideoCostUsd(omni.mappings[0], "720p", 10, 0)).toBe(0.69504);
	});
});

describe("Gemini Omni 1.1 Flash", () => {
	const omni: VideoCatalogModel = {
		id: "gemini-omni-1.1-flash",
		mappings: [
			{
				modelId: "gemini-omni-1.1-flash",
				providerId: "google-ai-studio",
				status: "active",
				deactivatedAt: null,
				perSecondPrice: { "360p": "0.0337925", "720p": "0.10136" },
				supportedVideoSizes: ["640x360", "360x640", "1280x720", "720x1280"],
				supportedVideoDurationsSeconds: [3, 4, 5, 6, 7, 8, 9, 10],
				supportedVideoDurationsSecondsImageToVideo: null,
			},
		],
	};

	test("offers 360p, 3s, frame and reference inputs", () => {
		expect(getSupportedVideoRequestOptions([omni], [omni.id], "none")).toEqual({
			sizes: ["640x360", "360x640", "1280x720", "720x1280"],
			durations: [3, 4, 5, 6, 7, 8, 9, 10],
		});
		expect(getVideoResolutions(["640x360", "1280x720"])).toEqual([
			"360p",
			"720p",
		]);
		const modelId = "google-ai-studio/gemini-omni-1.1-flash";
		expect(supportsVideoFrameInput(modelId)).toBe(true);
		expect(supportsVideoEndFrameInput(modelId)).toBe(true);
		expect(supportsVideoReferenceInput(modelId)).toBe(true);
		expect(supportsVideoReferenceVideoInput(modelId)).toBe(true);
		expect(
			supportsVideoReferenceInput("google-vertex/gemini-omni-1.1-flash"),
		).toBe(false);
		expect(
			getSupportedVideoRequestOptions([omni], [omni.id], "reference").durations,
		).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
		expect(
			getSupportedVideoRequestOptions([omni], [omni.id], "frames").sizes,
		).toEqual(["640x360", "360x640", "1280x720", "720x1280"]);
	});

	test("estimates the per-second rate for the resolution", () => {
		expect(estimateVideoCostUsd(omni.mappings[0], "360p", 10, 0)).toBe(
			0.337925,
		);
	});

	test("parses Files API names from output URIs", () => {
		expect(
			parseGoogleAiStudioFileName(
				"https://generativelanguage.googleapis.com/v1beta/files/gr2lbpezqjqc:download?alt=media",
			),
		).toBe("files/gr2lbpezqjqc");
		expect(parseGoogleAiStudioFileName("https://example.com/video.mp4")).toBe(
			null,
		);
		expect(
			getGoogleAiStudioVideoFileName([
				null,
				{ google_ai_studio_file_name: "files/../x" },
				{ google_ai_studio_file_name: "files/abc123" },
			]),
		).toBe("files/abc123");
	});
});

describe("video cost estimate", () => {
	test("prices the audio rate for the resolution plus input images", () => {
		expect(
			estimateVideoCostUsd(
				{
					perSecondPrice: {
						default_audio: "0.4",
						default_video: "0.2",
						"4k_audio": "0.6",
						"4k_video": "0.4",
					},
				},
				"4k",
				8,
				0,
			),
		).toBe(4.8);
		expect(
			estimateVideoCostUsd(
				{
					perSecondPrice: { "480p": "0.08", "720p": "0.14", default: "0.14" },
					imageInputPrice: "0.01",
				},
				"480p",
				6,
				1,
			),
		).toBe(0.49);
	});

	test("falls back to the highest per-second rate, then the request price", () => {
		expect(
			estimateVideoCostUsd(
				{ perSecondPrice: { "720p": "0.1", "1080p": "0.3" } },
				"4k",
				4,
				0,
			),
		).toBe(1.2);
		expect(estimateVideoCostUsd({ requestPrice: "0.5" }, "720p", 4, 0)).toBe(
			0.5,
		);
		expect(estimateVideoCostUsd({}, "720p", 4, 0)).toBe(0);
	});

	test("sums each selected model at its priciest eligible mapping", () => {
		const cheap: VideoCatalogMapping = {
			...mapping,
			perSecondPrice: { default_audio: "0.1" },
		};
		const pricey: VideoCatalogMapping = {
			...mapping,
			region: "eu",
			perSecondPrice: { default_audio: "0.4" },
		};
		const model: VideoCatalogModel = {
			id: mapping.modelId,
			mappings: [cheap, pricey],
		};
		expect(
			estimateVideoSelectionCostUsd(
				[model],
				[mapping.modelId, "google-vertex/veo-3.1-generate-preview:us"],
				"none",
				"1280x720",
				4,
				0,
			),
		).toBe(2);
		expect(
			estimateVideoSelectionCostUsd(
				[{ id: mapping.modelId, mappings: [mapping] }],
				[mapping.modelId],
				"none",
				"1280x720",
				4,
				0,
			),
		).toBeNull();
		expect(
			estimateVideoSelectionCostUsd(
				[model],
				["unknown"],
				"none",
				"1280x720",
				4,
				0,
			),
		).toBeNull();
	});
});

describe("mergeVideoModelResults", () => {
	const pending: VideoModelResultSnapshot = {
		modelId: "a",
		jobId: "job_a",
		videoUrl: null,
	};
	const finished: VideoModelResultSnapshot = {
		...pending,
		videoUrl: "/api/video/job_a/content",
	};
	const failed: VideoModelResultSnapshot = { ...pending, error: "boom" };

	test("keeps settled results over stale pending snapshots", () => {
		expect(mergeVideoModelResults([finished], [pending])).toEqual([finished]);
		expect(mergeVideoModelResults([failed], [pending])).toEqual([failed]);
		expect(
			mergeVideoModelResults([pending], [{ ...pending, jobId: null }]),
		).toEqual([pending]);
	});

	test("takes newer results and matches models by position first", () => {
		expect(mergeVideoModelResults([pending], [finished])).toEqual([finished]);
		expect(
			mergeVideoModelResults([finished, pending], [pending, finished]),
		).toEqual([finished, finished]);
		expect(
			mergeVideoModelResults([], [{ modelId: "b", videoUrl: null }]),
		).toEqual([{ modelId: "b", videoUrl: null }]);
	});
});

describe("Seedance reference video estimates", () => {
	test("reserves the input-duration upper bound, rounded up", () => {
		expect(
			estimateVideoCostUsd(
				{ perSecondPrice: { default_audio: "0.23112" } },
				"720p",
				5,
				0,
				30,
			),
		).toBe(8.0892);
		expect(
			estimateVideoCostUsd(
				{ perSecondPrice: { "480p_audio": "0.10280025" } },
				"480p",
				5,
				0,
			),
		).toBe(0.514002);
	});

	test("uses the same bounds in preview and gateway", () => {
		expect(
			estimateVideoInputDurationSeconds(
				{ providerId: "bytedance", supportedVideoDurationsSeconds: [4, 15] },
				true,
			),
		).toBe(15);
		expect(
			estimateVideoInputDurationSeconds(
				{ providerId: "bytedance", supportedVideoDurationsSeconds: [4, 30] },
				true,
			),
		).toBe(30);
		expect(
			estimateVideoInputDurationSeconds({ providerId: "bytedance" }, true),
		).toBe(30);
		expect(
			estimateVideoInputDurationSeconds(
				{ providerId: "bytedance", supportedVideoDurationsSeconds: [NaN, -1] },
				true,
			),
		).toBe(30);
		expect(
			estimateVideoInputDurationSeconds({ providerId: "bytedance" }, false),
		).toBe(0);
		expect(
			estimateVideoInputDurationSeconds(
				{ providerId: "google-ai-studio" },
				true,
			),
		).toBe(0);
	});

	test("includes reference videos in the selected-model preview", () => {
		const model: VideoCatalogModel = {
			id: "seedance-2-5",
			mappings: [
				{
					...mapping,
					modelId: "seedance-2-5",
					providerId: "bytedance",
					supportedVideoDurationsSeconds: [4, 5, 30],
					perSecondPrice: { default_audio: "0.23112" },
				},
			],
		};
		expect(
			estimateVideoSelectionCostUsd(
				[model],
				[model.id],
				"reference",
				"1280x720",
				5,
				0,
				1,
			),
		).toBe(8.0892);
		expect(
			estimateVideoSelectionCostUsd(
				[model],
				[model.id],
				"reference",
				"1280x720",
				5,
				0,
				0,
			),
		).toBe(1.1556);
	});
});

describe("frame input helpers match the catalogue", () => {
	const now = new Date();
	const mappings = (catalogueModels as readonly ModelDefinition[]).flatMap(
		(model) =>
			(model.providers as ProviderModelMapping[])
				.filter(
					(p) =>
						p.videoGenerations === true &&
						(!p.deactivatedAt || p.deactivatedAt > now),
				)
				.map((mapping) => ({
					key: `${mapping.providerId}/${model.id}`,
					mapping,
				})),
	);

	test.each(mappings)("$key", ({ key, mapping }) => {
		expect(supportsVideoFrameInput(key)).toBe(
			mapping.supportsVideoStartFrame === true,
		);
		expect(supportsVideoEndFrameInput(key)).toBe(
			mapping.supportsVideoEndFrame === true,
		);
	});
});
