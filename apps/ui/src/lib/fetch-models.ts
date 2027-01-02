import { cache } from "react";

import { getVirtualModelTarget } from "@llmgateway/models";
import {
	fetchModelsFromApi,
	fetchProvidersFromApi,
	toDirectoryProviders,
} from "@llmgateway/shared/components";

import { getConfig } from "./config-server";

import type { DiscountData } from "./discount";
import type { ApiModel, ApiProvider } from "@llmgateway/shared/components";

export type {
	ApiModel,
	ApiModelProviderMapping,
	ApiProvider,
} from "@llmgateway/shared/components";

export const fetchModels = cache(async (): Promise<ApiModel[]> => {
	const config = getConfig();
	return await fetchModelsFromApi(config.apiBackendUrl);
});

export const fetchModelDiscounts = cache(
	async (
		modelId: string,
		revalidate: number | false = 60,
	): Promise<DiscountData[]> => {
		const config = getConfig();
		modelId = getVirtualModelTarget(modelId)?.id ?? modelId;
		try {
			const response = await fetch(
				`${config.apiBackendUrl}/public/discounts/model/${encodeURIComponent(modelId)}`,
				{ next: { revalidate } },
			);
			if (!response.ok) {
				console.error("Failed to fetch discounts:", response.statusText);
				return [];
			}
			const data = await response.json();
			return data.discounts ?? [];
		} catch (error) {
			console.error("Error fetching discounts:", error);
			return [];
		}
	},
);

export const fetchProviders = cache(async (): Promise<ApiProvider[]> => {
	const config = getConfig();
	return await fetchProvidersFromApi(config.apiBackendUrl);
});

export const fetchDirectoryProviders = cache(async (): Promise<ApiProvider[]> =>
	toDirectoryProviders(await fetchProviders()),
);

export interface PublicAppsData {
	apps: {
		source: string;
		totalTokens: number;
		totalRequests: number;
		lastUsedAt: string | null;
	}[];
	totalApps: number;
	totalTokens: number;
	totalRequests: number;
}

// Cookie-free fetch so the all-time aggregation behind /public/apps is cached
// across requests; fetchServerData forwards cookies, which opts this public
// response out of the data cache and re-runs the aggregation per page view.
export const fetchPublicApps = cache(
	async (limit: number): Promise<PublicAppsData | null> => {
		const config = getConfig();
		try {
			const response = await fetch(
				`${config.apiBackendUrl}/public/apps?limit=${limit}`,
				{ next: { revalidate: 300 } },
			);
			if (!response.ok) {
				console.error("Failed to fetch public apps:", response.statusText);
				return null;
			}
			return (await response.json()) as PublicAppsData;
		} catch (error) {
			console.error("Error fetching public apps:", error);
			return null;
		}
	},
);
