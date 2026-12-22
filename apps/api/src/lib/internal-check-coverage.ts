import {
	collectProviderEnvCredentials,
	countEnvCredentialsByVariant,
	readProviderEnvInventory,
} from "@llmgateway/actions";
import { db, type InferSelectModel, type tables } from "@llmgateway/db";
import { getProviderDefinition } from "@llmgateway/models";

import { getContentFilterSettings } from "./content-filter-settings.js";

import type { ContentFilterSettings } from "@llmgateway/shared";

export type CoverageKey = Pick<
	InferSelectModel<typeof tables.providerKey>,
	| "id"
	| "provider"
	| "status"
	| "variant"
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
 * Whether internal checks have a credential, as `resolveContentFilterCredential`
 * picks one in the gateway: a managed one that is not customer-only, else the
 * env vars while no shared managed credential serves customers.
 */
export function coversInternalChecks(
	keys: readonly CoverageKey[],
	hasEnvKey: boolean,
): boolean {
	const shared = keys.filter(
		(key) => key.status === "active" && !key.dedicatedOrganizationIds?.length,
	);
	return (
		shared.some(
			(key) => key.trafficScope !== "customer" && key.variant === "default",
		) ||
		(hasEnvKey && shared.every((key) => key.trafficScope === "internal"))
	);
}

/**
 * Why a credential change must not go through unconfirmed: it takes away the
 * last credential the content filter can check requests with, and the filter
 * fails open. Null when it does not. `next` is the credential after the
 * change, null when it is deleted.
 */
export async function findUncheckedRequestsRisk(
	provider: string,
	id: string,
	next: CoverageKey | null,
): Promise<string | null> {
	const used: string[] = contentFilterProviders(
		await getContentFilterSettings(),
	);
	if (!used.includes(provider)) {
		return null;
	}
	const [keys, inventory] = await Promise.all([
		db.query.providerKey.findMany({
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
	const hasEnvKey = countEnvCredentialsByVariant(envCredentials).default > 0;
	const others = keys.filter((key) => key.id !== id);
	if (
		!coversInternalChecks(keys, hasEnvKey) ||
		coversInternalChecks(next ? [...others, next] : others, hasEnvKey)
	) {
		return null;
	}
	const name = getProviderDefinition(provider)?.name ?? provider;
	return `This leaves no ${name} credential for internal checks: the content filter would let requests through unchecked. Keep or add one used for "Everything" or "Internal checks only", or confirm to go ahead anyway.`;
}
