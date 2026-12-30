export const PINNED_PROVIDER_UNAVAILABLE = "pinned_provider_unavailable";

/** Client-facing text when a pinned request ends without being served. */
export function pinnedProviderUnavailableMessage(
	provider: string,
	model: string,
	noFallback: boolean,
): string {
	return `Provider ${provider} is currently unavailable for ${model}. ${
		noFallback
			? "X-No-Fallback is set, so no other provider was tried."
			: "No other provider could serve this request."
	} Please try again later or choose another provider.`;
}
