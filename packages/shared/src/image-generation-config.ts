import { models } from "@llmgateway/models";

import type { ProviderModelMapping } from "@llmgateway/models";

export type AspectRatio =
	| "auto"
	| "1:1"
	| "9:16"
	| "16:9"
	| "3:4"
	| "4:3"
	| "3:2"
	| "2:3"
	| "5:4"
	| "4:5"
	| "21:9"
	| "1:4"
	| "4:1"
	| "1:8"
	| "8:1"
	| "2:1"
	| "1:2"
	| "7:5"
	| "5:7";

// Common gpt-image-2 sizes shown as presets in the playground. OpenAI also
// accepts arbitrary WxH sizes (both sides divisible by 16, max edge 3840).
export const GPT_IMAGE_SIZES = [
	"auto",
	"1024x1024",
	"1536x1024",
	"1024x1536",
	"2048x2048",
	"2048x1152",
	"3840x2160",
	"2160x3840",
] as const;

// Tencent Hy Image 3.5 takes any WxH (sides 256-8192, area up to 4096x4096);
// these presets cover 1K, 2K and 4K at common aspect ratios.
const HY_IMAGE_SIZES = [
	"1024x1024",
	"2048x2048",
	"4096x4096",
	"2048x1152",
	"1152x2048",
	"4096x2304",
	"2304x4096",
	"1536x1024",
	"1024x1536",
] as const;

// Muse Image 2 takes any WxH from 1:4 to 4:1 with 262,144-4,608,000 pixels;
// these presets cover common aspect ratios up to about 4 MP.
const MUSE_IMAGE_2_SIZES = [
	"1024x1024",
	"1536x1024",
	"1024x1536",
	"1280x720",
	"720x1280",
	"2048x2048",
	"2560x1440",
	"1440x2560",
] as const;

// Qwen Image 3.5 takes any WxH from 1:8 to 8:1 with at least 512x512 pixels;
// these presets cover 1K and 2K at common aspect ratios.
const QWEN_IMAGE_35_SIZES = [
	"1024x1024",
	"1536x1024",
	"1024x1536",
	"1664x928",
	"928x1664",
	"2048x2048",
	"2368x1728",
	"1728x2368",
	"2688x1536",
	"1536x2688",
] as const;

// fal bills these models by megapixel, so the catalogue prices each preset
// and the gateway rejects any other size.
export const FAL_IMAGE_SIZES = [
	"1024x1024",
	"1536x1024",
	"1024x1536",
	"1344x768",
	"768x1344",
	"2048x2048",
] as const;

// SVG has no resolution, so these only set the canvas shape.
const SVG_CANVAS_SIZES = [
	"1024x1024",
	"1536x1024",
	"1024x1536",
	"1344x768",
	"768x1344",
] as const;

const FAL_IMAGE_MODELS = [
	"flux-2-klein-4b",
	"flux-3-klein",
	"z-image-turbo",
	"recraft-v4.1-flash",
	"recraft-v4.1-flash-v2",
];

export function isFalImageModel(model: string): boolean {
	const lower = model.toLowerCase();
	return FAL_IMAGE_MODELS.some(
		(id) => lower === id || lower.endsWith(`/${id}`),
	);
}

// MiniMax H3 Image accepts ratios between 1:3 and 3:1.
const MINIMAX_H3_IMAGE_ASPECT_RATIOS: AspectRatio[] = [
	"auto",
	"1:1",
	"16:9",
	"9:16",
	"4:3",
	"3:4",
	"3:2",
	"2:3",
	"5:4",
	"4:5",
	"21:9",
];

// FLUX 3.1 Image takes these ratios with a 1K/2K/4K resolution tier.
const FLUX_31_IMAGE_ASPECT_RATIOS: AspectRatio[] = [
	"auto",
	"1:1",
	"16:9",
	"9:16",
	"4:3",
	"3:4",
	"3:2",
	"2:3",
	"5:4",
	"4:5",
	"7:5",
	"5:7",
	"2:1",
	"1:2",
	"21:9",
];

// Images offered for a model whose requests are split into one per image.
const SPLIT_IMAGE_COUNT = 4;

