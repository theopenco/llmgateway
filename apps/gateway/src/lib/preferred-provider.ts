import { createHmac } from "node:crypto";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";
import {
	DEFAULT_ROUTING_STICKY,
	type RoutingStickyConfig,
} from "@llmgateway/shared/routing-config";

import type { SessionProviderStore } from "@llmgateway/actions";

type StickyCfg = Required<RoutingStickyConfig>;

function getTtl(cfg?: StickyCfg): number {
	if (cfg) {
		return cfg.ttlSeconds;
	}
	const raw = process.env.PREFERRED_PROVIDER_TTL;
	if (!raw) {
		return DEFAULT_ROUTING_STICKY.ttlSeconds;
	}
	const v = parseInt(raw, 10);
	return Number.isFinite(v) && v > 0 ? v : DEFAULT_ROUTING_STICKY.ttlSeconds;
}

function getUptimeThreshold(cfg?: StickyCfg): number {
	if (cfg) {
		return cfg.uptimeThreshold;
	}
	const raw = process.env.PREFERRED_PROVIDER_UPTIME_THRESHOLD;
	if (!raw) {
		return DEFAULT_ROUTING_STICKY.uptimeThreshold;
	}
	const v = parseFloat(raw);
	return Number.isFinite(v) && v >= 0 && v <= 100
		? v
		: DEFAULT_ROUTING_STICKY.uptimeThreshold;
}

function getScoreMargin(cfg?: StickyCfg): number {
	if (cfg) {
		return cfg.scoreMargin;
	}
	const raw = process.env.PREFERRED_PROVIDER_SCORE_MARGIN;
	if (!raw) {
		return DEFAULT_ROUTING_STICKY.scoreMargin;
	}
	const v = parseFloat(raw);
	return Number.isFinite(v) && v >= 0 ? v : DEFAULT_ROUTING_STICKY.scoreMargin;
}

function redisKey(orgId: string, modelId: string): string {
	return `preferred_provider:${orgId}:${modelId}`;
}

export interface PreferredProviderEntry {
	providerId: string;
	region?: string;
}

export async function getPreferredProvider(
	orgId: string,
	modelId: string,
): Promise<PreferredProviderEntry | null> {
	try {
		const value = await redisClient.get(redisKey(orgId, modelId));
		if (!value) {
			return null;
		}
		return JSON.parse(value) as PreferredProviderEntry;
	} catch (error) {
		logger.error(
			"Error getting preferred provider from Redis:",
			error as Error,
		);
		return null;
	}
}

export async function setPreferredProvider(
	orgId: string,
	modelId: string,
	providerId: string,
	region?: string,
	cfg?: StickyCfg,
): Promise<void> {
	try {
		await redisClient.set(
			redisKey(orgId, modelId),
			JSON.stringify({ providerId, region }),
			"EX",
			getTtl(cfg),
		);
	} catch (error) {
		logger.error("Error setting preferred provider in Redis:", error as Error);
	}
}

function sessionRedisKey(
	orgId: string,
	modelId: string,
	sessionId: string,
): string {
	return `session_provider:${orgId}:${modelId}:${sessionId}`;
}

async function getSessionProvider(
	orgId: string,
	modelId: string,
	sessionId: string,
): Promise<PreferredProviderEntry | null> {
	try {
		const value = await redisClient.get(
			sessionRedisKey(orgId, modelId, sessionId),
		);
		if (!value) {
			return null;
		}
		return JSON.parse(value) as PreferredProviderEntry;
	} catch (error) {
		logger.error("Error getting session provider from Redis:", error as Error);
		return null;
	}
}

async function setSessionProvider(
	orgId: string,
	modelId: string,
	sessionId: string,
	providerId: string,
	region: string | undefined,
	ttlSeconds: number,
): Promise<void> {
	try {
		await redisClient.set(
			sessionRedisKey(orgId, modelId, sessionId),
			JSON.stringify({ providerId, region }),
			"EX",
			ttlSeconds,
		);
	} catch (error) {
		logger.error("Error setting session provider in Redis:", error as Error);
	}
}

/**
 * Build a session-scoped provider store for sticky routing. The selection logic
 * in @llmgateway/actions reads/writes the pinned provider through this so the
 * same session reuses its provider across requests (keeping upstream prompt
 * caches warm), re-scoring only when the pin is no longer viable.
 */
export function createSessionProviderStore(
	orgId: string,
	modelId: string,
	sessionId: string,
	ttlSeconds: number,
): SessionProviderStore {
	return {
		get: () => getSessionProvider(orgId, modelId, sessionId),
		set: (providerId, region) =>
			setSessionProvider(
				orgId,
				modelId,
				sessionId,
				providerId,
				region,
				ttlSeconds,
			),
	};
}

export interface ProviderScoreForHysteresis {
	providerId: string;
	region?: string;
	score: number;
	uptime?: number;
}

/**
 * Returns the candidate matching the stored preferred provider if it is still
 * acceptable to route to (uptime above threshold, score within margin of best).
 * Returns null when the preferred provider should be replaced with the current best.
 */
export function resolvePreferredProvider<
	T extends { providerId: string; region?: string },
