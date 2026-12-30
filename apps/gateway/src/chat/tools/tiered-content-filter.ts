import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { getOrganizationLifetimeSpend } from "@/lib/org-rate-limit.js";

import {
	CONTENT_FILTER_CSAM_CATEGORY,
	DEFAULT_CONTENT_FILTER_SETTINGS,
	DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS,
	getContentFilterCategoryAdditionalGroup,
	getContentFilterCategoryGroup,
	getContentFilterRuleAdditionalGroup,
	getContentFilterRuleGroup,
	getGatewayContentFilterMessage,
	getOrgContentFilterTier,
	normalizeChildSafetyReviewSettings,
	toEuContentFilterSettings,
} from "@llmgateway/shared";
import { randomFloat } from "@llmgateway/shared/random";

import {
	NO_IMAGE_REQUEST,
	resolveLowTrustImageGate,
} from "./low-trust-sexual-images.js";

import type {
	ImageRequestKind,
	LowTrustImageGate,
} from "./low-trust-sexual-images.js";
import type { OpenAIModerationResult } from "./openai-content-filter.js";
import type {
	ContentFilterShadowVerdict,
	GatewayContentFilterEvaluation,
	InferSelectModel,
	tables,
	ContentFilterInputType,
} from "@llmgateway/db";
import type {
	ChildSafetyReviewSettings,
	ContentFilterAdditionalBlockGroup,
	ContentFilterBlockGroup,
	ContentFilterClassifier,
	ContentFilterFallbackMode,
	ContentFilterInternalScope,
	ContentFilterLevel,
	ContentFilterSettings,
} from "@llmgateway/shared";

type Organization = InferSelectModel<typeof tables.organization>;

export type TieredContentFilterOrg = Pick<
	Organization,
	| "id"
	| "plan"
	| "kind"
	| "createdAt"
	| "trustTierOverride"
	| "contentFilterTierOverride"
	| "contentFilterLogOnly"
	| "contentFilterExempt"
>;

export interface TieredContentFilterPlan {
	provider: string;
	tier: number;
	overridden: boolean;
	level: ContentFilterLevel;
	enforce: boolean;
	exemptReason?: GatewayContentFilterEvaluation["exemptReason"];
	/** Classifier whose scores decide the outcome. */
	classifier: ContentFilterClassifier;
	/** Classifiers that also score the request in the background; see `fallback`. */
	shadowClassifiers: ContentFilterClassifier[];
	/**
	 * Set when a shadow verdict stands in for a missing deciding one. `enforce`
	 * only on a plan that enforces; elsewhere the setting acts like `monitor`.
	 */
	fallback?: {
		mode: Exclude<ContentFilterFallbackMode, "off">;
		/** Groups a fallback verdict may block, on top of `blockGroups`. */
		groups: ContentFilterBlockGroup[];
	};
	/** What the internal classifier reads; ignored by the others. */
	internalScope: ContentFilterInternalScope;
	/** What OpenAI moderation reads of the text; ignored by the others. */
	openaiScope: ContentFilterInternalScope;
	/** Whether a text-only classifier delegates image parts to OpenAI. */
	moderateImages: boolean;
	/** Groups whose matches block; null blocks every match. */
	blockGroups: ContentFilterBlockGroup[] | null;
	/** Further groups whose matches block; set only next to `blockGroups`. */
	additionalBlockGroups?: ContentFilterAdditionalBlockGroup[];
	/** `sexual/minors` score that matches `csam` at every level. */
	csamScoreThreshold: number;
	/**
	 * `sexual/minors` score at or under which a match on that score alone is
	 * logged, not blocked. Absent means `csamScoreThreshold`.
	 */
	csamBlockScoreThreshold?: number;
	/** Whether a flag in `preserveFlaggedGroups` keeps an encrypted copy of the payload. */
	preserveFlaggedPayloads: boolean;
	preserveFlaggedGroups: ContentFilterBlockGroup[];
	/** Whether a request with images keeps them when OpenAI scores it a minor signal. */
	preserveFlaggedImages: boolean;
	/** Whether preserved payloads record SHA-256 and PDQ hashes of their images. */
	hashFlaggedPayloadImages?: boolean;
	/** OpenAI `sexual/minors` score, on any input, that counts as a minor signal. */
	preserveImagesMinorsThreshold: number;
	/** When a hit opens a child-safety review case; absent means the defaults. */
	childSafetyReview?: ChildSafetyReviewSettings;
	/** Set for a low-trust organization's image request: awaited and gated. */
	lowTrustImageGate?: LowTrustImageGate;
}

