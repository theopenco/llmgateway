import { perMillion, applyDiscount } from "@/lib/discount";
import {
	describeInputLengths,
	describeMediaPricing,
	getLowestMediaPrice,
} from "@/lib/media-pricing";

import {
	formatVideoLengths,
	getMediaPricing,
} from "@llmgateway/shared/media-pricing";
import { formatNumber } from "@llmgateway/shared/number-format";
import { isVideoReferenceInputSilent } from "@llmgateway/shared/video-generation-config";

import type { ModelDefinition } from "@llmgateway/models";
import type {
	MediaPricing,
	MediaPricingMapping,
} from "@llmgateway/shared/media-pricing";

export interface ModelFaq {
	question: string;
	answer: string;
}

interface MediaFaqMapping {
	mapping: MediaPricingMapping;
	pricing: MediaPricing;
}

interface FaqProviderInfo extends Omit<MediaPricingMapping, "modelId"> {
	providerInfo?: { name: string } | undefined;
	contextSize?: number | null;
	ocrPagePrice?: string | number | null;
	tools?: boolean | null;
	jsonOutput?: boolean | null;
	jsonOutputSchema?: boolean | null;
	vision?: boolean | null;
	reasoning?: boolean | null;
}

function formatReleaseDate(date: Date): string {
	// Release dates are declared as UTC midnights; formatting in the server's
	// local timezone would shift them to the previous day west of UTC.
	return date.toLocaleDateString("en-US", {
		year: "numeric",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});
}

/** What /v1/images/edits accepts, whatever the model takes. */
const MAX_EDIT_IMAGES = 16;

const orList = new Intl.ListFormat("en-US", { type: "disjunction" });

function spellLengths(seconds: readonly number[]): string | null {
	return formatVideoLengths(seconds)?.replace(/ s$/, " seconds") ?? null;
}

function imageEditAnswer(displayName: string, maxImages: number): string {
	if (maxImages === 0) {
		return `No. ${displayName} generates images from text prompts only.`;
	}
	if (maxImages === 1) {
		return "Yes. Send the image to /v1/images/edits, or as an image part in a chat request.";
	}
	const channels =
		maxImages > MAX_EDIT_IMAGES
			? `as image parts in a chat request, or up to ${MAX_EDIT_IMAGES} in a JSON request to /v1/images/edits`
			: "in a JSON request to /v1/images/edits, or as image parts in a chat request";
	return `Yes. Send up to ${maxImages} reference images ${channels}, to edit or combine them.`;
}

function videoLengthAnswer(
	{ mapping, pricing }: MediaFaqMapping,
	maxVideoDurationSeconds: number | undefined,
): string {
	if (mapping.videoDurationFollowsAudio) {
		return `Clips are as long as the audio track${maxVideoDurationSeconds ? `, up to ${maxVideoDurationSeconds} seconds` : ""}.`;
	}
	const resolutionsByLength = new Map<string, string[]>();
	for (const { label, seconds } of pricing.rows) {
		const length = spellLengths(seconds) ?? "any length";
		resolutionsByLength.set(length, [
			...(resolutionsByLength.get(length) ?? []),
			label,
		]);
	}
	return [
		`Clips can be ${Array.from(
			resolutionsByLength,
			([length, labels]) => `${length} long at ${orList.format(labels)}`,
		).join(", and ")}.`,
		...describeInputLengths(mapping),
	].join(" ");
}

function videoAudioAnswer(
	displayName: string,
	{ mapping, pricing }: MediaFaqMapping,
): string {
	if (mapping.videoDurationFollowsAudio) {
		return "No. It lip-syncs to the audio track you send, and the clip plays that track.";
	}
	if (pricing.audio === "never") {
		return `No. ${displayName} generates silent video.`;
	}
	if (pricing.audio === "always") {
		return "Yes. Every clip includes audio, and it cannot be turned off.";
	}
	return [
		"Yes. Audio is on by default and can be turned off.",
		pricing.columns.some(({ id }) => id === "silent")
			? "Silent clips have their own rates."
			: "The price is the same either way.",
		...(isVideoReferenceInputSilent(mapping.modelId)
			? ["Clips made from a reference video are silent."]
			: []),
	].join(" ");
}

