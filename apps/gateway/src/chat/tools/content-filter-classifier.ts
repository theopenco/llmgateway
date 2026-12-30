import { isProviderIdCompliant } from "@/lib/compliance.js";
import { isEuGatewayMode } from "@/lib/eu-mode.js";

import { logger, toError } from "@llmgateway/logger";

import { reportSkippedContentCheck } from "./content-filter-skips.js";
import {
	checkInternalContentFilter,
	hasInternalContentFilterCredential,
} from "./internal-content-filter.js";
import {
	checkJevContentFilter,
	hasJevContentFilterCredential,
} from "./jev-content-filter.js";
import {
	buildOpenAIContentFilterImageInputs,
	checkOpenAIContentFilter,
	type ContentFilterTextCheck,
	hasOpenAIContentFilterCredential,
	type GatewayContentFilterContext,
	type OpenAIContentFilterCheckResult,
	type OpenAIImageModeration,
} from "./openai-content-filter.js";
import {
	buildContentFilterShadowVerdict,
	buildGatewayContentFilterEvaluation,
	evaluateTieredContentFilter,
	type TieredContentFilterPlan,
} from "./tiered-content-filter.js";

import type { GatewayContentFilterEvaluation } from "@llmgateway/db";
import type {
	BaseMessage,
	ProviderCompliancePolicy,
	ProviderId,
} from "@llmgateway/models";
import type {
	ContentFilterClassifier,
	ContentFilterInternalScope,
} from "@llmgateway/shared";

/**
 * The catalogue provider each classifier calls, for compliance gating. Null
 * for the internal classifier: it runs in our own infrastructure, so prompts
 * never reach a third party.
 */
const CONTENT_FILTER_CLASSIFIER_PROVIDERS: Record<
	ContentFilterClassifier,
	ProviderId | null
> = {
	openai: "openai",
	jev: "typesafe",
	internal: null,
};

/**
 * Whether the organization's compliance policy lets this classifier run. EU
 * mode allows only the internal classifier, which also stops image
 * delegation to OpenAI.
 */
export function isContentFilterClassifierCompliant(
	classifier: ContentFilterClassifier,
	compliancePolicy: ProviderCompliancePolicy | undefined,
): boolean {
	if (isEuGatewayMode()) {
		return classifier === "internal";
	}
	const provider = CONTENT_FILTER_CLASSIFIER_PROVIDERS[classifier];
	return (
		!compliancePolicy ||
		provider === null ||
		isProviderIdCompliant(provider, compliancePolicy)
	);
}

export interface ContentFilterCheckResult extends OpenAIContentFilterCheckResult {
	classifier: ContentFilterClassifier;
	/**
	 * Part of the check came back empty — the text scoring, or the image
	 * moderation delegated alongside it. Whatever did return still stands, so
	 * this never adds a violation; it is what stops the evaluation from
	 * recording a fully successful moderation when one half of a request went
	 * uncovered and the other half's results hide it.
	 */
	partialModerationFailed?: boolean;
	/** Wall-clock time of the whole check, including image delegation. */
	durationMs: number;
	/** The text-only classifier's own time; unset when OpenAI decided. */
	classifierDurationMs?: number;
	/** Calls the internal classifier made, one per chunk. */
	classifierRequests?: number;
	/** Time of the image moderation delegated to OpenAI, when it ran. */
	imageDurationMs?: number;
}

/**
 * Whether a check covered everything it set out to cover. Every failed call
 * leaves an error, so one failed image among several successful ones counts.
 */
function moderationFailed(result: ContentFilterCheckResult): boolean {
	return (
		result.results.length === 0 ||
		result.partialModerationFailed === true ||
		result.errors.length > 0
	);
}

export async function hasClassifierCredential(
	classifier: ContentFilterClassifier,
	organizationId: string,
): Promise<boolean> {
	switch (classifier) {
		case "jev":
			return await hasJevContentFilterCredential(organizationId);
		case "internal":
			return hasInternalContentFilterCredential();
		case "openai":
			return await hasOpenAIContentFilterCredential(organizationId);
	}
}

/** Whether the organization's policy allows a classifier and it is configured. */
async function isClassifierAvailable(
	classifier: ContentFilterClassifier,
	options: {
		context: Pick<GatewayContentFilterContext, "organizationId">;
		classifierAllowed: (classifier: ContentFilterClassifier) => boolean;
	},
): Promise<boolean> {
	return (
		options.classifierAllowed(classifier) &&
		(await hasClassifierCredential(classifier, options.context.organizationId))
	);
}

/**
 * Whether the plan's deciding classifier can produce a verdict. Without one
 * there is no evaluation to attach shadow verdicts to.
 */
