import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import {
	calculateCosts,
	HOLD_HELPERS,
	isWalletVideoHold,
	recordLimitHit,
	WALLET_HELPERS,
	walletHoldArgs,
	walletVersion,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import {
	gatewaySpendHoldReleasesTotal,
	gatewaySpendHoldsActive,
	gatewaySpendHoldsExpiredTotal,
	gatewaySpendHoldsTotal,
} from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import {
	getOrgInflightStaleSeconds,
	getRateLimitEnvNumber,
	isCappedOrg,
	isSpendCapEnabled,
	type OrgLimitType,
	spendDailyKey,
	spendHoldKey,
	spendMonthlyKey,
	type SpendCapOrg,
	walletHoldKey,
} from "@llmgateway/shared";

import { findWalletByIdFresh } from "./cached-queries.js";
import {
	getCurrentInflightScope,
	type InflightScope,
	type ScopeSpendHold,
} from "./inflight-scope.js";
import { requestLogContext } from "./request-log-context.js";
import {
	checkSpendLimit,
	endUserLimitError,
	type SpendLimitResult,
} from "./spend-limit.js";

import type { ProviderModelMapping } from "@llmgateway/models";
import type { Context } from "hono";

/**
 * In-flight spend holds: the worst-case cost of every running credits-funded
 * request of a low-trust org, counted against its balance and spend caps
 * before the next request is admitted.
 *
 * Billing is post-paid: the balance and the daily/monthly counters only move
 * once a request finishes, so a burst admitted together is checked against a
 * balance none of it has touched yet. A new org with a small top-up could run
 * dozens of concurrent long reasoning requests and end several times its
 * balance in debt. With holds, a request is admitted only while the balance
 * (and the cap headroom) covers everything already running plus its own
 * worst case.
 *
 * Scope: trust tiers 0 to `GATEWAY_SPEND_HOLD_MAX_TIER` (default 2), where
 * throwaway accounts live. Enterprise orgs and higher tiers never touch it:
 * no estimate, no Redis call.
 *
 * Admission rules (atomic, in one Lua script on Redis time):
 * - nothing else in flight: always admitted, as before (the credit gate
 *   already requires a positive balance), so a small balance keeps working
 *   with a large `max_tokens` and one request overdraws by at most its own
 *   cost;
 * - the scope already holds (or held before its lease lapsed): always
 *   admitted, raising the hold to the larger estimate, so a fallback or an
 *   internal hop never rejects a running request;
 * - otherwise admitted only if other holds + this estimate fit the balance
 *   and the cap headroom, read from the spend counters in the same script.
 *
 * A hold is virtual — nothing is debited — so "refunding" it only means the
 * field disappears. That is guaranteed three ways:
 * 1. Release: the scope's release (outer response close, or `finally` for an
 *    in-process hop) deletes the field. It waits for an in-flight
 *    reservation first, so a hold written after a client disconnect is still
 *    deleted, and retries in the background on Redis errors.
 * 2. Lease: each hold expires `GATEWAY_SPEND_HOLD_LEASE_SECONDS` (default 90)
 *    after its last renewal; one timer per pod renews the holds of requests
 *    still running. A crashed pod's holds lapse within one lease.
 * 3. Key TTL: the per-org hash expires two leases after its last write.
 *
 * An end-user wallet pays first: its own hash holds what its requests may cost,
 * and the org's hash only what the wallet cannot cover (see wallet-holds.ts).
 *
 * Every failure path fails open (Redis errors, a slow reservation, a missing
 * price): the request runs without a hold, as before this feature.
 */

const MICROS_PER_USD = 1_000_000;

/** Output budget assumed when neither the request nor the catalogue sets one. */
export const UNKNOWN_MAX_OUTPUT_TOKENS = 32_768;

/**
 * Give up on the tier lookup, the cost estimate, the reservation round trip, the
 * Redis reads that judge a wallet's request and the early hold of its cost, each
 * after at most this long, and fail open.
 */
export const HOLD_TIMEOUT_MS = 250;

/** Release retry delays; after the last one the lease cleans up. */
const RELEASE_RETRY_DELAYS_MS = [200, 1_000, 5_000];

/** Retry once running requests settle; most finish within seconds. */
const SPEND_HOLD_RETRY_AFTER_SECONDS = 5;

export type SpendHoldMode = "off" | "shadow" | "enforce";

/**
 * `GATEWAY_SPEND_HOLD_MODE`: `enforce` rejects; `shadow` runs the same
 * admission without rejecting (a request enforce would reject runs without a
 * hold and is reported); `off` skips everything. The same goes for a wallet's
 * request with a part the wallet cannot cover once a cap is reached, reported
 * as `shadow_cap_reached` instead of `shadow_rejected`.
 * Defaults to `shadow` so a deploy can be checked against real traffic
 * (`gateway_spend_holds_total{result="shadow_rejected"}`) before enforcing,
 * and to `off` under a test runner, where unrelated tests share the seeded
 * org and Redis.
 */
export function getSpendHoldMode(): SpendHoldMode {
	const explicit = process.env.GATEWAY_SPEND_HOLD_MODE;
	if (explicit === "off" || explicit === "shadow" || explicit === "enforce") {
		return explicit;
	}
	return process.env.NODE_ENV === "test" || process.env.E2E_TEST === "true"
		? "off"
		: "shadow";
}

/** Highest trust tier that takes holds. */
export function getSpendHoldMaxTier(): number {
	return getRateLimitEnvNumber("GATEWAY_SPEND_HOLD_MAX_TIER", 2);
}

/** Whole milliseconds: PEXPIRE rejects fractions after HSET already ran. */
function getLeaseMs(): number {
	return Math.round(
		Math.max(
			15,
			getRateLimitEnvNumber("GATEWAY_SPEND_HOLD_LEASE_SECONDS", 90),
		) * 1000,
	);
}

function toMicros(usd: number): number {
	return Math.round(usd * MICROS_PER_USD);
}

function fromMicros(micros: number): number {
	return micros / MICROS_PER_USD;
}

/**
 * Output tokens a request may produce at most: the requested `max_tokens`
 * bounded by the mapping's `maxOutput`, else the mapping's `maxOutput`, never
 * more than the context window left after the prompt, times the number of
 * choices.
 */
export function resolveMaxOutputTokens(options: {
	requestedMaxTokens?: number | null;
	mappingMaxOutput?: number | null;
	contextSize?: number | null;
	promptTokens?: number;
	choices?: number | null;
}): number {
	const { requestedMaxTokens, mappingMaxOutput, contextSize, choices } =
		options;
	const ceiling =
		mappingMaxOutput && mappingMaxOutput > 0 ? mappingMaxOutput : undefined;
	const requested =
		requestedMaxTokens && requestedMaxTokens > 0
			? Math.min(requestedMaxTokens, ceiling ?? requestedMaxTokens)
			: (ceiling ?? UNKNOWN_MAX_OUTPUT_TOKENS);
	const contextLeft =
		contextSize && contextSize > 0
			? Math.max(1, contextSize - Math.max(0, options.promptTokens ?? 0))
			: undefined;
	const perChoice = Math.min(requested, contextLeft ?? requested);
	return perChoice * Math.max(1, Math.floor(choices ?? 1));
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: undefined;
}

/**
 * The output limit a prepared upstream body actually sends, across the wire
 * formats (`max_tokens`, `max_completion_tokens`, Responses
 * `max_output_tokens`, Gemini `generationConfig.maxOutputTokens` and
 * `generation_config.max_output_tokens`, Bedrock
 * `inferenceConfig.maxTokens`). Request preparation can raise the client's
 * `max_tokens`, e.g. to fit an Anthropic thinking budget, so the hold must
 * price the prepared value, not only the requested one.
 */
export function preparedMaxOutputTokens(body: unknown): number | undefined {
	if (!body || typeof body !== "object" || body instanceof FormData) {
		return undefined;
	}
	const b = body as Record<string, unknown>;
	const nested = (key: string, field: string) => {
		const value = b[key];
		return value && typeof value === "object"
			? (value as Record<string, unknown>)[field]
			: undefined;
	};
	const values = [
		b.max_tokens,
		b.max_completion_tokens,
		b.max_output_tokens,
		nested("generationConfig", "maxOutputTokens"),
		nested("generation_config", "max_output_tokens"),
		nested("inferenceConfig", "maxTokens"),
	]
		.map(positiveInt)
		.filter((value): value is number => value !== undefined);
	return values.length > 0 ? Math.max(...values) : undefined;
}

/**
 * Worst-case cost of a request: the estimated prompt plus the full output
 * budget, priced like the real bill (tiers, regions, service tier, generated
 * and reference images, org discounts). Null when the model has no price.
 */
export async function estimateMaxRequestCostUsd(options: {
	model: string;
	provider: string;
	region: string | null;
	organizationId: string;
	promptTokens: number;
	maxOutputTokens: number;
	customPricing?: ProviderModelMapping;
	/** The tier the request is forwarded at (priority costs more, flex less). */
	serviceTier?: string | null;
	/** Images an image-generation model may return. */
	outputImageCount?: number;
	/** Reference images billed per image. */
	inputImageCount?: number;
	imageSize?: string;
	imageQuality?: string;
}): Promise<number | null> {
	const costs = await calculateCosts(
		options.model,
		options.provider,
		options.region,
		Math.max(0, Math.round(options.promptTokens)),
		options.maxOutputTokens,
		null,
		undefined,
		null,
		options.outputImageCount ?? 0,
		options.imageSize,
		options.inputImageCount ?? 0,
		null,
		options.organizationId,
		options.imageQuality,
		null,
		null,
		{
			customPricing: options.customPricing,
			allowOutputEstimate: false,
			servedServiceTier: options.serviceTier ?? null,
		},
	);
	const total = costs.totalCost;
	return typeof total === "number" && Number.isFinite(total) && total > 0
		? total
		: null;
}

// KEYS: hold hash, daily and monthly spend counters (read only when their cap
// is set), and the wallet's hold hash when one pays. ARGV: field, amount,
// lease ms, balance, daily cap, monthly cap (micro-USD, '' = unchecked),
// enforce ('1'/'0'), admitted before ('1'/'0'), and the wallet's balance
// (micro-USD) and `updatedAt` (ms). The spend counters are read here, next to
// the holds, so a request that settles between two commands is never missed by
// both. Over the headroom nothing is written: enforce rejects, and shadow
// admits without a hold, so later requests are judged as they would be under
// enforce. A wallet's hash holds the whole amount and the organization's only
// what the wallet cannot cover (see wallet-holds.ts).
// Returns {admitted, failed headroom (0 none, 1 balance, 2 daily, 3 monthly),
// other holds' micro-USD, other holds, pruned, written}, and with a wallet the
// amount it cannot cover.
const RESERVE_SPEND_HOLD = `${HOLD_HELPERS}${WALLET_HELPERS}
local amount = tonumber(ARGV[2])
local expires = now + tonumber(ARGV[3])
local walletAmount = amount
local own = nil
if KEYS[4] then
  setBalance(KEYS[4], ARGV[9], ARGV[10])
  local stored = redis.call('HGET', KEYS[4], ARGV[1])
  own = stored and read(KEYS[4], ARGV[1], stored) or nil
  redis.call('HDEL', KEYS[4], ARGV[1])
  local walletHeld, balance = share(KEYS[4], KEYS[1])
  walletAmount = math.max(own or 0, amount)
  amount = math.max(0, walletAmount - math.max(0, balance - walletHeld))
end
local entries = redis.call('HGETALL', KEYS[1])
local held = 0
local others = 0
for i = 1, #entries, 2 do
  local value = read(KEYS[1], entries[i], entries[i + 1])
  if value and entries[i] == ARGV[1] then
    own = value
    amount = math.max(own, amount)
  elseif value then
    held = held + value
    others = others + 1
  end
end
local reason = 0
if not own and others > 0 and ARGV[8] ~= '1' and amount > 0 then
  for i = 1, 3 do
    local room = tonumber(ARGV[i + 3])
    if room then
      if i > 1 then
        local spent = tonumber(redis.call('GET', KEYS[i]) or '0') or 0
        room = room - math.floor(spent * 1000000 + 0.5)
      end
      if held + amount > room then
        reason = i
        break
      end
    end
  end
end
local shortfall = KEYS[4] and amount or nil
if reason > 0 then
  return {ARGV[7] == '1' and 0 or 1, reason, held, others, pruned, 0, shortfall}
end
if KEYS[4] then
  write(KEYS[4], ARGV[1], walletAmount, expires)
  share(KEYS[4], KEYS[1])
else
  write(KEYS[1], ARGV[1], amount, expires)
end
return {1, 0, held, others, pruned, 1, shortfall}
`;

// KEYS: the hold hash, or the wallet's and the organization's. ARGV: field,
// lease ms. Renews a hold that still exists; never recreates a released one.
// Returns 1 when renewed, 0 when gone.
const RENEW_SPEND_HOLD = `${HOLD_HELPERS}${WALLET_HELPERS}
local stored = redis.call('HGET', KEYS[1], ARGV[1])
local amount = stored and read(KEYS[1], ARGV[1], stored)
if not amount then
  return 0
end
write(KEYS[1], ARGV[1], amount, now + tonumber(ARGV[2]))
if KEYS[2] then
  share(KEYS[1], KEYS[2])
end
return 1
`;

function holdKeys({ key, wallet }: ScopeSpendHold): string[] {
	return wallet ? [walletHoldKey(wallet.walletId), key] : [key];
}

/** Holds this pod keeps alive, by field. */
const liveHolds = new Map<string, ScopeSpendHold>();
let renewTimer: NodeJS.Timeout | undefined;

function renewLiveHolds(): void {
	if (liveHolds.size === 0) {
		return;
	}
	// Defence in depth: no hold outlives the longest legitimate request, even
	// if its scope's release never runs. Same bound as the in-flight slots.
	const maxAgeMs = getOrgInflightStaleSeconds() * 1000;
	const now = Date.now();
	for (const hold of liveHolds.values()) {
		if (now - hold.createdAt > maxAgeMs) {
			logger.warn("Dropping in-flight spend hold past its maximum age", {
				key: hold.key,
			});
			gatewaySpendHoldsExpiredTotal.inc();
			releaseSpendHold(hold);
		}
	}
	if (liveHolds.size === 0) {
		return;
	}
	const holds = [...liveHolds.values()];
	const leaseMs = String(getLeaseMs());
	const pipeline = redisClient.pipeline();
	for (const hold of holds) {
		const keys = holdKeys(hold);
		pipeline.eval(RENEW_SPEND_HOLD, keys.length, ...keys, hold.field, leaseMs);
	}
	pipeline
		.exec()
		.then((results) => {
			results?.forEach(([error, renewed], index) => {
				const hold = holds[index];
				// Gone from Redis while the request still runs: its lease lapsed
				// (Redis or this pod stalled). A later hop of the request writes it
				// again; otherwise the request finishes without a hold.
				if (!error && renewed === 0 && hold.state === "held") {
					logger.warn("In-flight spend hold lost before release", {
						key: hold.key,
					});
					untrack(hold);
				}
			});
		})
		.catch((error: unknown) => {
			logger.error("Error renewing spend holds:", error as Error);
		});
}

function track(hold: ScopeSpendHold): void {
	liveHolds.set(hold.field, hold);
	gatewaySpendHoldsActive.set(liveHolds.size);
	if (!renewTimer) {
		renewTimer = setInterval(renewLiveHolds, getLeaseMs() / 3);
		renewTimer.unref();
	}
}

function untrack(hold: ScopeSpendHold): void {
	liveHolds.delete(hold.field);
	gatewaySpendHoldsActive.set(liveHolds.size);
	if (liveHolds.size === 0 && renewTimer) {
		clearInterval(renewTimer);
		renewTimer = undefined;
	}
}

function deleteHold(hold: ScopeSpendHold, attempt = 0): void {
	// Runs from the response-close context: an explicit pipeline keeps the
	// command from wedging ioredis's auto-pipelining (see the inflight slots).
	const pipeline = redisClient.pipeline();
	if (hold.wallet) {
		pipeline.eval(...walletHoldArgs(hold.wallet, { end: [hold.field] }));
	} else {
		pipeline.hdel(hold.key, hold.field);
	}
	pipeline
		.exec()
		.then((results) => {
			const error = results?.find(([failure]) => failure)?.[0];
			if (error) {
				throw error;
			}
			// Only count releases of holds that were written: rejected and
			// skipped reservations also release, harmlessly.
			if (results?.some(([, deleted]) => deleted === 1)) {
				gatewaySpendHoldReleasesTotal.inc({
					result: attempt === 0 ? "ok" : "retried",
				});
			}
		})
		.catch((error: unknown) => {
			const delay = RELEASE_RETRY_DELAYS_MS[attempt];
			if (delay === undefined) {
				gatewaySpendHoldReleasesTotal.inc({ result: "gave_up" });
				logger.error(
					"Giving up releasing spend hold; its lease will expire",
					error as Error,
				);
				return;
			}
			setTimeout(() => deleteHold(hold, attempt + 1), delay).unref();
		});
}

/**
 * Release a scope's hold exactly once. Waits for a reservation still in
 * flight, so a hold written after the response closed is deleted too; the
 * delete itself is idempotent and harmless when nothing was written.
 */
export function releaseSpendHold(hold: ScopeSpendHold): void {
	if (hold.state === "released") {
		return;
	}
	hold.state = "released";
	untrack(hold);
	const pending = hold.pending ?? Promise.resolve();
	void pending.then(
		() => deleteHold(hold),
		() => deleteHold(hold),
	);
}

/** The scope's hold, created and wired to the scope's release on first use. */
function scopeHold(
	scope: InflightScope,
	organizationId: string,
	walletId?: string,
): ScopeSpendHold {
	if (scope.spendHold) {
		return scope.spendHold;
	}
	const hold: ScopeSpendHold = {
		key: spendHoldKey(organizationId),
		field: randomUUID(),
		state: "reserving",
		createdAt: Date.now(),
		...(walletId && { wallet: { walletId, organizationId } }),
		judged: false,
		heldLogIds: new Set(),
	};
	scope.spendHold = hold;
	scope.releases.push(() => releaseSpendHold(hold));
	return hold;
}

export type SpendHoldLimit = "balance" | "daily" | "monthly";

const HEADROOM_LIMITS: readonly SpendHoldLimit[] = [
	"balance",
	"daily",
	"monthly",
];

export interface SpendHoldResult {
	allowed: boolean;
	/** The headroom that did not fit; set when rejected or shadow-rejected. */
	limit?: SpendHoldLimit;
	/** USD held by the org's other in-flight requests. */
	heldUsd: number;
	/** The org's other in-flight requests holding spend. */
	inflight: number;
	/** What the request's wallet cannot cover of the estimate. */
	shortfallUsd?: number;
}

interface HoldWallet {
	id: string;
	balance: string;
	updatedAt: Date;
}

interface SpendHoldOptions {
	org: SpendCapOrg;
	estimateUsd: number;
	/** Credits the org may spend (balance plus plan pools); not with a wallet. */
	availableCreditsUsd?: number;
	/** The end-user wallet that pays first. Only caps limit what it cannot. */
	wallet?: HoldWallet;
	enforce: boolean;
}

// Rounded like the amounts, so an exact fit is not lost to float error.
function microsArg(usd: number | undefined): string {
	return usd === undefined ? "" : String(toMicros(usd));
}

class SpendHoldTimeoutError extends Error {}

export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	step: string,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					new SpendHoldTimeoutError(
						`spend hold ${step} timed out after ${ms}ms`,
					),
				),
			ms,
		);
		timer.unref();
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Reserve `estimateUsd` for the scope's request. Throws on Redis errors (the
 * caller fails open and applies the deadline).
 */
