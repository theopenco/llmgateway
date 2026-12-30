// What the compiled `videos.ts` says to every kind of wish for a video: refusals, defaults, names, ratios and
// reserved costs, with the part of the catalogue they are about. Needs no server.

/** Wishes per model; a multiple of three. */
const WISHES = 27;

import { writeFileSync } from "node:fs";

import {
	describe,
	describeModel,
	load,
	privates,
	sizes,
} from "../../scripts/export/videos.mjs";

const { models } = await load("packages/models/dist/index.js");
const { getDefaultVideoAudio, getDefaultVideoSize } = await load(
	"apps/gateway/dist/videos/video-request-defaults.js",
);

/** The same choices in every run. */
let state = 7;
const pick = (list) => {
	state = (state * 48271) % 2147483647;
	return list[state % list.length];
};
const said = (run) => {
	try {
		return { ok: run() };
	} catch (error) {
		return { status: error.status, message: error.message };
	}
};

const known = [];
const wishes = [];
const lengths = [];
const costs = [];
for (const model of models) {
	const limits = describeModel(model);
	if (!limits) {
		continue;
	}
	const [mapping] = model.providers;
	// Whether a model is retired depends on the day.
	const standing = {
		...model,
		providers: [{ ...mapping, deactivatedAt: undefined }],
	};
	const entry = {
		model: model.id,
		provider: mapping.providerId,
		externalId: mapping.externalId,
		limits,
		video: describe(mapping),
		size: getDefaultVideoSize([mapping], (size) =>
			sizes.some((found) => found.size === size),
		),
		audio: getDefaultVideoAudio([mapping]),
	};
	known.push(entry);
	const at = known.length - 1;
	const count = (mode, most) =>
		mode === "none" || mode === "source" || mode === "draft"
			? 0
			: pick([0, 1, 1, 2, 3, 4, 7, 8, 9, 10, 20, 21, 30].slice(0, most));
	for (let i = 0; i < WISHES; i++) {
		const mode = pick(["none", "frames", "reference", "reference", "source"]);
		const own = i % 3 > 0 && mapping.supportedVideoSizes?.length;
		const size = own
			? sizes.find((found) => found.size === pick(mapping.supportedVideoSizes))
			: pick(sizes);
		if (!size) {
			continue;
		}
		const wish = {
			size: size.size,
			seconds: pick([
				-1,
				1,
				5,
				6,
				8,
				10,
				...(mapping.supportedVideoDurationsSeconds ?? [9]),
			]),
			mode,
			images: mode === "frames" ? pick([1, 2]) : count(mode, 13),
			videos: mode === "reference" ? pick([0, 0, 1, 2, 4, 6, 10]) : 0,
			audios: mode === "reference" ? pick([0, 0, 1, 1, 4, 6, 10]) : 0,
			audio: pick([true, true, false]),
		};
		const args = [
			size,
			wish.seconds,
			wish.mode,
			wish.images,
			wish.videos,
			wish.audios,
			wish.audio,
		];
		const { message = null } = said(() =>
			privates.getEligibleVideoProviderMappings(standing, undefined, ...args),
		);
		wishes.push({
			at,
			...wish,
			message,
			name: privates.getVideoUpstreamModelName(
				mapping.providerId,
				mapping.externalId,
				size,
				mode,
			),
		});
	}
	for (const seconds of [-1, 1, 10, 15, 16, 30, 31, 45, 46, 300, 301, 9e15]) {
		const { message = null } = said(() =>
			privates.getVideoDurationSeconds(model, seconds),
		);
		lengths.push({ at, seconds, message });
	}
	for (const { resolution } of entry.video.prices) {
		for (const [seconds, images, videos] of [
			[pick([1, 5, 7]), 0, 0],
			[pick([8, 11, 30]), pick([1, 3]), pick([0, 2])],
		]) {
			const input = privates.getVideoInputDurationUpperBound(
				mapping,
				model,
				videos,
			);
			costs.push({
				at,
				resolution,
				seconds,
				images,
				videos,
				input,
				cost: privates.estimateVideoSpendUsd(
					mapping,
					resolution,
					seconds,
					images,
					input,
				),
			});
		}
	}
}

const ratios = [
	...sizes.map(({ width, height }) => [width, height]),
	...Array.from({ length: 60 }, () => [
		pick([1, 300, 512, 719, 1024, 4000]) + pick([0, 1, 13, 200]),
		pick([1, 301, 640, 768, 1080, 3000]) + pick([0, 2, 77]),
	]),
].map(([width, height]) => [
	width,
	height,
	privates.getClosestVideoRatio(width, height),
]);
const turned = known.flatMap(({ model }, at) => {
	const [mapping] = models.find(({ id }) => id === model).providers;
	return ["1:1", "9:16", "16:9", "4:3"].map((ratio) => {
		const size = pick(sizes);
		return {
			at,
			size: size.size,
			ratio,
			found: privates.getVideoSizeForRatio(mapping, size, ratio)?.size ?? null,
		};
	});
});

writeFileSync(
	`${process.env.TESTDATA}/videos-rules.json`,
	`${JSON.stringify({ sizes, known, wishes, lengths, costs, ratios, turned })}\n`,
);
process.stdout.write(
	`videos-rules: ${known.length} models, ${wishes.length} wishes, ${wishes.filter(({ message }) => !message).length} taken\n`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
