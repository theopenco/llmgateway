import { createHash } from "node:crypto";

import { z } from "zod";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { computeImagePdq } from "@/lib/image-pdq.js";
import { getOrganizationLifetimeSpend } from "@/lib/org-rate-limit.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { openChildSafetyReviewCase } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { getOrgContentFilterTier } from "@llmgateway/shared";

import { isAutoSuspendEligible } from "./child-safety-review.js";
import {
	listRequestImages,
	loadImageBytes,
	storeFlaggedPayload,
	type FlaggedPayloadOrigin,
	type RequestImage,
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

/** Newest images screened per request; older ones in a long chat were screened on their own turn. */
const MAX_SCANNED_IMAGES = 8;

const imageVerdictSchema = z.object({
	index: z.number().int(),
	verdict: z.enum(["match", "suspected", "clear", "unknown"]),
	category: z.string().nullish(),
	score: z.number().nullish(),
	matchType: z.string().nullish(),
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

const scanResponseSchema = z.object({
	decision: z.enum(["allow", "block"]),
	images: z.array(imageVerdictSchema),
	incomplete: z.boolean().default(false),
});

export type ImageSafetyVerdict = z.infer<typeof imageVerdictSchema>;

export interface ImageSafetyOutcome {
	/**
	 * - `passed`: nothing found. `logged`: found, not blocked (scan only).
	 * - `blocked`: the service decided to block and blocking is on.
	 * - `failed_open` / `failed_closed`: the scan failed; the fail mode decided.
	 */
	action: "passed" | "logged" | "blocked" | "failed_open" | "failed_closed";
	/** An image matched a hash list or a classifier suspects it. */
	flagged: boolean;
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

function getServiceConfig(): { url: string; token: string } | null {
	const url = process.env.LLM_MODERATION_URL?.trim();
	const token = process.env.LLM_MODERATION_TOKEN?.trim();
	return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

interface HashedImage {
	index: number;
	sha256: string | null;
	pdq: string | null;
	pdqQuality: number | null;
	mimeType: string | null;
	bytes: number;
	data?: string;
}

async function hashImage(
	image: RequestImage,
	sendImages: boolean,
	signal: AbortSignal,
): Promise<HashedImage> {
	const empty = {
		index: image.index,
		sha256: null,
		pdq: null,
		pdqQuality: null,
		mimeType: null,
		bytes: 0,
	};
	let loaded: { bytes: Buffer; mimeType?: string };
	try {
		loaded = await loadImageBytes(image, signal);
	} catch {
		// The service answers `unknown` for an image it gets nothing for.
		return empty;
	}
	const pdq = await computeImagePdq(loaded.bytes).catch(() => null);
	return {
		index: image.index,
		sha256: createHash("sha256").update(loaded.bytes).digest("hex"),
		pdq: pdq?.hash ?? null,
		pdqQuality: pdq?.quality ?? null,
		mimeType: loaded.mimeType ?? null,
		bytes: loaded.bytes.length,
		...(sendImages ? { data: loaded.bytes.toString("base64") } : {}),
	};
}

async function resolveTier(organization: TieredContentFilterOrg) {
	const lifetimeSpend =
		organization.contentFilterTierOverride !== null
			? 0
			: await getOrganizationLifetimeSpend(organization.id);
	return getOrgContentFilterTier(organization, lifetimeSpend);
}

interface ScanOptions {
	images: RequestImage[];
	settings: ImageSafetySettings;
	organization: TieredContentFilterOrg;
	context: GatewayContentFilterContext;
	zeroDataRetention: boolean;
	/** The client's signal; only an awaited (blocking) scan follows it. */
	signal?: AbortSignal;
}

async function scan(options: ScanOptions): Promise<ImageSafetyOutcome> {
	const { settings, context } = options;
	const service = getServiceConfig()!;
	const startTime = performance.now();
	const deadline = AbortSignal.timeout(settings.timeoutMs);
	const signal = options.signal
		? AbortSignal.any([deadline, options.signal])
		: deadline;
	const lowTrust = resolveTier(options.organization).then(
		(tier) => tier.level === "strict",
	);
	const failed = async (error: unknown): Promise<ImageSafetyOutcome> => {
		const closed =
			settings.failMode === "closed" ||
			(settings.failMode === "closed_low_trust" && (await lowTrust));
		logger.warn("Image safety scan failed", {
			requestId: context.requestId,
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
	try {
		const images = await Promise.all(
			options.images.map(
				async (image) => await hashImage(image, settings.sendImages, signal),
			),
		);
		const response = await fetch(`${service.url}/v1/images/scan`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${service.token}`,
				"Content-Type": "application/json",
				"x-deadline-ms": String(settings.timeoutMs),
			},
			body: JSON.stringify({
				requestId: context.requestId,
				organizationId: context.organizationId,
				region: isEuGatewayMode() ? "eu" : "us",
				direction: "input",
				lowTrust: await lowTrust,
				zeroDataRetention: options.zeroDataRetention,
				images,
			}),
			signal,
		});
		if (!response.ok) {
			throw new Error(`Moderation service returned ${response.status}`);
		}
		const result = scanResponseSchema.parse(await response.json());
		const flagged = result.images.some(
			(image) => image.verdict === "match" || image.verdict === "suspected",
		);
		const blocked = settings.enforce && result.decision === "block";
		return {
			action: blocked ? "blocked" : flagged ? "logged" : "passed",
			flagged,
			images: result.images,
			incomplete: result.incomplete,
			durationMs: Math.round(performance.now() - startTime),
		};
	} catch (error) {
		return await failed(error);
	}
}

/**
 * Screen a request's images before any classifier or provider sees them.
 * Null when image safety is off, unconfigured, not allowed in this region, or
 * the request has no images. With blocking on, callers await `outcome` before
 * the provider call; otherwise it runs in the background and only
 * `imagesCleared` gates the general classifiers.
 */
export function startImageSafetyScan(options: {
	messages: BaseMessage[];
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
	if (
		!imageSafety?.enabled ||
		!getServiceConfig() ||
		(isEuGatewayMode() && !imageSafety.allowInEu)
	) {
		return null;
	}
	const images = listRequestImages(options.messages)
		.reverse()
		.slice(0, MAX_SCANNED_IMAGES);
	if (images.length === 0) {
		return null;
	}
	const outcome = trackPendingWork(
		scan({
			images,
			settings: imageSafety,
			organization: options.organization,
			context: options.context,
			zeroDataRetention: options.origin.zeroDataRetention,
			// A background scan outlives a client hang-up.
			...(imageSafety.enforce ? { signal: options.signal } : {}),
		}).then((result) => {
			if (result.flagged) {
				recordImageSafetyFinding(result, options);
			}
			return result;
		}),
	);
	return {
		blocking: imageSafety.enforce,
		outcome,
		imagesCleared: async () => !(await outcome).flagged,
	};
}

function findingTrigger(result: ImageSafetyOutcome) {
	return result.images.some((image) => image.verdict === "match")
		? "image_csam_match"
		: "image_csam_classifier";
}

function findingScore(result: ImageSafetyOutcome): number {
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
	result: ImageSafetyOutcome,
	options: Parameters<typeof startImageSafetyScan>[0],
): void {
	const { context, origin, settings, organization } = options;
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
	const flagged = result.images.filter(
		(image) => image.verdict === "match" || image.verdict === "suspected",
	);
	const categoryScores = Object.fromEntries(
		flagged.map((image) => [
			`image_csam/${image.index}/${image.verdict}`,
			image.verdict === "match" ? 1 : (image.score ?? 0),
		]),
	);
	void trackPendingWork(
		(async () => {
			const review = settings.childSafetyReview;
			if (review.enabled) {
				await openImageSafetyCase(result, options, review);
			}
			const preserve =
				settings.preserveFlaggedPayloads &&
				settings.preserveFlaggedImages &&
				(organization.plan !== "enterprise" ||
					settings.preserveFlaggedPayloadsEnterprise);
			if (!preserve) {
				return;
			}
			const { tier, level } = await resolveTier(organization);
			await storeFlaggedPayload({
				plan: {
					provider: options.provider ?? "unknown",
					classifier: "image_safety",
					tier,
					level,
				},
				evaluation: {
					action: result.action === "blocked" ? "blocked" : "logged",
					matchedCategories: Object.keys(categoryScores),
					categoryScores,
					matchedInputTypes: ["image"],
				},
				messages: options.messages,
				context,
				origin,
				groups: ["csam"],
				keepImages: true,
			});
		})().catch((error: unknown) => {
			logger.error("Failed to record image safety finding", toError(error), {
				requestId: context.requestId,
				organizationId: context.organizationId,
			});
		}),
	);
}

async function openImageSafetyCase(
	result: ImageSafetyOutcome,
	options: Parameters<typeof startImageSafetyScan>[0],
	review: ChildSafetyReviewSettings,
): Promise<void> {
	const { context, origin } = options;
	const autoSuspend = await isAutoSuspendEligible(
		context.organizationId,
		review,
	);
	const result_ = await openChildSafetyReviewCase(
		{
			organizationId: context.organizationId,
			source: "image_safety",
			trigger: findingTrigger(result),
			requestId: context.requestId,
			projectId: context.projectId,
			apiKeyId: context.apiKeyId,
			endpoint: origin.endpoint,
			provider: options.provider ?? null,
			model: origin.model ?? null,
			score: findingScore(result),
			details: {
				action: result.action,
				images: result.images
					.filter((image) => image.verdict !== "clear")
					.map((image) => ({
						index: image.index,
						verdict: image.verdict,
						category: image.category ?? null,
						score: image.score ?? null,
						matchType: image.matchType ?? null,
						sources: (image.signals ?? []).map((signal) => signal.source),
					})),
			},
		},
		{ autoSuspend },
	);
	logger.warn("child_safety_review_hit", {
		requestId: context.requestId,
		organizationId: context.organizationId,
		trigger: findingTrigger(result),
		caseId: result_.caseId,
		caseCreated: result_.created,
		suspended: result_.suspended,
	});
}

/** Replace image parts so a blocked request's log row never holds them. */
export function redactImages(messages: BaseMessage[]): BaseMessage[] {
	return messages.map((message) =>
		Array.isArray(message.content)
			? {
					...message,
					content: message.content.map((part) =>
						part.type === "image_url" || part.type === "image"
							? { type: "text" as const, text: "[image removed]" }
							: part,
					),
				}
			: message,
	);
}
