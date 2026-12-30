import { describe, expect, test, vi } from "vitest";

import { models } from "@llmgateway/models";

import {
	pollVideoJob,
	getSupportedVideoDurationsForSelection,
	getSupportedVideoRequestOptions,
	getSupportedVideoSizesForSelection,
	getNormalizedVideoRequestSelection,
	isPendingVideoModel,
	getVideoReasoningRequestFields,
	getVideoResolutions,
	getVideoOrientations,
	requiresVideoLipSyncInputs,
	supportsVideoFrameInput,
	supportsVideoReferenceInput,
	supportsVideoReferenceVideoInput,
	supportsVideoReferenceAudioInput,
	videoContentUrl,
	supportsVideoEndFrameInput,
	animeShots,
	buildAnimePrompt,
} from "./video-gen";

import type { ApiModel, ApiModelProviderMapping } from "./fetch-models";
import type { VideoJob } from "./video-gen";

function makeMapping(
	overrides: Partial<ApiModelProviderMapping> = {},
): ApiModelProviderMapping {
	return {
		id: "mapping-1",
		createdAt: "2026-01-01T00:00:00Z",
		modelId: "veo-3.1-generate-preview",
		providerId: "google-vertex",
		externalId: "veo-3.1-generate-001",
		region: null,
		inputPrice: null,
		outputPrice: null,
		cachedInputPrice: null,
		cacheWriteInputPrice: null,
		cacheWriteInputPrice1h: null,
		imageInputPrice: null,
		imageOutputPrice: null,
		imageInputTokensByResolution: null,
		imageOutputTokensByResolution: null,
		inputAudioPrice: null,
		cachedInputAudioPrice: null,
		outputAudioPrice: null,
		requestPrice: null,
		inputAudioHourPrice: null,
		contextSize: 32768,
		maxOutput: 1,
		streaming: false,
		vision: null,
		audio: null,
		document: null,
		reasoning: null,
		reasoningEfforts: null,
		reasoningOutput: null,
		tools: null,
		jsonOutput: null,
		jsonOutputSchema: null,
		webSearch: null,
		realtime: null,
		realtimeProtocol: null,
		realtimeTranscription: null,
		realtimeTranscriptionTurnDetection: null,
		speechGenerations: null,
		supportedVoices: null,
		discount: null,
		stability: "beta",
		supportedParameters: null,
		supportedVideoSizes: [
			"1280x720",
			"720x1280",
			"1920x1080",
			"1080x1920",
			"3840x2160",
			"2160x3840",
		],
		supportedVideoDurationsSeconds: [4, 6, 8, 10],
		supportedVideoDurationsSecondsImageToVideo: [4, 6, 8],
		supportsVideoAudio: true,
		supportsVideoWithoutAudio: true,
		perSecondPrice: null,
		perImagePrice: null,
		perImagePriceByPixels: null,
		deprecatedAt: null,
		deactivatedAt: null,
		status: "active",
		...overrides,
	};
}

function makeModel(
	mappings: ApiModelProviderMapping[],
	id = "veo-3.1-generate-preview",
): ApiModel {
	return {
		id,
		createdAt: "2026-01-01T00:00:00Z",
		releasedAt: null,
		name: "Veo 3.1",
		aliases: null,
		description: null,
		family: "google",
		free: null,
		output: ["video"],
		imageInputRequired: null,
		stability: "beta",
		status: "active",
		mappings,
	};
}

