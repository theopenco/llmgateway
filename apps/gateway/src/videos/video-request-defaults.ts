import type { ProviderModelMapping } from "@llmgateway/models";

export const DEFAULT_VIDEO_SIZE = "1280x720";

type VideoDefaultsMapping = Pick<
	ProviderModelMapping,
	"supportedVideoSizes" | "supportsVideoAudio"
>;

function parseVideoSize(size: string): { width: number; height: number } {
	const [width, height] = size.split("x").map(Number);
	return { width, height };
}

/**
 * The size used when a request omits `size`: 1280x720 whenever a candidate
 * mapping serves it, otherwise the supported landscape size closest to 720p
 * (portrait only when a model has no landscape size).
 */
export function getDefaultVideoSize(
	mappings: readonly VideoDefaultsMapping[],
	isKnownSize: (size: string) => boolean,
): string {
	if (
		mappings.length === 0 ||
		mappings.some(
			(mapping) =>
				!mapping.supportedVideoSizes?.length ||
				mapping.supportedVideoSizes.includes(DEFAULT_VIDEO_SIZE),
		)
	) {
		return DEFAULT_VIDEO_SIZE;
	}

	const sizes = [
		...new Set(mappings.flatMap((mapping) => mapping.supportedVideoSizes!)),
	].filter(isKnownSize);
	if (sizes.length === 0) {
		return DEFAULT_VIDEO_SIZE;
	}

	const rank = (size: string): [number, number] => {
		const { width, height } = parseVideoSize(size);
		const landscape = width >= height;
		return [landscape ? 0 : 1, Math.abs(Math.min(width, height) - 720)];
	};
	return [...sizes].sort((a, b) => {
		const [orientationA, distanceA] = rank(a);
		const [orientationB, distanceB] = rank(b);
		return orientationA - orientationB || distanceA - distanceB;
	})[0];
}

/**
 * Whether a request that omits `audio` gets audio: yes unless no candidate
 * mapping can generate it, so silent-only models work without `audio: false`.
 */
export function getDefaultVideoAudio(
	mappings: readonly VideoDefaultsMapping[],
): boolean {
	return (
		mappings.length === 0 ||
		mappings.some((mapping) => mapping.supportsVideoAudio !== false)
	);
}
