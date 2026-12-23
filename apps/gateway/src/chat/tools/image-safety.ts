import { createHash, createHmac } from "node:crypto";

import { z } from "zod";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { computeImagePdq } from "@/lib/image-pdq.js";
import { getOrganizationLifetimeSpend } from "@/lib/org-rate-limit.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import {
	childSafetyMatchAlertKey,
	openChildSafetyReviewCase,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { getOrgContentFilterTier } from "@llmgateway/shared";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import { isAutoSuspendEligible } from "./child-safety-review.js";
import { recordMediaChildSafetyStats } from "./child-safety-stats.js";
import {
	listRequestImages,
	loadImageBytes,
	md5,
	nativeImageSource,
	storeFlaggedPayload,
	type FlaggedPayloadOrigin,
	type RequestImage,
	type StoreFlaggedPayloadOptions,
} from "./flagged-payload.js";

import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type { TieredContentFilterOrg } from "./tiered-content-filter.js";
import type { BaseMessage } from "@llmgateway/models";
import type {
	ChildSafetyReviewSettings,
	ContentFilterSettings,
	ImageSafetySettings,
} from "@llmgateway/shared";

/**
 * Image safety client. The internal moderation service decides; this side
 * only hashes images, applies the decision and records what was found. Which
 * hash lists and classifiers the service consults is configured there.
 */

/**
 * Images screened per request, newest first. A request with more counts as
 * incomplete: its images are kept from OpenAI moderation and the fail mode
 * applies.
 */
const MAX_SCANNED_IMAGES = 16;
/** Image bytes sent per request; later images go as hashes only. */
const MAX_SENT_IMAGE_BYTES = 20 * 1024 * 1024;

const imageVerdictSchema = z.object({
	index: z.number().int(),
	verdict: z.enum(["match", "suspected", "clear", "unknown"]),
	category: z.string().nullish(),
	// A score outside 0-1 is no evidence; it reads as missing.
	score: z
		.number()
		.nullish()
		.transform((score) =>
			score !== null && score !== undefined && score >= 0 && score <= 1
				? score
				: null,
		),
	matchType: z.string().nullish(),
	// The service confirms the match as CSAM. A service without the field sends
	// none, which reads as unconfirmed: review without auto-suspension.
	confirmedCsam: z.boolean().default(false),
	signals: z
		.array(
			z.object({
				source: z.string(),
				verdict: z.string(),
				score: z.number().nullish(),
			}),
		)
		.optional(),
});

const scanResponseSchemas = {
	images: z.object({
		decision: z.enum(["allow", "block"]),
		images: z.array(imageVerdictSchema),
		incomplete: z.boolean().default(false),
	}),
	// Video verdicts may carry more fields; only the shared ones count.
	videos: z.object({
		decision: z.enum(["allow", "block"]),
		videos: z.array(imageVerdictSchema),
		incomplete: z.boolean().default(false),
	}),
};

export type ImageSafetyVerdict = z.infer<typeof imageVerdictSchema> & {
	/** SHA-256 of a matched item's bytes, set by the gateway: alert dedupe. */
	sha256?: string;
};

export interface ImageSafetyOutcome {
	/**
	 * - `passed`: nothing found. `logged`: found, not blocked (scan only).
	 * - `blocked`: the service decided to block and blocking is on.
	 * - `failed_open` / `failed_closed`: the scan failed; the fail mode decided.
	 */
	action: "passed" | "logged" | "blocked" | "failed_open" | "failed_closed";
	/** An image matched a hash list or a classifier suspects it. */
	flagged: boolean;
	/** The service's decision, when it answered. */
	decision?: "allow" | "block";
	images: ImageSafetyVerdict[];
	incomplete: boolean;
	durationMs: number;
}

export interface StartedImageSafetyScan {
	/** Blocking is on: await `outcome` before the provider call. */
	blocking: boolean;
	/** Settles with the outcome; tracked for graceful shutdown. */
	outcome: Promise<ImageSafetyOutcome>;
	/**
	 * Whether the request's images may go to the general classifiers. False
	 * once an image is flagged: suspected CSAM never reaches them.
	 */
	imagesCleared: () => Promise<boolean>;
}

