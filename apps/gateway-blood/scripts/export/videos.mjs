/**
 * What `POST /v1/videos` has to know about a model and its mappings. The rules of `videos.ts` that go by
 * the name of a model are asked here, function by function, so that Blood knows shapes of requests only.
 *
 * `privates` holds what `videos.ts` does not export, for this file and for `golden/videos`.
 */
import { createRequire, registerHooks } from "node:module";

const root = new URL("../../../../", import.meta.url);
export const load = async (path) => await import(new URL(path, root).href);

registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		if (!url.endsWith("/apps/gateway/dist/videos/videos.js")) {
			return loaded;
		}
		const source = String(loaded.source);
		const names = [
			...source.matchAll(/^(?:async )?function (\w+)|^(?:const|class) (\w+)/gm),
		].map(([, fn, value]) => fn ?? value);
		return {
			...loaded,
			source: `${source}\nexport const privates = { ${names.join(", ")} };\n`,
		};
	},
});
export const { privates, videos, videoAssets } = await load(
	"apps/gateway/dist/videos/videos.js",
);
const { Decimal } = createRequire(
	new URL("packages/actions/package.json", root),
)("decimal.js");
const { estimateVideoCostUsd, isKling45Preview, isMinimaxV2VideoModel } =
	await load("packages/shared/dist/video-generation-config.js");
const { getProviderSelectionPrice, providerSupportsCaching } = await load(
	"packages/actions/dist/get-cheapest-from-available-providers.js",
);

/** Every size a request may ask for, in TypeScript's order. */
export const sizes = Object.values(privates.SUPPORTED_VIDEO_SIZES);
const RESOLUTIONS = [...new Set(sizes.map(({ resolution }) => resolution))];

/** The name of a request shape and the question that finds it. The first that fits counts. */
const SHAPES = [
	["sora", "openai", privates.isSoraVideoModelName],
	["seedance-long", "bytedance", privates.isBytedanceSeedance25Model],
	["seedance", "bytedance", privates.isBytedanceSeedance2Model],
	["fabric", "atlascloud", privates.isAtlasCloudFabricModel],
	["luma", "atlascloud", privates.isAtlasCloudLumaRayModel],
	["kling-omni", "atlascloud", privates.isAtlasCloudKlingOmniModel],
	["kling", "atlascloud", privates.isAtlasCloudCollapsedKlingModel],
	["minimax-v2", "minimax", isMinimaxV2VideoModel],
	["wan", "alibaba", privates.isAlibabaWan3VideoModel],
	["happy-horse", "alibaba", privates.isAlibabaHappyHorseVideoModel],
];
/** The mappings `videos.ts` names in the middle of a function. */
const NAMED = {
	"atlascloud/kwaivgi/kling-v4.5-preview": "kling-preview",
	"google-vertex/veo-3.1-generate-001": "veo-references",
	"fal-ai/blackforestlabs/flux-3-max": "flux",
};

export function shapeOf({ providerId, externalId }) {
	return (
		NAMED[`${providerId}/${externalId}`] ??
		SHAPES.find(
			([, provider, fits]) => provider === providerId && fits(externalId),
		)?.[0] ??
		"plain"
	);
}

/** The names a model has at the provider, where they depend on the request. */
function upstreamNames({ providerId, externalId }) {
	const names = [];
	for (const mode of ["none", "frames", "reference", "source", "draft"]) {
		for (const resolution of RESOLUTIONS) {
			const name = privates.getVideoUpstreamModelName(
				providerId,
				externalId,
				{ resolution },
				mode,
			);
			if (name !== externalId) {
				names.push({ mode, resolution, name });
			}
		}
	}
	return names;
}

/** A price as a part per second and a fixed one, found by asking for lengths far apart. */
function line(priceOf) {
	const fixed = new Decimal(priceOf(0));
	const second = new Decimal(priceOf(1_000_000)).minus(fixed).div(1_000_000);
	return { fixed: fixed.toFixed(), second: second.toFixed() };
}

