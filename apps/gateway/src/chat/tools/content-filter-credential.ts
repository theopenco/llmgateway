import {
	isKeyHealthy,
	isTrackedKeyHealthy,
	reportTrackedKeyError,
	reportTrackedKeySuccess,
} from "@/lib/api-key-health.js";
import {
	findManagedProviderKey,
	findOrganizationCachedById,
	managedKeyExcludesKind,
	hasManagedProviderCredential,
	isInternalOnlyManagedKey,
	listManagedProviderKeys,
	narrowManagedKeysToVariant,
} from "@/lib/cached-queries.js";
import { getLicensedOrganizationEnvVariant } from "@/lib/enterprise.js";

import {
	getProviderDefaultBaseUrl,
	readProviderKey,
	recordInternalCredentialCall,
} from "@llmgateway/actions";
import { logger } from "@llmgateway/logger";
import {
	getProviderEnvValue,
	getProviderEnvVar,
	type ProviderId,
} from "@llmgateway/models";

import { getFinishReasonFromError } from "./get-finish-reason-from-error.js";
import { getEnvKeyCount, getProviderEnv } from "./get-provider-env.js";

import type { InternalCredentialCallOutcome } from "@llmgateway/actions";
import type { InferSelectModel, tables } from "@llmgateway/db";
import type { EnvVarVariant } from "@llmgateway/models";

type ManagedKeyRow = InferSelectModel<typeof tables.providerKey>;

const ENV_CREDENTIAL_ID_PREFIX = "env:";

export interface ContentFilterCredential {
	/**
	 * Managed key id, or `env:<index>` for an env credential. Lets a retry
	 * move to another credential.
	 */
	id: string;
	providerToken: string;
	/** Fully resolved endpoint the moderation call posts to. */
	url: string;
	/** Set for a managed credential that never serves customers. */
	internalOnly?: boolean;
}

/** Credentials that answered 429, by id, until the cooldown ends (epoch ms). */
const rateLimitedUntil = new Map<string, number>();
const RATE_LIMIT_COOLDOWN_DEFAULT_MS = 2_000;
const RATE_LIMIT_COOLDOWN_MAX_MS = 10_000;
let envRotation = 0;

/**
 * Keep a credential that answered 429 out of rotation for a few seconds, so
 * the next calls on this pod prefer another one.
 */
export function markContentFilterCredentialRateLimited(
	id: string,
	retryAfterMs?: number,
	now = Date.now(),
): void {
	const cooldownMs = Math.min(
		Math.max(retryAfterMs ?? 0, RATE_LIMIT_COOLDOWN_DEFAULT_MS),
		RATE_LIMIT_COOLDOWN_MAX_MS,
	);
	// A later 429 can extend an active cooldown but never shorten it.
	rateLimitedUntil.set(
		id,
		Math.max(rateLimitedUntil.get(id) ?? 0, now + cooldownMs),
	);
}

/** Test hook: forget every cooldown. */
export function resetContentFilterCredentialCooldowns(): void {
	rateLimitedUntil.clear();
	envRotation = 0;
}

function coolingDownIds(now = Date.now()): Set<string> {
	const ids = new Set<string>();
	for (const [id, until] of rateLimitedUntil) {
		if (until > now) {
			ids.add(id);
		} else {
			rateLimitedUntil.delete(id);
		}
	}
	return ids;
}

/** The managed credentials a call the gateway makes itself may run on. */
async function listInternalCallKeys(
	provider: ProviderId,
): Promise<ManagedKeyRow[]> {
	return await listManagedProviderKeys(provider, undefined, false, "internal");
}

/**
 * The kind of organization an internal call is made for, looked up only when a
 * credential of the provider names the kinds it serves. Undefined otherwise,
 * which every credential without an audience treats alike.
 */
async function findInternalCallKind(
	keys: ManagedKeyRow[],
	organizationId: string,
): Promise<EnvVarVariant | undefined> {
	return keys.some(managedKeyExcludesKind)
		? getLicensedOrganizationEnvVariant(
				await findOrganizationCachedById(organizationId),
			)
		: undefined;
}

/**
 * The credential a call the gateway makes itself runs on (content filter,
 * request classifier, gateway web search), rotated over every eligible
 * credential per call. A managed credential supersedes the env vars for its
 * provider entirely, so once a shared one exists the environment is never read
 * — and a provider whose managed credentials cannot serve the call has no env
 * key left to fall back to. The base URL follows the same credential, so a
 * proxied deployment moderates through its proxy.
 *
 * `avoidIds` (credentials that already failed this call) and credentials on a
 * 429 cooldown are skipped while any other credential remains.
 *
 * Internal-only credentials go first. While none of them is healthy, off
 * cooldown and untried, the call falls back to the shared credentials (the env
 * vars when the provider has no managed one for customers): an unchecked
 * request is worse than sharing. An unhealthy credential is the last resort.
 * Customer-only credentials are never used.
 *
 * Always the base credential, never the enterprise-plan env override: this is
 * our own safety filter, not the organization's inference. A credential whose
 * `audience` leaves the organization's kind out is still never used for it.
 *
 * `spreadPastIds` (the `spreadModerationKeys` setting) gives the eligible
 * credentials equal turns, passing over these rate-limited ones while a healthy
 * one is free.
 */
