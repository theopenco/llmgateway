import { gatewayClient, imageMediaType } from "@/api/gateway";

import { getModelImageConfig } from "@llmgateway/shared/image-generation-config";

import type { operations } from "@/lib/api/gateway";

type ImageRequest = NonNullable<
	operations["v1_images_edits"]["requestBody"]
>["content"]["application/json"];
export interface GeneratedImage {
	base64: string;
	mediaType: string;
}
export interface ImageSettings {
	model: string;
	size: string;
	quality: NonNullable<ImageRequest["quality"]>;
	moderation: NonNullable<ImageRequest["moderation"]>;
	aspectRatio: string;
	format: "image" | "svg";
	/** Slower and cheaper processing, where the model offers it. */
	flex?: boolean;
}
export interface ImageResult {
	modelId: string;
	modelName: string;
	imageSize?: string;
	images: GeneratedImage[];
	error?: string;
}
export function defaultImageSettings(model = "auto"): ImageSettings {
	const config = getModelImageConfig(model);
	return {
		model,
		size: config.defaultSize,
		quality: (config.defaultQuality ?? "low") as ImageSettings["quality"],
		moderation: "auto",
		aspectRatio: "auto",
		format: "image",
	};
}

/** Keeps the choices a model can honor and its own defaults for the rest. */
export function fitImageSettings(
	model: string,
	shared: ImageSettings,
): ImageSettings {
	const config = getModelImageConfig(model);
	const own = defaultImageSettings(model);
	const offers = (options: readonly string[], value: string) =>
		options.includes(value);
	return {
		...shared,
		model,
		size: offers(config.availableSizes, shared.size) ? shared.size : own.size,
		quality: offers(config.availableQualities, shared.quality)
			? shared.quality
			: own.quality,
		aspectRatio:
			!config.supportedAspectRatios ||
			offers(config.supportedAspectRatios, shared.aspectRatio)
				? shared.aspectRatio
				: own.aspectRatio,
		format: config.supportsSvgOutput ? shared.format : "image",
	};
}

/** Vector drawings come one at a time. */
export function drawsOne(settings: ImageSettings) {
	const config = getModelImageConfig(settings.model);
	return (
		config.svgOnly || (settings.format === "svg" && config.supportsSvgOutput)
	);
}

export async function generateImages(
	projectId: string,
	prompt: string,
	settings: ImageSettings,
	inputs: GeneratedImage[],
	count: number,
	signal?: AbortSignal,
): Promise<ImageResult> {
	const config = getModelImageConfig(settings.model);
	if (inputs.length > config.maxInputImages) {
		throw new Error(
			`This model accepts at most ${config.maxInputImages} reference images.`,
		);
	}
	const svg =
		settings.format === "svg" && config.supportsSvgOutput && !inputs.length;
	const gateway = await gatewayClient(projectId, settings.model);
	const body = {
		model: settings.model,
		prompt: prompt.trim(),
		n: svg || config.svgOnly ? 1 : count,
		...(settings.model !== "auto" && { size: settings.size }),
		...(!config.usesPixelDimensions &&
			settings.aspectRatio !== "auto" && {
				aspect_ratio: settings.aspectRatio,
			}),
		...(config.supportsQuality && { quality: settings.quality }),
		...(config.supportsModeration && { moderation: settings.moderation }),
		...(settings.flex && { service_tier: "flex" as const }),
	};
	const { data } = inputs.length
		? await gateway.POST("/v1/images/edits", {
				body: {
					...body,
					images: inputs.map((image) => ({
						image_url: `data:${image.mediaType};base64,${image.base64}`,
					})),
				},
				signal,
			})
		: await gateway.POST("/v1/images/generations", {
				body: {
					...body,
					response_format: "b64_json",
					...(svg && { output_format: "svg" as const }),
				},
				signal,
			});
	if (!data?.data?.length || data.data.some((image) => !image.b64_json)) {
		throw new Error("The model returned no images. Please try again.");
	}
	return {
		modelId: settings.model,
		modelName: settings.model,
		images: data.data.map((image) => ({
			base64: image.b64_json,
			mediaType: svg ? "image/svg+xml" : imageMediaType(image.b64_json),
		})),
	};
}
