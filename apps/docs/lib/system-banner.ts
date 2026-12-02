import { createSystemBannerLoader } from "@llmgateway/shared/system-banner-loader";

import type { SystemBanner } from "@llmgateway/shared";

const apiBackendUrl =
	process.env.API_BACKEND_URL ?? process.env.API_URL ?? "http://localhost:4002";

/**
 * Admin-toggled announcement banner. Plain fetch because the docs app has no
 * generated API client; revalidated often enough that switching the banner off
 * takes effect within seconds, without a backend read per page view. The root
 * layout awaits this before streaming any HTML, so the loader bounds the wait
 * and keeps the last banner through a slow or failing backend, which is
 * exactly when an incident banner would be configured.
 */
export const fetchSystemBanner = createSystemBannerLoader(
	async (signal) => {
		const response = await fetch(`${apiBackendUrl}/public/banner`, {
			next: { revalidate: 30 },
			signal,
		});
		if (!response.ok) {
			return undefined;
		}
		const body = (await response.json()) as { banner: SystemBanner | null };
		return body.banner;
	},
	{
		onError: (error) =>
			// eslint-disable-next-line no-console -- the docs app has no logger
			console.error("Failed to load the announcement banner:", error),
	},
);
