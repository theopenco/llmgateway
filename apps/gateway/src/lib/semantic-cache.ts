import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { storageRedisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import {
	getActiveCompliancePolicy,
	getEffectiveRetentionLevel,
} from "./compliance.js";
import { decodeBase64 } from "./decode-base64.js";

import type { GatewayApiKey } from "./cached-queries.js";
import type { findRequestIamRules } from "./iam.js";
import type { CompletionsRequest } from "@/chat/schemas/completions.js";
import type { InferSelectModel, tables } from "@llmgateway/db";
import type { ContentFilterSettings } from "@llmgateway/shared";

const PREFIX = "semantic-cache:v1:";
const SLOTS = 16;
const MAX_ENTRY_BYTES = 32 * 1024;
const MAX_TTL_SECONDS = 300;
const MIN_DIMENSIONS = 128;
const MAX_DIMENSIONS = 4096;
const DEFAULT_SIMILARITY = 0.99;

interface Scope {
	key: string;
	policy: string;
	ttlMs: number;
}

function digest(domain: string, ...values: unknown[]) {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(PREFIX)
		.update(domain)
		.update(JSON.stringify(values))
		.digest("base64url");
}

export function semanticCacheScope({
	organization,
	project,
	apiKey,
	iamRules,
	contentFilterSettings,
}: {
	organization: InferSelectModel<typeof tables.organization>;
	project: InferSelectModel<typeof tables.project>;
	apiKey: GatewayApiKey;
	iamRules: Awaited<ReturnType<typeof findRequestIamRules>>;
	contentFilterSettings: ContentFilterSettings;
}): Scope | null {
	if (
		apiKey.projectId !== project.id ||
		project.organizationId !== organization.id ||
		!project.cachingEnabled ||
		project.cacheDurationSeconds <= 0 ||
		organization.kind !== "default" ||
		organization.devPlan !== "none" ||
		apiKey.endUserSession ||
		getEffectiveRetentionLevel(organization, apiKey) !== "retain"
	) {
		return null;
	}
	const key = digest(
		"tenant",
		organization.id,
		project.id,
		apiKey.id,
		apiKey.tokenHash,
	);
	return {
		key,
		policy: digest(
			"policy",
			key,
			apiKey.createdBy,
			apiKey.keyType,
			project.mode,
			project.cacheDurationSeconds,
			organization.plan,
			organization.providerAccessRestriction,
			organization.contentFilterTierOverride,
			organization.contentFilterLogOnly,
			organization.contentFilterExempt,
			getActiveCompliancePolicy(organization, apiKey),
			iamRules,
			contentFilterSettings,
		),
		ttlMs: Math.min(project.cacheDurationSeconds, MAX_TTL_SECONDS) * 1000,
	};
}

function unitVector(packed: string): number[] | null {
	const bytes = decodeBase64(packed);
	if (
		!bytes ||
		bytes.length % 4 !== 0 ||
		bytes.length < MIN_DIMENSIONS * 4 ||
		bytes.length > MAX_DIMENSIONS * 4
	) {
		return null;
	}
	const values = Array.from({ length: bytes.length / 4 }, (_, i) =>
		bytes.readFloatLE(i * 4),
	);
	const norm = Math.hypot(...values);
	return norm > 0 && Number.isFinite(norm)
		? values.map((value) => value / norm)
		: null;
}

// The receipt carries the provider's vector. Authenticate it against the original
// text and current policy before decoding; no prompt or receipt lookup is needed.
export function issueSemanticCacheToken(
	scope: Scope | null,
	input: string,
	space: unknown,
	packed: string,
) {
	if (
		!scope ||
		input.length > 2048 ||
		packed.length > 21848 ||
		!unitVector(packed)
	) {
		return undefined;
	}
	const payload = `${Date.now() + scope.ttlMs}.${digest("space", scope.key, space)}.${packed}`;
	return `${payload}.${digest("receipt", scope.policy, input, payload)}`;
}

function verifyReceipt(scope: Scope, input: string, token: string) {
	const [expiry, space, packed, signature, extra] = token.split(".", 5);
	if (
		!signature ||
		extra !== undefined ||
		!packed ||
		!space ||
		!Number.isSafeInteger(Number(expiry)) ||
		Number(expiry) <= Date.now()
	) {
		return null;
	}
	const expected = digest(
		"receipt",
		scope.policy,
		input,
		`${expiry}.${space}.${packed}`,
	);
	if (
		Buffer.byteLength(signature) !== expected.length ||
		!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
	) {
		return null;
	}
	const vector = unitVector(packed);
	return vector && { space, packed, vector };
}

const userMessage = z.strictObject({
	role: z.literal("user"),
	content: z.string().min(8).max(2048),
});
const systemMessage = z.strictObject({
	role: z.literal("system"),
	content: z.string().max(4096),
});
const eligibleRequest = z.strictObject({
	model: z.string().max(256),
	messages: z.union([
		z.tuple([userMessage]),
		z.tuple([systemMessage, userMessage]),
	]),
	temperature: z.literal(0),
	stream: z.literal(false).optional(),
	max_tokens: z.number().int().positive().max(1024).optional(),
});

const completion = z.object({
	id: z.string().max(256),
	object: z.literal("chat.completion"),
	created: z.number(),
	model: z.string().max(256),
	choices: z.tuple([
		z.object({
			index: z.literal(0),
			finish_reason: z.literal("stop"),
			message: z.strictObject({
				role: z.literal("assistant"),
				content: z
					.string()
					.max(8192)
					.refine((content) => content.trim().length > 0),
				refusal: z.null().optional(),
				annotations: z.tuple([]).optional(),
			}),
		}),
	]),
	usage: z.object({
		prompt_tokens: z.number().int().nonnegative(),
		completion_tokens: z.number().int().nonnegative(),
		total_tokens: z.number().int().nonnegative(),
		cost: z.number().optional(),
		cost_details: z.record(z.string(), z.number().nullable()).optional(),
		prompt_tokens_details: z
			.object({
				cached_tokens: z.number().nullish(),
				cache_write_tokens: z.number().nullish(),
				cache_creation_tokens: z.number().nullish(),
				cache_creation: z
					.object({
						ephemeral_5m_input_tokens: z.number().nullish(),
						ephemeral_1h_input_tokens: z.number().nullish(),
					})
					.optional(),
			})
			.optional(),
		completion_tokens_details: z
			.object({ reasoning_tokens: z.literal(0).nullish() })
			.optional(),
	}),
	metadata: z.object({
		requested_model: z.string(),
		requested_provider: z.string().nullable(),
		used_model: z.string(),
		used_provider: z.string(),
		used_region: z.string().optional(),
		underlying_used_model: z.string(),
	}),
});

const entrySchema = z.object({
	scope: z.string(),
	packed: z.string(),
	expiresAt: z.number().int(),
	logId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
	response: completion,
});

const REDIS_DEADLINE_MS = 100;
let semanticRedis: typeof storageRedisClient | undefined;
let inFlight = 0;

export function closeSemanticCache() {
	semanticRedis?.disconnect();
	semanticRedis = undefined;
}

async function cacheOperation<T>(
	operation: (client: typeof storageRedisClient) => Promise<T>,
): Promise<T | null> {
	if (inFlight >= 64) {
		return null;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	inFlight++;
	try {
		if (!semanticRedis || semanticRedis.status === "end") {
			semanticRedis = storageRedisClient.duplicate({
				enableAutoPipelining: false,
				connectTimeout: REDIS_DEADLINE_MS,
				retryStrategy: () => null,
			});
			semanticRedis.on("error", () =>
				logger.warn("Semantic cache connection failed"),
			);
		}
		const client = semanticRedis;
		return await Promise.race([
			operation(client),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					if (client === semanticRedis) {
						closeSemanticCache();
					}
					reject(new Error("timeout"));
				}, REDIS_DEADLINE_MS);
			}),
		]);
	} catch {
		logger.warn("Semantic cache unavailable; continuing without it");
		return null;
	} finally {
		inFlight--;
		clearTimeout(timer);
	}
}