export function getModelImageConfig(model: string) {
	const lower = model.toLowerCase();

	const isGptImage = lower.includes("gpt-image");
	const hasGptImageMaxQuality = /gpt-image-2\.[56]-/.test(lower);
	const isMuseImage = lower.includes("muse-image");
	const isMuseImage2 = lower.includes("muse-image-2");
	const isHyImage = lower.includes("hy-image");
	const isQwenImage35 = lower.includes("qwen-image-3.5");
	const isWanImagePro = lower.includes("wan-2-7-image-pro");
	const isWanImage = lower.includes("wan-2-7-image");
	const isFalImage = isFalImageModel(lower);
	// Draws nothing but SVG, one image at a time, so there is no format to pick.
	const svgOnly = everyMappingDeclares(model, "svgOnly");

	const usesPixelDimensions =
		isGptImage ||
		svgOnly ||
		isFalImage ||
		isMuseImage ||
		isHyImage ||
		(lower.includes("alibaba") && !isWanImage) ||
		lower.includes("qwen-image") ||
		lower.includes("zai") ||
		lower.includes("cogview");

	const isSeedream =
		lower.includes("seedream") || lower.includes("bytedance/seedream");
	const isSeedreamPro = lower.includes("seedream-5-0-pro");
	const isSeedreamFlash = lower.includes("seedream-5-0-flash");
	const isSeedream55 = lower.includes("seedream-5-5");

	const isGemini31FlashImage = lower.includes("gemini-3.1-flash-image");
	const isGemini31FlashLiteImage = lower.includes(
		"gemini-3.1-flash-lite-image",
	);
	// Ignores imageSize and always returns 1024px images.
	const isGemini25FlashImage = lower.includes("gemini-2.5-flash-image");

	const isNanoBanana3 = lower.includes("gemini-nano-banana-3");

	const isGrokImagine20 = lower.includes("grok-imagine-image-2-0");

	const availableSizes = isGptImage
		? GPT_IMAGE_SIZES
		: svgOnly
			? SVG_CANVAS_SIZES
			: isFalImage
				? FAL_IMAGE_SIZES
				: isMuseImage2
					? MUSE_IMAGE_2_SIZES
					: isMuseImage
						? (["1024x1024", "1024x1536", "1536x1024"] as const)
						: isHyImage
							? HY_IMAGE_SIZES
							: isQwenImage35
								? QWEN_IMAGE_35_SIZES
								: isWanImagePro
									? (["1K", "2K", "4K"] as const)
									: isWanImage
										? (["1K", "2K"] as const)
										: usesPixelDimensions
											? ([
													"1024x1024",
													"720x1280",
													"1280x720",
													"1024x1536",
													"1536x1024",
													"2048x1024",
													"1024x2048",
												] as const)
											: isGrokImagine20
												? (["1K", "2K"] as const)
												: isSeedreamPro || isSeedreamFlash || isSeedream55
													? (["1K", "1.5K", "2K"] as const)
													: isSeedream
														? (["2K", "4K"] as const)
														: isGemini31FlashLiteImage || isGemini25FlashImage
															? (["1K"] as const)
															: isGemini31FlashImage
																? (["0.5K", "1K", "2K", "4K"] as const)
																: isNanoBanana3
																	? (["1K", "2K", "4K", "8K"] as const)
																	: (["1K", "2K", "4K"] as const);

	const defaultSize = usesPixelDimensions
		? "1024x1024"
		: isSeedream || isWanImage
			? "2K"
			: "1K";

	const supportsQuality = isGptImage || isGrokImagine20 || svgOnly;
	const availableQualities =
		hasGptImageMaxQuality || svgOnly
			? (["auto", "low", "medium", "high", "xhigh", "max"] as const)
			: isGptImage
				? (["auto", "low", "medium", "high"] as const)
				: isGrokImagine20
					? (["low", "medium"] as const)
					: ([] as readonly string[]);
	const defaultQuality: string | undefined = isGptImage
		? "low"
		: isGrokImagine20
			? "medium"
			: svgOnly
				? "auto"
				: undefined;

	// GPT Image is the only family exposing an explicit moderation control.
	const supportsModeration = isGptImage;
	const availableModerations = supportsModeration
		? (["auto", "low"] as const)
		: ([] as readonly string[]);
	const defaultModeration: string | undefined = supportsModeration
		? "auto"
		: undefined;

	const maxInputImages =
		catalogueLimit(model, "maxInputImages") ?? getMaxInputImages(lower);

	// Images one request can ask for. The studio and chat send one request per
	// image unless `batchesImages`, so a smaller limit does not cap the count.
	const maxImagesPerRequest = catalogueLimit(model, "maxImagesPerRequest");
	const maxImageCount = Math.max(
		SPLIT_IMAGE_COUNT,
		maxImagesPerRequest ?? SPLIT_IMAGE_COUNT,
	);

	// One request for the whole batch bills each reference image once.
	const batchesImages = isQwenImage35;

	// An attached picture is always one to edit, never one to ask about, so the
	// chosen size and count apply.
	const attachmentsAreEdits = isQwenImage35;

	// Whether the caller can choose SVG over a raster image.
	const supportsSvgOutput =
		!svgOnly && everyMappingDeclares(model, "svgOutput");

	const supportedAspectRatios: AspectRatio[] | undefined = lower.includes(
		"minimax-h3-image",
	)
		? MINIMAX_H3_IMAGE_ASPECT_RATIOS
		: lower.includes("flux-3.1-image")
			? FLUX_31_IMAGE_ASPECT_RATIOS
			: undefined;

	return {
		usesPixelDimensions,
		isSeedream,
		isGemini31FlashImage,
		isGrokImagine20,
		isGptImage,
		isMuseImage,
		availableSizes,
		defaultSize,
		supportsQuality,
		availableQualities,
		defaultQuality,
		supportsModeration,
		availableModerations,
		defaultModeration,
		maxInputImages,
		maxImageCount,
		maxImagesPerCall: batchesImages ? maxImagesPerRequest : undefined,
		attachmentsAreEdits,
		supportedAspectRatios,
		supportsSvgOutput,
		svgOnly,
	};
}