export async function reserveScopeSpend(
	scope: InflightScope,
	tier: { dailyCapUsd: number; monthlyCapUsd: number },
	options: SpendHoldOptions,
): Promise<SpendHoldResult> {
	const { org, estimateUsd, availableCreditsUsd, wallet, enforce } = options;
	// The response may have closed, or the hold aged out, while this request
	// awaited its tier or estimate: the release already ran, so a hold written
	// now would never be deleted. From here to the EVAL is synchronous, and a
	// release after it waits for the round trip.
	if (scope.closed || scope.spendHold?.state === "released") {
		return { allowed: true, heldUsd: 0, inflight: 0 };
	}
	const hold = scopeHold(scope, org.id, wallet?.id);
	const capped = isSpendCapEnabled() && isCappedOrg(org);
	const now = Date.now();

	const roundTrip = redisClient
		.eval(
			RESERVE_SPEND_HOLD,
			wallet ? 4 : 3,
			hold.key,
			spendDailyKey(org.id, now),
			spendMonthlyKey(org.id, now),
			...(wallet ? [walletHoldKey(wallet.id)] : []),
			hold.field,
			String(Math.max(1, toMicros(estimateUsd))),
			String(getLeaseMs()),
			microsArg(availableCreditsUsd),
			microsArg(capped ? tier.dailyCapUsd : undefined),
			microsArg(capped ? tier.monthlyCapUsd : undefined),
			enforce ? "1" : "0",
			// Admitted before: a later hop is never rejected, even when the
			// hold's lease lapsed in between (Redis or this pod stalled).
			hold.state === "held" ? "1" : "0",
			...(wallet
				? [microsArg(Number(wallet.balance)), String(walletVersion(wallet))]
				: []),
		)
		.then((result): SpendHoldResult => {
			if (
				!Array.isArray(result) ||
				result.length < (wallet ? 7 : 6) ||
				(result[0] !== 0 && result[0] !== 1)
			) {
				throw new Error("Invalid spend hold result");
			}
			const [admitted, reason, held, others, pruned, written, shortfall] =
				result.map(Number);
			if (pruned > 0) {
				gatewaySpendHoldsExpiredTotal.inc(pruned);
			}
			// Written: keep it alive until the scope releases it. A release
			// that already ran waits on this promise and deletes it.
			if (written === 1 && hold.state !== "released") {
				hold.state = "held";
				track(hold);
			}
			hold.judged = true;
			return {
				allowed: admitted === 1,
				...(reason > 0 && { limit: HEADROOM_LIMITS[reason - 1] }),
				heldUsd: fromMicros(held),
				inflight: others,
				...(wallet && { shortfallUsd: fromMicros(shortfall) }),
			};
		});
	// Chained, so a release waits for every round trip of this scope, including
	// an earlier one that timed out and may still write the field.
	const previous = hold.pending;
	hold.pending = Promise.all([previous, roundTrip.catch(() => undefined)]);
	return await roundTrip;
}

