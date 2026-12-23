import Decimal from "decimal.js";

import { discountFraction } from "@/lib/discount.js";
import { formatNumber } from "@/number-format.js";
import {
	findVideoSize,
	getVideoResolution,
	getVideoResolutionLabel,
	getVideoResolutions,
	getVideoSizeDimensions,
	isVideoReferenceInputSilent,
	isVideoSize,
	mappingSupportsVideoRequest,
	supportsVideoReferenceAudioInput,
	supportsVideoReferenceVideoInput,
	videoPerSecondPriceKeys,
} from "@/video-generation-config.js";
import { getVideoOutputTokenPrice } from "@/video-token-pricing.js";

import type { VideoResolution, VideoSize } from "@/video-generation-config.js";

type PriceRecord = Readonly<Record<string, string>>;
type TokenRecord = Readonly<Record<string, number>>;

/** Mapping fields that decide what an image or a video costs. */
export interface MediaPricingMapping {
	modelId: string;
	providerId: string;
	discount?: string | null;
	inputPrice?: string | null;
	outputPrice?: string | null;
	cachedInputPrice?: string | null;
	requestPrice?: string | null;
	imageInputPrice?: string | null;
	cachedImageInputPrice?: string | null;
	imageOutputPrice?: string | null;
	webSearchPrice?: string | null;
	imageInputTokensByResolution?: TokenRecord | null;
	imageOutputTokensByResolution?: TokenRecord | null;
	imageOutputTokenEstimates?: TokenRecord | null;
	perImagePrice?: PriceRecord | null;
	perImagePriceByPixels?: { upToPixels: number; price: string }[] | null;
	perInputImagePrice?: string | null;
	freeInputImages?: number | null;
	perSecondPrice?: PriceRecord | null;
	videoOutputPrice?: string | PriceRecord | null;
	vision?: boolean | null;
	maxInputImages?: number | null;
	maxImagesPerRequest?: number | null;
	supportedImageResolutions?: string[] | null;
	supportsTransparentBackground?: boolean | null;
	svgOutput?: boolean | null;
	svgOnly?: boolean | null;
	supportedVideoSizes?: string[] | null;
	supportedVideoDurationsSeconds?: number[] | null;
	supportedVideoDurationsSecondsImageToVideo?: number[] | null;
	supportsVideoAudio?: boolean | null;
	supportsVideoWithoutAudio?: boolean | null;
	supportsVideoStartFrame?: boolean | null;
	supportsVideoEndFrame?: boolean | null;
	supportsVideoDraft?: boolean | null;
	supportsVideoAutoDuration?: boolean | null;
	videoDurationFollowsAudio?: boolean | null;
}

/**
 * Fields that image and video mappings declare, and few others. The models API
 * omits them where they are unset, so the directory payload does not grow for
 * text models.
 */
export const MEDIA_MAPPING_FIELDS = {
	cachedImageInputPrice: true,
	imageOutputTokenEstimates: true,
	perImagePriceByPixels: true,
	perInputImagePrice: true,
	freeInputImages: true,
	videoOutputPrice: true,
	maxInputImages: true,
	maxImagesPerRequest: true,
	supportedImageResolutions: true,
	supportsTransparentBackground: true,
	svgOutput: true,
	svgOnly: true,
	supportsVideoStartFrame: true,
	supportsVideoEndFrame: true,
	supportsVideoDraft: true,
	supportsVideoAutoDuration: true,
	videoDurationFollowsAudio: true,
} as const satisfies Partial<Record<keyof MediaPricingMapping, true>>;

export type MediaMappingFields = {
	[Field in keyof typeof MEDIA_MAPPING_FIELDS]?: NonNullable<
		MediaPricingMapping[Field]
	>;
};

export function pickMediaMappingFields(
	mapping: MediaMappingFields | null | undefined,
): MediaMappingFields {
	return Object.fromEntries(
		Object.entries(mapping ?? {}).filter(
			([key, value]) => key in MEDIA_MAPPING_FIELDS && value !== undefined,
		),
	);
}

export interface MediaPrice {
	/** USD before the discount. */
	list: number;
	/** USD after the discount. */
	price: number;
}

export interface MediaPricingColumn {
	id: string;
	label: string;
	/** Header for tight spaces. */
	shortLabel: string;
	detail: string | null;
	/** The reference video's own seconds are billed at this rate too. */
	billsInputVideo: boolean;
}

export interface MediaPricingRow {
	id: string;
	label: string;
	detail: string | null;
	/** Aligned with the columns; null where a combination is not offered. */
	prices: (MediaPrice | null)[];
	/** USD per 1M tokens behind each price, when the rate varies per cell. */
	tokenPrices: (MediaPrice | null)[] | null;
	/** Clip lengths offered at this resolution; empty for images. */
	seconds: number[];
}

