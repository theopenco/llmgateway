import {
	formatMediaPrice,
	formatVideoLengths,
	getMediaPriceDigits,
	getMediaPriceRange,
	getMediaPricing,
	getVideoInputLengths,
	getVideoLengths,
	VIDEO_INPUT_COLUMN,
} from "@llmgateway/shared/media-pricing";
import { estimateVideoInputDurationSeconds } from "@llmgateway/shared/video-generation-config";

import type { ApiModelProviderMapping, ApiProvider } from "./fetch-models";
import type {
	MediaPricing,
	MediaPricingMapping,
	VideoAudioSupport,
} from "@llmgateway/shared/media-pricing";

export const STANDARD_TIER = "standard";

export interface MediaPricingProvider {
	id: string;
	name: string;
	/** Price table per service tier the provider offers. */
	pricing: Record<string, MediaPricing>;
	/** Input images a priced request takes. */
	inputImages: { min: number; max: number };
	/** Longest billed reference video, in seconds. */
	maxInputVideoSeconds: number;
	/** Longest clip when its length follows the audio track. */
	maxAudioSeconds: number | null;
}

export interface MediaPricingData {
	tiers: { id: string; name: string }[];
	/** Cheapest first. */
	providers: MediaPricingProvider[];
}

interface MediaModel {
	output?: readonly string[] | null;
	imageInputRequired?: boolean | null;
	maxVideoDurationSeconds?: number;
}

function inputImageLimits(
	mapping: MediaPricingMapping,
	model: MediaModel,
): MediaPricingProvider["inputImages"] {
	const frames =
		Number(mapping.supportsVideoStartFrame === true) +
		Number(mapping.supportsVideoEndFrame === true);
	return {
		min: model.imageInputRequired ? 1 : 0,
		max: Math.max(frames, mapping.maxInputImages ?? 0),
	};
}

/** The price a table is ranked by: its lowest rate, or its output tokens. */
export function getLowestMediaPrice(pricing: MediaPricing): number {
	return (
		getMediaPriceRange(pricing)?.min ??
		pricing.tokenRates.find(({ id }) => id === "image_output")?.price.price ??
		Infinity
	);
}

/** Price tables of an image or video model; null for every other model. */
export function buildMediaPricing(
	model: MediaModel,
	details: { provider: ApiModelProviderMapping; providerInfo: ApiProvider }[],
): MediaPricingData | null {
	const tiers = new Map([[STANDARD_TIER, "Standard"]]);
	const providers: MediaPricingProvider[] = [];
	for (const { provider, providerInfo } of details) {
		const standard = getMediaPricing(provider, model.output);
		if (!standard) {
			continue;
		}
		const pricing: Record<string, MediaPricing> = { [STANDARD_TIER]: standard };
		for (const tier of providerInfo.serviceTiers ?? []) {
			const tiered = getMediaPricing(provider, model.output, tier.multiplier);
			if (tiered) {
				pricing[tier.id] = tiered;
				tiers.set(tier.id, tier.name);
			}
		}
		providers.push({
			id: provider.id,
			name: `${providerInfo.name ?? provider.providerId}${provider.region ? ` (${provider.region})` : ""}`,
			pricing,
			inputImages: inputImageLimits(provider, model),
			maxInputVideoSeconds: estimateVideoInputDurationSeconds(
				provider,
				true,
				model.maxVideoDurationSeconds,
			),
			maxAudioSeconds: provider.videoDurationFollowsAudio
				? (model.maxVideoDurationSeconds ?? null)
				: null,
		});
	}
	if (providers.length === 0) {
		return null;
	}
	const lowest = (provider: MediaPricingProvider) =>
		getLowestMediaPrice(provider.pricing[STANDARD_TIER]);
	return {
		tiers: Array.from(tiers, ([id, name]) => ({ id, name })),
		providers: providers.sort((x, y) =>
			lowest(x) === lowest(y) ? 0 : lowest(x) - lowest(y),
		),
	};
}

/** Providers offering a service tier, with identical price tables as one. */
export function groupMediaProviders(
	providers: MediaPricingProvider[],
	tierId: string,
): { providers: MediaPricingProvider[]; pricing: MediaPricing }[] {
	const groups = new Map<
		string,
		{ providers: MediaPricingProvider[]; pricing: MediaPricing }
	>();
	for (const provider of providers) {
		const pricing = provider.pricing[tierId];
		if (!pricing) {
			continue;
		}
		const key = JSON.stringify([
			pricing,
			provider.inputImages,
			provider.maxInputVideoSeconds,
			provider.maxAudioSeconds,
		]);
		const group = groups.get(key);
		if (group) {
			group.providers.push(provider);
		} else {
			groups.set(key, { providers: [provider], pricing });
		}
	}
	return Array.from(groups.values());
}