describe("getSupportedVideoDurationsForSelection", () => {
	test("text-to-video allows duration 10 when supportedVideoDurationsSeconds includes it", () => {
		const model = makeModel([makeMapping()]);
		const durations = getSupportedVideoDurationsForSelection(
			[model],
			["veo-3.1-generate-preview"],
			"none",
			"1280x720",
		);
		expect(durations).toContain(10);
	});

	test("image-to-video (frames) excludes duration 10 when supportedVideoDurationsSecondsImageToVideo is [4,6,8]", () => {
		const model = makeModel([makeMapping()]);
		const durations = getSupportedVideoDurationsForSelection(
			[model],
			["veo-3.1-generate-preview"],
			"frames",
			"1280x720",
		);
		expect(durations).not.toContain(10);
		expect(durations).toEqual(expect.arrayContaining([4, 6, 8]));
	});

	test("image-to-video falls back to base durations when no image-to-video override is set", () => {
		const model = makeModel([
			makeMapping({ supportedVideoDurationsSecondsImageToVideo: null }),
		]);
		const durations = getSupportedVideoDurationsForSelection(
			[model],
			["veo-3.1-generate-preview"],
			"frames",
			"1280x720",
		);
		expect(durations).toContain(10);
	});
});

describe("getSupportedVideoRequestOptions", () => {
	test("frames mode excludes duration 10 but text mode includes it", () => {
		const model = makeModel([makeMapping()]);
		const models = [model];
		const selected = ["veo-3.1-generate-preview"];

		const framesOptions = getSupportedVideoRequestOptions(
			models,
			selected,
			"frames",
		);
		const textOptions = getSupportedVideoRequestOptions(
			models,
			selected,
			"none",
		);

		expect(framesOptions.durations).not.toContain(10);
		expect(textOptions.durations).toContain(10);
	});
});

describe("getNormalizedVideoRequestSelection", () => {
	test("snaps duration 10 to a valid duration when frames mode is active", () => {
		const model = makeModel([makeMapping()]);
		const result = getNormalizedVideoRequestSelection(
			[model],
			["veo-3.1-generate-preview"],
			"frames",
			"1280x720",
			10,
		);
		expect(result).toEqual({ size: "1280x720", duration: 8 });
	});

	test("keeps duration 10 when text mode is active", () => {
		const model = makeModel([makeMapping()]);
		const result = getNormalizedVideoRequestSelection(
			[model],
			["veo-3.1-generate-preview"],
			"none",
			"1280x720",
			10,
		);
		expect(result?.duration).toBe(10);
	});
});

describe("getSupportedVideoSizesForSelection", () => {
	test("sizes are unaffected by input mode change (no size override defined)", () => {
		const model = makeModel([makeMapping()]);
		const models = [model];
		const selected = ["veo-3.1-generate-preview"];

		const textSizes = getSupportedVideoSizesForSelection(
			models,
			selected,
			"none",
			8,
		);
		const frameSizes = getSupportedVideoSizesForSelection(
			models,
			selected,
			"frames",
			8,
		);

		expect(frameSizes).toEqual(textSizes);
	});
});

