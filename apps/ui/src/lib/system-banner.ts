import createFetchClient from "openapi-fetch";

import { createSystemBannerLoader } from "@llmgateway/shared/system-banner-loader";

import { getConfig } from "./config-server";

import type { paths } from "./api/v1";

/**
 * Admin-toggled announcement banner. Revalidated often enough that switching
 * it off takes effect within seconds, without a backend read per page view.
 * The root layout awaits this before streaming any HTML, so the loader bounds
 * the wait and keeps the last banner through a slow or failing backend, which
 * is exactly when an incident banner would be configured.
 */
export const fetchSystemBanner = createSystemBannerLoader(
	async (signal) => {
		const client = createFetchClient<paths>({
			baseUrl: getConfig().apiBackendUrl,
		});
		const { data } = await client.GET("/public/banner", {
			next: { revalidate: 30 },
			signal,
		});
		return data ? (data.banner ?? null) : undefined;
	},
	{
		onError: (error) =>
			console.error("Failed to load the announcement banner:", error),
	},
);