function usd(value: number): string {
	return `$${Math.max(0, value).toFixed(2)}`;
}

type AssertSpendHoldOptions = Omit<
	SpendHoldOptions,
	"estimateUsd" | "enforce"
> & {
	estimate: () => Promise<number | null>;
	/** Set by `assertSpendHold`. */
	holdsWait?: HoldsWait;
};

/** What `shadow` found out about a wallet's request, reported once at the end. */
interface ShadowOutcome {
	result: "admitted" | "shadow_rejected" | "shadow_cap_reached";
	reason: string;
	logFields: object;
}

interface HoldJudgement {
	/** What the request's wallet cannot cover of the estimate. */
	shortfallUsd?: number;
	shadow?: ShadowOutcome;
}

/** Refuses a wallet's request, unless its current wallet covers it. */
class WalletRefusal extends Error {
	public constructor(
		public readonly exception: HTTPException,
		public readonly limitType: OrgLimitType,
	) {
		super(exception.message);
	}
}

/** Client requests that `shadow` already reported as refused. */
const reportedRequests = new WeakSet();

/**
 * `enforce` refuses a request once, so `shadow` reports it once, whichever of
 * its hops (fallback models, search rounds) would have been refused first.
 */
function reportShadow(
	c: Pick<Context, "header">,
	outcome: ShadowOutcome | undefined,
): void {
	if (!outcome) {
		return;
	}
	const { result, reason, logFields } = outcome;
	if (result !== "admitted") {
		const request =
			getCurrentInflightScope() ?? requestLogContext.getStore() ?? c;
		if (reportedRequests.has(request)) {
			return;
		}
		reportedRequests.add(request);
		logger.info(
			result === "shadow_rejected"
				? "Org in-flight spend hold would reject (shadow)"
				: "Reached org spend cap would reject (shadow)",
			logFields,
		);
	}
	gatewaySpendHoldsTotal.inc({ result, reason });
}

