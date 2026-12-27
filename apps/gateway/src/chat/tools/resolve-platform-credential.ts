import { HTTPException } from "hono/http-exception";

import { isTrackedKeyHealthy } from "@/lib/api-key-health.js";
import {
	findManagedProviderKey,
	hasManagedProviderCredential,
	listManagedProviderKeyCandidates,
	listManagedProviderKeys,
	managedKeySupersedesEnvironment,
	narrowManagedKeysToVariant,
} from "@/lib/cached-queries.js";
import {
	getRateLimitedProviderKeys,
	ProviderKeyRateLimitError,
	type ProviderKeyRateLimitExemption,
} from "@/lib/provider-key-rate-limit.js";

import {
	managedCredentialOptions,
	readProviderKey,
	resolveAzureBaseUrl,
} from "@llmgateway/actions";
import { providerKeyAllowsModel } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getProviderEnvValue, providers } from "@llmgateway/models";

import {
	getEnvCredentialCount,
	getProviderEnv,
	getServiceTierIneligibleEnvIndices,
	hasServiceTierEligibleEnvCredential,
} from "./get-provider-env.js";
import { providerKeySupportsServiceTier } from "./service-tier.js";

import type { InferSelectModel, tables } from "@llmgateway/db";
import type { EnvVarVariant, Provider } from "@llmgateway/models";

type ProviderKeyRow = InferSelectModel<typeof tables.providerKey>;

/**
 * The credential LLM Gateway itself pays for, used to serve credits-mode
 * requests. Either a managed provider-key row (the database-backed
 * configuration) or a value read from the provider's `LLM_*` env vars.
 *
 * Exactly one of `managedKey` / `envVarName` is set, and it determines where
 * request-health failures are attributed.
 */
export interface PlatformCredential {
	managedKey: ProviderKeyRow | undefined;
	token: string;
	configIndex: number;
	envVarName: string | undefined;
}

/** What a customer reads when no platform credential can serve the request. */
export const PROVIDER_UNAVAILABLE_MESSAGE =
	"This provider is currently not available. Please try another provider or contact support.";

/** Keeps the reason, which names our credential setup, in the logs only. */
function noCredentialError(
	status: 400 | 500,
	reason: string,
	organizationId: string | undefined,
): HTTPException {
	logger.warn(reason, { organizationId });
	return new HTTPException(status, {
		message: PROVIDER_UNAVAILABLE_MESSAGE,
		cause: new Error(reason),
	});
}

function combineFilters(
	...filters: (((key: ProviderKeyRow) => boolean) | undefined)[]
): ((key: ProviderKeyRow) => boolean) | undefined {
	const active = filters.filter((filter) => filter !== undefined);
	if (active.length === 0) {
		return undefined;
	}
	return (key) => active.every((filter) => filter(key));
}

/**
 * Whether the platform holds a credential that can carry a Flex/Priority
 * request for the provider. Managed credentials supersede the environment, so
 * the env vars are only read for a provider that has none.
 */
export async function hasServiceTierEligiblePlatformCredential(
	provider: Provider,
	variant: EnvVarVariant | undefined,
	organizationId: string | undefined,
): Promise<boolean> {
	const managedKeys = await listManagedProviderKeys(provider, organizationId);
	if (
		narrowManagedKeysToVariant(managedKeys, variant).some(
			providerKeySupportsServiceTier,
		)
	) {
		return true;
	}
	// The env vars count only when no managed credential supersedes them, which
	// includes dedicated credentials that fall back to an env-only shared fleet.
	return (
		!managedKeys.some(managedKeySupersedesEnvironment) &&
		hasServiceTierEligibleEnvCredential(provider, variant)
	);
}

export interface ResolvePlatformCredentialOptions {
	selectionScope: string;
	/**
	 * Canonical model id the credential will serve. Managed credentials
	 * restricted via `allowedModels` are skipped when they exclude it, falling
	 * through to the next credential or the env vars, and applies their
	 * per-model caps. Never pass the upstream id: `allowedModels` holds
	 * canonical ids. A caller that omits it bypasses both.
	 */
	model?: string;
	variant: EnvVarVariant | undefined;
	/**
	 * Organization the request bills. Its dedicated managed credentials, when it
	 * has any for the provider, are the only ones it may use unless they all
	 * have `dedicatedFallback` (then the shared fleet, or the env vars, follows
	 * them); undefined (an internal call) selects from the shared fleet only.
	 */
	organizationId: string | undefined;
	region: string | undefined;
	/** See `FindManagedProviderKeyOptions.includeUnpinned`. */
	includeUnpinned?: boolean;
	/** True when the request asked for a premium (flex/priority) service tier. */
	requiresServiceTier: boolean;
	excludedEnvIndices?: ReadonlySet<number>;
	excludedProviderKeyIds?: ReadonlySet<string>;
	/**
	 * Extra constraint on which managed credentials may serve the request, for
	 * callers whose endpoint needs more than the credential merely existing
	 * (e.g. video generation, which needs the credential's GCP project to match
	 * the output bucket's).
	 */
	filter?: (key: ProviderKeyRow) => boolean;
	/** The same constraint for the env vars, by credential index. */
	envFilter?: (configIndex: number) => boolean;
	/** Lets a soft/lax-capped managed credential serve this request. */
	rateLimitExemption?: ProviderKeyRateLimitExemption;
	/** False for credential availability checks without an upstream attempt. */
	advanceRoundRobin?: boolean;
	/**
	 * Take turns over the eligible managed credentials, in equal shares and
	 * whatever their selection strategy. `/v1/moderations` only.
	 */
	rotateEveryCall?: boolean;
}

