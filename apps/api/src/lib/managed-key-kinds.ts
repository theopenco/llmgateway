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

/**
 * What a shared credential serves when nobody names a kind: every kind. Next to
 * credentials from before the list, null keeps it their peer, because a list
 * would take enterprise, DevPass and Chat plans away from them. Once active
 * credentials for every model list those, the old ones have lost them anyway,
 * and a peer would serve pay as you go only. A list limited to some models does
 * not count: the old ones still serve the others.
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
	const listed = new Set(
		shared
			.filter((key) => key.status === "active" && !key.allowedModels?.length)
			.flatMap((key) => key.audience ?? []),
	);
	return shared.every((key) => key.audience) ||
		(listed.has("enterprise") && listed.has("plans"))
		? [...PROVIDER_KEY_VARIANTS]
		: null;
}