describe("Seedance 2.0 reference capabilities", () => {
	function makeSeedanceMapping(
		overrides: Partial<ApiModelProviderMapping> = {},
	): ApiModelProviderMapping {
		return makeMapping({
			modelId: "seedance-2-0",
			providerId: "bytedance",
			externalId: "dreamina-seedance-2-0-260128",
			supportedVideoSizes: ["1280x720", "720x1280", "1920x1080", "1080x1920"],
			supportedVideoDurationsSeconds: [5, 10],
			supportedVideoDurationsSecondsImageToVideo: null,
			...overrides,
		});
	}

	test("supportsVideoFrameInput is true for Seedance 2.0 bytedance", () => {
		expect(supportsVideoFrameInput("seedance-2-0")).toBe(true);
		expect(supportsVideoFrameInput("seedance-2-0-fast")).toBe(true);
		expect(supportsVideoFrameInput("bytedance/seedance-2-0")).toBe(true);
		expect(supportsVideoFrameInput("bytedance/seedance-2-0-fast")).toBe(true);
		expect(supportsVideoFrameInput("bytedance/seedance-1-5-pro")).toBe(false);
		expect(supportsVideoFrameInput("google-vertex/seedance-2-0")).toBe(false);
	});

	test("supportsVideoReferenceInput is true for Seedance 2.0", () => {
		expect(supportsVideoReferenceInput("seedance-2-0")).toBe(true);
		expect(supportsVideoReferenceInput("seedance-2-0-fast")).toBe(true);
		expect(supportsVideoReferenceInput("bytedance/seedance-2-0")).toBe(true);
		expect(supportsVideoReferenceInput("bytedance/seedance-1-5-pro")).toBe(
			false,
		);
	});

	test("supportsVideoReferenceVideoInput is restricted to Seedance 2.0 bytedance", () => {
		expect(supportsVideoReferenceVideoInput("seedance-2-0")).toBe(true);
		expect(
			supportsVideoReferenceVideoInput("bytedance/seedance-2-0-fast"),
		).toBe(true);
		expect(supportsVideoReferenceVideoInput("google-vertex/seedance-2-0")).toBe(
			false,
		);
		expect(supportsVideoReferenceVideoInput("veo-3.1-generate-preview")).toBe(
			false,
		);
	});

	test("supportsVideoReferenceAudioInput is restricted to Seedance 2.0 bytedance", () => {
		expect(supportsVideoReferenceAudioInput("seedance-2-0")).toBe(true);
		expect(
			supportsVideoReferenceAudioInput("bytedance/seedance-2-0-fast"),
		).toBe(true);
		expect(supportsVideoReferenceAudioInput("google-vertex/seedance-2-0")).toBe(
			false,
		);
		expect(supportsVideoReferenceAudioInput("veo-3.1-generate-preview")).toBe(
			false,
		);
	});

	test("reference mode is supported for Seedance 2.0 mappings", () => {
		const model = makeModel([makeSeedanceMapping()], "seedance-2-0");
		const options = getSupportedVideoRequestOptions(
			[model],
			["seedance-2-0"],
			"reference",
		);

		expect(options.sizes).toContain("1280x720");
		expect(options.sizes).toContain("1920x1080");
		expect(options.durations).toContain(10);
	});

	test("reference mode is rejected for non-2.0 bytedance models", () => {
		const model = makeModel(
			[makeSeedanceMapping({ modelId: "seedance-1-5-pro" })],
			"seedance-1-5-pro",
		);
		const options = getSupportedVideoRequestOptions(
			[model],
			["seedance-1-5-pro"],
			"reference",
		);

		expect(options.sizes).toHaveLength(0);
		expect(options.durations).toHaveLength(0);
	});

	test("VEED Fabric takes reference image and audio inputs on AtlasCloud only", () => {
		for (const modelId of [
			"veed-fabric-1-0",
			"atlascloud/veed-fabric-1-0-fast",
		]) {
			expect(requiresVideoLipSyncInputs(modelId)).toBe(true);
			expect(supportsVideoReferenceInput(modelId)).toBe(true);
			expect(supportsVideoReferenceAudioInput(modelId)).toBe(true);
			expect(supportsVideoReferenceVideoInput(modelId)).toBe(false);
			expect(supportsVideoFrameInput(modelId)).toBe(false);
		}
		expect(supportsVideoReferenceAudioInput("bytedance/veed-fabric-1-0")).toBe(
			false,
		);
		expect(requiresVideoLipSyncInputs("seedance-2-0")).toBe(false);

		const model = makeModel(
			[
				makeMapping({
					modelId: "veed-fabric-1-0",
					providerId: "atlascloud",
					externalId: "veed/fabric-1.0",
					supportedVideoSizes: ["854x480", "480x854", "1280x720", "720x1280"],
					supportedVideoDurationsSeconds: null,
					supportedVideoDurationsSecondsImageToVideo: null,
					supportsVideoWithoutAudio: false,
				}),
			],
			"veed-fabric-1-0",
		);
		expect(
			getSupportedVideoRequestOptions([model], ["veed-fabric-1-0"], "reference")
				.sizes,
		).toEqual(["854x480", "480x854", "1280x720", "720x1280"]);
		expect(
			getSupportedVideoRequestOptions([model], ["veed-fabric-1-0"], "frames")
				.sizes,
		).toHaveLength(0);
	});

	test("Seedance 2.5 gets the same reference/frame capabilities as Seedance 2.0", () => {
		expect(supportsVideoFrameInput("seedance-2-5")).toBe(true);
		expect(supportsVideoFrameInput("bytedance/seedance-2-5")).toBe(true);
		expect(supportsVideoReferenceInput("bytedance/seedance-2-5")).toBe(true);
		expect(supportsVideoReferenceVideoInput("bytedance/seedance-2-5")).toBe(
			true,
		);
		expect(supportsVideoReferenceAudioInput("bytedance/seedance-2-5")).toBe(
			true,
		);
		expect(supportsVideoFrameInput("google-vertex/seedance-2-5")).toBe(false);
	});

	test("Seedance 2.5 Flash gets the Seedance 2.x reference/frame capabilities", () => {
		expect(supportsVideoFrameInput("bytedance/seedance-2-5-flash")).toBe(true);
		expect(supportsVideoReferenceInput("bytedance/seedance-2-5-flash")).toBe(
			true,
		);
		expect(
			supportsVideoReferenceVideoInput("bytedance/seedance-2-5-flash"),
		).toBe(true);
		expect(
			supportsVideoReferenceAudioInput("bytedance/seedance-2-5-flash"),
		).toBe(true);
	});

	test("Seedance 2.6 gets the Seedance 2.x reference/frame capabilities", () => {
		expect(supportsVideoFrameInput("bytedance/seedance-2-6")).toBe(true);
		expect(supportsVideoFrameInput("bytedance/seedance-2-6-flash")).toBe(true);
		expect(supportsVideoReferenceInput("bytedance/seedance-2-6-flash")).toBe(
			true,
		);
		expect(supportsVideoReferenceInput("bytedance/seedance-2-6")).toBe(true);
		expect(supportsVideoReferenceVideoInput("bytedance/seedance-2-6")).toBe(
			true,
		);
		expect(supportsVideoReferenceAudioInput("bytedance/seedance-2-6")).toBe(
			true,
		);
	});

	test("Seedance 2.5 offers 480p and durations beyond 15s", () => {
		const model = makeModel(
			[
				makeSeedanceMapping({
					modelId: "seedance-2-5",
					externalId: "dreamina-seedance-2-5-260628",
					supportedVideoSizes: ["848x480", "1280x720", "1920x1080"],
					supportedVideoDurationsSeconds: [4, 8, 15, 20, 30],
				}),
			],
			"seedance-2-5",
		);
		const options = getSupportedVideoRequestOptions(
			[model],
			["seedance-2-5"],
			"none",
		);

		expect(options.sizes).toContain("848x480");
		expect(options.sizes).not.toContain("3840x2160");
		expect(options.durations).toContain(30);
		expect(options.durations).not.toContain(5);
	});

	test("frame mode keeps size/duration options for Seedance 2.0", () => {
		const model = makeModel([makeSeedanceMapping()], "seedance-2-0");
		const options = getSupportedVideoRequestOptions(
			[model],
			["seedance-2-0"],
			"frames",
		);

		expect(options.sizes).toContain("1280x720");
		expect(options.sizes).toContain("1920x1080");
		expect(options.durations).toContain(10);
	});

	test("frame mode is rejected for non-2.0 bytedance models", () => {
		const model = makeModel(
			[makeSeedanceMapping({ modelId: "seedance-1-5-pro" })],
			"seedance-1-5-pro",
		);
		const options = getSupportedVideoRequestOptions(
			[model],
			["seedance-1-5-pro"],
			"frames",
		);

		expect(options.sizes).toHaveLength(0);
		expect(options.durations).toHaveLength(0);
	});
});

