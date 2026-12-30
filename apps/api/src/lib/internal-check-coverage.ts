import { isDeepStrictEqual } from "node:util";

import { HTTPException } from "hono/http-exception";

import {
	collectProviderEnvCredentials,
	countEnvCredentialsByVariant,
	readProviderEnvInventory,
} from "@llmgateway/actions";
import { type InferSelectModel, sql, type tables } from "@llmgateway/db";
import { getProviderDefinition } from "@llmgateway/models";

import type { ProviderKeyVariant, db } from "@llmgateway/db";
import type { ContentFilterSettings } from "@llmgateway/shared";

/** The kinds of organizations a credential can serve, in canonical order. */
export const PROVIDER_KEY_VARIANTS = [
	"default",
	"enterprise",
	"plans",
] as const satisfies readonly ProviderKeyVariant[];

const KIND_NAMES: Record<ProviderKeyVariant, string> = {
	default: "pay-as-you-go",
	enterprise: "enterprise",
	plans: "DevPass and Chat plan",
};

export type CoverageKey = Pick<
	InferSelectModel<typeof tables.providerKey>,
	| "id"
	| "provider"
	| "status"
	| "variant"
	| "audience"
	| "trafficScope"
	| "dedicatedOrganizationIds"
>;

/**
 * Providers the content filter calls on our own credentials; none when it
 * checks nothing. Mirrors `resolveTieredContentFilterPlan` in the gateway.
 */
export function contentFilterProviders(
	settings: ContentFilterSettings,
): ("openai" | "typesafe")[] {
	const lowTrustImages = settings.lowTrustSexualImages.enabled;
	const moderates =
		settings.providerIds.length > 0 ||
		settings.enforceProviderIds.length > 0 ||
		settings.devPassEnforceProviderIds.length > 0;
	if (!settings.enabled || (!moderates && !lowTrustImages)) {
		return [];
	}
	const classifiers = [
		settings.classifier,
		...(moderates ? settings.shadowClassifiers : []),
	];
	const used: ("openai" | "typesafe")[] = [];
	if (
		classifiers.includes("openai") ||
		settings.moderateImages ||
		lowTrustImages
	) {
		used.push("openai");
	}
	if (classifiers.includes("jev")) {
		used.push("typesafe");
	}
	return used;
}

/**
 * Whether internal checks on requests of one kind of organization have a
 * credential, as `resolveContentFilterCredential` picks one in the gateway: a
 * managed one that is not customer-only and whose audience admits the kind, else
 * the env vars while no shared managed credential serves customers.
 */
export function coversInternalChecks(
	keys: readonly CoverageKey[],
	hasEnvKey: boolean,
	kind: ProviderKeyVariant,
): boolean {
	const shared = keys.filter(
		(key) => key.status === "active" && !key.dedicatedOrganizationIds?.length,
	);
	return (
		shared.some(
			(key) =>
				key.trafficScope !== "customer" &&
				(key.audience?.length
					? key.audience.includes(kind)
					: key.variant === "default"),
		) ||
		(hasEnvKey && shared.every((key) => key.trafficScope === "internal"))
	);
}

/** The kinds left unchecked while others are checked; none when all are alike. */
function findKindGap(
	keys: readonly CoverageKey[],
	hasEnvKey: boolean,
): ProviderKeyVariant[] {
	const uncovered = PROVIDER_KEY_VARIANTS.filter(
		(kind) => !coversInternalChecks(keys, hasEnvKey, kind),
	);
	return uncovered.length < PROVIDER_KEY_VARIANTS.length ? uncovered : [];
}

/**
 * What a credential change does to internal checks. `gap` lists the kinds of
 * organizations left unchecked while others stay checked, when the change makes
 * or widens that gap; it is never allowed. `losesAll` is the loss of the last
 * credential for everybody, which an admin can confirm. Without audiences every
 * kind is covered alike, so there is never a gap.
 */
export function judgeCoverageChange(
	before: readonly CoverageKey[],
	after: readonly CoverageKey[],
	hasEnvKey: boolean,
): { gap: ProviderKeyVariant[]; losesAll: boolean } {
	const existing = findKindGap(before, hasEnvKey);
	const gap = findKindGap(after, hasEnvKey);
	const covers = (keys: readonly CoverageKey[]) =>
		PROVIDER_KEY_VARIANTS.some((kind) =>
			coversInternalChecks(keys, hasEnvKey, kind),
		);
	return {
		gap: gap.some((kind) => !existing.includes(kind)) ? gap : [],
		losesAll: covers(before) && !covers(after),
	};
}