>(
	preferred: PreferredProviderEntry,
	candidates: T[],
	providerScores: ProviderScoreForHysteresis[],
	cfg?: StickyCfg,
): T | null {
	const preferredCandidate = candidates.find(
		(c) =>
			c.providerId === preferred.providerId &&
			(preferred.region === undefined || c.region === preferred.region),
	);
	if (!preferredCandidate) {
		return null;
	}

	const preferredScore = providerScores.find(
		(s) =>
			s.providerId === preferred.providerId &&
			(preferred.region === undefined || s.region === preferred.region),
	);
	if (!preferredScore) {
		return null;
	}

	// Hard switch when uptime drops below threshold regardless of score
	if (
		preferredScore.uptime !== undefined &&
		preferredScore.uptime < getUptimeThreshold(cfg)
	) {
		return null;
	}

	// Soft switch: only move away when a meaningfully better provider exists
	const bestScore = Math.min(...providerScores.map((s) => s.score));
	if (preferredScore.score - bestScore > getScoreMargin(cfg)) {
		return null;
	}

	return preferredCandidate;
}

// Implicit prompt caches (Gemini, OpenAI, DeepSeek, …) are per upstream
// account, so a conversation only gets cache hits while its turns keep landing
// on the provider that served the previous turn. Requests without a session id
// get no session pin, and the org-wide hysteresis above may move a running
// conversation to another provider (or simply expire), which turns the whole
// prefix into a full-price miss. The conversation's opening messages identify
// it across turns, so they key a pin of their own.
const CONVERSATION_KEY_PREFIX_CHARS = 32_768;
// The digest is derived from prompt content, so it is keyed with the
// deployment secret (domain-separated) and a Redis key dump cannot be matched
// against guessed prompts.
const CONVERSATION_KEY_HMAC_DOMAIN = "llmgw:conversation-affinity:v1:";

interface ConversationMessage {
	role?: unknown;
	content?: unknown;
	name?: unknown;
}

/**
 * JSON-like serialization that stops after `limit` characters, so the cost
 * stays bounded however large the value is. Only used for hashing, so it
 * just needs to be deterministic and unambiguous within the budget.
 */
export function serializeBounded(value: unknown, limit: number): string {
	let out = "";
	const append = (text: string): boolean => {
		out += text.slice(0, limit - out.length);
		return out.length < limit;
	};
	const walk = (node: unknown): boolean => {
		if (typeof node === "string") {
			// Escape only the part that can still fit in the budget.
			return append(JSON.stringify(node.slice(0, limit - out.length)));
		}
		if (node === null || typeof node !== "object") {
			return append(JSON.stringify(node) ?? "null");
		}
		if (Array.isArray(node)) {
			if (!append("[")) {
				return false;
			}
			for (let i = 0; i < node.length; i++) {
				if ((i > 0 && !append(",")) || !walk(node[i])) {
					return false;
				}
			}
			return append("]");
		}
		if (!append("{")) {
			return false;
		}
		let first = true;
		for (const [key, child] of Object.entries(node)) {
			if (child === undefined) {
				continue;
			}
			if (
				(!first && !append(",")) ||
				!append(`${JSON.stringify(key)}:`) ||
				!walk(child)
			) {
				return false;
			}
			first = false;
		}
		return append("}");
	};
	walk(value);
	return out;
}

/**
 * Derive a stable routing key for a conversation sent without a session id:
 * a hash over its leading system/developer messages and first user message,
 * which every later turn of the same chat repeats verbatim. Returns undefined
 * when there is no user message to anchor on.
 */
export function deriveConversationAffinityKey(
	messages: readonly ConversationMessage[] | undefined,
): string | undefined {
	if (!messages?.length) {
		return undefined;
	}
	const firstUser = messages.findIndex((message) => message.role === "user");
	if (firstUser === -1) {
		return undefined;
	}
	const opening = messages
		.slice(0, firstUser + 1)
		.map((message) => [message.role, message.name ?? null, message.content]);
	// Only the prefix matters (it is what the upstream cache keys on), and
	// serializing at most that much keeps huge system prompts and inline
	// base64 images from being copied on every request.
	const serialized = serializeBounded(opening, CONVERSATION_KEY_PREFIX_CHARS);
	return createHmac("sha256", getApiKeyHashSecret())
		.update(CONVERSATION_KEY_HMAC_DOMAIN)
		.update(serialized)
		.digest("hex")
		.slice(0, 32);
}

/**
 * Provider store for a conversation identified by
 * {@link deriveConversationAffinityKey}. Kept apart from explicit session pins
 * so it never disables cross-provider fallback the way a session pin does.
 */
export function createConversationProviderStore(
	orgId: string,
	modelId: string,
	conversationKey: string,
	ttlSeconds: number,
): SessionProviderStore {
	return createSessionProviderStore(
		orgId,
		modelId,
		`conversation:${conversationKey}`,
		ttlSeconds,
	);
}

/**
 * Returns the candidate a conversation is pinned to while it is still routable
 * and healthy. Unlike {@link resolvePreferredProvider} there is no score
 * margin: leaving the provider that holds the conversation's warm prompt cache
 * bills the whole prefix again, which outweighs a small score difference.
 */
export function resolveConversationProvider<
	T extends { providerId: string; region?: string },
>(
	pinned: PreferredProviderEntry,
	candidates: T[],
	providerScores: ProviderScoreForHysteresis[],
	cfg?: StickyCfg,
): T | null {
	return resolvePreferredProvider(pinned, candidates, providerScores, {
		...(cfg ?? {
			...DEFAULT_ROUTING_STICKY,
			uptimeThreshold: getUptimeThreshold(),
		}),
		scoreMargin: Number.POSITIVE_INFINITY,
	});
}