export async function isDecidingClassifierAvailable(options: {
	plan: TieredContentFilterPlan;
	context: Pick<GatewayContentFilterContext, "organizationId">;
	classifierAllowed: (classifier: ContentFilterClassifier) => boolean;
	existing?: ContentFilterCheckResult | null;
}): Promise<boolean> {
	return (
		options.existing?.classifier === options.plan.classifier ||
		(await isClassifierAvailable(options.plan.classifier, options))
	);
}

interface ContentFilterRunOptions {
	/** Whether the organization's policy permits OpenAI (image delegation). */
	imagesAllowed: boolean;
	/** False when an admin turned image moderation off: images skip it by design. */
	moderateImages?: boolean;
	/** What the internal classifier reads. Defaults to the whole conversation. */
	internalScope?: ContentFilterInternalScope;
	/** What OpenAI moderation reads of the text. Defaults to the latest turn. */
	openaiScope?: ContentFilterInternalScope;
	/**
	 * Resolves false when image safety flagged an image: then no image goes
	 * to OpenAI moderation, whatever the classifier.
	 */
	imagesCleared?: () => Promise<boolean>;
	/** The request's image calls, shared by all its checks. */
	imageModeration?: OpenAIImageModeration;
	/**
	 * Called with the text scoring as soon as it is in, images or not; null
	 * when the classifier has no text to read.
	 */
	onTextCheck?: (check: ContentFilterTextCheck | null) => void;
}

/**
 * Run one classifier over a request's content.
 *
 * Jev and the internal classifier are text-only, so image parts are moderated
 * through OpenAI and merged in — but only when image moderation is on, the
 * organization's compliance policy permits OpenAI (`imagesAllowed`), and a
 * credential exists.
 * Without that, such a request carries no image coverage at all rather than
 * silently sending image data to a provider the policy excluded.
 */
export async function runContentFilterClassifier(
	classifier: ContentFilterClassifier,
	messages: BaseMessage[],
	context: GatewayContentFilterContext,
	requestSignal: AbortSignal | undefined,
	options: ContentFilterRunOptions,
): Promise<ContentFilterCheckResult> {
	const startTime = performance.now();
	const result = await runClassifierChecks(
		classifier,
		messages,
		context,
		requestSignal,
		options,
	);
	return {
		...result,
		durationMs: Math.round(performance.now() - startTime),
	};
}

const WITHHELD = Symbol("images withheld");

async function runClassifierChecks(
	classifier: ContentFilterClassifier,
	messages: BaseMessage[],
	context: GatewayContentFilterContext,
	requestSignal: AbortSignal | undefined,
	options: ContentFilterRunOptions,
): Promise<Omit<ContentFilterCheckResult, "durationMs">> {
	const hasImages = buildOpenAIContentFilterImageInputs(messages).length > 0;
	// Image safety must clear the images first; flagged ones never go out.
	const imagesCleared = async () =>
		!hasImages || !options.imagesCleared || (await options.imagesCleared());
	if (classifier === "openai") {
		const cleared = await imagesCleared();
		const result = await checkOpenAIContentFilter(
			messages,
			context,
			requestSignal,
			{
				scope: options.openaiScope,
				onTextCheck: options.onTextCheck,
				imageModeration: options.imageModeration,
				...(cleared ? {} : { kinds: ["text" as const] }),
			},
		);
		return { ...result, classifier };
	}

	// The image delegation runs alongside the text check, not after it, so a
	// request with images waits for the slower of the two rather than both.
	// Only the delegation waits for image safety.
	const moderateImages = options.moderateImages !== false && hasImages;
	const [text, image] = await Promise.all([
		runTextCheck(classifier, messages, context, requestSignal, options).then(
			(result) => {
				options.onTextCheck?.(result.textCheck ?? null);
				return result;
			},
		),
		moderateImages && options.imagesAllowed
			? imagesCleared().then(async (cleared) =>
					cleared
						? await runImageCheck(
								messages,
								context,
								requestSignal,
								options.imageModeration,
							)
						: WITHHELD,
				)
			: null,
	]);
	if (image === WITHHELD) {
		// Withheld by design, like image moderation turned off.
		const { requestCount, durationMs, ...textResult } = text;
		return {
			...textResult,
			classifierDurationMs: durationMs,
			...(requestCount !== undefined
				? { classifierRequests: requestCount }
				: {}),
			classifier,
		};
	}
	const {
		requestCount,
		durationMs: classifierDurationMs,
		...textResult
	} = text;
	const timings = {
		classifierDurationMs,
		...(requestCount !== undefined ? { classifierRequests: requestCount } : {}),
	};

	if (!image) {
		return {
			...textResult,
			...timings,
			classifier,
			// Images that should be moderated but cannot be (policy excludes
			// OpenAI, or no credential) leave the check incomplete.
			...(moderateImages ? { partialModerationFailed: true } : {}),
		};
	}
	const { durationMs: imageDurationMs, ...imageResult } = image;

	// Both filters fail open by returning no results, and the delegation only
	// runs when the request actually carries images — so an empty result on
	// either side is a failed check, not an absent one.
	const textFailed =
		textResult.results.length === 0 ||
		textResult.partialModerationFailed === true;
	const errors = [...textResult.errors, ...imageResult.errors];
	if (imageResult.results.length === 0) {
		return {
			...textResult,
			...timings,
			imageDurationMs,
			classifier,
			errors,
			partialModerationFailed: true,
		};
	}

	logger.debug("gateway_content_filter_image_delegated", {
		requestId: context.requestId,
		organizationId: context.organizationId,
		classifier,
		imageResults: imageResult.results.length,
	});

	return {
		classifier,
		...timings,
		imageDurationMs,
		...(textResult.textCheck ? { textCheck: textResult.textCheck } : {}),
		flagged: textResult.flagged || imageResult.flagged,
		model: textResult.model,
		upstreamRequestId:
			textResult.upstreamRequestId ?? imageResult.upstreamRequestId,
		results: [...textResult.results, ...imageResult.results],
		responses: [...textResult.responses, ...imageResult.responses],
		errors,
		// The image results would otherwise make a merged check that never
		// scored the request's text look complete.
		...(textFailed ? { partialModerationFailed: true } : {}),
	};
}