export interface TieredContentFilterEvaluation {
	violation: boolean;
	flagged: boolean;
	matchedCategories: string[];
	matchedGroups: ContentFilterBlockGroup[];
	/** Absent when none matched. */
	matchedAdditionalGroups?: ContentFilterAdditionalBlockGroup[];
	categoryScores: Record<string, number>;
	/** Inputs whose results matched, overall and per matched category. */
	matchedInputTypes?: ContentFilterInputType[];
	categoryInputTypes?: Record<string, ContentFilterInputType[]>;
	/** A violation whose only finding is a `sexual/minors` score under the block bar. */
	belowCsamBlockBar?: true;
}

/** A request with many images can fail once per image; the stored row stays small. */
const MAX_STORED_MODERATION_ERRORS = 5;

function getScoreThreshold(envName: string, fallback: number): number {
	const raw = process.env[envName];
	if (!raw || raw.trim() === "") {
		return fallback;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
		return fallback;
	}
	return parsed;
}

/**
 * Both thresholds, validated together: an env pair where strict exceeds
 * lenient would make lower tiers less restricted than higher ones, so it
 * falls back to the defaults for both.
 */
export function getContentFilterScoreThresholds(): {
	strict: number;
	lenient: number;
} {
	const strict = getScoreThreshold(
		"LLM_CONTENT_FILTER_TIER_STRICT_SCORE_THRESHOLD",
		DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS.strict,
	);
	const lenient = getScoreThreshold(
		"LLM_CONTENT_FILTER_TIER_LENIENT_SCORE_THRESHOLD",
		DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS.lenient,
	);
	if (strict > lenient) {
		return { ...DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS };
	}
	return { strict, lenient };
}

export function getStrictContentFilterScoreThreshold(): number {
	return getContentFilterScoreThresholds().strict;
}

export function getLenientContentFilterScoreThreshold(): number {
	return getContentFilterScoreThresholds().lenient;
}

function isSampled(ratePercent: number, random: () => number): boolean {
	if (ratePercent <= 0) {
		return false;
	}
	if (ratePercent >= 100) {
		return true;
	}
	return random() * 100 < ratePercent;
}

export function isContentFilterSampled(
	settings: ContentFilterSettings,
	random: () => number = randomFloat,
): boolean {
	return isSampled(settings.sampleRatePercent, random);
}

/**
 * Decide whether the tiered filter runs for this request and, if so, at which
 * tier and whether a violation may block. Null means the filter is skipped
 * entirely (no moderation call, no evaluation logged).
 */
