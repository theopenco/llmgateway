import { providers as providerDefinitions } from "@llmgateway/models";

export function getPublicProviderIds(
	claims: readonly { providerId: string }[],
): Set<string> {
	return new Set([
		...providerDefinitions.map((provider) => provider.id),
		...claims.map((claim) => claim.providerId),
	]);
}
