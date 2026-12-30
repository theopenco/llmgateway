import { ShieldCheck } from "lucide-react";

import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import { fetchServerData } from "@/lib/server-api";

import { isMappingDeactivated } from "@llmgateway/shared/components";

import type { paths } from "@/lib/api/v1";
import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { LucideIcon } from "lucide-react";

const BASE_URL = "https://llmgateway.io";

type PublicModelStats =
	paths["/public/models/stats"]["get"]["responses"][200]["content"]["application/json"];

export interface PartnerModelEntry {
	id: string;
	name: string;
	family: string;
	providerId: string;
	contextSize: number | null;
	inputPerM: string | null;
	outputPerM: string | null;
	releasedAt: number;
}

export interface PartnerTrustChip {
	icon: LucideIcon;
	label: string;
}

export function formatPerMillion(perTokenPrice: string | null): string | null {
	if (!perTokenPrice) {
		return null;
	}
	const perMillion = Number.parseFloat(perTokenPrice) * 1_000_000;
	if (!Number.isFinite(perMillion)) {
		return null;
	}
	return `$${perMillion % 1 === 0 ? perMillion.toFixed(0) : perMillion.toFixed(2)}`;
}

// Partners serve their models as Airside listings, which only the API
// catalogue carries. isMappingDeactivated() is time-based, so derive per render.
export function getPartnerModels(
	apiModels: ApiModel[],
	providerIds: readonly string[],
): PartnerModelEntry[] {
	return apiModels.flatMap((model) => {
		const mapping = model.mappings.find(
			(p) =>
				providerIds.includes(p.providerId) &&
				!p.region &&
				p.status === "active" &&
				!isMappingDeactivated(p),
		);
		if (!mapping) {
			return [];
		}
		return [
			{
				id: model.id,
				name: model.name ?? model.id,
				family: model.family,
				providerId: mapping.providerId,
				contextSize: mapping.contextSize,
				inputPerM: formatPerMillion(mapping.inputPrice),
				outputPerM: formatPerMillion(mapping.outputPrice),
				releasedAt: model.releasedAt ? Date.parse(model.releasedAt) : 0,
			},
		];
	});
}

export function rankPartnerModels(
	models: PartnerModelEntry[],
	tokensByModelId: Map<string, number>,
): PartnerModelEntry[] {
	return [...models].sort((a, b) => {
		const usage =
			(tokensByModelId.get(b.id) ?? 0) - (tokensByModelId.get(a.id) ?? 0);
		return usage !== 0 ? usage : b.releasedAt - a.releasedAt;
	});
}

/** Profile and live listings behind a partner page for one Airside carrier. */
export async function getPartner(providerId: string) {
	const [apiModels, apiProviders, stats] = await Promise.all([
		fetchModels(),
		fetchProviders(),
		fetchServerData<PublicModelStats>("GET", "/public/models/stats", {
			params: { query: { window: "30d" } },
		}),
	]);
	const models = rankPartnerModels(
		getPartnerModels(apiModels, [providerId]),
		new Map((stats?.models ?? []).map((m) => [m.modelId, m.totalTokens])),
	);
	const chatModelIds = new Set(
		apiModels.filter((m) => m.output?.includes("text")).map((m) => m.id),
	);
	return {
		provider: apiProviders.find((p) => p.id === providerId),
		models,
		// The example names a chat model the partner serves right now, so a pinned
		// request with X-No-Fallback always has a route on /v1/chat/completions.
		exampleModelId:
			models.find((m) => chatModelIds.has(m.id))?.id ?? "<model-id>",
	};
}

export function getPartnerSchemas({
	name,
	path,
	website,
	description,
	models,
}: {
	name: string;
	path: string;
	website: string;
	description: string | null | undefined;
	models: PartnerModelEntry[];
}) {
	return [
		{
			"@context": "https://schema.org",
			"@type": "Organization",
			name,
			url: website,
			description,
		},
		{
			"@context": "https://schema.org",
			"@type": "ItemList",
			name: `Models served by ${name} on LLM Gateway`,
			numberOfItems: models.length,
			itemListElement: models.map((model, index) => ({
				"@type": "ListItem",
				position: index + 1,
				name: model.name,
				url: `${BASE_URL}/models/${encodeURIComponent(model.id)}`,
			})),
		},
		{
			"@context": "https://schema.org",
			"@type": "BreadcrumbList",
			itemListElement: [
				{ "@type": "ListItem", position: 1, name: "Home", item: BASE_URL },
				{
					"@type": "ListItem",
					position: 2,
					name: "Partners",
					item: `${BASE_URL}/partners`,
				},
				{
					"@type": "ListItem",
					position: 3,
					name,
					item: `${BASE_URL}${path}`,
				},
			],
		},
	];
}

export function hasZeroRetention(provider: ApiProvider | undefined): boolean {
	const policy = provider?.airsideProfile?.dataPolicy;
	return (
		policy?.promptLogging === false &&
		/^(0 days|zero data retention)$/i.test(policy.retentionPeriod ?? "")
	);
}

export function getPolicyChips(
	provider: ApiProvider | undefined,
): PartnerTrustChip[] {
	const policy = provider?.airsideProfile?.dataPolicy;
	const labels = [
		policy?.apiTraining === false ? "No training on API data" : null,
		hasZeroRetention(provider) ? "Zero data retention" : null,
		policy?.soc2 ? `SOC 2 Type ${policy.soc2 === 2 ? "II" : "I"}` : null,
		policy?.iso27001 ? "ISO 27001" : null,
		policy?.hipaa ? "HIPAA" : null,
		policy?.gdpr ? "GDPR" : null,
	];
	return labels
		.filter((label): label is string => label !== null)
		.map((label) => ({ icon: ShieldCheck, label }));
}