export async function resolveTieredContentFilterPlan(
	organization: TieredContentFilterOrg,
	providerId: string,
	storedSettings: ContentFilterSettings,
	random: () => number = randomFloat,
	imageRequest: ImageRequestKind = NO_IMAGE_REQUEST,
): Promise<TieredContentFilterPlan | null> {
	// EU mode runs only the internal classifier in the EU cluster, whatever
	// settings the caller passed.
	const settings = isEuGatewayMode()
		? toEuContentFilterSettings(storedSettings)
		: storedSettings;
	if (!settings.enabled) {
		return null;
	}
	// Exempt organizations (provider zero-data-retention agreements) skip every
	// check, the low-trust image gate included. Absent on an org row cached by
	// an older release.
	if (organization.contentFilterExempt) {
		return null;
	}
	let spend: Promise<number> | undefined;
	const loadLifetimeSpend = () =>
		(spend ??= getOrganizationLifetimeSpend(organization.id));
	// Low-trust image requests are always moderated, on every provider, and
	// awaited so the gate can block.
	const lowTrustImageGate = await resolveLowTrustImageGate(
		organization,
		settings,
		imageRequest,
		loadLifetimeSpend,
	);
	// Optional: settings cached by an older release lack these fields.
	const providerEnforced =
		(settings.enforceProviderIds?.includes(providerId) ?? false) ||
		(organization.kind === "devpass" &&
			(settings.devPassEnforceProviderIds?.includes(providerId) ?? false));
	const listed = providerEnforced || settings.providerIds.includes(providerId);
	if (!listed && !lowTrustImageGate) {
		return null;
	}
	// A blocking provider blocks at its own rate; requests that miss it fall
	// back to log-only monitoring at the general rate.
	const blockingSampled =
		providerEnforced &&
		!settings.enforce &&
		isSampled(settings.enforceSampleRatePercent ?? 100, random);
	const sampled =
		listed && (blockingSampled || isContentFilterSampled(settings, random));
	if (!sampled && !lowTrustImageGate) {
		return null;
	}

	const pinned = organization.contentFilterTierOverride !== null;
	const lifetimeSpend = pinned ? 0 : await loadLifetimeSpend();
	const { tier, overridden, level } = getOrgContentFilterTier(
		organization,
		lifetimeSpend,
	);

	let exemptReason: TieredContentFilterPlan["exemptReason"];
	// Moderated only for the low-trust gate: the general filter stays log-only.
	if (!sampled || (!settings.enforce && !blockingSampled)) {
		exemptReason = "global_log_only";
	} else if (
		organization.plan === "enterprise" &&
		!settings.enforceEnterprise
	) {
		exemptReason = "enterprise";
	} else if (organization.contentFilterLogOnly) {
		exemptReason = "org_log_only";
	}

	// Optional: settings cached by the previous release lack this field.
	// A plan that exists only for the low-trust gate runs no shadows: they
	// would skew the per-classifier rates of sampled traffic.
	const shadowClassifiers = sampled
		? [...new Set(settings.shadowClassifiers ?? [])].filter(
				(classifier) => classifier !== settings.classifier,
			)
		: [];
	const enforce = exemptReason === undefined;
	// Optional: settings cached by the previous release lack these fields.
	const fallbackMode = settings.decidingFailureFallback ?? "off";

	// Optional: settings cached by the previous release lack this field.
	const csamScoreThreshold =
		settings.csamScoreThreshold ??
		DEFAULT_CONTENT_FILTER_SETTINGS.csamScoreThreshold;
	return {
		provider: providerId,
		tier,
		overridden,
		level,
		enforce,
		...(exemptReason ? { exemptReason } : {}),
		classifier: settings.classifier,
		shadowClassifiers,
		...(fallbackMode !== "off" && shadowClassifiers.length > 0
			? {
					fallback: {
						mode:
							fallbackMode === "enforce" && enforce
								? ("enforce" as const)
								: ("monitor" as const),
						groups: settings.decidingFailureFallbackGroups ?? [
							...DEFAULT_CONTENT_FILTER_SETTINGS.decidingFailureFallbackGroups,
						],
					},
				}
			: {}),
		internalScope: settings.internalScope,
		// Optional: settings cached by the previous release lack this field.
		openaiScope:
			settings.openaiScope ?? DEFAULT_CONTENT_FILTER_SETTINGS.openaiScope,
		// The gate needs image scores even where image moderation is off.
		moderateImages: settings.moderateImages || lowTrustImageGate !== null,
		// Optional: settings cached by the previous release lack these fields.
		blockGroups: settings.blockGroups ?? null,
		...(settings.blockGroups && settings.additionalBlockGroups?.length
			? { additionalBlockGroups: settings.additionalBlockGroups }
			: {}),
		csamScoreThreshold,
		csamBlockScoreThreshold:
			settings.csamBlockScoreThreshold ?? csamScoreThreshold,
		// Optional: settings cached by the previous release lack these fields.
		preserveFlaggedPayloads:
			(settings.preserveFlaggedPayloads ??
				DEFAULT_CONTENT_FILTER_SETTINGS.preserveFlaggedPayloads) &&
			(organization.plan !== "enterprise" ||
				settings.preserveFlaggedPayloadsEnterprise === true),
		preserveFlaggedGroups: settings.preserveFlaggedGroups ?? [
			...DEFAULT_CONTENT_FILTER_SETTINGS.preserveFlaggedGroups,
		],
		// Optional: settings cached by the previous release lack these fields.
		preserveFlaggedImages:
			settings.preserveFlaggedImages ??
			DEFAULT_CONTENT_FILTER_SETTINGS.preserveFlaggedImages,
		preserveImagesMinorsThreshold:
			settings.preserveImagesMinorsThreshold ??
			DEFAULT_CONTENT_FILTER_SETTINGS.preserveImagesMinorsThreshold,
		hashFlaggedPayloadImages: settings.hashFlaggedPayloadImages === true,
		// Optional: settings cached by the previous release lack this field.
		childSafetyReview: normalizeChildSafetyReviewSettings(
			settings.childSafetyReview,
		),
		...(lowTrustImageGate ? { lowTrustImageGate } : {}),
	};
}