/**
 * Resolve the platform's own credential for a provider.
 *
 * Managed provider-key rows replace the `LLM_*` environment variables for
 * their provider — they are not tried before them. Once a provider has any
 * managed credential, its environment is out of play: if no managed credential
 * can serve this request (all excluded after failing, or none matching the
 * variant, region, model restriction or requested service tier) the request
 * fails rather than falling back to an env key the operator superseded.
 * Providers with no managed credential yet keep reading the environment
 * exactly as before, so migrating can be done a provider at a time.
 */
export async function resolvePlatformCredential(
	provider: Provider,
	options: ResolvePlatformCredentialOptions,
): Promise<PlatformCredential> {
	// Custom providers are only ever served with the organization's own key.
	if (provider === "custom") {
		throw new HTTPException(400, {
			message:
				"Custom providers require a provider key configured in your organization settings.",
		});
	}

	const restrictedToModel = options.model;
	const filter = combineFilters(
		options.filter,
		options.requiresServiceTier ? providerKeySupportsServiceTier : undefined,
		restrictedToModel !== undefined
			? (key) => providerKeyAllowsModel(key.allowedModels, restrictedToModel)
			: undefined,
	);
	const managedKey = await findManagedProviderKey(provider, {
		organizationId: options.organizationId,
		variant: options.variant,
		region: options.region,
		includeUnpinned: options.includeUnpinned,
		selectionScope: options.selectionScope,
		excludedKeyIds: options.excludedProviderKeyIds,
		filter,
		rateLimitExemption: options.rateLimitExemption,
		model: restrictedToModel,
		advanceRoundRobin: options.advanceRoundRobin,
		rotateEveryCall: options.rotateEveryCall,
		spreadEvenly: options.rotateEveryCall,
	});

	if (managedKey) {
		// An unhealthy dedicated key that falls back to an env-only shared fleet
		// is only the last resort: try the env vars first, and keep the key when
		// none of them can serve the request.
		if (
			!isTrackedKeyHealthy(managedKey.id, options.selectionScope) &&
			!(await hasManagedProviderCredential(provider, options.organizationId))
		) {
			try {
				return resolveEnvCredential(provider, options);
			} catch {
				// No eligible env credential; fall through to the dedicated key.
			}
		}
		return {
			managedKey,
			token: readProviderKey(managedKey),
			configIndex: 0,
			envVarName: undefined,
		};
	}

	if (await hasManagedProviderCredential(provider, options.organizationId)) {
		// The scope is what makes this actionable: the fleet is never empty here,
		// so the operator needs to know which axis excluded every credential.
		const scope = [
			`region: ${options.region ?? "default"}`,
			`variant: ${options.variant ?? "default"}`,
			...(restrictedToModel !== undefined
				? [`model: ${restrictedToModel}`]
				: []),
			...(options.requiresServiceTier ? ["service tier: required"] : []),
			...(options.excludedProviderKeyIds?.size
				? [`excluded: ${options.excludedProviderKeyIds.size}`]
				: []),
		].join(", ");
		// Only a 429 when caps alone emptied the pool this request selects from.
		const candidates = (
			await listManagedProviderKeyCandidates(provider, {
				organizationId: options.organizationId,
				variant: options.variant,
				region: options.region,
				includeUnpinned: options.includeUnpinned,
				filter,
			})
		).filter((key) => !options.excludedProviderKeyIds?.has(key.id));
		const rateLimited = await getRateLimitedProviderKeys(
			candidates,
			options.rateLimitExemption,
			restrictedToModel,
		);
		if (candidates.length > 0 && rateLimited.size === candidates.length) {
			throw new ProviderKeyRateLimitError(
				`Provider ${provider} is at its configured rate limit. Please try again later.`,
				rateLimited,
			);
		}
		throw noCredentialError(
			500,
			`No managed credential available for provider: ${provider} (${scope})`,
			options.organizationId,
		);
	}

	// A provider that exists only in the DB (a custom Airside carrier) has no
	// LLM_* env vars to fall back to — a managed credential is the only way
	// the platform can serve it, so say that instead of an env-var error.
	if (!providers.some((p) => p.id === provider)) {
		throw noCredentialError(
			400,
			`No platform credential is configured for provider: ${provider}. Add a managed credential in the admin dashboard.`,
			options.organizationId,
		);
	}

	return resolveEnvCredential(provider, options);
}