describe("AtlasCloud KLING v3.0 frame capabilities", () => {
	function makeAtlasCloudKlingMapping(
		overrides: Partial<ApiModelProviderMapping> = {},
	): ApiModelProviderMapping {
		return makeMapping({
			modelId: "kling-v3-0",
			providerId: "atlascloud",
			externalId: "kwaivgi/kling-v3.0",
			supportedVideoSizes: [
				"1280x720",
				"720x1280",
				"1920x1080",
				"1080x1920",
				"3840x2160",
				"2160x3840",
			],
			supportedVideoDurationsSeconds: [5, 10],
			supportedVideoDurationsSecondsImageToVideo: null,
			...overrides,
		});
	}

	test("supportsVideoFrameInput is true for AtlasCloud Kling", () => {
		expect(supportsVideoFrameInput("kling-v3-0")).toBe(true);
		expect(supportsVideoFrameInput("kling-v3-0-pro")).toBe(true);
		expect(supportsVideoFrameInput("kling-v3-0-turbo")).toBe(true);
		expect(supportsVideoFrameInput("atlascloud/kling-v3-0")).toBe(true);
		expect(supportsVideoFrameInput("atlascloud/kling-v3-0-pro")).toBe(true);
		expect(supportsVideoFrameInput("atlascloud/kling-v3-0-turbo")).toBe(true);
		expect(supportsVideoFrameInput("openai/kling-v3-0")).toBe(false);
	});

	test("frame mode keeps AtlasCloud Kling 5s and 10s options", () => {
		const model = makeModel([makeAtlasCloudKlingMapping()], "kling-v3-0");
		const options = getSupportedVideoRequestOptions(
			[model],
			["kling-v3-0"],
			"frames",
		);

		expect(options.sizes).toContain("1280x720");
		expect(options.sizes).toContain("3840x2160");
		expect(options.durations).toEqual([5, 10]);
	});

	test("frame mode does not offer 4K for AtlasCloud Kling Turbo", () => {
		const model = makeModel(
			[
				makeAtlasCloudKlingMapping({
					modelId: "kling-v3-0-turbo",
					externalId: "kwaivgi/kling-v3.0-turbo",
					supportedVideoSizes: [
						"1280x720",
						"720x1280",
						"1920x1080",
						"1080x1920",
					],
				}),
			],
			"kling-v3-0-turbo",
		);
		const options = getSupportedVideoRequestOptions(
			[model],
			["kling-v3-0-turbo"],
			"frames",
		);

		expect(options.sizes).toContain("1920x1080");
		expect(options.sizes).not.toContain("3840x2160");
		expect(options.sizes).not.toContain("2160x3840");
		expect(options.durations).toEqual([5, 10]);
	});
});

