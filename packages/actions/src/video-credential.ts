import {
	getProviderEnvValue,
	getProviderEnvVar,
	getVariantEnvVarName,
	type EnvVarVariant,
	type Provider,
	getProviderEnvVarNameFor,
	getVariantEnvVarNameFor,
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
	return { pin };
}

interface VideoEnvSources {
	apiKey?: EnvVarVariant;
	baseUrl?: EnvVarVariant;
	tokenType?: EnvVarVariant;
}

export function videoEnvSources(
	provider: Provider,
	variant: EnvVarVariant | undefined,
): VideoEnvSources {
	const source = (key: string) => {
		const name = getProviderEnvVarNameFor(provider, key);
		return name && getVariantEnvVarNameFor(name, variant) ? variant : undefined;
	};
	return {
		apiKey: source("apiKey"),
		baseUrl: source("baseUrl"),
		tokenType: source("tokenType"),
	};
}

export function storedVideoEnvSources(job: {
	upstreamCreateResponse: unknown;
}): VideoEnvSources | undefined {
	const metadata = job.upstreamCreateResponse as Record<string, unknown> | null;
	const sources = metadata?.llmgateway_video_env_sources;
	const read = (value: unknown): EnvVarVariant | undefined =>
		value === "enterprise" || value === "plans" ? value : undefined;
	if (sources && typeof sources === "object" && !Array.isArray(sources)) {
		const fields = sources as Record<string, unknown>;
		return {
			apiKey: read(fields.apiKey),
			baseUrl: read(fields.baseUrl),
			tokenType: read(fields.tokenType),
		};
	}
	const previous = metadata?.llmgateway_video_env_variant;
	if (previous === "default" || read(previous)) {
		const variant = read(previous);
		return { apiKey: variant, baseUrl: variant, tokenType: variant };
	}
	return undefined;
}

export function resolvePinnedVideoEnvCredential(
	provider: Provider,
	sources: VideoEnvSources,
	defaultBaseUrl: string | null,
	pin: unknown,
) {
	if (typeof pin !== "string") {
		return undefined;
	}
	const name =
		getVariantEnvVarName(provider, sources.apiKey) ??
		getProviderEnvVar(provider);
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
				sources.baseUrl,
			) ?? defaultBaseUrl;
		if (baseUrl && matchesVideoCredential(pin, provider, baseUrl, token)) {
			return { token, baseUrl, configIndex };
		}
	}
	return undefined;
}