interface WriteTarget {
	keys: string[];
	scope: string;
	packed: string;
	ttlMs: number;
}

export interface SemanticLookup {
	status: "MISS" | "WOULD_HIT" | "HIT";
	score?: number;
	matchedLogId?: string;
	response?: z.infer<typeof completion>;
	write?: WriteTarget;
}

export async function lookupSemanticCache(
	scope: Scope | null,
	options: NonNullable<CompletionsRequest["semantic_cache"]>,
	body: unknown,
	routing: Record<string, unknown>,
): Promise<SemanticLookup | null> {
	if (!scope) {
		return null;
	}
	const request = eligibleRequest.safeParse(body);
	if (!request.success) {
		return null;
	}
	const { messages, model, max_tokens } = request.data;
	const question = messages[messages.length - 1].content;
	if (
		!/^[\p{L}\p{M} ,.!?'’-]+$/u.test(question) ||
		!question.trim().includes(" ") ||
		/\b(no|not|never|cannot|without|except|today|tomorrow|yesterday|now)\b|n['’]t\b/i.test(
			question,
		)
	) {
		return null;
	}
	const receipt = verifyReceipt(scope, question, options.embedding_token);
	if (!receipt) {
		return null;
	}
	const signature = digest(
		"request",
		scope.policy,
		receipt.space,
		receipt.vector.length,
		options.namespace,
		question
			.toLowerCase()
			.match(/\b(enable|disable|allow|deny|approve|reject|grant|revoke)\b/g),
		model,
		max_tokens,
		messages.length === 2 ? messages[0].content : null,
		routing,
	);
	// One bounded read per key, even across arbitrary namespaces and options.
	// Each slot expires independently; neither reads nor adjacent writes renew it.
	const keys = Array.from(
		{ length: SLOTS },
		(_, i) => `${PREFIX}${scope.key}:${i}`,
	);
	const rows = await cacheOperation((client) => client.mget(...keys));
	if (!rows) {
		return null;
	}
	let best: { score: number; entry: z.infer<typeof entrySchema> } | undefined;
	for (const raw of rows) {
		let entry: z.infer<typeof entrySchema> | undefined;
		if (raw && raw.length <= MAX_ENTRY_BYTES) {
			try {
				entry = entrySchema.safeParse(JSON.parse(raw)).data;
			} catch {
				logger.warn("Ignoring unreadable semantic cache entry");
			}
		}
		if (!entry || entry.expiresAt <= Date.now() || entry.scope !== signature) {
			continue;
		}
		const vector = unitVector(entry.packed);
		if (!vector || vector.length !== receipt.vector.length) {
			continue;
		}
		const cosine = vector.reduce((sum, value, i) => {
			const product = value * receipt.vector[i];
			return sum + product;
		}, 0);
		const score =
			entry.packed === receipt.packed ? 1 : Math.max(-1, Math.min(1, cosine));
		if (!best || score > best.score) {
			best = { score, entry };
		}
	}
	if (best && best.score >= (options.threshold ?? DEFAULT_SIMILARITY)) {
		const reuse = options.mode === "reuse";
		return {
			status: reuse ? "HIT" : "WOULD_HIT",
			score: best.score,
			matchedLogId: best.entry.logId,
			response: reuse ? best.entry.response : undefined,
		};
	}
	return {
		status: "MISS",
		score: best?.score,
		write: {
			keys,
			scope: signature,
			packed: receipt.packed,
			ttlMs: scope.ttlMs,
		},
	};
}

const STORE_IN_EARLIEST_SLOT = `
local slot, shortest = KEYS[1], math.huge
for _, key in ipairs(KEYS) do
	local ttl = redis.call('PTTL', key)
	if ttl < shortest then
		slot, shortest = key, ttl
	end
	if ttl == -2 then break end
end
return redis.call('SET', slot, ARGV[1], 'PXAT', ARGV[2])
`;

export async function storeSemanticResponse(
	target: WriteTarget,
	logId: string,
	response: unknown,
) {
	const parsed = completion.safeParse(response);
	if (!parsed.success) {
		return;
	}
	const { keys, scope, packed, ttlMs } = target;
	const expiresAt = Date.now() + ttlMs;
	const value = JSON.stringify({
		scope,
		packed,
		logId,
		expiresAt,
		response: parsed.data,
	});
	if (Buffer.byteLength(value) <= MAX_ENTRY_BYTES) {
		await cacheOperation((client) =>
			client.eval(
				STORE_IN_EARLIEST_SLOT,
				keys.length,
				...keys,
				value,
				expiresAt,
			),
		);
	}
}