const TIER_PIXELS: Record<string, number> = {
	"0.5K": 512 ** 2,
	"1K": 1024 ** 2,
	"1.5K": 1536 ** 2,
	"2K": 2048 ** 2,
	"4K": 4096 ** 2,
	"8K": 8192 ** 2,
};

const COMMON_ASPECT_RATIOS: AspectRatio[] = [
	"1:1",
	"16:9",
	"9:16",
	"4:3",
	"3:4",
	"3:2",
	"2:3",
	"5:4",
	"4:5",
	"21:9",
];

function parseSides(text: string, sign: string): [number, number] | undefined {
	const [width, height] = text.toLowerCase().split(sign).map(Number);
	return width > 0 && height > 0 ? [width, height] : undefined;
}

function nearest<T>(options: readonly T[], distance: (option: T) => number): T {
	return options.reduce((best, option) =>
		distance(option) < distance(best) ? option : best,
	);
}

/**
 * The size settings of one model in the terms of another, for models compared
 * with one choice: the same shape first, then the nearest amount of pixels.
 */
export function imageSizeForModel(
	model: string,
	size: string,
	aspectRatio: AspectRatio = "auto",
): { image_size?: string; aspect_ratio?: AspectRatio } {
	const config = getModelImageConfig(model);
	const availableSizes: readonly string[] = config.availableSizes;
	const ratio = aspectRatio === "auto" ? {} : { aspect_ratio: aspectRatio };
	if (size === "auto") {
		return config.usesPixelDimensions ? {} : ratio;
	}
	const sides = parseSides(size, "x");
	if (config.usesPixelDimensions) {
		if (availableSizes.includes(size)) {
			return { image_size: size };
		}
		const [width, height] = sides ?? parseSides(aspectRatio, ":") ?? [1, 1];
		const shape = Math.log(width / height);
		const area = Math.log(
			sides ? width * height : (TIER_PIXELS[size] ?? TIER_PIXELS["1K"]),
		);
		return {
			image_size: nearest(
				availableSizes.filter((option) => option !== "auto"),
				(option) => {
					const [w, h] = parseSides(option, "x") ?? [1, 1];
					// The shape weighs ten times as much as the area.
					const shapeGap = 10 * Math.abs(Math.log(w / h) - shape);
					return shapeGap + Math.abs(Math.log(w * h) - area);
				},
			),
		};
	}
	const pixels = sides ? sides[0] * sides[1] : TIER_PIXELS[size];
	const tier =
		availableSizes.includes(size) || pixels === undefined
			? size
			: nearest(availableSizes, (option) =>
					Math.abs(Math.log((TIER_PIXELS[option] ?? 1) / pixels)),
				);
	if (!sides) {
		return { ...ratio, image_size: tier };
	}
	const shape = Math.log(sides[0] / sides[1]);
	return {
		aspect_ratio: nearest(
			COMMON_ASPECT_RATIOS.filter(
				(option) => config.supportedAspectRatios?.includes(option) ?? true,
			),
			(option) => {
				const [w, h] = parseSides(option, ":") ?? [1, 1];
				return Math.abs(Math.log(w / h) - shape);
			},
		),
		image_size: tier,
	};
}