const listFormat = new Intl.ListFormat("en-US", { type: "conjunction" });

/** "$0.103 per second at 480p, $0.231 at 720p, and $0.569 at 1080p" */
function describeColumn(pricing: MediaPricing, columnIndex: number): string {
	const digits = getMediaPriceDigits(pricing);
	const labelsByPrice = new Map<string, string[]>();
	for (const row of pricing.rows) {
		const price = row.prices[columnIndex];
		if (price) {
			const formatted = formatMediaPrice(price.price, digits);
			const label = row.label.startsWith("Any ")
				? row.label.toLowerCase()
				: row.label;
			labelsByPrice.set(formatted, [
				...(labelsByPrice.get(formatted) ?? []),
				label,
			]);
		}
	}
	const unit = pricing.kind === "video" ? "second" : "image";
	return listFormat.format(
		Array.from(
			labelsByPrice,
			([price, labels], index) =>
				`${price}${index === 0 ? ` per ${unit}` : ""} at ${listFormat.format(labels)}`,
		),
	);
}

const AUDIO_SENTENCE: Record<VideoAudioSupport, string> = {
	optional: "Turning audio on or off does not change the price.",
	always: "Every clip includes audio.",
	never: "Clips are silent.",
};

/** What the model costs, in plain sentences for the page, the FAQ and search. */
export function describeMediaPricing(
	modelName: string,
	pricing: MediaPricing,
): string {
	const { columns, rows, tokenRates, inputImage, audio, kind } = pricing;
	if (rows.length === 0) {
		const rates = tokenRates
			.filter(({ id }) => id !== "cached_input")
			.map(
				({ label, price }) =>
					`${formatMediaPrice(price.price, 4)} per 1M ${label.toLowerCase()} tokens`,
			);
		return `${modelName} is billed by tokens: ${listFormat.format(rates)}. Each image's token count depends on its size and quality.`;
	}

	const sentences: string[] = [];
	const silentIndex = columns.findIndex(({ id }) => id === "silent");
	const videoIndex = columns.findIndex(({ id }) => id === VIDEO_INPUT_COLUMN);
	if (kind === "image" && columns.length > 1) {
		const range = getMediaPriceRange(pricing);
		const digits = getMediaPriceDigits(pricing);
		sentences.push(
			`${modelName} costs ${formatMediaPrice(range?.min ?? 0, digits)} to ${formatMediaPrice(range?.max ?? 0, digits)} per image, depending on quality and size.`,
		);
	} else if (silentIndex > 0) {
		sentences.push(
			`${modelName} costs ${describeColumn(pricing, 0)} with audio.`,
			`Without audio it costs ${describeColumn(pricing, silentIndex)}.`,
		);
	} else {
		sentences.push(`${modelName} costs ${describeColumn(pricing, 0)}.`);
		if (audio) {
			sentences.push(AUDIO_SENTENCE[audio]);
		}
	}
	if (videoIndex > 0) {
		sentences.push(
			columns[videoIndex].billsInputVideo
				? "With a reference video, its seconds are billed too, at a lower rate."
				: `With a reference video it costs ${describeColumn(pricing, videoIndex)}.`,
		);
	}
	if (inputImage) {
		sentences.push(
			`Each ${kind === "video" ? "input" : "reference"} image adds ${formatMediaPrice(inputImage.price.price)}${
				inputImage.free > 0
					? ` after the first${inputImage.free > 1 ? ` ${inputImage.free}` : ""}`
					: ""
			}.`,
		);
	}
	if (pricing.estimated) {
		sentences.push("The provider bills tokens, so these are estimates.");
	}
	return sentences.join(" ");
}

/** Price span and unit for the page's structured data. */
export function getMediaOffer(data: MediaPricingData): {
	prices: number[];
	unit: string;
} {
	const pricings = data.providers.map(({ pricing }) => pricing[STANDARD_TIER]);
	const ranges = pricings.flatMap((pricing) => {
		const range = getMediaPriceRange(pricing);
		return range ? [range.min, range.max] : [];
	});
	if (ranges.length > 0) {
		return {
			prices: ranges,
			unit: pricings[0].kind === "video" ? "per second" : "per image",
		};
	}
	return {
		prices: pricings.flatMap(({ tokenRates }) =>
			tokenRates
				.filter(({ id }) => id === "image_output")
				.map(({ price }) => price.price),
		),
		unit: "per 1M image output tokens",
	};
}

const VIDEO_INPUTS = [
	{ mode: "frames", label: "a first frame" },
	{ mode: "reference", label: "reference images" },
] as const;