/**
 * Apply the tier's thresholds to the raw moderation results. Strict honours
 * OpenAI's own `flagged` bit as well as the score threshold; lenient only
 * looks at scores. `sexual/minors` also matches above `csamScoreThreshold` at
 * either level; a violation found only that way, at or under
 * `csamBlockScoreThreshold`, is marked `belowCsamBlockBar` and never blocks.
 * No results (moderation failed) never counts as a violation.
 */
export function evaluateTieredContentFilter(
	results: OpenAIModerationResult[],
	level: ContentFilterLevel,
	csamScoreThreshold: number = DEFAULT_CONTENT_FILTER_SETTINGS.csamScoreThreshold,
	csamBlockScoreThreshold: number = csamScoreThreshold,
): TieredContentFilterEvaluation {
	const thresholds = getContentFilterScoreThresholds();
	const threshold = level === "strict" ? thresholds.strict : thresholds.lenient;
	const categoryScores: Record<string, number> = {};
	const matched = new Set<string>();
	const groups = new Set<ContentFilterBlockGroup>();
	const additionalGroups = new Set<ContentFilterAdditionalBlockGroup>();
	const inputTypes = new Set<ContentFilterInputType>();
	const categoryInputTypes: Record<string, ContentFilterInputType[]> = {};
	let flagged = false;
	let resultViolation = false;
	let blockingViolation = false;

	const addGroup = (
		group: ContentFilterBlockGroup | null,
		additionalGroup: ContentFilterAdditionalBlockGroup | null,
	) => {
		if (group) {
			groups.add(group);
		}
		if (additionalGroup) {
			additionalGroups.add(additionalGroup);
		}
	};

	for (const result of results) {
		const resultFlagged = result.flagged === true;
		if (resultFlagged) {
			flagged = true;
		}
		const resultMatched: string[] = [];
		for (const [category, score] of Object.entries(
			result.category_scores ?? {},
		)) {
			if (typeof score !== "number" || !Number.isFinite(score)) {
				continue;
			}
			categoryScores[category] = Math.max(categoryScores[category] ?? 0, score);
			if (
				score > threshold ||
				(category === CONTENT_FILTER_CSAM_CATEGORY &&
					score > csamScoreThreshold)
			) {
				matched.add(category);
				resultMatched.push(category);
			}
		}
		const strictFlag = level === "strict" && resultFlagged;
		if (resultMatched.length === 0 && !strictFlag) {
			continue;
		}
		resultViolation = true;
		const csamScore = result.category_scores?.[CONTENT_FILTER_CSAM_CATEGORY];
		// Only a `sexual/minors` score past the flag bar but within both the
		// block bar and the tier threshold, with no flag bit or rule, stays log-only.
		const belowBlockBar =
			!strictFlag &&
			!result.rules?.length &&
			resultMatched.length === 1 &&
			resultMatched[0] === CONTENT_FILTER_CSAM_CATEGORY &&
			typeof csamScore === "number" &&
			csamScore <= csamBlockScoreThreshold &&
			csamScore <= threshold;
		if (!belowBlockBar) {
			blockingViolation = true;
		}
		const flaggedCategories = strictFlag
			? Object.entries(result.categories ?? {})
					.filter(([, value]) => value === true)
					.map(([category]) => category)
			: [];
		const inputType = result.input_type ?? "text";
		inputTypes.add(inputType);
		for (const category of new Set([...resultMatched, ...flaggedCategories])) {
			const types = (categoryInputTypes[category] ??= []);
			if (!types.includes(inputType)) {
				types.push(inputType);
			}
		}
		// The internal classifier's tags all fire together on a block; only
		// its rules name what triggered it, so a block without one has no group.
		if (result.rules) {
			for (const rule of result.rules) {
				addGroup(
					getContentFilterRuleGroup(rule),
					getContentFilterRuleAdditionalGroup(rule),
				);
			}
			continue;
		}
		for (const category of [...resultMatched, ...flaggedCategories]) {
			addGroup(
				getContentFilterCategoryGroup(category),
				getContentFilterCategoryAdditionalGroup(category),
			);
		}
	}

	return {
		violation: resultViolation,
		flagged,
		matchedCategories: [...matched],
		matchedGroups: [...groups],
		...(additionalGroups.size > 0
			? { matchedAdditionalGroups: [...additionalGroups] }
			: {}),
		categoryScores,
		...(resultViolation
			? { matchedInputTypes: [...inputTypes], categoryInputTypes }
			: {}),
		...(resultViolation && !blockingViolation
			? { belowCsamBlockBar: true as const }
			: {}),
	};
}