/**
 * `checkSpendLimit` under a deadline: the check of a wallet that follows a
 * reservation must not wait for the Redis that the reservation gave up on.
 */
async function checkWalletCap(org: SpendCapOrg): Promise<SpendLimitResult> {
	try {
		return await withTimeout(
			checkSpendLimit(org, { record: false }),
			HOLD_TIMEOUT_MS,
			"cap check",
		);
	} catch (error) {
		logger.warn("Wallet cap check failed open", {
			organizationId: org.id,
			reason: String(error),
		});
		return { allowed: true };
	}
}

/**
 * Like `assertSpendLimit`, for a wallet that cannot cover its request: refuses
 * it with `enforce`, and returns what to report with `shadow`. A `knownCap` is
 * not read again: that read could fail open and lose a cap that is reached.
 */
async function judgeShortfall(
	c: Pick<Context, "header">,
	org: SpendCapOrg,
	shortfallUsd = 0,
	knownCap?: SpendLimitResult,
): Promise<ShadowOutcome | undefined> {
	if (shortfallUsd <= 0) {
		return undefined;
	}
	const mode = getSpendHoldMode();
	const { allowed, period, retryAfter } =
		knownCap ?? (await checkWalletCap(org));
	if (allowed) {
		return undefined;
	}
	if (mode === "enforce") {
		logger.info("Reached org spend cap rejected", {
			organizationId: org.id,
			limit: period,
		});
		throw new WalletRefusal(
			endUserLimitError(c, retryAfter),
			period === "daily" ? "spend_cap_daily" : "spend_cap_monthly",
		);
	}
	return {
		result: "shadow_cap_reached",
		reason: period ?? "",
		logFields: { organizationId: org.id, mode, limit: period },
	};
}

