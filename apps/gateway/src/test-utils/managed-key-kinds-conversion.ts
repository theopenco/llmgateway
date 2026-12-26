import { readFileSync } from "node:fs";

import {
	hasContentFilterCredential,
	resetContentFilterCredentialCooldowns,
	resolveContentFilterCredential,
} from "@/chat/tools/content-filter-credential.js";
import { hasServiceTierEligiblePlatformCredential } from "@/chat/tools/resolve-platform-credential.js";
import {
	findManagedProviderAvailability,
	findManagedProviderKey,
	hasManagedProviderCredential,
	listManagedProviderKeyCandidates,
	managedKeyServesOrganization,
} from "@/lib/cached-queries.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import {
	db,
	organization,
	providerKey,
	providerKeyAllowsModel,
	sql,
	type InferInsertModel,
} from "@llmgateway/db";
import {
	type EnvVarVariant,
	getProviderDefinition,
	type Provider,
	type ProviderId,
} from "@llmgateway/models";

export type ManagedKeyFixture = Partial<
	InferInsertModel<typeof providerKey>
> & {
	id: string;
	provider: string;
};

const KIND_ORGANIZATIONS = [
	{ id: "kind-payg", variant: undefined, values: { plan: "free" } },
	{ id: "kind-ent", variant: "enterprise", values: { plan: "enterprise" } },
	{
		id: "kind-plans",
		variant: "plans",
		values: { plan: "free", kind: "devpass", devPlan: "pro" },
	},
] as const satisfies {
	id: string;
	variant: EnvVarVariant | undefined;
	values: Partial<InferInsertModel<typeof organization>>;
}[];

const MIGRATION = new URL(
	"../../../../packages/db/migrations/20261224230544_provider_key_kinds/migration.sql",
	import.meta.url,
);

/** Run the statement of the released migration, and forget cached rows. */
export async function convertManagedKeyKinds(): Promise<void> {
	await db.execute(sql.raw(readFileSync(MIGRATION, "utf8")));
	await redisClient.flushdb();
}

export async function seedManagedKeys(
	keys: readonly ManagedKeyFixture[],
): Promise<void> {
	await db.insert(organization).values(
		KIND_ORGANIZATIONS.map(({ id, values }) => ({
			id,
			name: id,
			billingEmail: `${id}@example.com`,
			...values,
		})),
	);
	await db.insert(providerKey).values(
		keys.map((key, index) => ({
			createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
			...key,
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage(`token-${key.id}`, key.id, null),
		})),
	);
	await redisClient.flushdb();
}

/** One model per set of credentials that allow it, plus one nobody lists. */
function distinctModels(keys: readonly ManagedKeyFixture[]): string[] {
	const models = new Map<string, string>();
	for (const model of [
		"unlisted-model",
		...keys.flatMap((key) => key.allowedModels ?? []),
	]) {
		const allowing = keys
			.filter((key) => providerKeyAllowsModel(key.allowedModels ?? null, model))
			.map((key) => key.id)
			.join();
		if (!models.has(allowing)) {
			models.set(allowing, model);
		}
	}
	return [...models.values()];
}

/** Every key a request would get, one after the other, as each one fails. */
async function selectionOrder(
	provider: string,
	options: Parameters<typeof findManagedProviderKey>[1],
): Promise<string[]> {
	const order: string[] = [];
	for (;;) {
		const key = await findManagedProviderKey(provider, {
			...options,
			excludedKeyIds: new Set(order),
			advanceRoundRobin: false,
		});
		if (!key) {
			return order;
		}
		order.push(key.id);
	}
}

/**
 * Which credentials serve whom, by every path that depends on the kind: for
 * each provider, region, model, organization, kind and traffic type.
 */
export async function describeManagedKeySelection(
	keys: readonly ManagedKeyFixture[],
): Promise<Record<string, unknown>> {
	resetContentFilterCredentialCooldowns();
	const result: Record<string, unknown> = {};
	const organizationIds = [
		undefined,
		...new Set(keys.flatMap((key) => key.dedicatedOrganizationIds ?? [])),
	];
	for (const provider of new Set(keys.map((key) => key.provider))) {
		const own = keys.filter((key) => key.provider === provider);
		const regions = [
			undefined,
			...new Set([
				...(getProviderDefinition(provider)?.regionConfig?.regions ?? []).map(
					({ id }) => id,
				),
				...own.flatMap((key) => key.region ?? []),
			]),
		];
		const organizations = organizationIds.filter(
			(id) =>
				id === undefined ||
				own.some((key) => key.dedicatedOrganizationIds?.includes(id)),
		);
		for (const { id: kindOrganizationId, variant } of KIND_ORGANIZATIONS) {
			const kind = variant ?? "default";
			for (const model of distinctModels(own)) {
				const filter = (key: { allowedModels: string[] | null }) =>
					providerKeyAllowsModel(key.allowedModels, model);
				for (const region of regions) {
					const at = [provider, kind, model, region ?? "no region"].join(" / ");
					for (const organizationId of organizations) {
						const options = { variant, region, organizationId, filter };
						const candidates = await listManagedProviderKeyCandidates(
							provider,
							options,
						);
						result[`customer: ${at} / ${organizationId ?? "any"}`] = {
							candidates: candidates.map((key) => key.id),
							order: await selectionOrder(provider, options),
							// Part of the name of the round-robin cursor.
							pool: candidates[0]?.variant,
						};
					}
					result[`internal: ${at}`] = (
						await listManagedProviderKeyCandidates(provider, {
							region,
							filter,
							traffic: "internal",
							onBehalfOf: variant,
						})
					).map((key) => key.id);
				}
				for (const organizationId of organizations) {
					const availability = await findManagedProviderAvailability(
						variant,
						model,
						new Set(),
						undefined,
						organizationId,
					);
					result[
						`routing: ${provider} / ${kind} / ${model} / ${organizationId ?? "any"}`
					] = {
						configured: availability.configured.has(provider),
						usable: availability.usable.has(provider),
						defaultRegion: availability.defaultRegionUsable.has(provider),
						regions: [
							...(availability.pinnedRegions.get(provider) ?? []),
						].sort(),
					};
				}
			}
			const checks = new Set<string>();
			// Internal calls take turns, so as many as there are keys meet them all.
			for (const _turn of own) {
				try {
					const { id } = await resolveContentFilterCredential(
						provider as ProviderId,
						"/v1/moderations",
						"check",
						kindOrganizationId,
					);
					checks.add(id);
				} catch (error) {
					checks.add((error as Error).message);
				}
			}
			result[`checks: ${provider} / ${kind}`] = {
				covered: await hasContentFilterCredential(
					provider as ProviderId,
					kindOrganizationId,
				),
				keys: [...checks].sort(),
			};
			result[`tier: ${provider} / ${kind}`] =
				await hasServiceTierEligiblePlatformCredential(
					provider as Provider,
					variant,
					undefined,
				);
			for (const { id } of own) {
				const row = await db.query.providerKey.findFirst({
					where: { id: { eq: id } },
				});
				result[`pin: ${id} / ${kind}`] =
					row &&
					(await managedKeyServesOrganization(
						row,
						kindOrganizationId,
						variant,
					));
			}
		}
		result[`env superseded: ${provider}`] = await hasManagedProviderCredential(
			provider,
			undefined,
		);
	}
	return result;
}
