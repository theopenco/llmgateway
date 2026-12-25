import {
	isEuResidentUpstreamUrl,
	providerCredentialSupportsServiceTier,
} from "@llmgateway/actions";
import {
	and,
	eq,
	ne,
	notInArray,
	REMOVED_PROVIDER_KEY_STATUSES,
	tables,
	type db,
} from "@llmgateway/db";

import { PROVIDER_KEY_VARIANTS } from "./internal-check-coverage.js";

import type { InferSelectModel } from "@llmgateway/db";
import type { ProviderId } from "@llmgateway/models";

type ProviderKeyRow = InferSelectModel<typeof tables.providerKey>;
type ProviderKeyVariant = ProviderKeyRow["variant"];

/** A dedicated or internal-only credential is chosen whatever the kind. */
export function takesAudience(
	key: Pick<ProviderKeyRow, "dedicatedOrganizationIds" | "trafficScope">,
): boolean {
	return (
		!key.dedicatedOrganizationIds?.length && key.trafficScope !== "internal"
	);
}

export function listsEveryKind(audience: ProviderKeyVariant[] | null): boolean {
	return PROVIDER_KEY_VARIANTS.every((kind) => audience?.includes(kind));
}

/** Every kind is also what a credential has when nobody picked its kinds. */
export function picksNoKinds(
	key: Pick<
		ProviderKeyRow,
		"dedicatedOrganizationIds" | "trafficScope" | "variant" | "audience"
	>,
): boolean {
	return (
		takesAudience(key) &&
		key.variant === "default" &&
		(!key.audience || listsEveryKind(key.audience))
	);
}

export const SKIPPED_REQUESTS = ["eu", "service_tier"] as const;

/**
 * Requests the gateway skips a credential for before it looks at the kinds: all
 * of the EU gateway (`isEuResidentManagedKey`), or the flex and priority ones
 * (`providerKeySupportsServiceTier`).
 */
export function skippedRequests(
	key: Pick<ProviderKeyRow, "provider" | "region" | "config" | "baseUrl">,
): (typeof SKIPPED_REQUESTS)[number][] {
	const baseUrl = key.config?.baseUrl || key.baseUrl;
	const skipped = {
		eu: !!baseUrl && !isEuResidentUpstreamUrl(baseUrl),
		service_tier: !providerCredentialSupportsServiceTier(
			key.provider as ProviderId,
			{ region: key.config?.region ?? key.region },
		),
	};
	return SKIPPED_REQUESTS.filter((requests) => skipped[requests]);
}

/**
 * What a shared credential serves when nobody names a kind: every kind. Next to
 * credentials from before the list, null keeps it their peer, because a list
 * would take enterprise, DevPass and Chat plans away from them. Once active
 * credentials for every model list those, the old ones have lost them anyway,
 * and a peer would serve pay as you go only. A list does not count while an old
 * one still serves what it is skipped for: other models, the EU gateway, or flex
 * and priority requests. Call it with `lockCheckCoverage` held.
 */
export async function defaultAudience(
	executor: Pick<typeof db, "select">,
	provider: string,
	id: string,
): Promise<ProviderKeyVariant[] | null> {
	// Uncached: callers read their own writes inside a transaction.
	const others = await executor
		.select({
			audience: tables.providerKey.audience,
			status: tables.providerKey.status,
			dedicatedOrganizationIds: tables.providerKey.dedicatedOrganizationIds,
			trafficScope: tables.providerKey.trafficScope,
			allowedModels: tables.providerKey.allowedModels,
			provider: tables.providerKey.provider,
			region: tables.providerKey.region,
			config: tables.providerKey.config,
			baseUrl: tables.providerKey.baseUrl,
		})
		.from(tables.providerKey)
		.where(
			and(
				ne(tables.providerKey.id, id),
				eq(tables.providerKey.managed, true),
				eq(tables.providerKey.provider, provider),
				notInArray(tables.providerKey.status, [
					...REMOVED_PROVIDER_KEY_STATUSES,
				]),
			),
		)
		.$withCache(false);
	const shared = others.filter(takesAudience);
	const unconverted = shared
		.filter((key) => !key.audience)
		.map(skippedRequests);
	const listed = new Set(
		shared
			.filter(
				(key) =>
					key.status === "active" &&
					!key.allowedModels?.length &&
					skippedRequests(key).every((requests) =>
						unconverted.every((skipped) => skipped.includes(requests)),
					),
			)
			.flatMap((key) => key.audience ?? []),
	);
	return unconverted.length === 0 ||
		(listed.has("enterprise") && listed.has("plans"))
		? [...PROVIDER_KEY_VARIANTS]
		: null;
}