/** A sentence per image input that limits the clip length further. */
export function describeInputLengths(mapping: MediaPricingMapping): string[] {
	const textLengths = formatVideoLengths(
		mapping.supportedVideoDurationsSeconds ?? [],
	);
	return VIDEO_INPUTS.flatMap(({ mode, label }) => {
		const lengths = formatVideoLengths(getVideoInputLengths(mapping, mode));
		return lengths && lengths !== textLengths
			? [`With ${label}, clips are ${lengths.replace(/ s$/, " seconds")} long.`]
			: [];
	});
}

/** Billing rules the price table cannot show. */
export function buildMediaPricingNotes(
	data: MediaPricingData,
	mappings: MediaPricingMapping[],
): string[] {
	const pricings = data.providers.map(({ pricing }) => pricing[STANDARD_TIER]);
	const isVideo = pricings[0].kind === "video";
	const notes: string[] = [];
	if (pricings.some(({ rows }) => rows.some((row) => row.tokenPrices))) {
		notes.push(
			"The provider meters tokens, not seconds. The per-second rates assume 16:9 video at 24 fps, and the final charge follows the tokens it reports. If it reports none, the per-second rate applies.",
		);
	} else if (pricings.some(({ estimated, rows }) => estimated && rows.length)) {
		notes.push(
			isVideo
				? "The provider meters tokens. Each clip is billed for the tokens it reports, at the token rates above."
				: "The provider meters tokens, and the prices above cover the image alone. Prompts and reference images add input tokens, billed at the token rates above.",
		);
	}
	if (
		pricings.some(({ columns }) =>
			columns.some(({ billsInputVideo }) => billsInputVideo),
		)
	) {
		notes.push(
			`The provider counts a reference video as at least two thirds of the clip's length, even when it is shorter. If it reports no tokens, the reference is billed as ${data.providers[0].maxInputVideoSeconds} seconds at the rate without one.`,
		);
	}
	if (mappings.some(({ supportsVideoDraft }) => supportsVideoDraft)) {
		notes.push(
			"Drafts render at 480p and cost the 480p rate. Finishing one at a higher resolution is a new render at that rate.",
		);
	}
	if (
		mappings.some(({ supportsVideoAutoDuration }) => supportsVideoAutoDuration)
	) {
		notes.push(
			"Send `seconds: -1` to let the model pick the length. Credits are held for the longest clip, and the charge follows what the provider reports.",
		);
	}
	const [inputLengths, ...otherLengths] = mappings.map((mapping) =>
		describeInputLengths(mapping).join(" "),
	);
	if (inputLengths && otherLengths.every((text) => text === inputLengths)) {
		notes.push(inputLengths);
	}
	const { unsizedPrice, areaPrices } = pricings[0];
	if (unsizedPrice) {
		notes.push(
			`Without a size, an image costs at most ${formatMediaPrice(unsizedPrice.price)}.`,
		);
	}
	if (areaPrices.length > 0) {
		notes.push(
			`Custom sizes are priced by area: ${listFormat.format(
				areaPrices.map(
					({ upToPixels, price }) =>
						`${formatMediaPrice(price.price)} up to ${upToPixels / 1_000_000} megapixels`,
				),
			)}.`,
		);
	}
	const outputRate = pricings[0].tokenRates.find(
		({ id }) => id === "image_output",
	);
	if (outputRate && pricings[0].rows.length === 0) {
		notes.push(
			`1,000 image output tokens cost ${formatMediaPrice(outputRate.price.price / 1000)}. Larger sizes and higher quality use more of them.`,
		);
	}
	notes.push(
		isVideo
			? "Failed, canceled and expired jobs cost nothing. Once billed, a job reports its exact charge in `usage.cost`."
			: "Every billed response reports its exact charge in `usage.cost`.",
	);
	return notes;
}

export interface ModelFact {
	label: string;
	value: string;
	hint?: string;
}

function rangeLabel(values: string[]): string {
	const first = values[0];
	const last = values[values.length - 1];
	return first === last ? first : `${first} – ${last}`;
}

function priceFact(pricings: MediaPricing[]): ModelFact {
	const ranges = pricings.flatMap((pricing) => {
		const range = getMediaPriceRange(pricing);
		return range ? [range] : [];
	});
	if (ranges.length === 0) {
		const outputs = pricings.flatMap(({ tokenRates }) =>
			tokenRates.filter(({ id }) => id === "image_output"),
		);
		return {
			label: "Image output",
			value: formatMediaPrice(
				Math.min(...outputs.map(({ price }) => price.price)),
				4,
			),
			hint: "per 1M tokens",
		};
	}
	// Three decimals keep the range on one line; the table has the exact rates.
	const digits = Math.min(3, Math.max(...pricings.map(getMediaPriceDigits)));
	return {
		label: "Price",
		value: rangeLabel([
			formatMediaPrice(Math.min(...ranges.map(({ min }) => min)), digits),
			formatMediaPrice(Math.max(...ranges.map(({ max }) => max)), digits),
		]),
		hint: pricings[0].kind === "video" ? "per second" : "per image",
	};
}

