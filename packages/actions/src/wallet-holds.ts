import { Decimal } from "decimal.js";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import { spendHoldKey, walletHoldKey } from "@llmgateway/shared";

/**
 * What the wallets of end users may still cost, in Redis. A wallet's hash holds
 * its running requests and videos and the finished ones that the worker has not
 * billed, each until it expires, next to the wallet's newest known balance. The
 * organization's hash has one field per wallet with what the balance does not
 * cover. Every script that changes a wallet's hash works that field out again
 * with `share`, so it follows each request, video, debit and top-up.
 */

export interface WalletOwner {
	walletId: string;
	organizationId: string;
}

export interface WalletBalance {
	balance: string;
	/** Cached rows can carry the date as text. */
	updatedAt: Date | string;
}

/**
 * Shared by the scripts on hold hashes. A hold is "amountMicros|expiresAtMs", and
 * several that expire one after another are joined by commas. Redis time, so pods
 * with skewed clocks agree on expiry. Effects replication is the default from
 * Redis 7; the call keeps TIME-then-write scripts legal on older servers. Times
 * are floats and numbers are written with tostring(math.floor(...)), never
 * string.format('%d'): Lua builds with 32-bit integers would truncate
 * millisecond timestamps.
 */
export const HOLD_HELPERS = `
if redis.replicate_commands then redis.replicate_commands() end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000.0 + math.floor(tonumber(t[2]) / 1000)
local pruned = 0
local function text(number)
  return tostring(math.floor(number))
end
-- What is left of a field and until when. Drops one that is over or malformed.
local function read(key, field, value)
  local total, last = 0, nil
  for amount, expires in string.gmatch(value, '(%d+)|(%d+)') do
    expires = tonumber(expires)
    if expires > now then
      total = total + tonumber(amount)
      last = math.max(last or 0, expires)
    end
  end
  if not last then
    redis.call('HDEL', key, field)
    pruned = pruned + 1
    return nil
  end
  return total, last
end
local function keep(key, ms)
  if redis.call('PTTL', key) < ms then
    redis.call('PEXPIRE', key, ms)
  end
end
local function write(key, field, amount, expires)
  redis.call('HSET', key, field, text(amount) .. '|' .. text(expires))
  keep(key, math.floor((expires - now) * 2))
end
`;

/** Longer than the gateway caches a wallet: any row it has then is newer. */
const BALANCE_MS = 2 * 60 * 1000;

/** Holds that expire this close together share one amount and the later end. */
const PART_MS = 10_000;

/**
 * `setBalance` keeps the newest balance ("micros|expiresAtMs|updatedAtMs"), and
 * takes any after `BALANCE_MS`, as the clocks behind the dates differ. `share`
 * puts what it does not cover of the wallet's holds into the wallet's field of
 * the organization's hash and returns the sum of the holds and the balance. The
 * holds that expire first are uncovered first, so the field also stays right
 * when they expire and nobody works it out again.
 */
export const WALLET_HELPERS = `
local function setBalance(walletKey, micros, version)
  local stored = redis.call('HGET', walletKey, 'balance')
  local expires, current = string.match(stored or '|0|0', '|(%d+)|(%d+)$')
  if tonumber(version) >= tonumber(current) or tonumber(expires) <= now then
    redis.call('HSET', walletKey, 'balance', micros .. '|' .. text(now + ${BALANCE_MS}) .. '|' .. version)
  end
  keep(walletKey, ${BALANCE_MS})
end
local function share(walletKey, orgKey)
  local entries = redis.call('HGETALL', walletKey)
  local parts, ends, order = {}, {}, {}
  local held = 0
  local balance = nil
  for i = 1, #entries, 2 do
    if entries[i] == 'balance' then
      balance = math.max(0, tonumber(string.match(entries[i + 1], '^-?%d+')))
    else
      local amount, expires = read(walletKey, entries[i], entries[i + 1])
      if amount then
        local part = math.floor(expires / ${PART_MS})
        if not parts[part] then
          order[#order + 1] = part
        end
        parts[part] = (parts[part] or 0) + amount
        ends[part] = math.max(ends[part] or 0, expires)
        held = held + amount
      end
    end
  end
  local uncovered = balance and held - balance or 0
  if uncovered <= 0 then
    redis.call('HDEL', orgKey, walletKey)
    return held, balance or 0
  end
  table.sort(order)
  local field = {}
  local last = now
  for _, part in ipairs(order) do
    if uncovered <= 0 then break end
    local amount = math.min(parts[part], uncovered)
    uncovered = uncovered - amount
    last = ends[part]
    field[#field + 1] = text(amount) .. '|' .. text(last)
  end
  redis.call('HSET', orgKey, walletKey, table.concat(field, ','))
  keep(orgKey, math.floor((last - now) * 2))
  return held, balance
end
`;