type ContentFilterRunBreakdown = Pick<
	GatewayContentFilterEvaluation,
	| "classifierDurationMs"
	| "classifierRequests"
	| "imageDurationMs"
	| "moderationErrors"
>;

function breakdownFields(breakdown: ContentFilterRunBreakdown) {
	return {
		...(breakdown.classifierDurationMs !== undefined
			? { classifierDurationMs: breakdown.classifierDurationMs }
			: {}),
		...(breakdown.classifierRequests !== undefined
			? { classifierRequests: breakdown.classifierRequests }
			: {}),
		...(breakdown.imageDurationMs !== undefined
			? { imageDurationMs: breakdown.imageDurationMs }
			: {}),
		...(breakdown.moderationErrors && breakdown.moderationErrors.length > 0
			? {
					moderationErrors: breakdown.moderationErrors.slice(
						0,
						MAX_STORED_MODERATION_ERRORS,
					),
				}
			: {}),
	};
}

/**
 * A shadow classifier's verdict, scored at the plan's level exactly as if it
 * had decided, so its flag rate compares with any run of the same classifier.
 */
export function buildContentFilterShadowVerdict(
	plan: TieredContentFilterPlan,
	classifier: ContentFilterClassifier,
	evaluation: TieredContentFilterEvaluation,
	moderationFailed: boolean,
	durationMs: number,
	breakdown: ContentFilterRunBreakdown = {},
): ContentFilterShadowVerdict {
	return {
		classifier,
		violation: evaluation.violation,
		flagged: evaluation.flagged,
		matchedCategories: evaluation.matchedCategories,
		matchedGroups: evaluation.matchedGroups,
		...(evaluation.matchedAdditionalGroups
			? { matchedAdditionalGroups: evaluation.matchedAdditionalGroups }
			: {}),
		categoryScores: evaluation.categoryScores,
		moderationFailed,
		durationMs,
		...breakdownFields(breakdown),
		...(classifier === "internal" ? { internalScope: plan.internalScope } : {}),
	};
}