export interface MediaTokenRate {
	id: string;
	label: string;
	/** USD per 1M tokens. */
	price: MediaPrice;
}

export type VideoAudioSupport = "optional" | "always" | "never";

/**
 * Every priced way to call an image or video mapping: resolutions as rows,
 * audio, input or quality options as columns, in USD per second or per image.
 */
export interface MediaPricing {
	kind: "video" | "image";
	columns: MediaPricingColumn[];
	/** Empty when the provider only publishes token rates. */
	rows: MediaPricingRow[];
	/** The provider meters tokens, so unit prices are estimates. */
	estimated: boolean;
	audio: VideoAudioSupport | null;
	tokenRates: MediaTokenRate[];
	/** Charge per input image after the first `free` ones in a request. */
	inputImage: { price: MediaPrice; free: number; estimated: boolean } | null;
	/**
	 * What an image costs when the request names no size: at most this for flat
	 * prices, about this for estimates.
	 */
	unsizedPrice: MediaPrice | null;
	/** Prices of custom sizes by output area, ascending. */
	areaPrices: { upToPixels: number; price: MediaPrice }[];
}

export const VIDEO_INPUT_COLUMN = "video_input";

const TOKENS_PER_MILLION = 1_000_000;
const PRICE_DECIMALS = 5;

function parsePrice(value: string | null | undefined): Decimal | null {
	const trimmed = value?.trim();
	if (!trimmed) {
		return null;
	}
	const amount = Number(trimmed);
	return Number.isFinite(amount) && amount >= 0 ? new Decimal(trimmed) : null;
}

function parsePaidPrice(value: string | null | undefined): Decimal | null {
	const price = parsePrice(value);
	return price?.gt(0) ? price : null;
}

function toMediaPrice(amount: Decimal, discount?: string | null): MediaPrice {
	return {
		list: amount.toNumber(),
		price: amount
			.mul(new Decimal(1).minus(discountFraction(discount)))
			.toNumber(),
	};
}

function toTokenRates(
	rates: [id: string, label: string, perToken: string | null | undefined][],
	discount?: string | null,
	multiplier = 1,
): MediaTokenRate[] {
	return rates.flatMap(([id, label, perToken]) => {
		const amount = parsePaidPrice(perToken);
		return amount
			? [
					{
						id,
						label,
						price: toMediaPrice(
							amount.mul(TOKENS_PER_MILLION).mul(multiplier),
							discount,
						),
					},
				]
			: [];
	});
}

function videoAudioSupport(mapping: MediaPricingMapping): VideoAudioSupport {
	if (mapping.supportsVideoAudio === false) {
		return "never";
	}
	return mapping.supportsVideoWithoutAudio === true ? "optional" : "always";
}

const AUDIO_LABELS: Record<VideoAudioSupport, string> = {
	optional: "Audio on or off",
	always: "Audio included",
	never: "Silent video",
};

function perSecondRate(
	mapping: MediaPricingMapping,
	resolution: string,
	includesAudio: boolean,
): Decimal | null {
	const prices = mapping.perSecondPrice ?? {};
	const key = videoPerSecondPriceKeys(
		[resolution, "default"],
		includesAudio,
	).find((candidate) => prices[candidate] !== undefined);
	return key === undefined ? null : parsePrice(prices[key]);
}

function videoTokenPrice(
	mapping: MediaPricingMapping,
	resolution: string,
	includeAudio: boolean,
	hasVideoInput: boolean,
): Decimal | null {
	return parsePrice(
		getVideoOutputTokenPrice(mapping.videoOutputPrice, {
			resolution,
			includeAudio,
			hasVideoInput,
		}),
	);
}

/**
 * Rate for requests that carry a reference video, or null when the mapping has
 * none: a listed `_video_input` rate, or the per-second estimate converted from
 * the token rate without video input to the one with it.
 */
function referenceVideoRate(
	mapping: MediaPricingMapping,
	resolution: string,
	includesAudio: boolean,
): Decimal | null {
	const listed =
		mapping.perSecondPrice?.[`${resolution}_video_input`] ??
		mapping.perSecondPrice?.default_video_input;
	if (listed !== undefined) {
		return parsePrice(listed);
	}
	const tokenPrices = mapping.videoOutputPrice;
	if (
		!tokenPrices ||
		typeof tokenPrices === "string" ||
		!Object.keys(tokenPrices).some((key) => key.endsWith("_with_video"))
	) {
		return null;
	}
	const base = perSecondRate(mapping, resolution, includesAudio);
	const withoutVideo = videoTokenPrice(
		mapping,
		resolution,
		includesAudio,
		false,
	);
	const withVideo = videoTokenPrice(mapping, resolution, includesAudio, true);
	return base && withoutVideo?.gt(0) && withVideo
		? base.div(withoutVideo).mul(withVideo)
		: null;
}

