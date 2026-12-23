import { HTTPException } from "hono/http-exception";

import {
	getEnvKeyCount,
	getProviderEnv,
} from "@/chat/tools/get-provider-env.js";
import {
	resolvePlatformCredential,
	type PlatformCredential,
	type ResolvePlatformCredentialOptions,
} from "@/chat/tools/resolve-platform-credential.js";

import { logger } from "@llmgateway/logger";
import { getProviderEnvVar } from "@llmgateway/models";

import { isKeyHealthy, isTrackedKeyHealthy } from "./api-key-health.js";
import { getContentFilterSettings } from "./cached-queries.js";

/** Longest a `retry-after` keeps a key out of its turn, against a bogus header. */
const MAX_SKIP_MS = 24 * 60 * 60 * 1000;

/**
 * OpenAI keys whose moderation 429 named a `retry-after`, by when it ends
 * (epoch ms). At most one entry per key; ended ones are dropped on every write
 * and read.
 */
const rateLimitedUntil = new Map<string, number>();
let envTurn = 0;

/** Test hook: forget every rate limit and turn. */
export function resetModerationKeySpread(): void {
	rateLimitedUntil.clear();
	envTurn = 0;
}

/**
 * The `spreadModerationKeys` admin setting. A cached value from before it
 * existed is off, and so is a setting that cannot be read: moderation then
 * keeps the usual key order instead of failing.
 */
export async function isModerationKeySpreadEnabled(): Promise<boolean> {
	try {
		return (await getContentFilterSettings()).spreadModerationKeys === true;
	} catch (error) {
		logger.warn("Moderation key spread setting unavailable; treated as off", {
			error,
		});
		return false;
	}
}

/** Id the content filter also gives an env key; a variant's keys are others. */
export function moderationEnvKeyId(envVarName: string, index: number): string {
	return envVarName === getProviderEnvVar("openai")
		? `env:${index}`
		: `${envVarName}:${index}`;
}

function dropEnded(now: number): void {
	for (const [id, until] of rateLimitedUntil) {
		if (until <= now) {
			rateLimitedUntil.delete(id);
		}
	}
}

/** Record a moderation 429. Without a `retry-after` there is nothing to wait for. */
export function markModerationKeyRateLimited(
	id: string,
	retryAfterMs: number | undefined,
	now = Date.now(),
): void {
	dropEnded(now);
	if (retryAfterMs) {
		rateLimitedUntil.set(id, now + Math.min(retryAfterMs, MAX_SKIP_MS));
	}
}

export function getRateLimitedModerationKeyIds(now = Date.now()): Set<string> {
	dropEnded(now);
	return new Set(rateLimitedUntil.keys());
}

/** Env key indices still free for a moderation call: healthy and not limited. */
function freeEnvIndices(
	envVarName: string,
	selectionScope: string,
	tried?: ReadonlySet<number>,
): number[] {
	const limited = getRateLimitedModerationKeyIds();
	return Array.from(
		{ length: getEnvKeyCount(envVarName) },
		(_, index) => index,
	).filter(
		(index) =>
			!tried?.has(index) &&
			!limited.has(moderationEnvKeyId(envVarName, index)) &&
			isKeyHealthy(envVarName, index, selectionScope),
	);
}

/**
 * The platform credential for one `/v1/moderations` attempt. With the setting
 * off this is `resolvePlatformCredential`. With it on, the first attempt starts
 * at the next eligible key, and every attempt passes over rate-limited keys
 * while a healthy one is free; otherwise it falls back to the usual order.
 * Which keys are eligible, and dedicated ones going first, stays the same.
 */
export async function resolveModerationCredential(
	options: ResolvePlatformCredentialOptions,
): Promise<PlatformCredential> {
	if (!(await isModerationKeySpreadEnabled())) {
		return await resolvePlatformCredential("openai", options);
	}
	const firstAttempt = !options.excludedProviderKeyIds?.size;
	const limited = getRateLimitedModerationKeyIds();
	let credential: PlatformCredential | undefined;
	try {
		credential = await resolvePlatformCredential("openai", {
			...options,
			rotateEveryCall: firstAttempt,
			excludedProviderKeyIds: new Set([
				...(options.excludedProviderKeyIds ?? []),
				...limited,
			]),
		});
	} catch (error) {
		// Nothing free: no credential is left once the limited ones are out.
		if (limited.size === 0 || !(error instanceof HTTPException)) {
			throw error;
		}
	}
	const freeEnv =
		credential?.envVarName === undefined
			? []
			: freeEnvIndices(credential.envVarName, options.selectionScope);
	const isFree = credential?.managedKey
		? isTrackedKeyHealthy(credential.managedKey.id, options.selectionScope)
		: freeEnv.length > 0;
	if (!credential || (limited.size > 0 && !isFree)) {
		return await resolvePlatformCredential("openai", options);
	}
	if (
		freeEnv.length === 0 ||
		(!firstAttempt && freeEnv.includes(credential.configIndex))
	) {
		return credential;
	}
	const env = getProviderEnv("openai", {
		configIndex: freeEnv[firstAttempt ? envTurn++ % freeEnv.length : 0],
		variant: options.variant,
	});
	return {
		managedKey: undefined,
		token: env.token,
		configIndex: env.configIndex,
		envVarName: env.envVarName,
	};
}

/**
 * Env indices a `/v1/moderations` retry leaves out: the tried ones, plus, with
 * the setting on, the rate-limited ones while another is free.
 */
export async function getExcludedModerationEnvIndices(
	envVarName: string,
	selectionScope: string,
	tried: ReadonlySet<number>,
): Promise<ReadonlySet<number>> {
	if (!(await isModerationKeySpreadEnabled())) {
		return tried;
	}
	const free = freeEnvIndices(envVarName, selectionScope, tried);
	if (free.length === 0) {
		return tried;
	}
	const excluded = new Set(tried);
	for (let index = 0; index < getEnvKeyCount(envVarName); index++) {
		if (!free.includes(index)) {
			excluded.add(index);
		}
	}
	return excluded;
}