// KEYS: hold hashes of the wallet and of its organization. ARGV: a
// `WalletHoldChange` as JSON, amounts in micro-USD. Returns the ended holds.
const CHANGE_WALLET_HOLDS = `${HOLD_HELPERS}${WALLET_HELPERS}
local change = cjson.decode(ARGV[1])
if change.balance then
  setBalance(KEYS[1], change.balance, change.version)
end
local ended = 0
for _, field in ipairs(change.ends) do
  ended = ended + redis.call('HDEL', KEYS[1], field)
end
local hold = change.hold
if hold then
  local stored = redis.call('HGET', KEYS[1], hold.field)
  local before, expires = nil, nil
  if stored then
    before, expires = read(KEYS[1], hold.field, stored)
  end
  if hold.keepMs then
    expires = now + hold.keepMs
  end
  if expires then
    write(KEYS[1], hold.field, hold.amount, expires)
  end
  local whole = hold.partOf and redis.call('HGET', KEYS[1], hold.partOf)
  if whole then
    local amount, wholeExpires = read(KEYS[1], hold.partOf, whole)
    if amount then
      -- Less what an earlier try of the same change has taken out already.
      local part = hold.amount - (before or 0)
      write(KEYS[1], hold.partOf, math.max(0, amount - part), wholeExpires)
    end
  end
end
share(KEYS[1], KEYS[2])
return ended
`;

export interface WalletHoldChange {
	/** What the wallet has now. */
	wallet?: WalletBalance;
	/** Holds that end. */
	end?: string[];
	hold?: {
		field: string;
		usd: Decimal.Value;
		/** Without it only a hold that still exists changes, and keeps its end. */
		keepMs?: number;
		/** The hold this amount is taken out of, so that it counts once. */
		partOf?: string;
	};
}

function toMicros(usd: Decimal.Value): number {
	return new Decimal(usd).times(1_000_000).round().toNumber();
}

/** Arguments of `eval` for a change, for a pipeline or a transaction. */
export function walletHoldArgs(
	{ walletId, organizationId }: WalletOwner,
	{ wallet, end = [], hold }: WalletHoldChange,
): [string, number, string, string, string] {
	return [
		CHANGE_WALLET_HOLDS,
		2,
		walletHoldKey(walletId),
		spendHoldKey(organizationId),
		JSON.stringify({
			...(wallet && {
				balance: String(toMicros(wallet.balance)),
				version: String(walletVersion(wallet)),
			}),
			ends: end,
			...(hold && {
				hold: {
					field: hold.field,
					amount: toMicros(hold.usd),
					keepMs: hold.keepMs,
					partOf: hold.partOf,
				},
			}),
		}),
	];
}

export function walletVersion({ updatedAt }: WalletBalance): number {
	return new Date(updatedAt).getTime();
}

/**
 * Fail-open, like the spend counters: a Redis error never breaks a request.
 * Returns whether Redis confirmed the change.
 */
export async function changeWalletHolds(
	owner: WalletOwner,
	change: WalletHoldChange,
): Promise<boolean> {
	try {
		await redisClient.eval(...walletHoldArgs(owner, change));
		return true;
	} catch (error) {
		logger.error("Error changing wallet holds:", error as Error);
		return false;
	}
}

/** How long a finished request's cost waits for the worker at most. */
const UNBILLED_COST_MS = 10 * 60 * 1000;

export function unbilledField(logId: string): string {
	return `log:${logId}`;
}

const VIDEO_FIELD_PREFIX = "video:";

export function videoField(videoId: string): string {
	return VIDEO_FIELD_PREFIX + videoId;
}

export function isWalletVideoHold(field: string): boolean {
	return field.startsWith(VIDEO_FIELD_PREFIX);
}

/**
 * Keeps the cost of a finished request until `settleWalletSpend`. It is taken
 * out of `runningField`, the hold of the request, once however often this runs.
 * Returns whether Redis confirmed it.
 */
export async function holdUnbilledCost(
	owner: WalletOwner,
	logId: string,
	costUsd: number,
	runningField?: string,
): Promise<boolean> {
	return await changeWalletHolds(owner, {
		hold: {
			field: unbilledField(logId),
			usd: costUsd,
			keepMs: UNBILLED_COST_MS,
			partOf: runningField,
		},
	});
}

/** Keeps the estimate of a video until it is billed or fails, or `keepMs`. */
export async function holdWalletVideo(
	owner: WalletOwner,
	wallet: WalletBalance,
	videoId: string,
	estimateUsd: number,
	keepMs: number,
): Promise<void> {
	await changeWalletHolds(owner, {
		wallet,
		hold: { field: videoField(videoId), usd: estimateUsd, keepMs },
	});
}

/** A finished video holds its cost from now on, and nothing when it is free. */
export async function finishWalletVideo(
	owner: WalletOwner,
	videoId: string,
	costUsd: number,
): Promise<void> {
	const field = videoField(videoId);
	await changeWalletHolds(
		owner,
		costUsd > 0 ? { hold: { field, usd: costUsd } } : { end: [field] },
	);
}