function videoSizeAt(
	sizes: VideoSize[],
	resolution: VideoResolution,
): VideoSize | undefined {
	return (
		findVideoSize(sizes, resolution, "landscape") ??
		sizes.find((size) => getVideoResolution(size) === resolution)
	);
}

/** Video jobs are billed at list price, whatever discount the mapping has. */
export function takesDiscounts(
	output: readonly string[] | null | undefined,
): boolean {
	return !output?.includes("video");
}

function getVideoPricing(mapping: MediaPricingMapping): MediaPricing | null {
	const audio = videoAudioSupport(mapping);
	const sizes = (mapping.supportedVideoSizes ?? []).filter(isVideoSize);
	const resolutions = getVideoResolutions(sizes);
	const seconds = mapping.supportedVideoDurationsSeconds ?? [];
	const tiers = [
		...resolutions.map((resolution) => {
			const size = videoSizeAt(sizes, resolution);
			const isDraftTier = mapping.supportsVideoDraft && resolution === "480p";
			return {
				id: resolution as string,
				label: getVideoResolutionLabel(resolution),
				detail: size
					? `${getVideoSizeDimensions(size)}${isDraftTier ? ", also drafts" : ""}`
					: null,
				seconds: size
					? seconds.filter((length) =>
							mappingSupportsVideoRequest(
								{
									modelId: mapping.modelId,
									providerId: mapping.providerId,
									supportedVideoSizes: mapping.supportedVideoSizes ?? null,
									supportedVideoDurationsSeconds: seconds,
								},
								"none",
								size,
								length,
							),
						)
					: seconds,
			};
		}),
		...(resolutions.length === 0
			? [{ id: "default", label: "Any resolution", detail: null, seconds }]
			: []),
	].map((tier) => ({
		...tier,
		withAudio: audio === "never" ? null : perSecondRate(mapping, tier.id, true),
		silent: audio === "always" ? null : perSecondRate(mapping, tier.id, false),
		reference: referenceVideoRate(mapping, tier.id, audio !== "never"),
	}));

	const splitsAudio =
		audio === "optional" &&
		tiers.some(
			({ withAudio, silent }) => withAudio?.toString() !== silent?.toString(),
		);
	const hasReferenceRate = tiers.some(({ reference }) => reference !== null);
	const metersTokens =
		mapping.videoOutputPrice !== null && mapping.videoOutputPrice !== undefined;

	const options: {
		column: MediaPricingColumn;
		rate: (tier: (typeof tiers)[number]) => Decimal | null;
		includesAudio: boolean;
		hasVideoInput: boolean;
	}[] = splitsAudio
		? [
				{
					column: {
						id: "audio",
						label: "With audio",
						shortLabel: "Audio",
						detail: null,
						billsInputVideo: false,
					},
					rate: (tier) => tier.withAudio,
					includesAudio: true,
					hasVideoInput: false,
				},
				{
					column: {
						id: "silent",
						label: "Without audio",
						shortLabel: "No audio",
						detail: null,
						billsInputVideo: false,
					},
					rate: (tier) => tier.silent,
					includesAudio: false,
					hasVideoInput: false,
				},
			]
		: [
				{
					column: {
						id: audio === "never" ? "silent" : "audio",
						label: hasReferenceRate ? "Text or image input" : "Per second",
						shortLabel: hasReferenceRate ? "Text or image" : "Per second",
						detail: AUDIO_LABELS[audio],
						billsInputVideo: false,
					},
					rate: (tier) => tier.withAudio ?? tier.silent,
					includesAudio: audio !== "never",
					hasVideoInput: false,
				},
			];
	if (hasReferenceRate) {
		options.push({
			column: {
				id: VIDEO_INPUT_COLUMN,
				label: "Reference video input",
				shortLabel: "Reference video",
				detail: metersTokens
					? "Per second of input + output"
					: isVideoReferenceInputSilent(mapping.modelId)
						? "Silent output"
						: null,
				billsInputVideo: metersTokens,
			},
			rate: (tier) => tier.reference,
			includesAudio: audio !== "never",
			hasVideoInput: true,
		});
	}

	const pricesTokensPerCell =
		metersTokens && typeof mapping.videoOutputPrice !== "string";
	const rows = tiers
		.map((tier): MediaPricingRow => {
			const prices = options.map(({ rate }) => {
				const amount = rate(tier);
				return amount && toMediaPrice(amount);
			});
			return {
				id: tier.id,
				label: tier.label,
				detail: tier.detail,
				prices,
				tokenPrices: pricesTokensPerCell
					? options.map(({ includesAudio, hasVideoInput }) => {
							const amount = videoTokenPrice(
								mapping,
								tier.id,
								includesAudio,
								hasVideoInput,
							);
							return amount && toMediaPrice(amount.mul(TOKENS_PER_MILLION));
						})
					: null,
				seconds: tier.seconds,
			};
		})
		.filter((row) => row.prices.some((price) => price !== null));
	if (rows.length === 0) {
		return null;
	}

	const imageAmount = parsePaidPrice(mapping.imageInputPrice);
	return {
		kind: "video",
		columns: options.map(({ column }) => column),
		rows,
		estimated: metersTokens,
		audio,
		tokenRates: toTokenRates([
			[
				"video_output",
				"Video output",
				typeof mapping.videoOutputPrice === "string"
					? mapping.videoOutputPrice
					: null,
			],
			["input", "Text, image and video input", mapping.inputPrice],
			["text_output", "Thinking and text output", mapping.outputPrice],
		]),
		inputImage: imageAmount
			? { price: toMediaPrice(imageAmount), free: 0, estimated: false }
			: null,
		unsizedPrice: null,
		areaPrices: [],
	};
}