describe("Grok Imagine Video 1.5 capabilities", () => {
	test("supportsVideoFrameInput is true for grok-imagine-video-1-5", () => {
		expect(supportsVideoFrameInput("grok-imagine-video-1-5")).toBe(true);
		expect(supportsVideoFrameInput("xai/grok-imagine-video-1-5")).toBe(true);
	});

	test("supportsVideoFrameInput is true for grok-imagine-video-1-5-preview", () => {
		expect(supportsVideoFrameInput("grok-imagine-video-1-5-preview")).toBe(
			true,
		);
		expect(supportsVideoFrameInput("xai/grok-imagine-video-1-5-preview")).toBe(
			true,
		);
		expect(supportsVideoFrameInput("grok-imagine-video-1.5-preview")).toBe(
			true,
		);
		expect(supportsVideoFrameInput("xai/grok-imagine-video-1.5-preview")).toBe(
			true,
		);
	});
});

describe("FLUX 3 Max studio options", () => {
	const sizes = ["1280x720", "720x1280", "1920x1080", "1080x1920"];
	const durations = Array.from({ length: 16 }, (_, i) => i + 5);
	const model = makeModel(
		[
			makeMapping({
				modelId: "flux-3-max",
				providerId: "fal-ai",
				externalId: "blackforestlabs/flux-3-max",
				supportedVideoSizes: sizes,
				supportedVideoDurationsSeconds: durations,
				supportedVideoDurationsSecondsImageToVideo: null,
			}),
		],
		"flux-3-max",
	);

	test.each(["none", "frames"] as const)(
		"offers both resolutions and 5–20s in %s mode",
		(mode) => {
			const options = getSupportedVideoRequestOptions(
				[model],
				["fal-ai/flux-3-max"],
				mode,
			);
			expect(options).toEqual({ sizes, durations });
			expect(getVideoResolutions(options.sizes)).toEqual(["720p", "1080p"]);
			for (const resolution of ["720p", "1080p"] as const) {
				expect(getVideoOrientations(options.sizes, resolution)).toEqual([
					"landscape",
					"portrait",
				]);
			}
			expect(
				getNormalizedVideoRequestSelection(
					[model],
					[model.id],
					mode,
					"1280x720",
					4,
				),
			).toEqual({ size: "1280x720", duration: 5 });
		},
	);

	test.each(["low", "high"] as const)(
		"forwards %s prompt reasoning only to FLUX requests",
		(effort) => {
			for (const modelId of [
				"flux-3-max",
				"fal-ai/flux-3-max",
				"fal-ai/flux-3-max:us",
			]) {
				expect(getVideoReasoningRequestFields(modelId, effort)).toEqual({
					reasoning_effort: effort,
				});
			}
			for (const modelId of [
				"seedance-2-5",
				"openai/flux-3-max",
				"fal-ai/blackforestlabs/flux-3-max",
			]) {
				expect(getVideoReasoningRequestFields(modelId, effort)).toEqual({});
			}
		},
	);
});

