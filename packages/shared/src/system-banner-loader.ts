import type { SystemBanner } from "./system-banner.js";

export interface SystemBannerLoaderOptions {
	/** How long a render waits for the banner before going on without it. */
	renderBudgetMs?: number;
	/** How long the request itself may run; it outlives the render that began it. */
	requestTimeoutMs?: number;
	onError?: (error: unknown) => void;
}

/**
 * Wraps the banner request for a root layout, which awaits it before any HTML
 * streams. A render waits `renderBudgetMs` at most and then shows the last
 * banner this process saw. The request is not cancelled at that point: it
 * finishes in the background, so a backend that is slow rather than down (when
 * an incident banner matters most) still fills the cache for the next render.
 * Renders that overlap share one request.
 *
 * `request` resolves `undefined` when the backend gave no answer (a non-2xx
 * response); a rejection is reported through `onError`. Both keep the last
 * banner.
 */
export function createSystemBannerLoader(
	request: (signal: AbortSignal) => Promise<SystemBanner | null | undefined>,
	options: SystemBannerLoaderOptions = {},
): () => Promise<SystemBanner | null> {
	const renderBudgetMs = options.renderBudgetMs ?? 1500;
	const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
	let lastBanner: SystemBanner | null = null;
	let inFlight: Promise<SystemBanner | null> | null = null;

	const load = async (): Promise<SystemBanner | null> => {
		try {
			const banner = await request(AbortSignal.timeout(requestTimeoutMs));
			if (banner !== undefined) {
				lastBanner = banner;
			}
		} catch (error) {
			options.onError?.(error);
		}
		return lastBanner;
	};

	return async () => {
		inFlight ??= load().finally(() => {
			inFlight = null;
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const budget = new Promise<SystemBanner | null>((resolve) => {
			timer = setTimeout(() => resolve(lastBanner), renderBudgetMs);
		});
		try {
			return await Promise.race([inFlight, budget]);
		} finally {
			clearTimeout(timer);
		}
	};
}