/**
 * Score a request with the tier's classifier and build the evaluation stored on
 * the log.
 *
 * Null when the classifier cannot run for this organization (excluded by its
 * compliance policy, or no credential configured) — the same skip as a
 * deployment with no moderation credential at all, so the filter never fails a
 * customer request over its own unavailability.
 */
export async function evaluateContentFilterWithClassifiers(options: {
	plan: TieredContentFilterPlan;
	messages: BaseMessage[];
	context: GatewayContentFilterContext;
	signal?: AbortSignal;
	/** Whether the organization's policy permits OpenAI (image delegation). */
	imagesAllowed: boolean;
	classifierAllowed: (classifier: ContentFilterClassifier) => boolean;
	/** Result already computed for this request, reused when its classifier matches. */
	existing?: ContentFilterCheckResult | null;
	/** See {@link ContentFilterRunOptions.imagesCleared}. */
	imagesCleared?: () => Promise<boolean>;
	/** See {@link ContentFilterRunOptions.imageModeration}. */
	imageModeration?: OpenAIImageModeration;
}): Promise<ContentFilterOutcome | null> {
	const { plan, messages, context, signal, existing } = options;

	let result: ContentFilterCheckResult;
	if (existing?.classifier === plan.classifier) {
		result = existing;
	} else {
		if (!(await isClassifierAvailable(plan.classifier, options))) {
			if (options.classifierAllowed(plan.classifier)) {
				reportSkippedContentCheck({
					classifier: plan.classifier,
					check: "deciding",
					organizationId: context.organizationId,
				});
			}
			return null;
		}
		result = await runContentFilterClassifier(
			plan.classifier,
			messages,
			context,
			signal,
			{
				imagesAllowed: options.imagesAllowed,
				moderateImages: plan.moderateImages,
				internalScope: plan.internalScope,
				openaiScope: plan.openaiScope,
				imagesCleared: options.imagesCleared,
				imageModeration: options.imageModeration,
			},
		);
	}

	return {
		evaluation: buildGatewayContentFilterEvaluation(
			plan,
			evaluateTieredContentFilter(
				result.results,
				plan.level,
				plan.csamScoreThreshold,
				plan.csamBlockScoreThreshold,
			),
			moderationFailed(result),
			result.durationMs,
			{
				classifierDurationMs: result.classifierDurationMs,
				classifierRequests: result.classifierRequests,
				imageDurationMs: result.imageDurationMs,
				moderationErrors: result.errors,
			},
		),
		results: [result],
	};
}

export interface ContentFilterOutcome {
	evaluation: GatewayContentFilterEvaluation;
	results: ContentFilterCheckResult[];
}

/**
 * Run the plan's shadow classifiers over the request, in parallel and detached
 * from the client's signal. Each runs as it would if it decided (same scope,
 * same image delegation), so a classifier's flag rate stays comparable across
 * setups. A shadow that cannot run for this organization, or fails, is left
 * out and never fails the request. `onTextCheck` gets each shadow's text
 * scoring as soon as it is in, or null once it is certain there is none.
 */