/** Tiers worth listing: the "default" fallback only stands in for named ones. */
function namedTiers<T>(
	record: Readonly<Record<string, T>> | null | undefined,
): [string, T][] {
	const entries = Object.entries(record ?? {});
	const named = entries.filter(([key]) => key !== "default");
	return named.length > 0 ? named : entries;
}

function parsePixelSize(size: string): [width: number, height: number] | null {
	const match = /^(\d+)x(\d+)$/.exec(size);
	return match ? [Number(match[1]), Number(match[2])] : null;
}

/** Sort key: pixel area, reading "2K" as 2048 x 2048. */
function imageSizeArea(size: string): number {
	const pixels = parsePixelSize(size);
	if (pixels) {
		return pixels[0] * pixels[1];
	}
	const side = Number.parseFloat(size) * 1024;
	return Number.isFinite(side) ? side * side : 0;
}

/** The one size a metered provider publishes a token count for. */
export const DEFAULT_SIZE_LABEL = "Default size";

/** `tokens` is the count behind an estimate, null for a flat price. */
function describeImageSize(
	size: string,
	mapping: MediaPricingMapping,
	tokens: number | null,
): Pick<MediaPricingRow, "label" | "detail"> {
	const count = tokens === null ? null : `${formatNumber(tokens)} tokens`;
	const pixels = parsePixelSize(size);
	if (pixels) {
		return { label: `${pixels[0]}×${pixels[1]}`, detail: count };
	}
	if (size !== "default") {
		return { label: size.toUpperCase(), detail: count };
	}
	const resolutions = mapping.supportedImageResolutions ?? [];
	if (resolutions.length === 1) {
		return { label: resolutions[0], detail: count };
	}
	if (count) {
		return { label: DEFAULT_SIZE_LABEL, detail: count };
	}
	return {
		label: "Any size",
		detail:
			resolutions.length > 1
				? `${resolutions[0]} to ${resolutions[resolutions.length - 1]}`
				: null,
	};
}

/** Folds a portrait size into its landscape twin when both cost the same. */
function mergeOrientations(rows: MediaPricingRow[]): MediaPricingRow[] {
	const merged: MediaPricingRow[] = [];
	for (const row of rows) {
		const pixels = parsePixelSize(row.id);
		const twinIndex = pixels
			? merged.findIndex(
					(other) =>
						pixels[0] !== pixels[1] &&
						other.id === `${pixels[1]}x${pixels[0]}` &&
						JSON.stringify(other.prices) === JSON.stringify(row.prices),
				)
			: -1;
		if (!pixels || twinIndex === -1) {
			merged.push(row);
			continue;
		}
		const twin = merged[twinIndex];
		const [landscape, portrait] =
			pixels[0] > pixels[1] ? [row, twin] : [twin, row];
		merged[twinIndex] = { ...landscape, detail: `or ${portrait.label}` };
	}
	return merged;
}

/** Input images without a rate of their own are billed as text tokens. */
export function getTextInputLabel(
	mapping: Pick<
		MediaPricingMapping,
		"imageInputPrice" | "maxInputImages" | "vision"
	>,
): string {
	const takesImages = (mapping.maxInputImages ?? (mapping.vision ? 1 : 0)) > 0;
	return takesImages && !mapping.imageInputPrice
		? "Text and image input"
		: "Text input";
}

