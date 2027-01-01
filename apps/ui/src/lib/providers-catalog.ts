import {
	applyDeclaredCompliance,
	getProviderCountries,
	getProviderDefinition,
	models as modelDefinitions,
	providers as providerDefinitions,
	type ModelDefinition,
} from "@llmgateway/models";
import { COUNTRY_CODES } from "@llmgateway/shared/airside-billing-details";
import {
	isMappingDeactivated,
	isPublicDirectoryProvider,
	isVisibleMapping,
} from "@llmgateway/shared/components";

import type {
	DeclaredCompliance,
	MappingDataPolicy,
	ProviderDataPolicy,
} from "@llmgateway/models";
import type { ApiProvider } from "@llmgateway/shared/components";

interface DirectoryMapping {
	providerId: string;
	status?: string;
	deprecatedAt?: string | Date | null;
	deactivatedAt?: string | Date | null;
}

interface DirectoryModel {
	id: string;
	mappings: readonly DirectoryMapping[];
}

function indexModels(models: readonly DirectoryModel[]) {
	const idsByProvider = new Map<string, Set<string>>();
	const now = new Date();
	for (const model of models) {
		for (const mapping of model.mappings) {
			if (
				mapping.status === "inactive" ||
				!isVisibleMapping(
					mapping,
					{ status: null, showDeactivated: false },
					now,
				)
			) {
				continue;
			}
			const ids = idsByProvider.get(mapping.providerId) ?? new Set<string>();
			ids.add(model.id);
			idsByProvider.set(mapping.providerId, ids);
		}
	}
	return idsByProvider;
}

const staticModelIds = indexModels(
	modelDefinitions.map((model) => ({
		id: model.id,
		mappings: model.providers,
	})),
);

export const activeModelCounts: Record<string, number> = Object.fromEntries(
	Array.from(staticModelIds, ([id, ids]) => [id, ids.size]),
);

/** Providers with at least one active mapping that supports streaming. */
export const streamingProviderIds = new Set(
	(modelDefinitions as readonly ModelDefinition[]).flatMap((model) =>
		model.providers
			.filter(
				(mapping) =>
					!isMappingDeactivated(mapping) && mapping.streaming !== false,
			)
			.map((mapping) => mapping.providerId),
	),
);

/**
 * Providers shown in the public directory: public catalogue entries with at
 * least one routable model mapping. Gateway, custom, and stealth providers are
 * not self-serve public entries.
 */
export const publicProviderDefinitions = providerDefinitions.filter(
	(provider) => isPublicDirectoryProvider(provider.id),
);

export const listedProviders = publicProviderDefinitions.filter(
	(provider) =>
		(activeModelCounts[provider.id] ?? 0) > 0 ||
		("managedInAirside" in provider && provider.managedInAirside === true),
);

export interface DirectoryProvider {
	id: string;
	name: string;
	description: string | null;
	modelsCount: number;
	headquarters: string | null;
	website: string | null;
	dataPolicy: ProviderDataPolicy | null;
	ownKeyDataPolicy?: MappingDataPolicy;
}

function carrierProfile(
	provider: ApiProvider,
): Omit<DirectoryProvider, "modelsCount"> {
	const profile = provider.airsideProfile;
	const policy = profile?.dataPolicy;
	const headquarters = profile?.headquarters ?? null;
	return {
		id: provider.id,
		name: provider.name ?? provider.id,
		description:
			provider.description === "(empty)" ? null : provider.description,
		headquarters:
			headquarters && COUNTRY_CODES.has(headquarters) ? headquarters : null,
		website: profile?.website ?? provider.website,
		dataPolicy: policy
			? { ...policy, soc2: policy.soc2 === 0 ? null : policy.soc2 }
			: null,
	};
}

export function buildProviderDirectory(
	apiProviders: ApiProvider[],
	apiModels: DirectoryModel[],
	countryCode?: string,
) {
	const idsByProvider = apiModels.length
		? indexModels(apiModels)
		: staticModelIds;
	const profiles = new Map(apiProviders.map((p) => [p.id, p]));
	const providers: DirectoryProvider[] = [];
	const modelIds = new Set<string>();
	for (const [id, ids] of Array.from(idsByProvider)) {
		const profile = profiles.get(id);
		if (!isPublicDirectoryProvider(id) || profile?.status === "inactive") {
			continue;
		}
		const definition = getProviderDefinition(id);
		const provider = definition
			? {
					id,
					name: definition.name,
					description: definition.description ?? null,
					headquarters: definition.headquarters ?? null,
					website: definition.website ?? null,
					dataPolicy:
						applyDeclaredCompliance(
							definition.dataPolicy,
							profile?.airsideProfile?.compliance,
						) ?? null,
					ownKeyDataPolicy: definition.ownKeyDataPolicy,
				}
			: profile
				? carrierProfile(profile)
				: null;
		if (!provider || (countryCode && provider.headquarters !== countryCode)) {
			continue;
		}
		providers.push({ ...provider, modelsCount: ids.size });
		for (const modelId of Array.from(ids)) {
			modelIds.add(modelId);
		}
	}
	return { providers, modelCount: modelIds.size };
}

/** Countries with a provider in the live directory. Country pages, their
 * metadata, their links and the sitemap all use this set. */
export function liveProviderCountries(
	apiProviders: ApiProvider[],
	apiModels: DirectoryModel[],
) {
	return getProviderCountries(
		buildProviderDirectory(apiProviders, apiModels).providers,
	);
}

// Not providers anyone can open: both pages redirect (see next.config.ts).
const PLACEHOLDER_PROVIDER_IDS = new Set<string>(["llmgateway", "custom"]);

/** Provider pages in the sitemap: every catalogue provider that has a page,
 * also when the directory leaves it out (no active model, or not self-serve),
 * because the page stays up and may already rank. A carrier known only from
 * Airside is in while the live directory lists it. */
export function indexableProviderIds(
	apiProviders: ApiProvider[],
	apiModels: DirectoryModel[],
): string[] {
	return Array.from(
		new Set<string>([
			...providerDefinitions
				.map((provider) => provider.id)
				.filter((id) => !PLACEHOLDER_PROVIDER_IDS.has(id)),
			...buildProviderDirectory(apiProviders, apiModels).providers.map(
				(provider) => provider.id,
			),
		]),
	);
}

/** Carrier-uploaded marks per provider: square icon first, wordmark as fallback. */
export function uploadedMarksByProvider(
	apiProviders: ApiProvider[],
): Record<string, string> {
	return Object.fromEntries(
		apiProviders
			.map((p) => [p.id, p.airsideIconUrl ?? p.airsideLogoUrl])
			.filter((entry): entry is [string, string] => Boolean(entry[1])),
	);
}

/** Certifications each claimed catalogue provider declared in Airside. */
export function declaredComplianceByProvider(
	apiProviders: ApiProvider[],
): Record<string, DeclaredCompliance> {
	return Object.fromEntries(
		apiProviders.flatMap((p) =>
			p.airsideProfile?.compliance ? [[p.id, p.airsideProfile.compliance]] : [],
		),
	);
}