/**
 * What a wallet's hash holds, and the balance stored with it. Fail-open, like
 * the holds.
 */
async function sumWalletHolds(
	hash: Promise<Record<string, string>>,
	{ videos }: { videos: boolean },
): Promise<{
	heldUsd: Decimal;
	stored?: { balanceUsd: Decimal; expiresAt: number; version: number };
}> {
	try {
		const { balance, ...holds } = await hash;
		let heldUsd = new Decimal(0);
		for (const [field, value] of Object.entries(holds)) {
			const [micros, expiresAt] = value.split("|").map(Number);
			if ((videos || !isWalletVideoHold(field)) && expiresAt > Date.now()) {
				heldUsd = heldUsd.plus(new Decimal(micros).div(MICROS_PER_USD));
			}
		}
		if (!balance) {
			return { heldUsd };
		}
		const [micros, expiresAt, version] = balance.split("|").map(Number);
		const balanceUsd = new Decimal(micros).div(MICROS_PER_USD);
		return { heldUsd, stored: { balanceUsd, expiresAt, version } };
	} catch (error) {
		logger.error("Error reading wallet holds:", error as Error);
		return { heldUsd: new Decimal(0) };
	}
}

/**
 * USD that running and not yet billed requests hold of a wallet. A video's own
 * check reads the other videos from their jobs.
 */
