import { z } from "zod";

import { isHostedService } from "./child-safety-review.js";

/**
 * Sexual image policy for low-trust organizations: young or low-spend ones
 * cannot send sexual images or generate or edit them. Scores are OpenAI
 * moderation's, from the content filter's own run.
 */
export const lowTrustSexualImagesSettingsSchema = z.object({
	// On for the hosted service, off for self-hosted until an admin enables it.
	enabled: z.boolean().default(isHostedService),
	// Low-trust: created less than this many days ago...
	maxOrgAgeDays: z.number().int().min(0).max(3650).default(30),
	// ...or lifetime spend (USD) below this.
	minLifetimeSpend: z.number().min(0).default(100),
	// OpenAI `sexual` score that blocks an image input or an image prompt.
	// Floored so a slip cannot block every image.
	sexualThreshold: z.number().min(0.1).max(1).default(0.5),
});

export type LowTrustSexualImagesSettings = z.infer<
	typeof lowTrustSexualImagesSettingsSchema
>;

/** This deployment's defaults; read at call time since they depend on `HOSTED`. */
export function defaultLowTrustSexualImagesSettings(): LowTrustSexualImagesSettings {
	return lowTrustSexualImagesSettingsSchema.parse({});
}

/**
 * Stored or cached settings with this release's defaults filled in; an invalid
 * object falls back to the defaults.
 */
export function normalizeLowTrustSexualImagesSettings(
	value: unknown,
): LowTrustSexualImagesSettings {
	const parsed = lowTrustSexualImagesSettingsSchema.safeParse(value ?? {});
	return parsed.success ? parsed.data : defaultLowTrustSexualImagesSettings();
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LowTrustOrganization {
	plan: string;
	// A string when the row comes from the JSON outage mirror.
	createdAt: Date | string;
	trustTierOverride: number | null;
	/** Admin opt-out: the content filter never blocks this organization. */
	contentFilterLogOnly: boolean;
}

/**
 * Whether the policy treats an organization as low-trust: younger than
 * `maxOrgAgeDays`, or lifetime spend below `minLifetimeSpend`. Enterprise
 * organizations, ones with an admin trust tier override and ones an admin set
 * to log-only never are. Spend is only loaded for organizations past the age
 * limit.
 */
export async function isLowTrustOrganization(
	settings: Pick<
		LowTrustSexualImagesSettings,
		"maxOrgAgeDays" | "minLifetimeSpend"
	>,
	organization: LowTrustOrganization,
	lifetimeSpend: () => number | Promise<number>,
	now: Date = new Date(),
): Promise<boolean> {
	if (
		organization.plan === "enterprise" ||
		organization.trustTierOverride !== null ||
		organization.contentFilterLogOnly
	) {
		return false;
	}
	const ageMs = now.getTime() - new Date(organization.createdAt).getTime();
	if (ageMs < settings.maxOrgAgeDays * DAY_MS) {
		return true;
	}
	return (await lifetimeSpend()) < settings.minLifetimeSpend;
}