/**
 * One of a provider's credential settings (`baseUrl`, `project`, `region`, …)
 * for the credential actually serving the request.
 *
 * A database-backed credential is self-contained and never falls back to the
 * environment: a managed credential carries its settings in `config`, and a
 * BYOK key carries them in its own columns/options (`baseUrl`,
 * `google_vertex_project_id`, …) which the caller reads first. Only requests on
 * the env-var path read the provider's `LLM_*` var. This mirrors
 * `getProviderEndpoint`'s `skipEnvVars`, so an org's own key is never sent to
 * the deployment's proxy or stamped with the platform's GCP project.
 *
 * Endpoints that call `getProviderEndpoint` don't need this — passing
 * `managedCredentialOptions(managedKey)` covers them. It exists for the
 * endpoints (embeddings, speech, OCR, transcriptions, video, realtime,
 * moderations) that build their upstream URL themselves.
 */
export function getCredentialSetting(
	provider: Provider,
	key: string,
	credential: {
		providerKey?: ProviderKeyRow;
		managedKey?: ProviderKeyRow;
	},
	options: {
		configIndex?: number;
		defaultValue?: string;
		variant?: EnvVarVariant;
	} = {},
): string | undefined {
	if (credential.providerKey) {
		return options.defaultValue;
	}
	if (credential.managedKey) {
		return credential.managedKey.config?.[key] ?? options.defaultValue;
	}
	return getProviderEnvValue(
		provider,
		key,
		options.configIndex,
		options.defaultValue,
		options.variant,
	);
}

/**
 * Base URL of the Azure credential serving the request, for endpoints that
 * build their own URL: its explicit base URL, else its resource's OpenAI host
 * (a BYOK key's `azure_resource` option, the managed config, or the env var).
 */
/**
 * Base URL of the Azure credential serving the request, for endpoints that
 * build their own URL. Same precedence as chat: a BYOK key's own base URL,
 * then the credential's base URL, then its resource's OpenAI host. Env vars
 * apply only on the env path.
 */
export function getAzureCredentialBaseUrl(
	credential: {
		providerKey?: ProviderKeyRow;
		managedKey?: ProviderKeyRow;
	},
	options: {
		configIndex?: number;
		variant?: EnvVarVariant;
	} = {},
): string | undefined {
	if (credential.providerKey?.baseUrl) {
		return resolveAzureBaseUrl({
			providerKeyOptions: {
				env_config: { baseUrl: credential.providerKey.baseUrl },
			},
			skipEnvVars: true,
		});
	}
	return resolveAzureBaseUrl({
		providerKeyOptions: credential.providerKey
			? (credential.providerKey.options ?? undefined)
			: managedCredentialOptions(credential.managedKey),
		skipEnvVars: Boolean(credential.providerKey ?? credential.managedKey),
		configIndex: options.configIndex,
		variant: options.variant,
	});
}

/**
 * Upstream model for an Azure request: the credential's
 * `azure_deployment_name` override when set, else the mapping's external id.
 */
export function getAzureUpstreamModel(
	credential: {
		providerKey?: ProviderKeyRow;
		managedKey?: ProviderKeyRow;
	},
	externalId: string,
): string {
	const options = credential.providerKey
		? credential.providerKey.options
		: managedCredentialOptions(credential.managedKey);
	return options?.azure_deployment_name || externalId;
}

/** The provider's `LLM_*` env credential for the request. Throws when none remains. */
function resolveEnvCredential(
	provider: Provider,
	options: ResolvePlatformCredentialOptions,
): PlatformCredential {
	const { envFilter } = options;
	const ineligibleIndices = envFilter
		? Array.from(
				{ length: getEnvCredentialCount(provider, options.variant) },
				(_, index) => index,
			).filter((index) => !envFilter(index))
		: [];
	const excludedIndices = new Set([
		...(options.excludedEnvIndices ?? []),
		...(options.requiresServiceTier
			? getServiceTierIneligibleEnvIndices(provider, options.variant)
			: []),
		...ineligibleIndices,
	]);
	if (
		ineligibleIndices.length > 0 &&
		excludedIndices.size >= getEnvCredentialCount(provider, options.variant)
	) {
		throw noCredentialError(
			500,
			`No env credential fits this request for provider: ${provider} (region: ${options.region ?? "default"})`,
			options.organizationId,
		);
	}

	const envResult = getProviderEnv(provider, {
		selectionScope: options.selectionScope,
		excludedIndices,
		variant: options.variant,
	});

	return {
		managedKey: undefined,
		token: envResult.token,
		configIndex: envResult.configIndex,
		envVarName: envResult.envVarName,
	};
}
