import {
	getProviderEnvValue,
	getProviderEnvVar,
	getVariantEnvVarName,
	type EnvVarVariant,
	type Provider,
} from "@llmgateway/models";
import {
	getApiKeyFingerprint,
	getApiKeyFingerprints,
} from "@llmgateway/shared/api-key-hash";

function videoCredentialIdentity(
	provider: Provider,
	baseUrl: string,
	token: string,
): string {
	return JSON.stringify(["video-env:v1", provider, baseUrl, token]);
}

export function videoEnvCredentialPin(
	provider: Provider,
	baseUrl: string,
	token: string,
): string {
	return getApiKeyFingerprint(
		videoCredentialIdentity(provider, baseUrl, token),
	);
}

// An env index can change owners. Match the key and endpoint in the current
// organization's variant before sending a provider-scoped prediction ID.
export function resolvePinnedVideoEnvCredential(
	provider: Provider,
	variant: EnvVarVariant | undefined,
	defaultBaseUrl: string | null,
	pin: unknown,
) {
	if (typeof pin !== "string") {
		return undefined;
	}
	const name =
		getVariantEnvVarName(provider, variant) ?? getProviderEnvVar(provider);
	const tokens =
		(name ? process.env[name] : undefined)
			?.split(",")
			.map((token) => token.trim())
			.filter(Boolean) ?? [];
	for (const [configIndex, token] of tokens.entries()) {
		const baseUrl =
			getProviderEnvValue(
				provider,
				"baseUrl",
				configIndex,
				undefined,
				variant,
			) ?? defaultBaseUrl;
		if (
			baseUrl &&
			getApiKeyFingerprints(
				videoCredentialIdentity(provider, baseUrl, token),
			).includes(pin)
		) {
			return { token, baseUrl, configIndex };
		}
	}
	return undefined;
}
