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

/** A moderation call never waits longer than this for the setting. */
const SETTING_TIMEOUT_MS = 100;
const SETTING_WARNING_INTERVAL_MS = 60_000;

/**
 * OpenAI keys whose moderation 429 named a `retry-after`, by when it ends
 * (epoch ms). At most one entry per key; ended ones are dropped on every write
 * and read.
 */
const rateLimitedUntil = new Map<string, number>();
/** Next turn per env var, as each variant's keys are a pool of their own. */
const envTurns = new Map<string, number>();
let lastSettingWarningAt: number | undefined;

/** Test hook: forget every rate limit and turn. */
export function resetModerationKeySpread(): void {
	rateLimitedUntil.clear();
	envTurns.clear();
	lastSettingWarningAt = undefined;
}

/**
 * The `spreadModerationKeys` admin setting. A cached value from before it
 * existed is off, and so is a setting that cannot be read in time: moderation
 * then keeps the usual key order instead of failing or waiting. Read it once per
 * moderation call and pass the answer to the helpers below, retries included.
 */
export async function isModerationKeySpreadEnabled(): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const settings = await Promise.race([
			getContentFilterSettings(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Content filter settings timed out")),
					SETTING_TIMEOUT_MS,
				);
			}),
		]);
		return settings.spreadModerationKeys === true;
	} catch (error) {
		const now = Date.now();
		if (
			lastSettingWarningAt === undefined ||
			now - lastSettingWarningAt >= SETTING_WARNING_INTERVAL_MS
		) {
			lastSettingWarningAt = now;
			logger.warn("Moderation key spread setting unavailable; treated as off", {
				error,
			});
		}
		return false;
	} finally {
		clearTimeout(timer);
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
		// Concurrent calls can report a shorter wait after a longer one.
		rateLimitedUntil.set(
			id,
			Math.max(
				rateLimitedUntil.get(id) ?? 0,
				now + Math.min(retryAfterMs, MAX_SKIP_MS),
			),
		);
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
 * The platform credential for one `/v1/moderations` attempt. With `spreadKeys`
 * off this is `resolvePlatformCredential`. With it on, the first attempt starts
 * at the next eligible key, and every attempt passes over rate-limited keys
 * while a healthy one is free; otherwise it falls back to the usual order.
 * Which keys are eligible, and dedicated ones going first, stays the same.
 */
export async function resolveModerationCredential(
	spreadKeys: boolean,
	options: ResolvePlatformCredentialOptions,
): Promise<PlatformCredential> {
	if (!spreadKeys) {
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
	let turn = 0;
	if (firstAttempt && credential.envVarName !== undefined) {
		turn = envTurns.get(credential.envVarName) ?? 0;
		envTurns.set(credential.envVarName, turn + 1);
	}
	const env = getProviderEnv("openai", {
		configIndex: freeEnv[turn % freeEnv.length],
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
 * With `spreadKeys` on, a managed key the call has not tried, for when every env
 * key has failed: a rate-limited dedicated key is passed over for its env
 * fallback, and would otherwise never be tried.
 */
export async function resolvePassedOverModerationKey(
	spreadKeys: boolean,
	options: ResolvePlatformCredentialOptions,
): Promise<PlatformCredential | undefined> {
	if (!spreadKeys) {
		return undefined;
	}
	const credential = await resolvePlatformCredential("openai", options);
	return credential.managedKey ? credential : undefined;
}

/**
 * Env indices a `/v1/moderations` retry leaves out: the tried ones, plus, with
 * `spreadKeys` on, the rate-limited ones while another is free.
 */
export function getExcludedModerationEnvIndices(
	spreadKeys: boolean,
	envVarName: string,
	selectionScope: string,
	tried: ReadonlySet<number>,
): ReadonlySet<number> {
	if (!spreadKeys) {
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
