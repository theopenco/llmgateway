import { Decimal } from "decimal.js";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import {
	isSpendCapEnabled,
	spendDailyKey,
	spendHoldKey,
	spendMonthlyKey,
	walletHoldKey,
} from "@llmgateway/shared";

// Comfortably outlive their UTC buckets so a counter never vanishes mid-period.
const DAILY_TTL_SECONDS = 2 * 24 * 60 * 60;
const MONTHLY_TTL_SECONDS = 35 * 24 * 60 * 60;

function addSpend(
	pipeline: ReturnType<typeof redisClient.pipeline>,
	organizationId: string,
	cost: number,
): void {
	const now = Date.now();
	const dKey = spendDailyKey(organizationId, now);
	const mKey = spendMonthlyKey(organizationId, now);
	pipeline.incrbyfloat(dKey, cost);
	pipeline.expire(dKey, DAILY_TTL_SECONDS);
	pipeline.incrbyfloat(mKey, cost);
	pipeline.expire(mKey, MONTHLY_TTL_SECONDS);
}

/**
 * Add billed cost to an organization's daily/monthly spend-cap counters.
 * Shared by every biller of org credits: the gateway's `insertLog` chokepoint,
 * realtime billing, and the worker's video-job finalization (which inserts log
 * rows directly and never passes through the gateway). Fail-open — a Redis
 * error must never break billing paths.
 */
export async function recordOrgSpend(
	organizationId: string,
	cost: number,
): Promise<void> {
	if (!isSpendCapEnabled() || !(cost > 0)) {
		return;
	}

	try {
		const pipeline = redisClient.pipeline();
		addSpend(pipeline, organizationId, cost);
		await pipeline.exec();
	} catch (error) {
		logger.error("Error recording org spend:", error as Error);
	}
}

/** How long a finished request's cost waits for the worker at most. */
const UNBILLED_COST_MS = 10 * 60 * 1000;
/** Longer than the gateway caches a wallet. */
const DEBITED_BALANCE_MS = 2 * 60 * 1000;

// KEYS: wallet and organization hold hashes. ARGV: ms to keep, then a field
// and a micro-USD amount for each hash ('' = nothing to write), and what to
// append to the wallet's value.
const WRITE_HOLDS = `
if redis.replicate_commands then redis.replicate_commands() end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000.0 + math.floor(tonumber(t[2]) / 1000)
local keep = tonumber(ARGV[1])
for i = 1, 2 do
  if ARGV[2 * i + 1] ~= '' then
    redis.call('HSET', KEYS[i], ARGV[2 * i], ARGV[2 * i + 1] .. '|' .. tostring(math.floor(now + keep)) .. (i == 1 and ARGV[6] or ''))
    if redis.call('PTTL', KEYS[i]) < keep then
      redis.call('PEXPIRE', KEYS[i], keep)
    end
  end
end
return 1
`;

function toMicros(usd: Decimal.Value): string {
	return new Decimal(usd).times(1_000_000).toFixed(0);
}

function unbilledField(logId: string): string {
	return `log:${logId}`;
}

const VIDEO_FIELD_PREFIX = "video:";

function videoField(videoId: string): string {
	return VIDEO_FIELD_PREFIX + videoId;
}

export function isWalletVideoHold(field: string): boolean {
	return field.startsWith(VIDEO_FIELD_PREFIX);
}

interface WalletOwner {
	walletId: string;
	organizationId: string;
}

/**
 * Keeps the cost of a finished request in the holds of its wallet, and what
 * that wallet cannot cover in those of its organization, until
 * `settleWalletSpend`. Fail-open, like the counters.
 */
export async function holdUnbilledCost(
	{ walletId, organizationId }: WalletOwner,
	logId: string,
	costUsd: number,
	shortfallUsd: number,
): Promise<void> {
	const field = unbilledField(logId);
	try {
		await redisClient.eval(
			WRITE_HOLDS,
			2,
			walletHoldKey(walletId),
			spendHoldKey(organizationId),
			UNBILLED_COST_MS,
			field,
			toMicros(costUsd),
			field,
			shortfallUsd > 0 ? toMicros(shortfallUsd) : "",
			"",
		);
	} catch (error) {
		logger.error("Error holding unbilled wallet cost:", error as Error);
	}
}

/**
 * Keeps the estimate of a video in the holds of its wallet until it is billed
 * or fails, `keepMs` at most. Fail-open, like the counters.
 */
export async function holdWalletVideo(
	walletId: string,
	videoId: string,
	estimateUsd: number,
	keepMs: number,
): Promise<void> {
	const key = walletHoldKey(walletId);
	try {
		await redisClient.eval(
			WRITE_HOLDS,
			2,
			key,
			key,
			keepMs,
			videoField(videoId),
			toMicros(estimateUsd),
			"",
			"",
			"",
		);
	} catch (error) {
		logger.error("Error holding a wallet's video:", error as Error);
	}
}

