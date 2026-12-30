import { createHmac, createHash } from "node:crypto";

import { redisClient } from "@llmgateway/cache";
import { contentFilterModerationCacheTotal } from "@llmgateway/instrumentation/metrics";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

/** One chunk's moderation verdict as OpenAI returned it; never the text. */
export interface CachedModerationResult {
	flagged?: boolean;
	categories?: Record<string, boolean>;
	category_scores?: Record<string, number>;
	category_applied_input_types?: Record<string, string[]>;
}

/**
 * Categories `omni-moderation-latest` scores for text and images alike; an
 * image gets 0 where a category does not apply. Without all of them a verdict
 * says nothing about the missing ones, so it is never cached or reused.
 */
const EXPECTED_SCORE_CATEGORIES = [
	"harassment",
	"harassment/threatening",
	"hate",
	"hate/threatening",
	"illicit",
	"illicit/violent",
	"self-harm",
	"self-harm/instructions",
	"self-harm/intent",
	"sexual",
	"sexual/minors",
	"violence",
	"violence/graphic",
];

const KEY_PREFIX = "content-filter-moderation:v1:";
export const MODERATION_CACHE_TTL_SECONDS = 60 * 60;
/** Redis is an optimization here: past this, moderate as if it missed. */
const MODERATION_CACHE_TIMEOUT_MS = 100;
/**
 * Cache commands still unsettled on this pod. The timeout stops waiting but
 * cannot cancel a command, so a stalled Redis would otherwise queue one per
 * moderation call on the shared client; past the cap, skip the cache.
 */
const MODERATION_CACHE_MAX_IN_FLIGHT = 256;
let inFlight = 0;

function trackInFlight<T>(promise: Promise<T>): Promise<T> {
	inFlight++;
	return promise.finally(() => {
		inFlight--;
	});
}

/**
 * Cache key of one text chunk. Scoped by organization so one tenant cannot
 * time another's prompts, and keyed by HMAC so Redis holds no plaintext.
 */
export function moderationCacheKey(
	organizationId: string,
	model: string,
	text: string,
): string {
	const digest = createHmac("sha256", getApiKeyHashSecret())
		.update(KEY_PREFIX)
		.update(JSON.stringify([organizationId, model, text]))
		.digest("hex");
	return `${KEY_PREFIX}${digest}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCachedResult(raw: string): CachedModerationResult | undefined {
	const parsed: unknown = JSON.parse(raw);
	return isCompleteModerationResult(parsed) ? parsed : undefined;
}

/** The fields worth caching; drops anything else the response carried. */
export function toCachedModerationResult(
	result: CachedModerationResult,
): CachedModerationResult {
	return {
		...(result.flagged !== undefined ? { flagged: result.flagged } : {}),
		...(result.categories ? { categories: result.categories } : {}),
		...(result.category_scores
			? { category_scores: result.category_scores }
			: {}),
		...(result.category_applied_input_types
			? { category_applied_input_types: result.category_applied_input_types }
			: {}),
	};
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${label} timed out`)),
					MODERATION_CACHE_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}

/**
 * Cached verdicts for `keys`, in order, `undefined` for a miss. Returns null
 * when the cache cannot answer in time; the caller then moderates every chunk.
 */
export async function readModerationCache(
	keys: string[],
	isImage = false,
): Promise<(CachedModerationResult | undefined)[] | null> {
	if (keys.length === 0) {
		return [];
	}
	const input_type = isImage ? "image" : "text";
	try {
		if (redisClient.status !== "ready") {
			throw new Error("Moderation cache is not ready");
		}
		if (inFlight >= MODERATION_CACHE_MAX_IN_FLIGHT) {
			throw new Error("Moderation cache has too many pending operations");
		}
		const values = await withTimeout(
			trackInFlight(redisClient.mget(...keys)),
			"Moderation cache read",
		);
		let corrupt = 0;
		const results = values.map((value) => {
			if (value === null) {
				return undefined;
			}
			try {
				const parsed = parseCachedResult(value);
				corrupt += parsed ? 0 : 1;
				return parsed;
			} catch {
				corrupt++;
				return undefined;
			}
		});
		if (corrupt > 0) {
			logger.warn("Ignoring unreadable moderation cache entries", { corrupt });
		}
		const hits = results.filter((result) => result !== undefined).length;
		contentFilterModerationCacheTotal.inc({ result: "hit", input_type }, hits);
		contentFilterModerationCacheTotal.inc(
			{ result: "miss", input_type },
			results.length - hits,
		);
		return results;
	} catch (error) {
		contentFilterModerationCacheTotal.inc(
			{ result: "error", input_type },
			keys.length,
		);
		if (isImage) {
			return null;
		}
		logger.warn("Moderation cache unavailable; moderating every chunk", {
			error,
		});
		return null;
	}
}

/** Store complete fresh verdicts without holding up the request. */
export function writeModerationCache(
	verdicts: { key: string; result: CachedModerationResult }[],
): void {
	const entries = verdicts.filter(({ result }) =>
		isCompleteModerationResult(result),
	);
	if (
		entries.length === 0 ||
		redisClient.status !== "ready" ||
		inFlight >= MODERATION_CACHE_MAX_IN_FLIGHT
	) {
		return;
	}
	const pipeline = redisClient.pipeline();
	for (const { key, result } of entries) {
		pipeline.set(
			key,
			JSON.stringify(toCachedModerationResult(result)),
			"EX",
			MODERATION_CACHE_TTL_SECONDS,
		);
	}
	void trackInFlight(pipeline.exec())
		.then((replies) => {
			const failed = replies?.find(([error]) => error)?.[0];
			if (failed) {
				logger.warn("Failed to write moderation cache", { error: failed });
			}
		})
		.catch((error: unknown) => {
			logger.warn("Failed to write moderation cache", { error });
		});
}
export function imageModerationCacheKey(
	organizationId: string,
	model: string,
	endpoint: string,
	url: string,
): string | undefined {
	const header = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(url);
	if (!header) {
		return undefined;
	}
	const encoded = url.slice(header[0].length);
	const bytes = Buffer.from(encoded, "base64");
	if (!bytes.length || bytes.toString("base64") !== encoded) {
		return undefined;
	}
	const prefix = "content-filter-image-moderation:v1:";
	const digest = createHmac("sha256", getApiKeyHashSecret())
		.update(prefix)
		.update(
			JSON.stringify([
				organizationId,
				model,
				endpoint,
				header[1],
				createHash("sha256").update(bytes).digest("hex"),
			]),
		)
		.digest("hex");
	return prefix + digest;
}
function isScore(value: unknown): boolean {
	return typeof value === "number" && value >= 0 && value <= 1;
}
/** Whether a verdict has a valid score for every expected category. */
function isCompleteModerationResult(
	result: unknown,
): result is CachedModerationResult {
	if (
		!isRecord(result) ||
		typeof result.flagged !== "boolean" ||
		!isRecord(result.category_scores)
	) {
		return false;
	}
	const scores = result.category_scores;
	return (
		EXPECTED_SCORE_CATEGORIES.every((name) => isScore(scores[name])) &&
		Object.values(scores).every(isScore) &&
		(result.categories === undefined ||
			(isRecord(result.categories) &&
				Object.values(result.categories).every(
					(value) => typeof value === "boolean",
				))) &&
		(result.category_applied_input_types === undefined ||
			(isRecord(result.category_applied_input_types) &&
				Object.values(result.category_applied_input_types).every(
					(value) =>
						Array.isArray(value) &&
						value.every((kind: unknown) => kind === "text" || kind === "image"),
				)))
	);
}
