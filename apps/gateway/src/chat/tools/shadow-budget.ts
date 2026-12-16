import { Decimal } from "decimal.js";

import { findEffectiveDiscount } from "@/lib/cached-queries.js";
import { raceClientAbort } from "@/lib/client-abort.js";
import { calculateDataStorageCost } from "@/lib/logs.js";

import { redisClient } from "@llmgateway/cache";
import { isLiveMapping, models } from "@llmgateway/models";

import type { ModelDefinition } from "@llmgateway/models";

// One atomic reservation per copy, including concurrent requests on other pods.
// Integer nanodollars keep the cap exact. A lost reply leaves the hold in place.
const RESERVE = `
local used = tonumber(redis.call('HGET', KEYS[1], 'used') or '0')
if used + tonumber(ARGV[2]) > tonumber(ARGV[3]) then return 0 end
if redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2]) == 0 then return 0 end
redis.call('HINCRBY', KEYS[1], 'used', ARGV[2])
redis.call('EXPIRE', KEYS[1], 172800)
return 1`;

const SETTLE = `
local held = redis.call('HGET', KEYS[1], ARGV[1])
if not held then return 0 end
redis.call('HINCRBY', KEYS[1], 'used', tonumber(ARGV[2]) - tonumber(held))
redis.call('HDEL', KEYS[1], ARGV[1])
return 1`;

const NANOS = 1_000_000_000;

async function updateBudget(script: string, key: string, ...args: string[]) {
	if (redisClient.status !== "ready") {
		throw new Error("Shadow budget unavailable");
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const result = await Promise.race([
		redisClient
			.pipeline()
			.eval(script, 1, key, ...args)
			.exec(),
		new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error("Shadow budget timed out")),
				1000,
			);
		}),
	]).finally(() => clearTimeout(timer));
	if (!result || result[0][0]) {
		throw new Error("Shadow budget update failed");
	}
	return result[0][1] === 1;
}

export async function reserveShadowBudget(options: {
	organizationId: string;
	projectId: string;
	logId: string;
	target: string;
	maxTokens: number;
	maxCostUsd: number;
	signal: AbortSignal;
}) {
	const daily = process.env.CHAT_SHADOW_DAILY_BUDGET_USD;
	if (
		!daily ||
		!/^\d{1,4}(?:\.\d{1,9})?$/.test(daily) ||
		new Decimal(daily).isZero()
	) {
		return;
	}
	const separator = options.target.indexOf("/");
	const provider = options.target.slice(0, separator);
	const modelId = options.target.slice(separator + 1);
	if (
		provider === "custom" ||
		provider === "llmgateway" ||
		provider === "dynamic"
	) {
		return;
	}
	const matches: readonly ModelDefinition[] = models.filter(
		(m) => m.id === modelId,
	);
	const model = matches[0];
	const mappings = model?.providers.filter((p) => p.providerId === provider);
	const mapping = mappings?.[0];
	if (
		matches.length !== 1 ||
		mappings?.length !== 1 ||
		model.output?.some((type) => type !== "text") ||
		!mapping ||
		!isLiveMapping(mapping) ||
		!mapping.contextSize ||
		!mapping.inputPrice ||
		!mapping.outputPrice ||
		mapping.pricingTiers ||
		mapping.peakPricing ||
		mapping.regions ||
		mapping.serviceTiers ||
		mapping.streaming === "only" ||
		mapping.imageGenerations ||
		mapping.search ||
		mapping.webSearch ||
		mapping.reasoning ||
		(mapping.maxOutput !== undefined && mapping.maxOutput < options.maxTokens)
	) {
		return;
	}

	// Bound the whole context, not a characters-per-token estimate. Never rely
	// on a discount or a cache hit to fit within either budget.
	const input = Decimal.max(
		mapping.inputPrice,
		mapping.cachedInputPrice ?? 0,
		mapping.cacheReadInputPrice ?? 0,
		mapping.cacheWriteInputPrice ?? 0,
		mapping.cacheWriteInputPrice1h ?? 0,
	);
	const { discount } = await raceClientAbort(
		findEffectiveDiscount(options.organizationId, provider, modelId),
		options.signal,
		new AbortController(),
	);
	options.signal.throwIfAborted();
	const upper = input
		.times(mapping.contextSize)
		.plus(new Decimal(mapping.outputPrice).times(options.maxTokens))
		.plus(mapping.requestPrice ?? 0)
		.plus(mapping.contentFilterPrice ?? 0)
		.times(Decimal.max(1, new Decimal(1).minus(discount)))
		.plus(
			calculateDataStorageCost(
				mapping.contextSize,
				null,
				options.maxTokens,
				null,
			),
		);
	if (
		!upper.isFinite() ||
		!upper.isPositive() ||
		upper.gt(options.maxCostUsd)
	) {
		return;
	}
	const day = new Date().toISOString().slice(0, 10);
	const key = `chat-shadow:${options.projectId}:${day}`;
	const reserved = await updateBudget(
		RESERVE,
		key,
		options.logId,
		upper.times(NANOS).ceil().toFixed(),
		new Decimal(daily).times(NANOS).toFixed(),
	);
	if (!reserved) {
		return;
	}
	return async (billedUsd: number) => {
		const actual = new Decimal(billedUsd);
		if (actual.isFinite() && actual.gte(0)) {
			await updateBudget(
				SETTLE,
				key,
				options.logId,
				actual.times(NANOS).ceil().toFixed(),
			);
		}
	};
}