async function loadCoverage(
	executor: Pick<typeof db, "query">,
	provider: string,
): Promise<{ keys: CoverageKey[]; hasEnvKey: boolean }> {
	const [keys, inventory] = await Promise.all([
		executor.query.providerKey.findMany({
			where: {
				managed: { eq: true },
				provider: { eq: provider },
				status: { eq: "active" },
			},
		}),
		readProviderEnvInventory(),
	]);
	const envCredentials = inventory
		? (inventory.providers[provider] ?? [])
		: collectProviderEnvCredentials(provider);
	return {
		keys,
		hasEnvKey: countEnvCredentialsByVariant(envCredentials).default > 0,
	};
}

function providerName(provider: string): string {
	return getProviderDefinition(provider)?.name ?? provider;
}

function refuseKindGap(provider: string, gap: ProviderKeyVariant[]): never {
	const name = providerName(provider);
	const kinds = gap.map((kind) => KIND_NAMES[kind]).join(" and ");
	throw new HTTPException(409, {
		message: `Not saved: no ${name} credential would run our content checks for ${kinds} organizations, so their requests would go through unchecked while others are checked. First add a ${name} credential set to "Internal checks only"; it covers every organization.`,
	});
}

/** Providers whose credentials `contentFilterProviders` can ask for. */
const CHECK_PROVIDERS: readonly string[] = ["openai", "typesafe"];

/**
 * Hold until the transaction ends that nobody else changes the credentials or
 * settings `findUncheckedRequestsRisk` and `assertSettingsCoverEveryKind`
 * judge: two saves that are fine alone can leave a gap together. For any other
 * provider it holds its credentials only, which `defaultAudience` judges. The
 * worker does not take it, a credential at its spend limit is always switched
 * off.
 */
export async function lockCheckCoverage(
	tx: Pick<typeof db, "execute">,
	provider?: string,
): Promise<void> {
	const name =
		provider === undefined || CHECK_PROVIDERS.includes(provider)
			? "internal-check-coverage"
			: `provider-credentials:${provider}`;
	await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${name}))`);
}

/**
 * Why a credential change must not go through unconfirmed: it takes away the
 * last credential the content filter can check requests with, and the filter
 * fails open. Null when it does not. `next` is the credential after the
 * change, null when it is deleted; `replacedId` one the same change retires.
 * Throws a 409 for a change that leaves only
 * some kinds of organizations unchecked: that one cannot be confirmed.
 */
export async function findUncheckedRequestsRisk(
	executor: Pick<typeof db, "query">,
	settings: ContentFilterSettings,
	provider: string,
	id: string,
	next: CoverageKey | null,
	replacedId?: string | null,
): Promise<string | null> {
	const used: string[] = contentFilterProviders(settings);
	if (!used.includes(provider)) {
		return null;
	}
	const { keys, hasEnvKey } = await loadCoverage(executor, provider);
	const others = keys.filter((key) => key.id !== id && key.id !== replacedId);
	const { gap, losesAll } = judgeCoverageChange(
		keys,
		next ? [...others, next] : others,
		hasEnvKey,
	);
	if (gap.length > 0) {
		refuseKindGap(provider, gap);
	}
	return losesAll
		? `This leaves no ${providerName(provider)} credential for internal checks: the content filter would let requests through unchecked. Keep or add one used for "Everything" or "Internal checks only", or confirm to go ahead anyway.`
		: null;
}

/** The settings that decide which requests are checked, and by whom. */
function checkedRequests(settings: ContentFilterSettings) {
	return {
		enabled: settings.enabled,
		classifier: settings.classifier,
		shadowClassifiers: settings.shadowClassifiers,
		moderateImages: settings.moderateImages,
		lowTrustImages: settings.lowTrustSexualImages.enabled,
		providerIds: settings.providerIds,
		enforceProviderIds: settings.enforceProviderIds,
		devPassEnforceProviderIds: settings.devPassEnforceProviderIds,
	};
}

/**
 * Refuse content filter settings under which only some kinds of organizations
 * would be checked, because no credential of a provider the filter calls covers
 * the others. A save that leaves the checked requests as they are goes through.
 */
export async function assertSettingsCoverEveryKind(
	tx: Pick<typeof db, "execute" | "query">,
	stored: ContentFilterSettings,
	next: ContentFilterSettings,
): Promise<void> {
	if (isDeepStrictEqual(checkedRequests(stored), checkedRequests(next))) {
		return;
	}
	await lockCheckCoverage(tx);
	for (const provider of contentFilterProviders(next)) {
		const { keys, hasEnvKey } = await loadCoverage(tx, provider);
		const gap = findKindGap(keys, hasEnvKey);
		if (gap.length > 0) {
			refuseKindGap(provider, gap);
		}
	}
}