export async function runShadowContentFilters(
	options: Omit<
		Parameters<typeof evaluateContentFilterWithClassifiers>[0],
		"signal"
	>,
	onTextCheck?: (
		classifier: ContentFilterClassifier,
		check: ContentFilterTextCheck | null,
	) => void,
): Promise<ContentFilterCheckResult[]> {
	const { plan, messages, context, existing } = options;
	const settled = await Promise.allSettled(
		plan.shadowClassifiers.map(async (classifier) => {
			if (existing?.classifier === classifier) {
				onTextCheck?.(classifier, existing.textCheck ?? null);
				return existing;
			}
			try {
				if (!(await isClassifierAvailable(classifier, options))) {
					return null;
				}
				return await runContentFilterClassifier(
					classifier,
					messages,
					context,
					undefined,
					{
						imagesAllowed: options.imagesAllowed,
						moderateImages: plan.moderateImages,
						internalScope: plan.internalScope,
						openaiScope: plan.openaiScope,
						imagesCleared: options.imagesCleared,
						imageModeration: options.imageModeration,
						...(onTextCheck
							? {
									onTextCheck: (check: ContentFilterTextCheck | null) =>
										onTextCheck(classifier, check),
								}
							: {}),
					},
				);
			} finally {
				// Only counts when no text check was reported before.
				onTextCheck?.(classifier, null);
			}
		}),
	);
	const results: ContentFilterCheckResult[] = [];
	for (const [index, outcome] of settled.entries()) {
		if (outcome.status === "rejected") {
			logger.warn("Shadow content filter failed", {
				requestId: context.requestId,
				organizationId: context.organizationId,
				classifier: plan.shadowClassifiers[index],
				error: toError(outcome.reason),
			});
		} else if (outcome.value) {
			results.push(outcome.value);
		}
	}
	return results;
}

/** Attach shadow verdicts, and their raw responses, to the deciding outcome. */
export function withShadowVerdicts(
	plan: TieredContentFilterPlan,
	outcome: ContentFilterOutcome,
	shadows: ContentFilterCheckResult[],
): ContentFilterOutcome {
	if (shadows.length === 0) {
		return outcome;
	}
	return {
		evaluation: {
			...outcome.evaluation,
			shadows: shadows.map((result) =>
				buildContentFilterShadowVerdict(
					plan,
					result.classifier,
					evaluateTieredContentFilter(
						result.results,
						plan.level,
						plan.csamScoreThreshold,
						plan.csamBlockScoreThreshold,
					),
					moderationFailed(result),
					result.durationMs,
					{
						classifierDurationMs: result.classifierDurationMs,
						classifierRequests: result.classifierRequests,
						imageDurationMs: result.imageDurationMs,
						moderationErrors: result.errors,
					},
				),
			),
		},
		results: [
			...outcome.results,
			...shadows.filter((result) => !outcome.results.includes(result)),
		],
	};
}

async function runTextCheck(
	classifier: Exclude<ContentFilterClassifier, "openai">,
	messages: BaseMessage[],
	context: GatewayContentFilterContext,
	requestSignal: AbortSignal | undefined,
	options: ContentFilterRunOptions,
): Promise<
	OpenAIContentFilterCheckResult & {
		partialModerationFailed?: boolean;
		requestCount?: number;
		durationMs: number;
	}
> {
	const startTime = performance.now();
	const result =
		classifier === "internal"
			? await checkInternalContentFilter(
					messages,
					context,
					requestSignal,
					options.internalScope,
				)
			: await checkJevContentFilter(messages, context, requestSignal);
	return { ...result, durationMs: Math.round(performance.now() - startTime) };
}

/** OpenAI moderation of the image parts; null without an OpenAI credential. */
async function runImageCheck(
	messages: BaseMessage[],
	context: GatewayContentFilterContext,
	requestSignal: AbortSignal | undefined,
	imageModeration: OpenAIImageModeration | undefined,
): Promise<(OpenAIContentFilterCheckResult & { durationMs: number }) | null> {
	if (!(await hasOpenAIContentFilterCredential(context.organizationId))) {
		reportSkippedContentCheck({
			classifier: "openai",
			check: "images",
			organizationId: context.organizationId,
		});
		return null;
	}
	const startTime = performance.now();
	const result = await checkOpenAIContentFilter(
		messages,
		context,
		requestSignal,
		{ kinds: ["image"], imageModeration },
	);
	return { ...result, durationMs: Math.round(performance.now() - startTime) };
}