// Builds the FAQ shown on a model detail page (and its FAQPage JSON-LD)
// entirely from catalogue data, so answers never go stale relative to the
// pricing and capability tables rendered above them.
export function buildModelFaqs(
	modelDef: ModelDefinition,
	providers: FaqProviderInfo[],
): ModelFaq[] {
	const displayName = modelDef.name ?? modelDef.id;
	const faqs: ModelFaq[] = [];

	const providerNames = Array.from(
		new Set(providers.map((p) => p.providerInfo?.name ?? p.providerId)),
	);

	faqs.push({
		question: `What is ${displayName}?`,
		answer: `${
			modelDef.description?.replace(/[^.!?]$/, "$&.") ??
			`${displayName} is an AI model available through LLM Gateway.`
		} You can access it through LLM Gateway's OpenAI-compatible API with automatic provider routing, fallback, and cost analytics.`,
	});

	const media = providers
		.flatMap((provider): MediaFaqMapping[] => {
			const mapping = { ...provider, modelId: modelDef.id };
			const pricing = getMediaPricing(mapping, modelDef.output);
			return pricing ? [{ mapping, pricing }] : [];
		})
		.sort(
			(a, b) => getLowestMediaPrice(a.pricing) - getLowestMediaPrice(b.pricing),
		);

	const discountedPerMillion = (
		price: FaqProviderInfo["inputPrice"],
		discount: FaqProviderInfo["discount"],
	): number | null => {
		const n = perMillion(price);
		return n === null ? null : applyDiscount(n, discount);
	};
	const inputPrices = providers
		.map((p) => discountedPerMillion(p.inputPrice, p.discount))
		.filter((n): n is number => n !== null && Number.isFinite(n));
	const outputPrices = providers
		.map((p) => discountedPerMillion(p.outputPrice, p.discount))
		.filter((n): n is number => n !== null && Number.isFinite(n));

	const ocrPagePrices = providers
		.map((p) => applyDiscount(Number(p.ocrPagePrice ?? 0), p.discount))
		.filter((n) => Number.isFinite(n) && n > 0);

	if (modelDef.free) {
		faqs.push({
			question: `How much does ${displayName} cost?`,
			answer: `${displayName} is currently free to use through LLM Gateway.`,
		});
	} else if (media.length > 0) {
		faqs.push({
			question: `How much does ${displayName} cost?`,
			answer: describeMediaPricing(displayName, media[0].pricing),
		});
	} else if (ocrPagePrices.length > 0) {
		faqs.push({
			question: `How much does ${displayName} cost?`,
			answer: `${displayName} is billed per page processed, starting at $${(Math.min(...ocrPagePrices) * 1000).toFixed(2)} per 1,000 pages, depending on the provider. The pricing table above always reflects the current per-provider rates.`,
		});
	} else if (inputPrices.length > 0 && outputPrices.length > 0) {
		const minInput = Math.min(...inputPrices);
		const minOutput = Math.min(...outputPrices);
		faqs.push({
			question: `How much does ${displayName} cost?`,
			answer: `Pricing for ${displayName} on LLM Gateway starts at $${minInput.toFixed(2)} per million input tokens and $${minOutput.toFixed(2)} per million output tokens, depending on the provider. The pricing table above always reflects the current per-provider rates.`,
		});
	} else {
		faqs.push({
			question: `How much does ${displayName} cost?`,
			answer: `${displayName} uses non-token pricing (for example per request, per second, or per page). The provider cards above show the exact current rates for each provider.`,
		});
	}

	const maxContext = Math.max(...providers.map((p) => p.contextSize ?? 0));
	const imageLimits = media.flatMap(
		({ mapping }) => mapping.maxInputImages ?? [],
	);
	if (media[0]?.pricing.kind === "video") {
		faqs.push(
			{
				question: `How long can ${displayName} videos be?`,
				answer: videoLengthAnswer(media[0], modelDef.maxVideoDurationSeconds),
			},
			{
				question: `Does ${displayName} generate audio?`,
				answer: videoAudioAnswer(displayName, media[0]),
			},
		);
	} else if (imageLimits.length > 0) {
		faqs.push({
			question: `Can ${displayName} edit images?`,
			answer: imageEditAnswer(displayName, Math.max(...imageLimits)),
		});
	} else if (media.length === 0 && maxContext > 0) {
		faqs.push({
			question: `What is the context length of ${displayName}?`,
			answer: `${displayName} supports a context window of up to ${formatNumber(maxContext)} tokens on its largest provider deployment.`,
		});
	}

	if (providerNames.length > 0) {
		faqs.push({
			question: `Which providers serve ${displayName}?`,
			answer: `${displayName} is served by ${providerNames.join(", ")} through LLM Gateway. Requests are automatically routed to the best available provider, with fallback when a provider has issues.`,
		});
	}

	if (media.length === 0) {
		faqs.push(toolFaq(displayName, providers));
	}

	if (modelDef.releasedAt) {
		faqs.push({
			question: `When was ${displayName} released?`,
			answer: `${displayName} was released on ${formatReleaseDate(modelDef.releasedAt)}.`,
		});
	}

	return faqs;
}

function toolFaq(displayName: string, providers: FaqProviderInfo[]): ModelFaq {
	const hasTools = providers.some((p) => p.tools);
	// STRICT ONLY: schema-enforced structured outputs. Soft jsonOutput
	// (response_format json_object / nudged) carries no schema guarantee and
	// must NOT be presented as structured outputs. The strict flag is
	// upstream-provider-dependent — the gateway never emulates schema
	// enforcement, so a mapping without jsonOutputSchema rejects json_schema.
	const hasStrictJson = providers.some((p) => p.jsonOutputSchema);
	const hasSoftJson = providers.some((p) => p.jsonOutput);
	return {
		question: `Does ${displayName} support tool calling and structured outputs?`,
		answer:
			hasTools && hasStrictJson
				? `Yes. ${displayName} supports both tool (function) calling and strict JSON output schema (upstream-enforced) through LLM Gateway.`
				: hasTools
					? hasSoftJson
						? `${displayName} supports tool (function) calling and soft JSON output, but NOT strict JSON output schema (its upstream provider does not enforce it).`
						: `${displayName} supports tool (function) calling, but not JSON output modes.`
					: hasStrictJson
						? `${displayName} supports strict JSON output schema, but not tool calling.`
						: hasSoftJson
							? `${displayName} supports soft JSON output, but not tool calling or strict JSON output schema.`
							: `No. ${displayName} does not currently support tool calling or structured JSON outputs through LLM Gateway.`,
	};
}

export function buildFaqSchema(faqs: ModelFaq[]) {
	return {
		"@context": "https://schema.org",
		"@type": "FAQPage",
		mainEntity: faqs.map((faq) => ({
			"@type": "Question",
			name: faq.question,
			acceptedAnswer: {
				"@type": "Answer",
				text: faq.answer,
			},
		})),
	};
}