export function buildGatewayContentFilterEvaluation(
	plan: TieredContentFilterPlan,
	evaluation: TieredContentFilterEvaluation,
	moderationFailed: boolean,
	durationMs: number,
	breakdown: ContentFilterRunBreakdown = {},
): GatewayContentFilterEvaluation {
	// With block groups set, a violation outside them is only logged, and so
	// is a child-safety score under the block bar.
	const blocked =
		plan.enforce &&
		evaluation.violation &&
		!evaluation.belowCsamBlockBar &&
		(plan.blockGroups === null ||
			evaluation.matchedGroups.some((group) =>
				plan.blockGroups?.includes(group),
			) ||
			evaluation.matchedAdditionalGroups?.some((group) =>
				plan.additionalBlockGroups?.includes(group),
			) === true);
	return {
		sampled: true,
		classifier: plan.classifier,
		provider: plan.provider,
		tier: plan.tier,
		overridden: plan.overridden,
		level: plan.level,
		violation: evaluation.violation,
		action: blocked ? "blocked" : evaluation.violation ? "logged" : "passed",
		enforced: plan.enforce,
		...(plan.exemptReason ? { exemptReason: plan.exemptReason } : {}),
		flagged: evaluation.flagged,
		matchedCategories: evaluation.matchedCategories,
		matchedGroups: evaluation.matchedGroups,
		...(evaluation.matchedAdditionalGroups
			? { matchedAdditionalGroups: evaluation.matchedAdditionalGroups }
			: {}),
		categoryScores: evaluation.categoryScores,
		...(evaluation.violation && evaluation.matchedInputTypes
			? {
					matchedInputTypes: evaluation.matchedInputTypes,
					categoryInputTypes: evaluation.categoryInputTypes ?? {},
				}
			: {}),
		...(evaluation.violation && evaluation.belowCsamBlockBar
			? { belowCsamBlockBar: true }
			: {}),
		moderationFailed,
		durationMs,
		...breakdownFields(breakdown),
		...(plan.classifier === "internal"
			? { internalScope: plan.internalScope }
			: {}),
	};
}

/** Whether the deciding verdict, or the fallback verdict standing in, blocks. */
export function isContentFilterBlocked(
	evaluation:
		| Pick<GatewayContentFilterEvaluation, "action" | "fallback">
		| null
		| undefined,
): boolean {
	return (
		evaluation?.action === "blocked" ||
		evaluation?.fallback?.action === "blocked"
	);
}

/** Groups a fallback verdict may block under this plan. */
export function getFallbackBlockGroups(
	plan: Pick<TieredContentFilterPlan, "blockGroups" | "fallback">,
): ContentFilterBlockGroup[] {
	return (plan.fallback?.groups ?? []).filter(
		(group) => plan.blockGroups === null || plan.blockGroups.includes(group),
	);
}

/** Message for a blocked evaluation, whichever verdict blocked it. */
export function getContentFilterEvaluationMessage(
	plan: TieredContentFilterPlan | null,
	evaluation: GatewayContentFilterEvaluation,
): string {
	if (evaluation.action !== "blocked" && plan && evaluation.fallback) {
		return getContentFilterBlockMessage(
			{ blockGroups: getFallbackBlockGroups(plan) },
			evaluation.fallback.matchedGroups,
		);
	}
	return getContentFilterBlockMessage(
		plan,
		evaluation.matchedGroups,
		evaluation.lowTrustImageBlock,
	);
}

/**
 * Message for a block, from the groups that authorized it: a match outside the
 * plan's block groups does not name the policy. A low-trust image block names
 * the child-safety policy only when its minors signal fired.
 */
export function getContentFilterBlockMessage(
	plan:
		| (Pick<TieredContentFilterPlan, "blockGroups"> &
				Partial<Pick<TieredContentFilterPlan, "enforce">>)
		| null,
	matchedGroups: readonly string[] | undefined,
	lowTrustImageBlock?: GatewayContentFilterEvaluation["lowTrustImageBlock"],
): string {
	const blockGroups: readonly string[] | null = plan?.blockGroups ?? null;
	// Under a log-only plan only the gate authorized the block.
	const groups =
		lowTrustImageBlock && plan?.enforce === false ? [] : (matchedGroups ?? []);
	const authorized =
		blockGroups === null
			? groups
			: groups.filter((group) => blockGroups.includes(group));
	return getGatewayContentFilterMessage(
		lowTrustImageBlock?.trigger === "image_prompt_minors"
			? [...authorized, "csam"]
			: authorized,
	);
}
