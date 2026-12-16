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
import { isKling45Preview } from "@llmgateway/shared/video-generation-config";

function videoCredentialIdentity(
	provider: Provider,
	baseUrl: string,
	token: string,
	keyId?: string,
): string {
	return JSON.stringify(
		keyId === undefined
			? ["video-env:v1", provider, baseUrl, token]
			: ["video-key:v1", provider, keyId, baseUrl, token],
	);
}

export function videoCredentialPin(context: {
	providerId: Provider;
	baseUrl: string;
	token: string;
	providerKeyId?: string;
	managedProviderKeyId?: string;
}): string {
	return getApiKeyFingerprint(
		videoCredentialIdentity(
			context.providerId,
			context.baseUrl,
			context.token,
			context.providerKeyId ?? context.managedProviderKeyId,
		),
	);
}

export function matchesVideoCredential(
	pin: unknown,
	provider: Provider,
	baseUrl: string,
	token: string,
	keyId?: string,
): boolean {
	return (
		typeof pin === "string" &&
		getApiKeyFingerprints(
			videoCredentialIdentity(provider, baseUrl, token, keyId),
		).includes(pin)
	);
}

export function videoCredentialBinding(job: {
	model: string;
	usedProvider: string;
	upstreamCreateResponse: unknown;
}) {
	const metadata = job.upstreamCreateResponse as Record<string, unknown> | null;
	const pin =
		metadata?.llmgateway_video_credential_pin ??
		metadata?.llmgateway_video_env_pin;
	// Legacy Seedance drafts only stored their row ID or environment index.
	if (
		pin === undefined &&
		!(job.usedProvider === "atlascloud" && isKling45Preview(job.model)) &&
		metadata?.llmgateway_draft_managed_key === undefined
	) {
		return undefined;
	}
	const variant = metadata?.llmgateway_video_env_variant;
	const envVariant: EnvVarVariant | "default" | undefined =
		variant === "default" || variant === "enterprise" || variant === "plans"
			? variant
			: undefined;
	return { pin, envVariant };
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
		if (baseUrl && matchesVideoCredential(pin, provider, baseUrl, token)) {
			return { token, baseUrl, configIndex };
		}
	}
	return undefined;
}