const QUALITY_NAMES: Record<string, string> = {
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

function getImagePricing(
	mapping: MediaPricingMapping,
	tokenMultiplier: number,
): MediaPricing | null {
	const { discount } = mapping;
	const requestAmount = parsePaidPrice(mapping.requestPrice) ?? new Decimal(0);
	const perToken = parsePaidPrice(mapping.imageOutputPrice);
	const hasFlatTiers = Object.keys(mapping.perImagePrice ?? {}).length > 0;
	const metersTokens = !hasFlatTiers && perToken !== null;

	// Same order as billing: flat tiers, then token rates, then a request price.
	const tiers: { key: string; amount: Decimal; tokens: number | null }[] = [];
	if (hasFlatTiers) {
		for (const [key, value] of namedTiers(mapping.perImagePrice)) {
			const amount = parsePrice(value);
			if (amount) {
				tiers.push({ key, amount: amount.plus(requestAmount), tokens: null });
			}
		}
	} else if (perToken) {
		for (const [key, tokens] of namedTiers(
			mapping.imageOutputTokensByResolution ??
				mapping.imageOutputTokenEstimates,
		)) {
			tiers.push({
				key,
				amount: perToken.mul(tokens).mul(tokenMultiplier).plus(requestAmount),
				tokens,
			});
		}
	} else if (requestAmount.gt(0)) {
		tiers.push({ key: "default", amount: requestAmount, tokens: null });
	}
	if (tiers.length === 0 && !perToken) {
		return null;
	}

	// Tier keys are a size, or "<quality>/<size>" when quality is priced too.
	const cells = tiers.map((tier) => {
		const separator = tier.key.indexOf("/");
		return {
			...tier,
			quality: separator === -1 ? null : tier.key.slice(0, separator),
			size: tier.key.slice(separator + 1),
		};
	});
	const qualities = Array.from(new Set(cells.map(({ quality }) => quality)));
	const sizes = Array.from(new Set(cells.map(({ size }) => size))).sort(
		(a, b) => imageSizeArea(a) - imageSizeArea(b),
	);
	const rows = sizes.map((size): MediaPricingRow => {
		// A count per size only exists when quality does not change it too.
		const tokens =
			qualities.length === 1
				? (cells.find((cell) => cell.size === size)?.tokens ?? null)
				: null;
		return {
			id: size,
			...describeImageSize(size, mapping, tokens),
			prices: qualities.map((quality) => {
				const cell = cells.find(
					(candidate) =>
						candidate.size === size && candidate.quality === quality,
				);
				return cell ? toMediaPrice(cell.amount, discount) : null;
			}),
			tokenPrices: null,
			seconds: [],
		};
	});

	const unsizedAmount = cells.some(({ size }) => size === "default")
		? null
		: hasFlatTiers
			? parsePrice(mapping.perImagePrice?.default)
			: perToken
					?.mul(mapping.imageOutputTokensByResolution?.default ?? 0)
					.mul(tokenMultiplier);
	const flatInputImage = parsePaidPrice(mapping.perInputImagePrice);
	const inputImagePerToken = metersTokens
		? parsePaidPrice(mapping.imageInputPrice)
		: null;
	const inputImageTokens =
		mapping.imageInputTokensByResolution?.default ??
		Object.values(mapping.imageInputTokensByResolution ?? {})[0];
	return {
		kind: "image",
		columns: qualities.map((quality) => {
			const name = quality && (QUALITY_NAMES[quality] ?? quality);
			return {
				id: quality ?? "image",
				label: name ? `${name} quality` : "Per image",
				shortLabel: name ?? "Per image",
				detail: null,
				billsInputVideo: false,
			};
		}),
		rows: mergeOrientations(rows),
		estimated: metersTokens,
		audio: null,
		tokenRates: metersTokens
			? toTokenRates(
					[
						["text_input", getTextInputLabel(mapping), mapping.inputPrice],
						[
							"cached_input",
							mapping.cachedImageInputPrice
								? "Cached text input"
								: "Cached input",
							mapping.cachedInputPrice,
						],
						["image_input", "Image input", mapping.imageInputPrice],
						[
							"cached_image_input",
							"Cached image input",
							mapping.cachedImageInputPrice,
						],
						["image_output", "Image output", mapping.imageOutputPrice],
						["text_output", "Text output", mapping.outputPrice],
					],
					discount,
					tokenMultiplier,
				)
			: [],
		inputImage: flatInputImage
			? {
					price: toMediaPrice(flatInputImage, discount),
					free: mapping.freeInputImages ?? 0,
					estimated: false,
				}
			: inputImagePerToken && inputImageTokens
				? {
						price: toMediaPrice(
							inputImagePerToken.mul(inputImageTokens).mul(tokenMultiplier),
							discount,
						),
						free: 0,
						estimated: true,
					}
				: null,
		unsizedPrice: unsizedAmount?.gt(0)
			? toMediaPrice(unsizedAmount.plus(requestAmount), discount)
			: null,
		areaPrices: (mapping.perImagePriceByPixels ?? []).flatMap(
			({ upToPixels, price }) => {
				const amount = parsePrice(price);
				return amount
					? [
							{
								upToPixels,
								price: toMediaPrice(amount.plus(requestAmount), discount),
							},
						]
					: [];
			},
		),
	};
}

/**
 * Price table of an image or video mapping; null for every other model and for
 * mappings without a media price, such as SVG-only ones, which bill the text
 * tokens they write. `tokenMultiplier` is the service tier's: it scales token
 * rates, never flat ones.
 */
export function getMediaPricing(
	mapping: MediaPricingMapping,
	output: readonly string[] | null | undefined,
	tokenMultiplier = 1,
): MediaPricing | null {
	if (output?.includes("video")) {
		return getVideoPricing(mapping);
	}
	if (output?.includes("image")) {
		return getImagePricing(mapping, tokenMultiplier);
	}
	return null;
}

const sentenceList = new Intl.ListFormat("en-US", { type: "conjunction" });

function describeUnsizedImage(
	mapping: MediaPricingMapping,
	{ columns, rows, estimated, unsizedPrice }: MediaPricing,
): string | null {
	if (columns.length > 1) {
		return mapping.providerId === "xai"
			? "Without a quality, an image is rendered and billed at medium. Without a size, at 1K."
			: "Without a size or quality, the provider picks them.";
	}
	if (estimated && rows[0]?.label === DEFAULT_SIZE_LABEL) {
		return "Larger sizes use more tokens and cost more.";
	}
	if (!unsizedPrice) {
		return null;
	}
	if (!estimated) {
		return `Without a size, an image costs at most ${formatMediaPrice(unsizedPrice.price)}.`;
	}
	const same = rows.find(
		({ prices }) => prices[0]?.price === unsizedPrice.price,
	);
	return rows.length > 1 && same
		? `Without a size, an image costs the same as at ${same.label}.`
		: null;
}

/** What images cost beyond the listed sizes, in plain sentences. */
export function describeUnlistedImages(
	mapping: MediaPricingMapping,
	pricing: MediaPricing,
): string[] {
	if (pricing.kind !== "image" || pricing.rows.length === 0) {
		return [];
	}
	const { areaPrices } = pricing;
	return [
		describeUnsizedImage(mapping, pricing),
		areaPrices.length > 0 &&
			`Custom sizes are priced by area: ${sentenceList.format(
				areaPrices.map(
					({ upToPixels, price }) =>
						`${formatMediaPrice(price.price)} up to ${upToPixels / 1_000_000} megapixels`,
				),
			)}.`,
		mapping.svgOutput &&
			mapping.providerId === "openai" &&
			"SVG output also bills the tokens of the model that writes the SVG, at that model's rates.",
	].filter((sentence): sentence is string => Boolean(sentence));
}

/** Formatted prices with the labels of the rows that share them, in order. */
export function groupRowsByPrice(
	rows: readonly MediaPricingRow[],
	priceOf: (row: MediaPricingRow) => MediaPrice | null | undefined,
	digits?: number,
): [price: string, labels: string[]][] {
	const labelsByPrice = new Map<string, string[]>();
	for (const row of rows) {
		const price = priceOf(row);
		if (price) {
			const formatted = formatMediaPrice(price.price, digits);
			const labels = labelsByPrice.get(formatted) ?? [];
			labelsByPrice.set(formatted, [...labels, row.label]);
		}
	}
	return Array.from(labelsByPrice);
}

/** Cheapest and priciest unit price, leaving out the reference-video rates. */
export function getMediaPriceRange(
	pricing: MediaPricing,
): { min: number; max: number } | null {
	const values = pricing.rows.flatMap((row) =>
		row.prices.flatMap((price, index) =>
			price && pricing.columns[index].id !== VIDEO_INPUT_COLUMN
				? [price.price]
				: [],
		),
	);
	return values.length > 0
		? { min: Math.min(...values), max: Math.max(...values) }
		: null;
}

/**
 * Decimals that show every price of a table: the exact ones for list prices,
 * three or four for estimates, whose later digits would only suggest precision.
 */
export function getMediaPriceDigits(pricing: MediaPricing): number {
	const values = pricing.rows.flatMap((row) =>
		row.prices.flatMap((price) => (price ? [price.price, price.list] : [])),
	);
	if (pricing.estimated) {
		return Math.min(...values) < 0.05 ? 4 : 3;
	}
	return Math.max(
		2,
		...values.map((value) =>
			new Decimal(value).toDecimalPlaces(PRICE_DECIMALS).decimalPlaces(),
		),
	);
}

export function formatMediaPrice(
	value: number,
	digits = PRICE_DECIMALS,
	fixed = false,
): string {
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: fixed ? digits : 2,
		maximumFractionDigits: digits,
	})}`;
}

/** "4–30 s" for a run, "5 or 10 s" or "6 s" otherwise; null without lengths. */
export function formatVideoLengths(seconds: readonly number[]): string | null {
	if (seconds.length === 0) {
		return null;
	}
	const first = seconds[0];
	const last = seconds[seconds.length - 1];
	if (seconds.length === 1) {
		return `${first} s`;
	}
	const isRun = seconds.length === last - first + 1;
	return isRun && seconds.length > 2
		? `${first}–${last} s`
		: `${seconds.slice(0, -1).join(", ")} or ${last} s`;
}

/** Every clip length offered at any resolution, ascending. */
export function getVideoLengths(pricing: MediaPricing): number[] {
	return Array.from(new Set(pricing.rows.flatMap((row) => row.seconds))).sort(
		(a, b) => a - b,
	);
}

type VideoInput = "frames" | "reference";

function supportsVideoInput(
	mapping: MediaPricingMapping,
	inputMode: VideoInput,
	size: VideoSize,
	length: number,
): boolean {
	return mappingSupportsVideoRequest(
		{
			modelId: mapping.modelId,
			providerId: mapping.providerId,
			supportedVideoSizes: mapping.supportedVideoSizes ?? null,
			supportedVideoDurationsSeconds:
				mapping.supportedVideoDurationsSeconds ?? null,
			supportedVideoDurationsSecondsImageToVideo:
				mapping.supportedVideoDurationsSecondsImageToVideo ?? null,
		},
		inputMode,
		size,
		length,
	);
}

/** Clip lengths of requests that carry frames or reference images. */
export function getVideoInputLengths(
	mapping: MediaPricingMapping,
	inputMode: VideoInput,
): number[] {
	const sizes = (mapping.supportedVideoSizes ?? []).filter(isVideoSize);
	return (mapping.supportedVideoDurationsSeconds ?? []).filter((length) =>
		sizes.some((size) => supportsVideoInput(mapping, inputMode, size, length)),
	);
}

/** "6 or 10 seconds" for running text; null without lengths. */
export function spellVideoLengths(seconds: readonly number[]): string | null {
	return formatVideoLengths(seconds)?.replace(/ s$/, " seconds") ?? null;
}

const VIDEO_INPUTS = [
	{ mode: "frames", label: "a first frame" },
	{ mode: "reference", label: "reference images" },
] as const;

/** A sentence per image input that limits the clip length further. */
export function describeInputLengths(mapping: MediaPricingMapping): string[] {
	const textLengths = spellVideoLengths(
		mapping.supportedVideoDurationsSeconds ?? [],
	);
	return VIDEO_INPUTS.flatMap(({ mode, label }) => {
		const lengths = spellVideoLengths(getVideoInputLengths(mapping, mode));
		return lengths && lengths !== textLengths
			? [`With ${label}, clips are ${lengths} long.`]
			: [];
	});
}

/** Limits on clips that the table and the chips leave out, in sentences. */
export function describeVideoLimits(
	mapping: MediaPricingMapping,
	pricing: MediaPricing,
): string[] {
	if (pricing.kind !== "video") {
		return [];
	}
	const { rows } = pricing;
	const longest = spellVideoLengths(getVideoLengths(pricing));
	const shorter = rows.filter(
		({ seconds }) => spellVideoLengths(seconds) !== longest,
	);
	const takesReferences = (row: MediaPricingRow) =>
		(mapping.supportedVideoSizes ?? [])
			.filter(isVideoSize)
			.some(
				(size) =>
					getVideoResolution(size) === row.id &&
					row.seconds.some((length) =>
						supportsVideoInput(mapping, "reference", size, length),
					),
			);
	const withReferences = rows.filter(takesReferences);
	return [
		...shorter.map(
			({ label, seconds }) =>
				`At ${label}, clips are ${spellVideoLengths(seconds)} long.`,
		),
		...describeInputLengths(mapping),
		...(withReferences.length > 0 && withReferences.length < rows.length
			? [
					`Reference inputs work at ${sentenceList.format(withReferences.map(({ label }) => label))} only.`,
				]
			: []),
		...(isVideoReferenceInputSilent(mapping.modelId)
			? ["With a reference video, up to 4 reference images fit."]
			: []),
	];
}

export type MediaSpecId =
	| "length"
	| "audio"
	| "frames"
	| "reference_images"
	| "reference_video"
	| "reference_audio"
	| "draft"
	| "per_request"
	| "transparent"
	| "svg";

export interface MediaSpec {
	id: MediaSpecId;
	label: string;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** What a mapping accepts and returns, as short labels. */
export function getMediaSpecs(
	mapping: MediaPricingMapping,
	pricing: MediaPricing,
	imageInputRequired?: boolean | null,
): MediaSpec[] {
	const maxInputImages = mapping.maxInputImages ?? 0;
	const specs: (MediaSpec | false | null | undefined)[] =
		pricing.kind === "video"
			? [
					mapping.videoDurationFollowsAudio
						? { id: "length", label: "As long as the audio" }
						: getVideoLengths(pricing).length > 0 && {
								id: "length",
								label: `${formatVideoLengths(getVideoLengths(pricing))}${mapping.supportsVideoAutoDuration ? " or auto" : ""}`,
							},
					pricing.audio && {
						id: "audio",
						label: AUDIO_LABELS[pricing.audio],
					},
					mapping.supportsVideoStartFrame && {
						id: "frames",
						label: `${mapping.supportsVideoEndFrame ? "First and last frame" : "First frame"}${imageInputRequired ? ", required" : ""}`,
					},
					maxInputImages > 0 && {
						id: "reference_images",
						label: plural(maxInputImages, "reference image"),
					},
					supportsVideoReferenceVideoInput(
						`${mapping.providerId}/${mapping.modelId}`,
					) && { id: "reference_video", label: "Reference video" },
					supportsVideoReferenceAudioInput(
						`${mapping.providerId}/${mapping.modelId}`,
					) && { id: "reference_audio", label: "Reference audio" },
					mapping.supportsVideoDraft && { id: "draft", label: "480p drafts" },
				]
			: [
					typeof mapping.maxInputImages === "number" && {
						id: "reference_images",
						label:
							maxInputImages === 0
								? "Text prompts only"
								: `${maxInputImages > 1 ? "Up to " : ""}${plural(maxInputImages, "reference image")}`,
					},
					(mapping.maxImagesPerRequest ?? 1) > 1 && {
						id: "per_request",
						label: `Up to ${mapping.maxImagesPerRequest} per request`,
					},
					mapping.supportsTransparentBackground && {
						id: "transparent",
						label: "Transparent background",
					},
					mapping.svgOutput && { id: "svg", label: "SVG output" },
				];
	return specs.filter((spec): spec is MediaSpec => Boolean(spec));
}

export interface MediaCostEstimate {
	/** Output seconds or image, before inputs. */
	output: number;
	/** Reference-video seconds billed, which can exceed the clip's length. */
	inputVideoSeconds: number;
	inputVideo: number;
	inputImages: number;
	/** One clip or image with its inputs. */
	each: number;
	total: number;
}

/**
 * Cost of `count` clips or images at one cell of the table.
 *
 * BytePlus bills a reference video as at least two thirds of the output length,
 * rounded up (its minimum token tables for Seedance 2.x), so short references
 * never make a clip cheaper than one without.
 */
export function estimateMediaCost(
	pricing: MediaPricing,
	cell: { row: MediaPricingRow; columnId: string },
	request: {
		seconds?: number;
		inputVideoSeconds?: number;
		inputImages?: number;
		count?: number;
	},
): MediaCostEstimate | null {
	const columnIndex = pricing.columns.findIndex(
		({ id }) => id === cell.columnId,
	);
	const rate = cell.row.prices[columnIndex]?.price;
	if (rate === undefined) {
		return null;
	}
	const seconds = pricing.kind === "video" ? (request.seconds ?? 0) : 1;
	const inputVideoSeconds = pricing.columns[columnIndex].billsInputVideo
		? Math.max(request.inputVideoSeconds ?? 0, Math.ceil((seconds * 2) / 3))
		: 0;
	const paidImages = Math.max(
		0,
		(request.inputImages ?? 0) - (pricing.inputImage?.free ?? 0),
	);
	const output = new Decimal(rate).mul(seconds);
	const inputVideo = new Decimal(rate).mul(inputVideoSeconds);
	const inputImages = new Decimal(pricing.inputImage?.price.price ?? 0).mul(
		paidImages,
	);
	const each = output.plus(inputVideo).plus(inputImages);
	return {
		output: output.toNumber(),
		inputVideoSeconds,
		inputVideo: inputVideo.toNumber(),
		inputImages: inputImages.toNumber(),
		each: each.toNumber(),
		total: each.mul(request.count ?? 1).toNumber(),
	};
}
