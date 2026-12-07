import { describe, expect, it } from "vitest";

import { models, type ProviderModelMapping } from "@llmgateway/models";

import {
	DEFAULT_VIDEO_SIZE,
	getDefaultVideoAudio,
	getDefaultVideoSize,
} from "./video-request-defaults.js";

const anySize = () => true;

describe("getDefaultVideoSize", () => {
	it("keeps 1280x720 when a mapping serves it or lists no sizes", () => {
		expect(
			getDefaultVideoSize([{ supportedVideoSizes: ["1366x768"] }, {}], anySize),
		).toBe(DEFAULT_VIDEO_SIZE);
		expect(
			getDefaultVideoSize(
				[{ supportedVideoSizes: ["1920x1080", "1280x720"] }],
				anySize,
			),
		).toBe(DEFAULT_VIDEO_SIZE);
	});

	it("picks the landscape size closest to 720p otherwise", () => {
		expect(
			getDefaultVideoSize(
				[
					{
						supportedVideoSizes: [
							"848x480",
							"854x480",
							"480x854",
							"1366x768",
							"768x1366",
						],
					},
				],
				anySize,
			),
		).toBe("1366x768");
		expect(
			getDefaultVideoSize(
				[{ supportedVideoSizes: ["1080x1920", "1920x1080"] }],
				anySize,
			),
		).toBe("1920x1080");
		expect(
			getDefaultVideoSize([{ supportedVideoSizes: ["720x1280"] }], anySize),
		).toBe("720x1280");
	});
});

describe("getDefaultVideoAudio", () => {
	it("defaults to audio unless no mapping can generate it", () => {
		expect(getDefaultVideoAudio([{}])).toBe(true);
		expect(
			getDefaultVideoAudio([
				{ supportsVideoAudio: false },
				{ supportsVideoAudio: true },
			]),
		).toBe(true);
		expect(getDefaultVideoAudio([{ supportsVideoAudio: false }])).toBe(false);
	});
});

describe("minimal video requests", () => {
	const now = new Date();
	const videoModels = models
		.map((model) => ({
			id: model.id,
			mappings: (model.providers as ProviderModelMapping[]).filter(
				(mapping) =>
					mapping.videoGenerations &&
					!(mapping.deactivatedAt && now > mapping.deactivatedAt) &&
					!mapping.videoDurationFollowsAudio,
			),
		}))
		.filter((model) => model.mappings.length > 0);

	it("covers the video catalogue", () => {
		expect(videoModels.length).toBeGreaterThan(0);
	});

	it.each(videoModels.map((model) => [model.id, model.mappings] as const))(
		"%s accepts a request without size or audio",
		(_id, mappings) => {
			const size = getDefaultVideoSize(mappings, anySize);
			const audio = getDefaultVideoAudio(mappings);
			const servable = mappings.filter(
				(mapping) =>
					(!mapping.supportedVideoSizes?.length ||
						mapping.supportedVideoSizes.includes(size)) &&
					(audio
						? mapping.supportsVideoAudio !== false
						: mapping.supportsVideoWithoutAudio === true),
			);
			expect(servable.length).toBeGreaterThan(0);
		},
	);
});
