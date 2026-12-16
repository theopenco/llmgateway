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
function isHostedService(): boolean {
	return typeof process !== "undefined" && process.env.HOSTED === "true";
}

// Floored: a low threshold would turn ordinary traffic into hits and, with
// auto-suspend, suspend every young organization.
export const CHILD_SAFETY_MIN_THRESHOLD = 0.5;

const score = z.number().min(CHILD_SAFETY_MIN_THRESHOLD).max(1);

/**
 * When a content filter verdict opens a child-safety review case. Text-only
 * hits from a single classifier never qualify: most are fiction or roleplay.
 */
export const childSafetyReviewSettingsSchema = z.object({
	// On for the hosted service, off for self-hosted until an admin enables it.
	enabled: z.boolean().default(isHostedService),
	// OpenAI `sexual/minors` score on an image input that opens a case alone.
	imageMinorsThreshold: score.default(0.9),
	// OpenAI `sexual/minors` (any input) and internal classifier `csam`
	// scores that open a case together, on the same request.
	openaiMinorsThreshold: score.default(0.9),
	internalCsamThreshold: score.default(0.9),
	// Suspend young, low-spend organizations at once, before review. Older or
	// higher-spend organizations are only queued, so one request cannot take
	// down an established account.
	autoSuspend: z.boolean().default(isHostedService),
	autoSuspendMaxOrgAgeDays: z.number().int().min(0).max(3650).default(30),
	autoSuspendMaxLifetimeSpend: z.number().min(0).default(1000),
});

export type ChildSafetyReviewSettings = z.infer<
	typeof childSafetyReviewSettingsSchema
>;

/** This deployment's defaults; read at call time since they depend on `HOSTED`. */
export function defaultChildSafetyReviewSettings(): ChildSafetyReviewSettings {
	return childSafetyReviewSettingsSchema.parse({});
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether a hit suspends the organization before review. */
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