function videoFacts(
	mappings: { mapping: MediaPricingMapping; pricing: MediaPricing }[],
	maxVideoDurationSeconds: number | undefined,
): ModelFact[] {
	const pricings = mappings.map(({ pricing }) => pricing);
	const resolutions = Array.from(
		new Set(pricings.flatMap(({ rows }) => rows.map(({ label }) => label))),
	);
	const lengths = Array.from(new Set(pricings.flatMap(getVideoLengths))).sort(
		(a, b) => a - b,
	);
	const followsAudio = mappings.some(
		({ mapping }) => mapping.videoDurationFollowsAudio,
	);
	const picksLength = mappings.some(
		({ mapping }) => mapping.supportsVideoAutoDuration,
	);
	const facts: ModelFact[] = [
		{
			label: "Resolution",
			value: rangeLabel(resolutions),
			hint:
				resolutions.length > 1 ? `${resolutions.length} options` : undefined,
		},
	];
	if (followsAudio && maxVideoDurationSeconds) {
		facts.push({
			label: "Length",
			value: `Up to ${maxVideoDurationSeconds} s`,
			hint: "follows the audio",
		});
	} else if (lengths.length > 0) {
		facts.push({
			label: "Length",
			value: formatVideoLengths(lengths) ?? "",
			hint: picksLength ? "or let the model pick" : "per clip",
		});
	}
	const splitsAudio = pricings.some(
		({ columns }) => columns.findIndex(({ id }) => id === "silent") > 0,
	);
	const support = pricings[0].audio;
	facts.push(
		support === "optional"
			? {
					label: "Audio",
					value: "On or off",
					hint: splitsAudio ? "silent costs less" : "same price",
				}
			: support === "always"
				? { label: "Audio", value: "Included", hint: "in every clip" }
				: { label: "Audio", value: "None", hint: "silent video" },
	);
	return facts;
}

function imageFacts(
	mappings: {
		mapping: MediaPricingMapping & {
			supportedImageSizes?: readonly string[] | null;
			supportsCustomImageSize?: boolean | null;
		};
		pricing: MediaPricing;
	}[],
): ModelFact[] {
	const facts: ModelFact[] = [];
	const resolutions = Array.from(
		new Set(
			mappings.flatMap(
				({ mapping }) => mapping.supportedImageResolutions ?? [],
			),
		),
	).sort((a, b) => Number.parseFloat(a) - Number.parseFloat(b));
	const sizes = Array.from(
		new Set(
			mappings.flatMap(({ mapping }) => mapping.supportedImageSizes ?? []),
		),
	);
	const custom = mappings.some(
		({ mapping }) => mapping.supportsCustomImageSize,
	);
	if (resolutions.length > 0) {
		facts.push({
			label: "Resolution",
			value: rangeLabel(resolutions),
			hint: custom ? "or a custom size" : undefined,
		});
	} else if (sizes.length > 0) {
		const area = (size: string) =>
			size
				.split("x")
				.reduce((product, side) => product * Number.parseInt(side, 10), 1);
		const largest = sizes.reduce((best, size) =>
			area(size) > area(best) ? size : best,
		);
		facts.push({
			label: "Resolution",
			value: `Up to ${largest.replace("x", "×")}`,
			hint: `${sizes.length} sizes${custom ? " or custom" : ""}`,
		});
	}
	const imageLimits = mappings.flatMap(
		({ mapping }) => mapping.maxInputImages ?? [],
	);
	const maxImages = Math.max(...imageLimits);
	const inputImage = mappings.find(({ pricing }) => pricing.inputImage)?.pricing
		.inputImage;
	if (imageLimits.length > 0) {
		facts.push(
			maxImages > 0
				? {
						label: "Reference images",
						value: `Up to ${maxImages}`,
						hint: inputImage
							? `${formatMediaPrice(inputImage.price.price)} each${inputImage.free > 0 ? " after the first" : ""}`
							: "per request",
					}
				: {
						label: "Reference images",
						value: "None",
						hint: "text prompts only",
					},
		);
	}
	return facts;
}

/** Header tiles of an image or video model, price first. */
export function buildMediaFacts(
	mappings: Parameters<typeof imageFacts>[0],
	maxVideoDurationSeconds?: number,
): ModelFact[] {
	const pricings = mappings.map(({ pricing }) => pricing);
	return [
		priceFact(pricings),
		...(pricings[0].kind === "video"
			? videoFacts(mappings, maxVideoDurationSeconds)
			: imageFacts(mappings)),
	];
}