describe("saved video model results", () => {
	test("a created job with no result is pending", () => {
		expect(isPendingVideoModel({ jobId: "video_1", videoUrl: null })).toBe(
			true,
		);
	});

	test("finished, failed and never-created jobs are not pending", () => {
		expect(
			isPendingVideoModel({ jobId: "video_1", videoUrl: "/api/video/1" }),
		).toBe(false);
		expect(
			isPendingVideoModel({ jobId: "video_1", videoUrl: null, error: "x" }),
		).toBe(false);
		expect(isPendingVideoModel({ jobId: null, videoUrl: null })).toBe(false);
	});

	test("content URLs go through the playground proxy", () => {
		expect(videoContentUrl("video_1")).toBe("/api/video/video_1/content");
	});
});

describe("pollVideoJob", () => {
	function job(status: VideoJob["status"]): VideoJob {
		return {
			id: "video_1",
			object: "video",
			model: "fal-ai/flux-3-max",
			status,
			progress: 0,
			created_at: 0,
			completed_at: null,
			expires_at: null,
			error: null,
		};
	}

	// Hidden tabs throttle timers to about once a minute, so a job that
	// finished while the user was away must be picked up as soon as they return.
	test("polls again as soon as the tab becomes visible", async () => {
		const page = new EventTarget() as EventTarget & {
			visibilityState: DocumentVisibilityState;
		};
		page.visibilityState = "hidden";
		vi.stubGlobal("document", page);
		try {
			const responses = [job("in_progress"), job("completed")];
			const fetchClient = {
				GET: vi.fn(async () => ({
					data: responses.shift(),
					response: new Response(null, { status: 200 }),
				})),
			} as unknown as Parameters<typeof pollVideoJob>[1];

			const poll = pollVideoJob("video_1", fetchClient);
			expect((await poll.next()).value?.status).toBe("in_progress");

			const next = poll.next();
			setTimeout(() => {
				page.visibilityState = "visible";
				page.dispatchEvent(new Event("visibilitychange"));
			}, 50);
			const started = Date.now();
			expect((await next).value?.status).toBe("completed");
			expect(Date.now() - started).toBeLessThan(1_000);
			expect(fetchClient.GET).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

test("Kling 4.5 Preview offers six ratios and 3–45 seconds with frames but no references", () => {
	const modelId = "kling-v4-5-preview";
	const selection = "atlascloud/kling-v4-5-preview";
	const mapping = models.find((item) => item.id === modelId)!.providers[0];
	const model = makeModel(
		[
			makeMapping({
				modelId,
				providerId: mapping.providerId,
				externalId: mapping.externalId,
				supportedVideoSizes: [...mapping.supportedVideoSizes],
				supportedVideoDurationsSeconds: [
					...mapping.supportedVideoDurationsSeconds,
				],
				supportedVideoDurationsSecondsImageToVideo: null,
				supportsVideoWithoutAudio: mapping.supportsVideoWithoutAudio,
			}),
		],
		modelId,
	);
	expect(supportsVideoFrameInput(modelId)).toBe(true);
	expect(supportsVideoEndFrameInput(selection)).toBe(true);
	expect(supportsVideoFrameInput("openai/kling-v4-5-preview")).toBe(false);
	expect(supportsVideoReferenceInput(selection)).toBe(false);
	for (const mode of ["none", "frames"] as const) {
		const options = getSupportedVideoRequestOptions([model], [selection], mode);
		expect(options.durations).toEqual(
			Array.from({ length: 43 }, (_, index) => index + 3),
		);
		expect(getVideoResolutions(options.sizes)).toEqual(["480p", "1080p"]);
		for (const resolution of ["480p", "1080p"] as const) {
			expect(getVideoOrientations(options.sizes, resolution)).toEqual([
				"landscape",
				"portrait",
				"4:3",
				"1:1",
				"3:4",
				"21:9",
			]);
		}
	}
});

test("anime storyboards follow the selected duration, soundtrack and frame", () => {
	for (const shot of animeShots) {
		const long = buildAnimePrompt(shot, 45, true, false);
		expect(long).toContain("0–15s");
		expect(long).toContain("30–45s");
		expect(long).toContain(shot.sound);
		const short = buildAnimePrompt(shot, 3, false, true);
		expect(short).not.toContain(shot.sound);
		expect(short).not.toContain(shot.setting);
		expect(short).toContain("3s");
		expect(short).toContain(shot.motion);
	}
});

test("Muse Video 2 offers six 720p ratios and 4–30 seconds with reference images only", () => {
	const modelId = "muse-video-2.0";
	const selection = "meta/muse-video-2.0";
	const mapping = models.find((item) => item.id === modelId)!.providers[0];
	const model = makeModel(
		[
			makeMapping({
				modelId,
				providerId: mapping.providerId,
				externalId: mapping.externalId,
				supportedVideoSizes: [...mapping.supportedVideoSizes],
				supportedVideoDurationsSeconds: [
					...mapping.supportedVideoDurationsSeconds,
				],
				supportedVideoDurationsSecondsImageToVideo: null,
				supportsVideoWithoutAudio: mapping.supportsVideoWithoutAudio,
			}),
		],
		modelId,
	);
	expect(supportsVideoFrameInput(selection)).toBe(false);
	expect(supportsVideoReferenceInput(modelId)).toBe(true);
	expect(supportsVideoReferenceInput(selection)).toBe(true);
	expect(supportsVideoReferenceInput("openai/muse-video-2.0")).toBe(false);
	expect(supportsVideoReferenceVideoInput(selection)).toBe(false);
	expect(supportsVideoReferenceAudioInput(selection)).toBe(false);
	expect(
		getSupportedVideoRequestOptions([model], [selection], "frames").sizes,
	).toEqual([]);
	for (const mode of ["none", "reference"] as const) {
		const options = getSupportedVideoRequestOptions([model], [selection], mode);
		expect(options.durations).toEqual(
			Array.from({ length: 27 }, (_, index) => index + 4),
		);
		expect(getVideoResolutions(options.sizes)).toEqual(["720p"]);
		expect(getVideoOrientations(options.sizes, "720p")).toEqual([
			"landscape",
			"portrait",
			"4:3",
			"1:1",
			"3:4",
			"21:9",
		]);
	}
});