/** What a job reserves (`estimateVideoCostUsd`) and what routing weighs it with, by resolution. */
function pricesOf(mapping) {
	const offered = sizes.filter(
		({ size }) => mapping.supportedVideoSizes?.includes(size) ?? true,
	);
	return RESOLUTIONS.filter((resolution) =>
		offered.some((size) => size.resolution === resolution),
	).map((resolution) => {
		const weighed = (includeAudio) =>
			line((durationSeconds) =>
				getProviderSelectionPrice(mapping, {
					durationSeconds,
					includeAudio,
					// The one resolution routing has no name for.
					resolution: resolution === "960p" ? "default" : resolution,
				}).toFixed(),
			);
		return {
			resolution,
			reserved: line((seconds) =>
				estimateVideoCostUsd(mapping, resolution, seconds, 0),
			),
			loud: weighed(true),
			silent: weighed(false),
		};
	});
}

const isUnstable = (stability) =>
	stability === "unstable" || stability === "experimental";

export function describe(mapping, model) {
	if (!mapping.videoGenerations) {
		return undefined;
	}
	const upstream = upstreamNames(mapping);
	const million = estimateVideoCostUsd(
		{ imageInputPrice: mapping.imageInputPrice },
		"",
		0,
		1_000_000,
	);
	return {
		shape: shapeOf(mapping),
		sizes: mapping.supportedVideoSizes ?? [],
		durations: mapping.supportedVideoDurationsSeconds ?? [],
		picksLength: mapping.supportsVideoAutoDuration === true,
		speaks: mapping.supportsVideoAudio !== false,
		staysSilent: mapping.supportsVideoWithoutAudio === true,
		refusesLastFrame:
			mapping.supportsVideoStartFrame === true &&
			mapping.supportsVideoEndFrame === false,
		drafts: mapping.supportsVideoDraft === true,
		followsAudio: mapping.videoDurationFollowsAudio === true,
		maxImages: mapping.maxInputImages,
		maxMedia: privates.getSeedanceMaxReferenceMedia(mapping.externalId),
		upstream,
		takesSound: privates.atlasCloudVideoModelAcceptsSound(
			upstream[0]?.name ?? mapping.externalId,
		),
		prices: pricesOf(mapping),
		imagePrice: new Decimal(million).div(1_000_000).toFixed(),
		// What routing among several providers asks besides the price.
		unstable: isUnstable(mapping.stability ?? model?.stability) || undefined,
		caches: providerSupportsCaching(mapping) || undefined,
	};
}

export function describeModel(model) {
	const mappings = model.providers.filter(
		({ videoGenerations }) => videoGenerations,
	);
	if (mappings.length === 0) {
		return undefined;
	}
	// Blood knows a maker of videos by its provider alone.
	const providers = new Set(mappings.map(({ providerId }) => providerId));
	if (
		providers.size !== model.providers.length ||
		mappings.some(({ region, regions }) => region || regions)
	) {
		throw new Error(
			`${model.id}: a video model with regions or other mappings`,
		);
	}
	const isPreview = shapeOf(mappings[0]) === "kling-preview";
	if (isPreview && mappings.length > 1) {
		throw new Error(`${model.id}: a preview model with several providers`);
	}
	for (const name of [
		model.id,
		...[...providers].map((provider) => `${provider}/${model.id}`),
	]) {
		if (isPreview !== isKling45Preview(name)) {
			throw new Error(`${name}: videos.ts knows this model by another name`);
		}
	}
	return {
		maxSeconds: model.maxVideoDurationSeconds,
		needsImage: model.imageInputRequired === true,
	};
}

/** Where a provider's videos are asked for without a setting. */
export const baseOf = (provider) =>
	privates.getDefaultVideoProviderBaseUrl(provider) ?? undefined;