export async function getWalletHeldUsd(
	walletId: string,
	options: { videos: boolean },
): Promise<Decimal> {
	const hash = redisClient.hgetall(walletHoldKey(walletId));
	return (await sumWalletHolds(hash, options)).heldUsd;
}

/** Whole micro-USD like the holds, so an exact fit is not lost to float error. */
function roundUsd(value: Decimal.Value): Decimal {
	return new Decimal(value).toDecimalPlaces(6);
}

/** How often a wallet's holds are read again until they fit its balance. */
const HOLDS_POLL_MS = 25;

/**
 * A request's one wait for the holds of its wallet: what all reads and pauses
 * have left, also when it is judged twice, and the last holds that were read.
 */
interface HoldsWait {
	leftMs: number;
	holds?: Record<string, string>;
}

/** The holds of a wallet, or the last ones read once the wait is over. */
async function readWalletHolds(
	walletId: string,
	wait: HoldsWait,
	until: number,
): Promise<Record<string, string>> {
	try {
		wait.holds = await withTimeout(
			redisClient.hgetall(walletHoldKey(walletId)),
			Math.max(0, until - Date.now()),
			"wallet read",
		);
	} catch (error) {
		if (!wait.holds || !(error instanceof SpendHoldTimeoutError)) {
			throw error;
		}
	}
	return wait.holds;
}

/**
 * What a wallet has left besides its holds, never more than its balance. Usage
 * is debited from the balance first and its holds end right after. In between, a
 * newer and lower balance already lacks a cost that is still held, or it was
 * refunded and lacks nothing. Where that decides over `neededUsd`, this waits
 * for the holds to follow. When they do not, they count as debited: like the
 * holds, that fails open.
 */
async function getWalletLeftUsd(
	walletId: string,
	wallet: HoldWallet | undefined,
	neededUsd: Decimal,
	wait: HoldsWait = { leftMs: HOLD_TIMEOUT_MS },
): Promise<Decimal> {
	const until = Date.now() + wait.leftMs;
	for (;;) {
		// Read after the balance, so a request that was billed in between left its
		// newer balance here.
		const { heldUsd, stored } = await sumWalletHolds(
			readWalletHolds(walletId, wait, until),
			{ videos: true },
		);
		wait.leftMs = Math.max(0, until - Date.now());
		const version = wallet ? walletVersion(wallet) : 0;
		let balance = roundUsd(wallet?.balance ?? 0);
		if (
			wallet &&
			stored &&
			stored.version > version &&
			stored.expiresAt > Date.now()
		) {
			balance = stored.balanceUsd;
		}
		const beforeDebit = Decimal.max(balance, stored?.balanceUsd ?? balance);
		const leftUsd = Decimal.min(balance, beforeDebit.minus(heldUsd));
		if (
			!stored ||
			stored.version >= version ||
			leftUsd.lessThan(neededUsd) ||
			balance.minus(heldUsd).greaterThanOrEqualTo(neededUsd) ||
			// One more pause must leave time to read, also for a second judgement.
			wait.leftMs < 2 * HOLDS_POLL_MS
		) {
			return Decimal.max(0, leftUsd);
		}
		await sleep(HOLDS_POLL_MS);
	}
}

