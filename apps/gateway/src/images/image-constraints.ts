import { canonicalImageSize } from "@llmgateway/actions";
import { models } from "@llmgateway/models";

import type { ProviderModelMapping } from "@llmgateway/models";

export interface ImageRequestParameters {
	size?: string;
	/** Only an aspect ratio the caller sent, never one derived from `size`. */
	aspectRatio?: string;
	/** Quality after normalization (`standard` → `medium`, `hd` → `high`). */
	quality?: string;
	n: number;
	inputImageCount: number;
}

const RESOLUTION_TIER = /^\d+(\.\d+)?k$/i;
const PIXEL_SIZE = /^\d+[x*]\d+$/i;

/**
 * Why a provider mapping cannot serve these image parameters, from the
 * catalogue's per-mapping image fields. Empty when it can. Undeclared fields
 * impose no constraint.
 */
export function getImageMappingConstraintReasons(
	mapping: ProviderModelMapping,
	params: ImageRequestParameters,
): string[] {
	const reasons: string[] = [];
	const { size } = params;

	if (size !== undefined && size !== "auto") {
		const resolutions = mapping.supportedImageResolutions;
		const sizes = mapping.supportedImageSizes;
		const tier = canonicalImageSize(size, mapping.providerId);
		if (RESOLUTION_TIER.test(tier)) {
			if (resolutions?.length) {
				if (!resolutions.some((r) => r.toLowerCase() === tier.toLowerCase())) {
					reasons.push(
						`size ${size} is unsupported (supported resolutions: ${resolutions.join(", ")})`,
					);
				}
			} else if (sizes?.length || mapping.supportsCustomImageSize) {
				reasons.push(
					`size ${size} is unsupported; use WIDTHxHEIGHT${sizes?.length ? ` (supported sizes: ${sizes.join(", ")})` : ""}`,
				);
			}
		} else if (
			sizes?.length &&
			!sizes.includes(size.toLowerCase()) &&
			// A custom-size mapping takes any WIDTHxHEIGHT, but no other strings.
			(!mapping.supportsCustomImageSize || !PIXEL_SIZE.test(size))
		) {
			reasons.push(
				`size ${size} is unsupported (supported sizes: ${sizes.join(", ")})`,
			);
		}
	}

	const aspectRatios = mapping.supportedAspectRatios;
	if (
		params.aspectRatio !== undefined &&
		aspectRatios?.length &&
		!aspectRatios.includes(params.aspectRatio)
	) {
		reasons.push(
			`aspect_ratio ${params.aspectRatio} is unsupported (supported aspect ratios: ${aspectRatios.join(", ")})`,
		);
	}

	const qualities = mapping.supportedImageQualities;
	if (
		params.quality !== undefined &&
		qualities?.length &&
		!qualities.includes(params.quality)
	) {
		reasons.push(
			`quality ${params.quality} is unsupported (supported qualities: ${qualities.join(", ")})`,
		);
	}

	if (
		mapping.maxImagesPerRequest !== undefined &&
		params.n > mapping.maxImagesPerRequest
	) {
		reasons.push(
			`n ${params.n} is unsupported (at most ${mapping.maxImagesPerRequest} per request)`,
		);
	}

	if (params.inputImageCount > 0) {
		if (mapping.supportsImageEdit === false) {
			reasons.push("input images are unsupported");
		} else if (
			mapping.maxInputImages !== undefined &&
			params.inputImageCount > mapping.maxInputImages
		) {
			reasons.push(
				`${params.inputImageCount} input images is unsupported (at most ${mapping.maxInputImages})`,
			);
		}
	}

	return reasons;
}

function parseImageModel(model: string): {
	providerId: string | undefined;
	modelId: string;
} {
	const slashIdx = model.indexOf("/");
	if (slashIdx <= 0) {
		return { providerId: undefined, modelId: model };
	}
	const modelKey = model.slice(slashIdx + 1);
	return {
		providerId: model.slice(0, slashIdx),
		modelId: modelKey.includes(":")
			? modelKey.slice(0, modelKey.lastIndexOf(":"))
			: modelKey,
	};
}

/**
 * A 400 message when no active mapping of the requested model can serve the
 * image parameters, else undefined. Unknown models are left to the chat
 * handler.
 */
export function getImageConstraintError(
	model: string,
	params: ImageRequestParameters,
	now = new Date(),
): string | undefined {
	const { providerId, modelId } = parseImageModel(model);
	const mappings = (
		(models.find((m) => m.id === modelId)?.providers ??
			[]) as ProviderModelMapping[]
	).filter(
		(p) =>
			(!providerId || p.providerId === providerId) &&
			(!p.deactivatedAt || p.deactivatedAt > now),
	);
	if (mappings.length === 0) {
		return undefined;
	}

	const rejected: string[] = [];
	for (const mapping of mappings) {
		const reasons = getImageMappingConstraintReasons(mapping, params);
		if (reasons.length === 0) {
			return undefined;
		}
		rejected.push(`${mapping.providerId}: ${reasons.join("; ")}`);
	}

	return mappings.length === 1
		? `Requested parameters are not supported for ${mappings[0].providerId}/${modelId}. ${rejected[0]}.`
		: `Requested parameters are not supported for model ${modelId}. ${rejected.join(". ")}.`;
}