/** Ends the hold of a video that costs nothing. */
export async function endWalletVideoHold(
	walletId: string,
	videoId: string,
): Promise<void> {
	try {
		await redisClient.hdel(walletHoldKey(walletId), videoField(videoId));
	} catch (error) {
		logger.error("Error ending a wallet's video hold:", error as Error);
	}
}

/**
 * Call once per wallet after its debit has committed: counts what the
 * organization paid as its spend, ends the holds of the billed logs and videos
 * and leaves the new balance for requests that still read a cached one.
 */
export async function settleWalletSpend(
	{ walletId, organizationId }: WalletOwner,
	{ logIds, videoIds = [] }: { logIds: string[]; videoIds?: string[] },
	shortfallUsd: Decimal,
	debited?: { balance: string; updatedAt: Date },
): Promise<void> {
	if (!isSpendCapEnabled()) {
		return;
	}
	const walletKey = walletHoldKey(walletId);
	const organizationKey = spendHoldKey(organizationId);
	const fields = logIds.map(unbilledField);
	try {
		const settle = redisClient.multi();
		if (debited) {
			settle.eval(
				WRITE_HOLDS,
				2,
				walletKey,
				organizationKey,
				DEBITED_BALANCE_MS,
				"balance",
				toMicros(debited.balance),
				"",
				"",
				`|${debited.updatedAt.getTime()}`,
			);
		}
		settle.hdel(walletKey, ...fields, ...videoIds.map(videoField));
		settle.hdel(organizationKey, ...fields);
		if (shortfallUsd.greaterThan(0)) {
			addSpend(settle, organizationId, shortfallUsd.toNumber());
		}
		await settle.exec();
	} catch (error) {
		logger.error("Error settling wallet spend:", error as Error);
	}
}

const VIDEO_SPEND = `
local previous = redis.call('GET', KEYS[3])
if previous == 'settled' or previous == ARGV[1] then return 0 end
local change = previous == 'reserved' and ARGV[3] or ARGV[2]
for i = 1, 2 do
  if tonumber(change) > 0 then
    redis.call('INCRBYFLOAT', KEYS[i], change)
    redis.call('EXPIRE', KEYS[i], ARGV[3+i])
  elseif tonumber(change) < 0 and redis.call('EXISTS', KEYS[i]) == 1 then
    if tonumber(redis.call('INCRBYFLOAT', KEYS[i], change)) < 0 then
      redis.call('SET', KEYS[i], '0', 'KEEPTTL')
    end
  end
end
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[5])
return 1
`;

export async function recordVideoJobSpend(
	job: { id: string; organizationId: string; createdAt: Date },
	estimate: number,
	finalCost?: number,
): Promise<void> {
	if (!isSpendCapEnabled()) {
		return;
	}
	const cost = finalCost ?? estimate;
	if (!Number.isFinite(cost) || !Number.isFinite(estimate)) {
		return;
	}
	try {
		const time = job.createdAt.getTime();
		await redisClient.eval(
			VIDEO_SPEND,
			3,
			spendDailyKey(job.organizationId, time),
			spendMonthlyKey(job.organizationId, time),
			`spend_cap:video:${job.organizationId}:${job.id}`,
			finalCost === undefined ? "reserved" : "settled",
			cost,
			new Decimal(cost).minus(estimate).toFixed(6),
			DAILY_TTL_SECONDS,
			MONTHLY_TTL_SECONDS,
		);
	} catch (error) {
		logger.error("Error recording video job spend:", error as Error);
	}
}

// Only decrement live keys, clamped at zero: INCRBYFLOAT by a negative amount
// on a missing key would materialize a negative counter with no TTL.
const CLAMPED_DECREMENT_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  local r = tonumber(redis.call('INCRBYFLOAT', KEYS[1], ARGV[1]))
  if r < 0 then
    redis.call('SET', KEYS[1], '0', 'KEEPTTL')
  end
end
return 1
`;

/**
 * Reconcile a previously recorded spend estimate against the actual billed
 * cost (video jobs reserve an estimate at submission and settle at
 * finalization). Positive deltas record normally; negative deltas decrement
 * the live counters, clamped at zero — a bucket rollover between estimate and
 * reconciliation can leave less than the delta in the current bucket.
 */
export async function adjustOrgSpend(
	organizationId: string,
	deltaUsd: number,
): Promise<void> {
	if (!isSpendCapEnabled() || !deltaUsd || !Number.isFinite(deltaUsd)) {
		return;
	}
	if (deltaUsd > 0) {
		await recordOrgSpend(organizationId, deltaUsd);
		return;
	}

	try {
		const now = Date.now();
		for (const key of [
			spendDailyKey(organizationId, now),
			spendMonthlyKey(organizationId, now),
		]) {
			await redisClient.eval(
				CLAMPED_DECREMENT_SCRIPT,
				1,
				key,
				String(deltaUsd),
			);
		}
	} catch (error) {
		logger.error("Error adjusting org spend:", error as Error);
	}
}