let warnedPlaintext = false;

// No token: the service must be reachable only from the gateway (in-cluster,
// behind a network policy).
export function getServiceConfig(): { url: string } | null {
	const url = process.env.LLM_MODERATION_URL?.trim();
	if (!url) {
		return null;
	}
	// In-cluster http is fine; anything crossing a network the operator does
	// not control should use https.
	if (!warnedPlaintext && url.startsWith("http://")) {
		warnedPlaintext = true;
		logger.warn(
			"LLM_MODERATION_URL uses http://; use https:// unless it stays inside your cluster",
		);
	}
	return { url: url.replace(/\/+$/, "") };
}

// Share of a scan's budget its images may spend waiting for and decoding PDQ.
const DECODE_SHARE = 0.5;

// Longest wait for the organization's trust level, within the deadline.
const TIER_LOOKUP_GRACE_MS = 200;

export async function sleep<T>(ms: number, value: T): Promise<T> {
	return await new Promise((resolve) => {
		setTimeout(() => resolve(value), ms);
	});
}

interface HashedImage {
	index: number;
	sha256: string | null;
	/** Exact-copy lookups against hash lists that only carry MD5. */
	md5: string | null;
	pdq: string | null;
	pdqQuality: number | null;
	mimeType: string | null;
	bytes: number;
	data?: string;
}

/** Bytes a scan read for remote images, kept as evidence for a finding. */
export type ScreenedImages = Map<string, { bytes: Buffer; mimeType?: string }>;

async function hashImage(
	image: RequestImage,
	sendBudget: { remaining: number } | null,
	{ signal, decodeBy }: { signal: AbortSignal; decodeBy: number },
	screened: ScreenedImages,
): Promise<HashedImage> {
	const empty = {
		index: image.index,
		sha256: null,
		md5: null,
		pdq: null,
		pdqQuality: null,
		mimeType: null,
		bytes: 0,
	};
	let loaded: { bytes: Buffer; mimeType?: string };
	try {
		loaded = await loadImageBytes(image, signal);
	} catch {
		return empty;
	}
	// A cancelled scan starts no more decoding, hashing or encoding.
	signal.throwIfAborted();
	if ("url" in image) {
		screened.set(image.url, loaded);
	}
	const send =
		sendBudget !== null && loaded.bytes.length <= sendBudget.remaining;
	if (send) {
		sendBudget.remaining -= loaded.bytes.length;
	}
	// No PDQ when the image cannot be decoded or no decode slot comes in time.
	const pdq = await computeImagePdq(loaded.bytes, {
		signal,
		deadlineAt: decodeBy,
	}).catch(() => null);
	signal.throwIfAborted();
	return {
		index: image.index,
		sha256: createHash("sha256").update(loaded.bytes).digest("hex"),
		md5: md5(loaded.bytes),
		pdq: pdq?.hash ?? null,
		pdqQuality: pdq?.quality ?? null,
		mimeType: loaded.mimeType ?? null,
		bytes: loaded.bytes.length,
		...(send ? { data: loaded.bytes.toString("base64") } : {}),
	};
}

export async function resolveTier(organization: TieredContentFilterOrg) {
	// Either pin decides the tier without spend; no lookup to wait on.
	const lifetimeSpend =
		organization.contentFilterTierOverride !== null ||
		organization.trustTierOverride !== null
			? 0
			: await getOrganizationLifetimeSpend(organization.id);
	return getOrgContentFilterTier(organization, lifetimeSpend);
}

/** What one scan sends: images or videos, as hashes or bytes. */
export interface MediaScan {
	path: "/v1/images/scan" | "/v1/videos/scan" | "/v1/videos/match";
	field: "images" | "videos";
	timeoutMs: number;
	/** Loads and encodes the items; throwing fails the scan. */
	prepare: (signal: AbortSignal) => Promise<{
		items: { index: number }[];
		screened?: ScreenedImages;
		/** SHA-256 of each item's bytes, by index. */
		hashes?: ReadonlyMap<number, string>;
	}>;
}