export async function resolveContentFilterCredential(
	provider: ProviderId,
	path: string,
	selectionScope: string,
	organizationId: string,
	avoidIds: ReadonlySet<string> = new Set(),
	options: {
		spreadPastIds?: ReadonlySet<string>;
		advanceRoundRobin?: boolean;
	} = {},
): Promise<ContentFilterCredential> {
	const defaultBaseUrl = getProviderDefaultBaseUrl(provider) ?? "";
	const buildUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "")}${path}`;
	const [hasSharedManaged, internalCallKeys] = await Promise.all([
		hasManagedProviderCredential(provider, undefined),
		listInternalCallKeys(provider),
	]);
	const hasInternalOnly = internalCallKeys.some(isInternalOnlyManagedKey);
	const knowsKind = internalCallKeys.some(managedKeyExcludesKind);
	const onBehalfOf = await findInternalCallKind(
		internalCallKeys,
		organizationId,
	);
	const cooling = coolingDownIds();
	const preferences = [
		new Set([...avoidIds, ...cooling]),
		...(cooling.size > 0 ? [new Set(avoidIds)] : []),
		...(avoidIds.size > 0 ? [new Set<string>()] : []),
	];
	const findManaged = async (
		excludedKeyIds: ReadonlySet<string>,
		filter?: (key: ManagedKeyRow) => boolean,
	): Promise<ContentFilterCredential | undefined> => {
		const managedKey = await findManagedProviderKey(provider, {
			selectionScope,
			excludedKeyIds,
			rotateEveryCall: true,
			advanceRoundRobin: options.advanceRoundRobin,
			spreadEvenly: options.spreadPastIds !== undefined,
			traffic: "internal",
			onBehalfOf,
			// The keys are read again here: one that gained an audience since the
			// kind was looked up cannot be judged, so it waits for the next call.
			filter: (key) =>
				(knowsKind || !managedKeyExcludesKind(key)) && (filter?.(key) ?? true),
		});
		return (
			managedKey && {
				id: managedKey.id,
				providerToken: readProviderKey(managedKey),
				url: buildUrl(managedKey.config?.baseUrl ?? defaultBaseUrl),
				...(isInternalOnlyManagedKey(managedKey) && { internalOnly: true }),
			}
		);
	};
	const envCredential = (
		env: ReturnType<typeof getProviderEnv>,
	): ContentFilterCredential => ({
		id: `${ENV_CREDENTIAL_ID_PREFIX}${env.configIndex}`,
		providerToken: env.token,
		url: buildUrl(
			getProviderEnvValue(provider, "baseUrl", env.configIndex) ??
				defaultBaseUrl,
		),
	});

	const readsEnvironment = !hasSharedManaged;

	const envCount = readsEnvironment
		? getEnvKeyCount(getProviderEnvVar(provider))
		: 0;
	const envStart = !readsEnvironment
		? 0
		: options.advanceRoundRobin === false
			? envRotation
			: envRotation++;
	const findFreeEnv = (
		excluded: ReadonlySet<string>,
	): ContentFilterCredential | undefined => {
		const envVarName = getProviderEnvVar(provider);
		const free = Array.from({ length: envCount }, (_, index) => index).filter(
			(index) =>
				!excluded.has(`env:${index}`) &&
				envVarName !== undefined &&
				isKeyHealthy(envVarName, index, selectionScope),
		);
		return free.length > 0
			? envCredential(
					getProviderEnv(provider, {
						configIndex: free[envStart % free.length],
					}),
				)
			: undefined;
	};
	const findEnv = (
		excluded: ReadonlySet<string>,
	): ContentFilterCredential | undefined => {
		for (let offset = 0; offset < envCount; offset++) {
			const configIndex = (envStart + offset) % envCount;
			if (!excluded.has(`${ENV_CREDENTIAL_ID_PREFIX}${configIndex}`)) {
				return envCredential(getProviderEnv(provider, { configIndex }));
			}
		}
		return undefined;
	};

	if (options.spreadPastIds?.size) {
		const limited = new Set([
			...avoidIds,
			...cooling,
			...options.spreadPastIds,
		]);
		const free =
			(await findManaged(
				limited,
				(key) => isInternalOnlyManagedKey(key) && isTrackedKeyHealthy(key.id),
			)) ??
			(await findManaged(
				limited,
				(key) =>
					!isInternalOnlyManagedKey(key) &&
					isTrackedKeyHealthy(key.id, selectionScope),
			)) ??
			findFreeEnv(limited);
		if (free) {
			return free;
		}
	}

	if (hasInternalOnly) {
		for (const healthyOnly of [true, false]) {
			for (const excluded of preferences) {
				const credential =
					(await findManaged(
						excluded,
						(key) =>
							isInternalOnlyManagedKey(key) &&
							(!healthyOnly || isTrackedKeyHealthy(key.id)),
					)) ??
					(await findManaged(
						excluded,
						(key) =>
							!isInternalOnlyManagedKey(key) &&
							(!healthyOnly || isTrackedKeyHealthy(key.id, selectionScope)),
					)) ??
					findEnv(excluded);
				if (credential) {
					return credential;
				}
			}
		}
	} else {
		for (const excluded of preferences) {
			const credential = readsEnvironment
				? findEnv(excluded)
				: await findManaged(excluded);
			if (credential) {
				return credential;
			}
		}
		if (readsEnvironment) {
			if (envCount === 0) {
				throw new MissingContentFilterCredentialError(
					`No API key set in environment for provider: ${provider}`,
				);
			}
			return envCredential(
				getProviderEnv(provider, { advanceRoundRobin: false }),
			);
		}
	}
	throw new MissingContentFilterCredentialError(
		`No managed credential available for provider: ${provider} (content filter)`,
	);
}

/** The outcome of a call, split like the finish reason of a customer request. */
function internalCallOutcome(
	status: number,
	errorText?: string,
): InternalCredentialCallOutcome {
	if (status >= 200 && status < 300) {
		return "ok";
	}
	if (status === 0) {
		return "upstream_error";
	}
	switch (getFinishReasonFromError(status, errorText)) {
		case "client_error":
			return "client_error";
		case "upstream_error":
			return "upstream_error";
		// The provider refused the content, which is an answer, not a failure.
		case "content_filter":
			return "ok";
		default:
			return "gateway_error";
	}
}

/**
 * Count one upstream attempt of a call the gateway made for itself, for the
 * credential dashboard. `status` 0 is a network error or timeout. Call it
 * directly for an attempt that must not affect the credential's health.
 */
export function countInternalCall(
	{ id }: Pick<ContentFilterCredential, "id">,
	model: string,
	status: number,
	errorText?: string,
): void {
	if (id.startsWith(ENV_CREDENTIAL_ID_PREFIX)) {
		return;
	}
	void recordInternalCredentialCall({
		providerKeyId: id,
		model,
		outcome: internalCallOutcome(status, errorText),
	});
}

/**
 * Report the upstream answer to a call the gateway made for itself. `status` 0
 * is a network error or timeout.
 *
 * Every managed credential gets the call counted under `model`. An internal-only one also has its
 * health tracked: customer traffic does that for a shared one, and without it
 * a revoked internal-only credential would keep being picked and every check
 * would fail. A 429 only starts a cooldown.
 */
export function reportContentFilterCredentialResult(
	credential: Pick<ContentFilterCredential, "id" | "internalOnly">,
	model: string,
	status: number,
	errorText?: string,
): void {
	const { id, internalOnly } = credential;
	countInternalCall(credential, model, status, errorText);
	if (!internalOnly) {
		return;
	}
	if (status >= 200 && status < 300) {
		reportTrackedKeySuccess(id);
		return;
	}
	if (status === 429) {
		markContentFilterCredentialRateLimited(id);
		return;
	}
	const wasHealthy = isTrackedKeyHealthy(id);
	reportTrackedKeyError(id, status, errorText);
	if (wasHealthy && !isTrackedKeyHealthy(id)) {
		logger.error("Internal-only credential unhealthy, using the shared ones", {
			providerKeyId: id,
			status,
		});
	}
}

/**
 * Whether a moderation call to this provider could be made at all. Lets
 * deployments without the credential skip the filter instead of failing open
 * per request. False too when every credential's `audience` leaves the
 * organization's kind out.
 */
export async function hasContentFilterCredential(
	provider: ProviderId,
	organizationId: string,
): Promise<boolean> {
	const [hasShared, keys] = await Promise.all([
		hasManagedProviderCredential(provider, undefined),
		listInternalCallKeys(provider),
	]);
	if (hasShared || keys.some(isInternalOnlyManagedKey)) {
		return (
			!keys.some(managedKeyExcludesKind) ||
			narrowManagedKeysToVariant(
				keys,
				undefined,
				await findInternalCallKind(keys, organizationId),
			).length > 0
		);
	}
	return getEnvKeyCount(getProviderEnvVar(provider)) > 0;
}
export class MissingContentFilterCredentialError extends Error {}
