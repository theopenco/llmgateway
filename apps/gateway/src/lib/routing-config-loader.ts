import { hasOrganizationEnterpriseFeature } from "@/lib/enterprise.js";

import { swrWrap } from "@llmgateway/cache";
import {
	cdb,
	eq,
	getTableName,
	routingConfig,
	type RoutingHistoryConfig,
	type RoutingRetryConfig,
	type RoutingSessionConfig,
	type RoutingStickyConfig,
	type RoutingThresholdsConfig,
	type RoutingTimeoutsConfig,
	type RoutingWeightsConfig,
	type ProviderPriorityOverrides,
} from "@llmgateway/db";
import {
	buildProviderPriorityDefaults,
	resolveRoutingConfig,
	type ResolvedRoutingConfig,
	type RoutingOrganizationKind,
} from "@llmgateway/shared/routing-config";

import type { EnterpriseFeatureOrganization } from "@llmgateway/shared/enterprise-license";

const routingConfigTableName = getTableName(routingConfig);
const providerPriorityDefaults = buildProviderPriorityDefaults();

interface StoredRoutingOverrides {
	enabled: boolean;
	weights: RoutingWeightsConfig | null;
	thresholds: RoutingThresholdsConfig | null;
	retry: RoutingRetryConfig | null;
	timeouts: RoutingTimeoutsConfig | null;
	history: RoutingHistoryConfig | null;
	sticky: RoutingStickyConfig | null;
	session: RoutingSessionConfig | null;
	providerPriorities: ProviderPriorityOverrides | null;
}

export async function getResolvedRoutingConfig(
	projectId: string | undefined,
	organization: EnterpriseFeatureOrganization | undefined,
	orgKind?: RoutingOrganizationKind | null,
	isCodingAgent = false,
): Promise<ResolvedRoutingConfig> {
	const defaultsKind = isCodingAgent ? "devpass" : orgKind;
	if (
		!projectId ||
		!hasOrganizationEnterpriseFeature(organization, "advanced_routing")
	) {
		return resolveRoutingConfig(null, providerPriorityDefaults, defaultsKind);
	}

	const overrides = await swrWrap(
		`routingConfig:${projectId}`,
		[routingConfigTableName],
		async (): Promise<StoredRoutingOverrides | null> => {
			const rows = await cdb
				.select()
				.from(routingConfig)
				.where(eq(routingConfig.projectId, projectId))
				.limit(1);

			const row = rows[0];
			if (!row) {
				return null;
			}
			return {
				enabled: row.enabled,
				weights: row.weights ?? null,
				thresholds: row.thresholds ?? null,
				retry: row.retry ?? null,
				timeouts: row.timeouts ?? null,
				history: row.history ?? null,
				sticky: row.sticky ?? null,
				session: row.session ?? null,
				providerPriorities: row.providerPriorities ?? null,
			};
		},
	);

	return resolveRoutingConfig(
		overrides,
		providerPriorityDefaults,
		defaultsKind,
	);
}

export function getDefaultProviderPriorities(): ProviderPriorityOverrides {
	return { ...providerPriorityDefaults };
}