export interface ScanOptions {
	media: MediaScan;
	direction: "input" | "output";
	/** Image or video safety settings: what a failed or blocking scan does. */
	settings: Pick<ImageSafetySettings, "enforce" | "failMode">;
	organization: TieredContentFilterOrg;
	context: GatewayContentFilterContext;
	zeroDataRetention: boolean;
	/** The client's signal; only an awaited (blocking) scan follows it. */
	signal?: AbortSignal;
}

export type ScanResult = ImageSafetyOutcome & {
	screened?: ScreenedImages;
	/** SHA-256 of each submitted item, by index. */
	hashes?: ReadonlyMap<number, string>;
};

function imageMediaScan(
	images: RequestImage[],
	/** More images than were screened. */
	overflow: boolean,
	settings: ImageSafetySettings,
): MediaScan {
	return {
		path: "/v1/images/scan",
		field: "images",
		timeoutMs: settings.timeoutMs,
		prepare: async (signal) => {
			if (overflow) {
				throw new Error("More images than one scan screens");
			}
			// Images still waiting for a decode then go without PDQ, so the
			// service call keeps the rest of the budget.
			const decodeBudgetMs = settings.timeoutMs * DECODE_SHARE;
			const decodeBy = performance.now() + decodeBudgetMs;
			const sendBudget = settings.sendImages
				? { remaining: MAX_SENT_IMAGE_BYTES }
				: null;
			const screened: ScreenedImages = new Map();
			const items: HashedImage[] = [];
			// One at a time: it bounds memory.
			for (const image of images) {
				signal.throwIfAborted();
				items.push(
					await hashImage(image, sendBudget, { signal, decodeBy }, screened),
				);
			}
			// An image that could not be read was not screened.
			const hashes = new Map<number, string>();
			for (const image of items) {
				if (image.sha256 === null) {
					throw new Error("An image could not be read for screening");
				}
				hashes.set(image.index, image.sha256);
			}
			return { items, screened, hashes };
		},
	};
}