/**
 * The wallet as it is now. With `shadow` a failed read must not end a request,
 * which then goes by the wallet it has.
 */
async function readCurrentWallet(
	wallet: HoldWallet,
): Promise<HoldWallet | undefined> {
	try {
		return await findWalletByIdFresh(wallet.id);
	} catch (error) {
		if (getSpendHoldMode() === "enforce") {
			throw error;
		}
		logger.error("Error reading the current wallet:", error as Error);
		return wallet;
	}
}

/**
 * A wallet's request that takes no hold is judged once a cap is reached, on
 * what the wallet has left now.
 */
async function judgeUnheldWallet(
	c: Pick<Context, "header">,
	{ org, wallet, estimate, holdsWait }: AssertSpendHoldOptions,
): Promise<HoldJudgement | undefined> {
	if (!wallet) {
		return undefined;
	}
	const cap = await checkWalletCap(org);
	if (cap.allowed) {
		return undefined;
	}
	let estimateUsd: number | null;
	try {
		estimateUsd = await withTimeout(estimate(), HOLD_TIMEOUT_MS, "estimate");
	} catch (error) {
		logger.warn("Wallet estimate failed open", {
			organizationId: org.id,
			reason: String(error),
		});
		return undefined;
	}
	const current = await readCurrentWallet(wallet);
	const neededUsd = roundUsd(estimateUsd ?? 0);
	const leftUsd = await getWalletLeftUsd(
		wallet.id,
		current,
		neededUsd,
		holdsWait,
	);
	const shortfallUsd = Decimal.max(0, neededUsd.minus(leftUsd)).toNumber();
	return {
		shortfallUsd,
		shadow: await judgeShortfall(c, org, shortfallUsd, cap),
	};
}

/**
 * Hold the current request's worst-case cost, rejecting with a retryable 429
 * when the org's running requests already use the headroom. A no-op when holds
 * are off, for enterprise orgs and trust tiers above the hold ceiling, without
 * an in-flight scope (the org limiter is off or bypassed), and on any error.
 * With a wallet, only what it cannot cover counts, and a cap that is already
 * reached rejects that too, held or not. The wallet may be cached, so one that
 * changed since then is judged again, and only the last judgement is reported.
 */
export async function assertSpendHold(
	c: Pick<Context, "header">,
	options: AssertSpendHoldOptions,
): Promise<void> {
	const { org, wallet } = options;
	if (!wallet) {
		await holdOrReject(c, options);
		return;
	}
	// Only caps limit a wallet's requests.
	if (
		getSpendHoldMode() === "off" ||
		!isSpendCapEnabled() ||
		!isCappedOrg(org)
	) {
		return;
	}
	try {
		await assertWalletHold(c, options, wallet);
	} catch (error) {
		if (!(error instanceof WalletRefusal)) {
			throw error;
		}
		// Not awaited: tracking must not delay the rejection (it never throws).
		void recordLimitHit({
			organizationId: org.id,
			limitType: error.limitType,
		});
		throw error.exception;
	}
}

/** Judges a wallet's request, and again if the wallet has changed since. */
async function assertWalletHold(
	c: Pick<Context, "header">,
	options: AssertSpendHoldOptions,
	wallet: HoldWallet,
): Promise<void> {
	const { org } = options;
	const request = { ...options, holdsWait: { leftMs: HOLD_TIMEOUT_MS } };
	let judged: HoldJudgement | undefined;
	let refusal: Error | undefined;
	try {
		judged = await holdOrReject(c, request);
		// Covered by a cached balance, so a reached cap needs the current one.
		if (!judged?.shortfallUsd && (await checkWalletCap(org)).allowed) {
			reportShadow(c, judged?.shadow);
			return;
		}
	} catch (error) {
		refusal = error as Error;
	}
	const current = await readCurrentWallet(wallet);
	if (current && walletVersion(current) > walletVersion(wallet)) {
		c.header("Retry-After", undefined);
		judged = await holdOrReject(c, { ...request, wallet: current });
	} else if (refusal) {
		throw refusal;
	}
	reportShadow(c, judged?.shadow);
}

/**
 * One judgement of a request, or nothing when it was not judged. Reports it,
 * except a wallet's with `shadow`, which can be judged again.
 */
