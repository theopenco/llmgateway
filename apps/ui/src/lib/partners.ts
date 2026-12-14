import { ShieldCheck } from "lucide-react";

import { isMappingDeactivated } from "@llmgateway/shared/components";

import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { LucideIcon } from "lucide-react";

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

export function getPolicyChips(
	provider: ApiProvider | undefined,
): PartnerTrustChip[] {
	const policy = provider?.airsideProfile?.dataPolicy;
	const labels = [
		policy?.apiTraining === false ? "No training on API data" : null,
		policy?.retentionPeriod === "0 days" ? "Zero data retention" : null,
		policy?.soc2 ? `SOC 2 Type ${policy.soc2 === 2 ? "II" : "I"}` : null,
		policy?.iso27001 ? "ISO 27001" : null,
		policy?.hipaa ? "HIPAA" : null,
		policy?.gdpr ? "GDPR" : null,
	];
	return labels
		.filter((label): label is string => label !== null)
		.map((label) => ({ icon: ShieldCheck, label }));
}