export async function scan(options: ScanOptions): Promise<ScanResult> {
	const { settings, context, media } = options;
	const service = getServiceConfig()!;
	const startTime = performance.now();
	const deadlineAt = startTime + media.timeoutMs;
	const deadline = AbortSignal.timeout(media.timeoutMs);
	const signal = options.signal
		? AbortSignal.any([deadline, options.signal])
		: deadline;
	// Unknown trust (lookup still pending, or failed) counts as low trust.
	let resolvedLowTrust: boolean | null = null;
	const lowTrustLookup = resolveTier(options.organization).then((tier) => {
		resolvedLowTrust = tier.level === "strict";
		return resolvedLowTrust;
	});
	const lowTrust = async (): Promise<boolean> => {
		const remaining = Math.min(
			TIER_LOOKUP_GRACE_MS,
			deadlineAt - performance.now(),
		);
		if (resolvedLowTrust !== null || remaining <= 0) {
			return resolvedLowTrust ?? true;
		}
		return await Promise.race([lowTrustLookup, sleep(remaining, true)]);
	};
	const failed = async (error: unknown): Promise<ScanResult> => {
		const closed =
			settings.failMode === "closed" ||
			(settings.failMode === "closed_low_trust" && (await lowTrust()));
		logger.warn("Image safety scan failed", {
			requestId: context.requestId,
			media: media.field,
			organizationId: context.organizationId,
			failMode: settings.failMode,
			closed,
			error: toError(error),
		});
		return {
			action: closed ? "failed_closed" : "failed_open",
			flagged: false,
			images: [],
			incomplete: true,
			durationMs: Math.round(performance.now() - startTime),
		};
	};
	const run = async (): Promise<ScanResult> => {
		const { items, screened, hashes } = await media.prepare(signal);
		const response = await fetch(`${service.url}${media.path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-deadline-ms": String(
					Math.max(0, Math.round(deadlineAt - performance.now())),
				),
			},
			body: JSON.stringify({
				requestId: context.requestId,
				organizationId: context.organizationId,
				region: isEuGatewayMode() ? "eu" : "us",
				direction: options.direction,
				lowTrust: await lowTrust(),
				zeroDataRetention: options.zeroDataRetention,
				[media.field]: items,
			}),
			// The body carries image data: never follow it elsewhere.
			redirect: "error",
			signal,
		});
		if (!response.ok) {
			throw new Error(`Moderation service returned ${response.status}`);
		}
		const body: unknown = await response.json();
		const parsed =
			media.field === "videos"
				? (({ videos, ...rest }) => ({ ...rest, images: videos }))(
						scanResponseSchemas.videos.parse(body),
					)
				: scanResponseSchemas.images.parse(body);
		// Only verdicts for items this scan submitted count, as findings or
		// as clearance; anything else would point evidence at another item.
		const submitted = new Set(items.map((item) => item.index));
		const result = {
			...parsed,
			images: parsed.images
				.filter((image) => submitted.has(image.index))
				.map((image): ImageSafetyVerdict => {
					const sha256 =
						image.verdict === "match" ? hashes?.get(image.index) : undefined;
					return sha256 ? { ...image, sha256 } : image;
				}),
		};
		const flagged = result.images.some(
			(image) => image.verdict === "match" || image.verdict === "suspected",
		);
		const blocked = settings.enforce && result.decision === "block";
		const outcome = {
			flagged,
			decision: result.decision,
			images: result.images,
			incomplete: result.incomplete,
			durationMs: Math.round(performance.now() - startTime),
			...(flagged && screened ? { screened } : {}),
			...(flagged && hashes ? { hashes } : {}),
		};
		if (blocked || flagged) {
			return { ...outcome, action: blocked ? "blocked" : "logged" };
		}
		// A block with no finding is no all-clear either.
		if (result.decision === "block") {
			throw new Error("The moderation service blocked without a finding");
		}
		// Only a complete all-clear releases the images: every image answered,
		// every verdict for it clear, nothing reported missing.
		const notClear = new Set(
			result.images
				.filter((image) => image.verdict !== "clear")
				.map((image) => image.index),
		);
		const answered = new Set(
			result.images
				.filter(
					(image) => image.verdict === "clear" && !notClear.has(image.index),
				)
				.map((image) => image.index),
		);
		if (result.incomplete || items.some((item) => !answered.has(item.index))) {
			throw new Error("The moderation service did not clear every image");
		}
		return { ...outcome, action: "passed" };
	};
	// The deadline covers everything: fetching, decoding and the tier lookup
	// cannot all be aborted, so the scan races it.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error("Image safety scan timed out")),
			media.timeoutMs,
		);
	});
	try {
		return await Promise.race([run(), timedOut]);
	} catch (error) {
		return await failed(error);
	} finally {
		clearTimeout(timer);
	}
}

/** Whether image safety runs for requests with images on this gateway. */
/**
 * Whether image safety screens this request: on in the settings, the service
 * configured, allowed in this region, and the organization not exempt from
 * the content filter.
 */
export function isImageSafetyActive(
	settings: ContentFilterSettings,
	organization?: { contentFilterExempt?: boolean | null },
): boolean {
	const imageSafety = settings.imageSafety;
	return (
		organization?.contentFilterExempt !== true &&
		imageSafety?.enabled === true &&
		getServiceConfig() !== null &&
		(!isEuGatewayMode() || imageSafety.allowInEu)
	);
}

/**
 * Screen a request's images before any classifier or provider sees them.
 * Null when image safety is off, unconfigured, not allowed in this region, or
 * the request has no images. With blocking on, callers await `outcome` before
 * the provider call; otherwise it runs in the background and only
 * `imagesCleared` gates the general classifiers.
 */
export function startImageSafetyScan(options: {
	/** The images to screen are read from these messages. */
	messages: BaseMessage[];
	/** Request images, or images a model generated. Defaults to input. */
	direction?: "input" | "output";
	/** What a finding preserves; defaults to `messages`. */
	preserveMessages?: BaseMessage[];
	settings: ContentFilterSettings;
	organization: TieredContentFilterOrg & { plan: string | null };
	context: GatewayContentFilterContext;
	origin: FlaggedPayloadOrigin;
	/** The provider the request was routed to, when known. */
	provider: string | undefined;
	signal: AbortSignal;
}): StartedImageSafetyScan | null {
	const { settings } = options;
	const imageSafety = settings.imageSafety;
	if (!isImageSafetyActive(settings, options.organization)) {
		return null;
	}
	const all = listRequestImages(options.messages).reverse();
	if (all.length === 0) {
		return null;
	}
	const images = all.slice(0, MAX_SCANNED_IMAGES);
	const outcome = trackPendingWork(
		scan({
			media: imageMediaScan(images, all.length > images.length, imageSafety),
			direction: options.direction ?? "input",
			settings: imageSafety,
			organization: options.organization,
			context: options.context,
			zeroDataRetention: options.origin.zeroDataRetention,
			// A background scan outlives a client hang-up.
			...(imageSafety.enforce ? { signal: options.signal } : {}),
		}).then((result) => {
			// Counting never stands between a finding and its review case.
			try {
				recordMediaChildSafetyStats(
					result,
					options.context,
					"image",
					options.direction ?? "input",
				);
			} catch (error) {
				logger.error("Failed to count image safety result", toError(error), {
					requestId: options.context.requestId,
				});
			}
			if (result.flagged) {
				recordImageSafetyFinding(result, options);
			}
			return result;
		}),
	);
	// Scan-only mode never holds the request for the scan: images it has
	// not cleared yet stay out of OpenAI moderation.
	let settled: ImageSafetyOutcome | null = null;
	void outcome.then(
		(result) => {
			settled = result;
		},
		(error: unknown) => {
			logger.error("Image safety scan rejected", toError(error), {
				requestId: options.context.requestId,
			});
		},
	);
	return {
		blocking: imageSafety.enforce,
		outcome,
		// Only a completed scan clears images; a failed one never sends them on
		// to OpenAI moderation.
		imagesCleared: imageSafety.enforce
			? async () => (await outcome).action === "passed"
			: async () => await Promise.resolve(settled?.action === "passed"),
	};
}

export type SafetyMediaKind = "image" | "video";

/**
 * `*_csam_match`: a match the service confirms as CSAM.
 * `*_unconfirmed_match`: any other match: block and review, never
 * auto-suspend. `*_csam_classifier`: a classifier suspicion.
 */
export function findingTrigger(
	result: ImageSafetyOutcome,
	kind: SafetyMediaKind = "image",
) {
	const matches = result.images.filter((image) => image.verdict === "match");
	if (matches.some((image) => image.confirmedCsam)) {
		return `${kind}_csam_match`;
	}
	return matches.length > 0
		? `${kind}_unconfirmed_match`
		: `${kind}_csam_classifier`;
}

export function findingScore(result: ImageSafetyOutcome): number {
	let score = 0;
	for (const image of result.images) {
		if (image.verdict === "match") {
			return 1;
		}
		if (image.verdict === "suspected") {
			score = Math.max(score, image.score ?? 0);
		}
	}
	return score;
}

/**
 * Open a child-safety review case and preserve the request with its images,
 * detached. Auto-suspension follows the existing child-safety rules.
 */
function recordImageSafetyFinding(
	scanned: ScanResult,
	options: Parameters<typeof startImageSafetyScan>[0],
): void {
	const { context, settings, organization } = options;
	// Verdict indices follow the preserved messages, where screened images
	// (e.g. generated ones) come after the request's own.
	const offset = options.preserveMessages
		? listRequestImages(options.preserveMessages).length -
			listRequestImages(options.messages).length
		: 0;
	const result: ScanResult = {
		...scanned,
		images: scanned.images.map((image) => ({
			...image,
			index: image.index + offset,
		})),
	};
	logger.warn("image_safety_finding", {
		requestId: context.requestId,
		organizationId: context.organizationId,
		action: result.action,
		trigger: findingTrigger(result),
		images: result.images
			.filter((image) => image.verdict !== "clear")
			.map((image) => ({
				index: image.index,
				verdict: image.verdict,
				category: image.category,
			})),
	});
	// The EU gateway writes no case data and stores no content.
	if (isEuGatewayMode()) {
		return;
	}
	const flagged = result.images.filter(isFinding);
	const review = settings.childSafetyReview;
	const logFailure = (what: string) => (error: unknown) => {
		logger.error(
			`Failed to ${what} for an image safety finding`,
			toError(error),
			{
				requestId: context.requestId,
				organizationId: context.organizationId,
			},
		);
	};
	// Independent: a failed case insert never loses the evidence, or the
	// other way round.
	// Like the other child-safety triggers, only a high-confidence finding
	// opens a case: a hash match, or a classifier score at the image
	// threshold. Weaker findings are still preserved for review.
	const strong =
		findingTrigger(result) === "image_csam_match" ||
		findingScore(result) >= review.imageSexualThreshold;
	if (review.enabled && strong) {
		void trackPendingWork(
			openImageSafetyCase(result, options, review)
				.catch(async (error: unknown) => {
					logger.warn("Retrying image safety review case", {
						requestId: context.requestId,
						error: toError(error),
					});
					await sleep(CASE_RETRY_DELAY_MS, null);
					await openImageSafetyCase(result, options, review);
				})
				.catch(logFailure("open a review case")),
		);
	}
	if (!keepsFindingEvidence(settings, organization)) {
		return;
	}
	void trackPendingWork(
		preserveSafetyFinding(result, options, "image", {
			messages: options.preserveMessages ?? options.messages,
			// The bytes that were screened, not a second download.
			preloadedImages: result.screened,
			priorityImageIndices: flagged.map((image) => image.index),
		}).catch(logFailure("preserve the payload")),
	);
}

export function isFinding(item: ImageSafetyVerdict): boolean {
	return item.verdict === "match" || item.verdict === "suspected";
}

/** Whether a finding keeps the request with its images or videos. */
export function keepsFindingEvidence(
	settings: ContentFilterSettings,
	organization: { plan: string | null },
): boolean {
	return (
		settings.preserveFlaggedPayloads &&
		settings.preserveFlaggedImages &&
		(organization.plan !== "enterprise" ||
			settings.preserveFlaggedPayloadsEnterprise)
	);
}

/** Stores the request behind an image or video finding, encrypted. */
export async function preserveSafetyFinding(
	result: ImageSafetyOutcome,
	options: {
		settings: ContentFilterSettings;
		organization: TieredContentFilterOrg;
		context: GatewayContentFilterContext;
		origin: FlaggedPayloadOrigin;
		provider: string | undefined;
	},
	kind: SafetyMediaKind,
	evidence: Pick<
		StoreFlaggedPayloadOptions,
		"messages" | "preloadedImages" | "priorityImageIndices" | "videos"
	>,
): Promise<void> {
	const { settings } = options;
	const categoryScores = Object.fromEntries(
		result.images
			.filter(isFinding)
			.map((item) => [
				`${kind}_csam/${item.index}/${item.verdict}`,
				item.verdict === "match" ? 1 : (item.score ?? 0),
			]),
	);
	const { tier, level } = await resolveTier(options.organization);
	await storeFlaggedPayload({
		...evidence,
		plan: {
			provider: options.provider ?? "unknown",
			classifier: `${kind}_safety`,
			tier,
			level,
			hashFlaggedPayloadImages: settings.hashFlaggedPayloadImages,
		},
		evaluation: {
			action: result.action === "blocked" ? "blocked" : "logged",
			matchedCategories: Object.keys(categoryScores),
			categoryScores,
			...(kind === "image" ? { matchedInputTypes: ["image"] } : {}),
		},
		context: options.context,
		origin: options.origin,
		groups: ["csam"],
		keepImages: true,
	});
}

export const CASE_RETRY_DELAY_MS = 1_000;

export interface SafetyCaseOptions {
	context: GatewayContentFilterContext;
	origin: FlaggedPayloadOrigin;
	direction?: "input" | "output";
	provider: string | undefined;
}

export async function openImageSafetyCase(
	result: ImageSafetyOutcome,
	options: SafetyCaseOptions,
	review: ChildSafetyReviewSettings,
	kind: SafetyMediaKind = "image",
): Promise<void> {
	const { context, origin } = options;
	// Suspension before review follows the existing pattern rules (young,
	// low-spend organization, repeated hits), and only for a confirmed CSAM
	// match or an image classifier hit. Unconfirmed matches and a video
	// classifier's suspicion only open a case.
	const trigger = findingTrigger(result, kind);
	const autoSuspend =
		(trigger === "image_csam_match" ||
			trigger === "video_csam_match" ||
			trigger === "image_csam_classifier") &&
		(await isAutoSuspendEligible(context.organizationId, review))
			? review
			: false;
	const result_ = await openChildSafetyReviewCase(
		{
			organizationId: context.organizationId,
			// Input and output findings of one request count once toward the
			// hit pattern: hits are merged per request across sources.
			source:
				options.direction === "output"
					? `${kind}_safety_output`
					: `${kind}_safety`,
			trigger,
			requestId: context.requestId,
			projectId: context.projectId,
			apiKeyId: context.apiKeyId,
			endpoint: origin.endpoint,
			provider: options.provider ?? null,
			model: origin.model ?? null,
			score: findingScore(result),
			details: {
				action: result.action,
				direction: options.direction ?? "input",
				images: result.images
					.filter((image) => image.verdict !== "clear")
					.map((image) => ({
						index: image.index,
						verdict: image.verdict,
						category: image.category ?? null,
						score: image.score ?? null,
						matchType: image.matchType ?? null,
						confirmedCsam: image.confirmedCsam,
						sources: (image.signals ?? []).map((signal) => signal.source),
					})),
			},
		},
		{ autoSuspend, matchAlertKeys: matchAlertKeys(result) },
	);
	logger.warn("child_safety_review_hit", {
		requestId: context.requestId,
		organizationId: context.organizationId,
		trigger,
		caseId: result_.caseId,
		caseCreated: result_.created,
		suspended: result_.suspended,
	});
}

/**
 * One alert key per matched item and list. The item is identified by a keyed
 * hash of its bytes, so a resent image alerts reviewers once per case.
 */
export function matchAlertKeys(result: ImageSafetyOutcome): string[] {
	return result.images
		.filter((image) => image.verdict === "match")
		.flatMap((image) => {
			const fingerprint = image.sha256
				? createHmac("sha256", getApiKeyHashSecret())
						.update(`child-safety-alert:${image.sha256}`)
						.digest("hex")
						.slice(0, 32)
				: "unknown";
			const sources = (image.signals ?? [])
				.filter((signal) => signal.verdict === "match")
				.map((signal) => signal.source);
			return (sources.length > 0 ? sources : [""]).map((source) =>
				childSafetyMatchAlertKey({
					confirmed: image.confirmedCsam,
					fingerprint,
					source,
				}),
			);
		});
}

/** Replace image parts so a blocked request's log row never holds them. */
const IMAGE_REMOVED = { type: "text" as const, text: "[image removed]" };
/** Base64 video file parts are removed the same way. */
const VIDEO_REMOVED = { type: "text" as const, text: "[video removed]" };

function isVideoFilePart(part: unknown): boolean {
	if (typeof part !== "object" || part === null) {
		return false;
	}
	const { type, file } = part as { type?: unknown; file?: unknown };
	if (type !== "file" || typeof file !== "object" || file === null) {
		return false;
	}
	const data = (file as { file_data?: unknown }).file_data;
	return typeof data === "string" && /^data:video\//i.test(data);
}

/** Native blocks with every image block replaced, at any depth. */
function redactNativeBlocks(value: unknown, depth = 0): unknown {
	if (depth > 8) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => redactNativeBlocks(entry, depth + 1));
	}
	if (nativeImageSource(value)) {
		return IMAGE_REMOVED;
	}
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [
				key,
				redactNativeBlocks(entry, depth + 1),
			]),
		);
	}
	return value;
}

export function redactImages(messages: BaseMessage[]): BaseMessage[] {
	return messages.map((message) => ({
		...message,
		...(Array.isArray(message.content)
			? {
					content: message.content.map((part) =>
						part.type === "image_url" || part.type === "image"
							? IMAGE_REMOVED
							: isVideoFilePart(part)
								? VIDEO_REMOVED
								: part,
					),
				}
			: {}),
		...(message.anthropic_native_blocks?.length
			? {
					anthropic_native_blocks: redactNativeBlocks(
						message.anthropic_native_blocks,
					) as BaseMessage["anthropic_native_blocks"],
				}
			: {}),
	}));
}