async function holdOrReject(
	c: Pick<Context, "header">,
	options: AssertSpendHoldOptions,
): Promise<HoldJudgement | undefined> {
	const mode = getSpendHoldMode();
	const { org, wallet } = options;
	if (mode === "off" || org.plan === "enterprise") {
		return undefined;
	}
	const scope = getCurrentInflightScope();
	const resolveTier = scope?.resolveTier;
	// Pay-as-you-go orgs only: Dev and Chat plans spend a fixed plan pool with
	// its own caps, and enterprise is exempt.
	if (
		!scope ||
		!resolveTier ||
		scope.planClass !== "regular" ||
		scope.isEnterprise ||
		scope.closed ||
		scope.organizationId !== org.id ||
		scope.spendHold?.state === "released"
	) {
		return await judgeUnheldWallet(c, options);
	}

	let result: SpendHoldResult | undefined;
	let estimateUsd: number | null = null;
	try {
		// Earlier gates may not have resolved the tier yet; bound it like the rest.
		const tier = await withTimeout(
			resolveTier(),
			HOLD_TIMEOUT_MS,
			"tier lookup",
		);
		if (tier.tier <= getSpendHoldMaxTier()) {
			// A slow price or discount lookup must not hold the request up either.
			estimateUsd = await withTimeout(
				options.estimate(),
				HOLD_TIMEOUT_MS,
				"estimate",
			);
			if (estimateUsd === null) {
				gatewaySpendHoldsTotal.inc({ result: "skipped", reason: "" });
				return undefined;
			}
			// One round trip under a deadline; one that lands after it is still
			// tracked and released with the scope.
			result = await withTimeout(
				reserveScopeSpend(scope, tier, {
					...options,
					estimateUsd,
					enforce: mode === "enforce",
				}),
				HOLD_TIMEOUT_MS,
				"reservation",
			);
		}
	} catch (error) {
		gatewaySpendHoldsTotal.inc({ result: "fail_open", reason: "" });
		// A latency spike would otherwise log an error for every request.
		if (error instanceof SpendHoldTimeoutError) {
			logger.warn("In-flight spend hold failed open", {
				organizationId: org.id,
				reason: error.message,
			});
		} else {
			logger.error("Error reserving in-flight spend:", error as Error);
		}
		return undefined;
	}
	if (!result || estimateUsd === null) {
		return await judgeUnheldWallet(c, options);
	}

	const reason = result.limit ?? "";
	const logFields = {
		organizationId: org.id,
		mode,
		limit: result.limit,
		estimateUsd,
		heldUsd: result.heldUsd,
		inflight: result.inflight,
		availableCreditsUsd: options.availableCreditsUsd,
	};
	if (result.allowed) {
		const { shortfallUsd } = result;
		if (wallet && mode === "shadow") {
			return {
				shortfallUsd,
				shadow: (await judgeShortfall(c, org, shortfallUsd)) ?? {
					result: result.limit ? "shadow_rejected" : "admitted",
					reason,
					logFields,
				},
			};
		}
		if (result.limit) {
			gatewaySpendHoldsTotal.inc({ result: "shadow_rejected", reason });
			logger.info("Org in-flight spend hold would reject (shadow)", logFields);
		} else {
			gatewaySpendHoldsTotal.inc({ result: "admitted", reason });
		}
		await judgeShortfall(c, org, shortfallUsd);
		return { shortfallUsd };
	}

	gatewaySpendHoldsTotal.inc({ result: "rejected", reason });
	logger.info("Org in-flight spend hold rejected", logFields);
	const limitType =
		result.limit === "daily"
			? "spend_cap_daily"
			: result.limit === "monthly"
				? "spend_cap_monthly"
				: "inflight_spend";
	if (wallet) {
		throw new WalletRefusal(
			endUserLimitError(c, SPEND_HOLD_RETRY_AFTER_SECONDS),
			limitType,
		);
	}
	// Not awaited: tracking must not delay the rejection (it never throws).
	void recordLimitHit({ organizationId: org.id, limitType });
	c.header("Retry-After", String(SPEND_HOLD_RETRY_AFTER_SECONDS));
	const room =
		result.limit === "daily" || result.limit === "monthly"
			? `its remaining ${result.limit} spend limit`
			: `its ${usd(options.availableCreditsUsd ?? 0)} credit balance`;
	throw new HTTPException(429, {
		message: `Organization ${org.id} has ${result.inflight} running request(s) that may cost up to ${usd(result.heldUsd)}, and this request may cost up to ${usd(estimateUsd)}; together they exceed ${room}. Retry when running requests finish, lower max_tokens, or add credits.`,
	});
}

/** Test hook: forget this pod's live holds and stop the renewal timer. */
export function resetSpendHoldsForTests(): void {
	liveHolds.clear();
	gatewaySpendHoldsActive.set(0);
	if (renewTimer) {
		clearInterval(renewTimer);
		renewTimer = undefined;
	}
}

/** Test hook: renew this pod's live holds now. */
export function renewSpendHoldsForTests(): void {
	renewLiveHolds();
}

/** Test hook: the Lua scripts, for running them against a real Redis. */
export const spendHoldScripts = {
	reserve: RESERVE_SPEND_HOLD,
	renew: RENEW_SPEND_HOLD,
};
