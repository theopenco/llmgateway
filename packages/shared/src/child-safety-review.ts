import { z } from "zod";

/** `organization.blockReason` of an organization suspended for child-safety review. */
export const CHILD_SAFETY_REVIEW_BLOCK_REASON = "child_safety_review";

/**
 * What API callers of a suspended organization see; deliberately neutral and
 * free of deployment-specific contact details.
 */
export const CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE =
	"This organization is suspended pending a review under our Terms of Use. Please contact support.";

/** Hosted service only: self-hosted deployments opt in from the admin settings. */
export function isHostedService(): boolean {
	return typeof process !== "undefined" && process.env.HOSTED === "true";
}

// Floored: a low threshold would turn ordinary traffic into hits and, with
// auto-suspend, suspend every young organization.
export const CHILD_SAFETY_MIN_THRESHOLD = 0.5;

const score = z.number().min(CHILD_SAFETY_MIN_THRESHOLD).max(1);

/**
 * When a content filter verdict opens a child-safety review case: two signals
 * must agree on one request. Text-only hits from a single classifier never
 * qualify: most are fiction or roleplay.
 */
export const childSafetyReviewSettingsSchema = z.object({
	// On for the hosted service, off for self-hosted until an admin enables it.
	enabled: z.boolean().default(isHostedService),
	// An image OpenAI scores `sexual` at least this high, together with
	// OpenAI `sexual/minors` at least `imageTextMinorsThreshold` on the same
	// request. OpenAI scores `sexual/minors` on text only, never on images.
	imageSexualThreshold: score.default(0.9),
	imageTextMinorsThreshold: score.default(0.9),
	// OpenAI `sexual/minors` (any input) and internal classifier `csam`
	// scores that open a case together, on the same request.
	openaiMinorsThreshold: score.default(0.9),
	internalCsamThreshold: score.default(0.9),
	// Suspend young, low-spend organizations before review, and only on a
	// pattern of hits. Everything else is only queued, so one request cannot
	// take down an account.
	autoSuspend: z.boolean().default(isHostedService),
	autoSuspendMaxOrgAgeDays: z.number().int().min(0).max(3650).default(30),
	autoSuspendMaxLifetimeSpend: z.number().min(0).default(100),
	// A pattern: at least this many hits in the open case...
	autoSuspendMinHits: z.number().int().min(2).max(1000).default(3),
	// ...or hits at least this share of the organization's requests since the
	// case opened. Never a single hit.
	autoSuspendMinHitRatePercent: z.number().min(0.01).max(100).default(1),
});

export type ChildSafetyReviewSettings = z.infer<
	typeof childSafetyReviewSettingsSchema
>;

/** This deployment's defaults; read at call time since they depend on `HOSTED`. */
export function defaultChildSafetyReviewSettings(): ChildSafetyReviewSettings {
	return childSafetyReviewSettingsSchema.parse({});
}

/**
 * Stored or cached settings with this release's defaults filled in; explicit
 * values are kept, and an invalid object falls back to the defaults.
 */
export function normalizeChildSafetyReviewSettings(
	value: unknown,
): ChildSafetyReviewSettings {
	const parsed = childSafetyReviewSettingsSchema.safeParse(value ?? {});
	return parsed.success ? parsed.data : defaultChildSafetyReviewSettings();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether an organization may be suspended before review: young and low-spend. */
export function isChildSafetyAutoSuspendEligible(
	settings: ChildSafetyReviewSettings,
	organization: { createdAt: Date },
	lifetimeSpend: number,
	now: Date = new Date(),
): boolean {
	if (!settings.autoSuspend) {
		return false;
	}
	const maxAgeMs = settings.autoSuspendMaxOrgAgeDays * DAY_MS;
	return (
		now.getTime() - organization.createdAt.getTime() < maxAgeMs &&
		lifetimeSpend < settings.autoSuspendMaxLifetimeSpend
	);
}

/** The settings that decide whether hits are a pattern. */
export type ChildSafetyHitPatternRule = Pick<
	ChildSafetyReviewSettings,
	"autoSuspendMinHits" | "autoSuspendMinHitRatePercent"
>;

/**
 * Whether the open case's hits, counted as distinct requests, are a pattern
 * rather than a one-off: at least `autoSuspendMinHits`, or at least two that
 * make up `autoSuspendMinHitRatePercent` of the organization's requests. The
 * rate only uses hours the request stats have settled; with no settled
 * requests it is unknown and never suspends. A single request never is a
 * pattern.
 */
export function isChildSafetyHitPattern(
	rule: ChildSafetyHitPatternRule,
	counts: {
		hitRequests: number;
		settledHitRequests: number;
		settledRequests: number;
	},
): boolean {
	if (counts.hitRequests >= Math.max(2, rule.autoSuspendMinHits)) {
		return true;
	}
	if (counts.settledHitRequests < 2 || counts.settledRequests <= 0) {
		return false;
	}
	const share =
		counts.settledHitRequests /
		Math.max(counts.settledRequests, counts.settledHitRequests);
	const ratePercent = share * 100;
	return ratePercent >= rule.autoSuspendMinHitRatePercent;
}