// Active mappings a "model" or "provider/model" id can route to.
function activeImageMappings(model: string): ProviderModelMapping[] {
	const slash = model.indexOf("/");
	const providerId = slash > 0 ? model.slice(0, slash) : undefined;
	const modelId = slash > 0 ? model.slice(slash + 1) : model;
	const now = new Date();
	return (
		(models.find((m) => m.id === modelId)?.providers ??
			[]) as ProviderModelMapping[]
	).filter(
		(p) =>
			(!providerId || p.providerId === providerId) &&
			(!p.deactivatedAt || p.deactivatedAt > now),
	);
}

// Mirrors the gateway's check: a bare model id needs the flag on every active
// mapping, a "provider/model" id only on that provider's mapping.
function everyMappingDeclares(
	model: string,
	flag: "svgOutput" | "svgOnly",
): boolean {
	const mappings = activeImageMappings(model);
	return mappings.length > 0 && mappings.every((p) => p[flag] === true);
}

// The catalogue's limit, lowest across the mappings a request can route to.
function catalogueLimit(
	model: string,
	limit: "maxInputImages" | "maxImagesPerRequest",
): number | undefined {
	const limits = activeImageMappings(model)
		.map((p) => p[limit])
		.filter((limit): limit is number => limit !== undefined);
	return limits.length > 0 ? Math.min(...limits) : undefined;
}

function getMaxInputImages(lowerModel: string): number {
	if (lowerModel.includes("grok-imagine")) {
		return 1;
	}
	if (lowerModel.includes("gemini-nano-banana-2.1")) {
		return 14;
	}
	if (
		lowerModel.includes("gemini") &&
		(lowerModel.includes("-image") || lowerModel.includes("nano-banana"))
	) {
		return 3;
	}
	if (lowerModel.includes("seedream")) {
		return 10;
	}
	if (lowerModel.includes("hy-image")) {
		return 20;
	}
	if (lowerModel.includes("minimax-h3-image")) {
		return 16;
	}
	if (lowerModel.includes("qwen-image-2.1")) {
		return 10;
	}
	if (lowerModel.includes("wan-2-7-image")) {
		return 9;
	}
	if (lowerModel.includes("qwen-image-edit")) {
		return 5;
	}
	if (lowerModel.includes("cogview") || lowerModel.includes("glm-image")) {
		return 1;
	}
	return 4;
}

// What may precede the root element, as in the gateway's format check.
const SVG_PROLOG = /^(?:\s+|<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)*/i;

/** The AI SDK sniffs raster signatures only and labels an SVG a PNG. */
export function generatedImageMediaType(image: {
	base64: string;
	mediaType?: string;
}): string {
	const head = atob(image.base64.slice(0, 2048)).replace(/^\xEF\xBB\xBF/, "");
	return /^<svg[\s/>]/i.test(head.replace(SVG_PROLOG, ""))
		? "image/svg+xml"
		: image.mediaType || "image/png";
}
