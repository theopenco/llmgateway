import { randomUUID } from "node:crypto";

import { isUsableApiKeyRecord } from "@/mcp/oauth.js";

import { recordLimitHit } from "@llmgateway/actions";
import { redisClient, swrWrap } from "@llmgateway/cache";
import {
	and,
	cdb,
	eq,
	getTableName,
	inArray,
	sql,
	project as projectTable,
	projectHourlyStats,
	transaction as transactionTable,
	REFUND_TRANSACTION_TYPES,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	baseLimitEnvVar,
	getBaseLimit,
	getMediaInflightClass,
	getOrgInflightLimit,
	getOrgInflightStaleSeconds,
	getOrgMediaInflightLimit,
	getOrgSpendTier,
	getPlanClass,
	getRateLimitEnvNumber,
	getTierMediaInflightLimit,
	INFLIGHT_LIMITED_KEYS,
	isOrgRateLimitEnabled,
	orgInflightKey,
	orgMediaInflightKey,
	PATH_RATE_LIMITS,
	resolvePathRateLimit,
	type MediaInflightClass,
	type PathRateLimitConfig,
	type PlanClass,
	type ResolvedSpendTier,
} from "@llmgateway/shared";
import { isIpAllowedByIamRules } from "@llmgateway/shared/client-ip";

import { findApiKeyByToken, findProjectById } from "./cached-queries.js";
import { findRequestIamRules } from "./iam.js";
import {
	admitSortedSetEntry,
	checkAndAddSlidingWindow,
} from "./rate-limit-windows.js";

import type { Context } from "hono";

/**
 * Per-organization, per-path rate limiting for the gateway.
 *
 * The pure ladder/config (`PATH_RATE_LIMITS`, plan classes, the spend-tier
 * ladder, and `getOrgSpendTier`) lives in `@llmgateway/shared` so the API can
 * display the same limits in the dashboard. This module keeps the gateway-only
 * side effects: the sliding-window Redis counter and the cached lifetime-spend
 * aggregation used to resolve an org's tier on the hot path.
 */

// Re-export the shared pure helpers so existing gateway/middleware/test imports
// keep resolving from this module.
export {
	baseLimitEnvVar,
	getBaseLimit,
	getMediaInflightClass,
	getOrgInflightLimit,
	getOrgMediaInflightLimit,
	getOrgSpendTier,
	getTierMediaInflightLimit,
	getPlanClass,
	INFLIGHT_LIMITED_KEYS,
	PATH_RATE_LIMITS,
	resolvePathRateLimit,
};
export type {
	MediaInflightClass,
	PathRateLimitConfig,
	PlanClass,
	ResolvedSpendTier,
};

// isOrgRateLimitEnabled moved to @llmgateway/shared so the API's limits
// display honors the same switch as enforcement; re-exported for imports.
export { isOrgRateLimitEnabled };

/** The sliding window size in seconds (shared across paths). */
export function getWindowSeconds(): number {
	return getRateLimitEnvNumber("GATEWAY_RATE_LIMIT_WINDOW_SECONDS", 60);
}

// Request contexts passed to their handler without counting against the
// org's buckets, so their rejection logs can be sampled. Keyed by context:
// body limits replace `c.req.raw`.
const uncountedRequests = new WeakSet<Context>();

export function markUncountedRequest(c: Context): void {
	uncountedRequests.add(c);
}

export function isUncountedRequest(c: Context): boolean {
	return uncountedRequests.has(c);
}

type CachedApiKey = NonNullable<Awaited<ReturnType<typeof findApiKeyByToken>>>;
type CachedProject = Awaited<ReturnType<typeof findProjectById>>;

/**
 * Whether requests with this key count against its organization's buckets.
 * Downstream handlers reject the rest, and counting them would let anyone
 * holding one throttle the org's valid keys.
 */
export function countsAgainstOrgLimits(
	apiKey: CachedApiKey,
	project: CachedProject,
): project is NonNullable<CachedProject> {
	// Inactive, revoked and expired keys.
	if (!isUsableApiKeyRecord(apiKey)) {
		return false;
	}
	// End-user sessions that can no longer serve requests (expired, or frozen
	// wallet/customer/project). Mirrors the checks in lib/end-user-session.ts.
	const session = apiKey.endUserSession;
	if (
		session &&
		(new Date(session.expiresAt).getTime() < Date.now() ||
			session.walletStatus !== "active" ||
			session.endCustomerStatus !== "active" ||
			session.projectStatus !== "active")
	) {
		return false;
	}
	// Keys of archived projects stay "active" in the DB.
	return !!project && project.status !== "deleted";
}

/**
 * Resolve the organization id for an API token via the cached
 * token -> api key -> project -> organization chain. Returns `null` when the
 * token cannot be resolved or does not count against the org's buckets (the
 * downstream handler will reject it).
 */
export async function resolveOrganizationIdForToken(
	token: string,
): Promise<string | null> {
	const apiKey = await findApiKeyByToken(token);
	if (!apiKey || !isUsableApiKeyRecord(apiKey)) {
		return null;
	}
	const project = await findProjectById(apiKey.projectId);
	return countsAgainstOrgLimits(apiKey, project)
		? project.organizationId
		: null;
}

/**
 * Whether the key's IAM IP rules refuse this client. Handlers refuse it (or
 * list no models) anyway; checked before the org bucket so a leaked,
 * IP-restricted key cannot spend the organization's budget.
 */
export async function isClientIpDeniedForToken(
	token: string,
	organizationId: string,
	clientIp: string | undefined,
): Promise<boolean> {
	const apiKey = await findApiKeyByToken(token);
	if (!apiKey || apiKey.endUserSession) {
		return false;
	}
	const rules = await findRequestIamRules(apiKey, organizationId);
	return [rules.team, rules.member, rules.key].some(
		(set) => !isIpAllowedByIamRules(set, clientIp),
	);
}

/** The end customer an end-user session token serves, if it is one. */
export async function findEndCustomerIdForToken(
	token: string,
): Promise<string | undefined> {
	return (await findApiKeyByToken(token))?.endUserSession?.endCustomerId;
}

/**
 * One end customer may use at most this share of the organization's per-path
 * budget, so an end user holding a session cannot lock out the developer and
 * its other end users.
 */
function getEndCustomerShare(): number {
	return getRateLimitEnvNumber("GATEWAY_END_CUSTOMER_RPM_SHARE", 0.25);
}

/**
 * Per-end-customer sliding window, checked before the org bucket: a share of
 * the org's effective limit, spend-tier multiplier included.
 */
export async function checkEndCustomerRateLimit(
	endCustomerId: string,
	config: PathRateLimitConfig,
	planClass: PlanClass,
	getMultiplier: () => Promise<number>,
): Promise<RateLimitResult> {
	const baseLimit = getBaseLimit(config, planClass);
	if (baseLimit <= 0) {
		return { allowed: true, remaining: 0, limit: 0 };
	}
	try {
		const multiplier = await getMultiplier();
		const limit = Math.max(
			1,
			Math.floor(baseLimit * multiplier * getEndCustomerShare()),
		);
		const now = Date.now();
		const { allowed, currentCount, retryAfter } =
			await checkAndAddSlidingWindow(
				`rate_limit:end_customer_path:${endCustomerId}:${config.key}`,
				getWindowSeconds(),
				limit,
				now,
				`${now}:${randomUUID()}`,
			);
		return allowed
			? { allowed, remaining: Math.max(0, limit - currentCount - 1), limit }
			: { allowed, retryAfter, remaining: 0, limit };
	} catch (error) {
		logger.error("Error checking end-customer rate limit:", error as Error);
		return { allowed: true, remaining: 0, limit: 0 };
	}
}

const projectHourlyStatsTableName = getTableName(projectHourlyStats);
const transactionTableName = getTableName(transactionTable);

/**
 * Tier-qualifying lifetime spend (USD) for an organization: usage aggregated
 * from hourly project stats MINUS every completed refund, floored at 0. The
 * deduction is what stops a fraudster from buying a higher tier with usage
 * paid for by a later-refunded (e.g. stolen-card) top-up — refunded money
 * must not raise RPM multipliers, spend caps, or top-up allowances.
 *
 * Uses the standard swrWrap + cdb layers, but with PINNED fixed-TTL Drizzle
 * cache entries (`autoInvalidate: false`, `GATEWAY_RATE_LIMIT_SPEND_CACHE_SECONDS`,
 * default 900s) instead of the default short auto-invalidating ones: the tier
 * aggregate is coarse and does not need to reflect writes instantly, and a
 * short TTL would re-run the full SUMs at gateway throughput. swrWrap adds
 * in-flight coalescing (concurrent requests share one aggregate query at each
 * expiry instead of stampeding) and the stale mirror as a Postgres-outage
 * fallback.
 */
export async function getOrganizationLifetimeSpend(
	organizationId: string,
): Promise<number> {
	try {
		return await loadOrganizationLifetimeSpend(organizationId);
	} catch (error) {
		// Never let a spend-lookup failure break a request: fall back to the
		// base tier (multiplier 1), which still applies the generous default
		// per-path limit.
		logger.error(
			"Error resolving organization lifetime spend for rate limiting:",
			error as Error,
		);
		return 0;
	}
}

/** {@link getOrganizationLifetimeSpend} without the fallback: throws on failure. */
export async function loadOrganizationLifetimeSpend(
	organizationId: string,
): Promise<number> {
	const ttl = Math.max(
		1,
		getRateLimitEnvNumber("GATEWAY_RATE_LIMIT_SPEND_CACHE_SECONDS", 900),
	);
	return await swrWrap(
		`orgSpend:${organizationId}`,
		[projectHourlyStatsTableName, transactionTableName],
		async () => {
			const [usageRows, refundRows] = await Promise.all([
				// creditsCost, NOT cost: only credits-billed usage qualifies. Total
				// `cost` includes BYOK usage, which the spend caps don't bound —
				// counting it would let free/stolen-provider-key traffic buy top
				// tiers in a day.
				cdb
					.select({
						total: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`,
					})
					.from(projectHourlyStats)
					.innerJoin(
						projectTable,
						eq(projectHourlyStats.projectId, projectTable.id),
					)
					.where(eq(projectTable.organizationId, organizationId))
					.$withCache({
						tag: `org-spend:${organizationId}`,
						autoInvalidate: false,
						config: { ex: ttl },
					}),
				// Refund `amount` is the positive gross USD given back. Both refund
				// types count: plan usage is served on platform credentials, so it
				// lands in `creditsCost` above and raises the tier just like a
				// top-up, and a refunded plan must give that tier back.
				cdb
					.select({
						total: sql<string>`COALESCE(SUM(CAST(${transactionTable.amount} AS NUMERIC)), 0)`,
					})
					.from(transactionTable)
					.where(
						and(
							eq(transactionTable.organizationId, organizationId),
							inArray(transactionTable.type, [...REFUND_TRANSACTION_TYPES]),
							eq(transactionTable.status, "completed"),
						),
					)
					.$withCache({
						tag: `org-spend-refunds:${organizationId}`,
						autoInvalidate: false,
						config: { ex: ttl },
					}),
			]);

			const usage = Number(usageRows[0]?.total ?? "0") || 0;
			const refunded = Number(refundRows[0]?.total ?? "0") || 0;
			return Math.max(0, usage - refunded);
		},
	);
}

export interface RateLimitResult {
	allowed: boolean;
	retryAfter?: number;
	remaining: number;
	limit: number;
}

/**
 * Check (and record) a request against an organization's per-path rate limit
 * using a Redis sliding window. Mirrors the free-model limiter: on any Redis
 * error the request is allowed so that limiter outages never block traffic.
 *
 * The base limit depends on the org's `planClass` (dev/chat plans are much
 * tighter) and is scaled by the spend-tier multiplier from `getMultiplier`.
 */
export async function checkOrgRateLimit(
	organizationId: string,
	config: PathRateLimitConfig,
	planClass: PlanClass,
	getMultiplier: () => Promise<number>,
): Promise<RateLimitResult> {
	const baseLimit = getBaseLimit(config, planClass);

	// A non-positive base limit means the path is effectively unlimited (e.g. an
	// operator set the override to 0). Skip enforcement.
	if (baseLimit <= 0) {
		return { allowed: true, remaining: 0, limit: 0 };
	}

	const window = getWindowSeconds();
	const key = `rate_limit:org_path:${organizationId}:${config.key}`;

	try {
		// Resolve the tier eagerly (it is cached, and the spend-cap check reads
		// the same entry) so the advertised limit is always the effective one.
		const multiplier = await getMultiplier();
		const limit = Math.floor(baseLimit * multiplier);

		const now = Date.now();
		const member = `${now}:${randomUUID()}`;
		const { allowed, currentCount, retryAfter } =
			await checkAndAddSlidingWindow(key, window, limit, now, member);

		if (!allowed) {
			logger.info("Org rate limit exceeded", {
				organizationId,
				path: config.key,
				planClass,
				currentCount,
				limit,
				multiplier,
				retryAfter,
			});

			await recordLimitHit({
				organizationId,
				limitType: "rpm",
				endpointKey: config.key,
			});

			return { allowed: false, retryAfter, remaining: 0, limit };
		}

		return {
			allowed: true,
			remaining: Math.max(0, limit - currentCount - 1),
			limit,
		};
	} catch (error) {
		logger.error("Error checking org rate limit:", error as Error);
		// Fail open so Redis issues never block users. `limit: 0` marks the
		// result as unenforced, so the middleware does not advertise a
		// zero-remaining budget for a limit that was never actually checked.
		return { allowed: true, remaining: 0, limit: 0 };
	}
}

export interface InflightAcquisition {
	allowed: boolean;
	limit: number;
	/** Releases the held slot; present only when a slot was actually taken. */
	release?: () => void;
}

/**
 * Acquire one slot in the organization's fleet-wide in-flight inference
 * budget, backed by a Redis sorted set of active request slots. Unlike the
 * sliding-window RPM counter, entries are removed when the response settles
 * (via the returned `release`), so the count tracks live concurrency rather
 * than request rate.
 *
 * Slots whose score is older than the stale window are reaped on every
 * acquisition: a pod that crashed mid-stream never calls `release`, and
 * without reaping its phantom slots would throttle the org forever. The
 * window sits above the longest legitimate request, so a legit long-runner
 * at worst frees its slot early — erring permissive, never restrictive.
 *
 * `getMaxLimit` is resolved lazily, mirroring `checkOrgRateLimit`'s spend-tier
 * multiplier: under `baseLimit` the request is admitted without it, so the
 * (cached but still extra) tier lookup only runs once an org is actually at
 * its base. Tiers can only raise the limit, so under-base admits are always
 * correct.
 *
 * With `mediaClass` the slot is taken in that class's separate budget.
 * `getOccupied` (must not throw) counts work running outside the sorted set,
 * such as video jobs whose submission already returned. It is read only after
 * the slot is held: a submission writes its job row before releasing its
 * slot, so every running job is seen in one of the two and none slips
 * through between the read and the admission.
 *
 * A resolved tier ceiling of 0 disables the budget, like a 0 base.
 *
 * Mirrors `checkOrgRateLimit`'s failure policy: any Redis error fails open so
 * limiter outages never block traffic.
 */
export async function acquireOrgInflightSlot(
	organizationId: string,
	baseLimit: number,
	getMaxLimit: () => Promise<number>,
	endpointKey: string,
	options: {
		mediaClass?: MediaInflightClass;
		getOccupied?: () => Promise<number>;
	} = {},
): Promise<InflightAcquisition> {
	// A non-positive limit means concurrency is unlimited for this org class
	// (e.g. an operator set the override to 0). Skip enforcement.
	if (baseLimit <= 0) {
		return { allowed: true, limit: 0 };
	}

	const { mediaClass, getOccupied } = options;
	const key = mediaClass
		? orgMediaInflightKey(organizationId, mediaClass)
		: orgInflightKey(organizationId);
	const staleSeconds = getOrgInflightStaleSeconds();

	// The release below runs in the response-close/finally context, where a
	// bare command can wedge ioredis's auto-pipelining (the queued command's
	// flush is never scheduled, silently hanging every later command on the
	// shared client), so it uses an explicit pipeline().
	try {
		const now = Date.now();
		const member = `${now}:${randomUUID()}`;
		// The expire is a safety net: if every holder crashes, the whole key
		// expires once no acquisition refreshes it, instead of lingering until
		// the next reap.
		const admit = (ceiling: number) =>
			admitSortedSetEntry(key, {
				// eslint-disable-next-line no-mixed-operators
				trimBefore: now - staleSeconds * 1000,
				limit: ceiling,
				score: now,
				member,
				ttlSeconds: staleSeconds,
			});

		let limit = baseLimit;
		let tierResolved = false;
		// Only resolve the tier-elevated ceiling (an extra cached lookup) once
		// the base limit is reached; below it the request is admitted without it.
		// Returns false when the tier disables the budget.
		const raiseToTier = async () => {
			tierResolved = true;
			const max = await getMaxLimit();
			if (max <= 0) {
				return false;
			}
			limit = Math.max(baseLimit, max);
			return true;
		};

		let admission = await admit(baseLimit);
		if (!admission.allowed) {
			if (!(await raiseToTier())) {
				return { allowed: true, limit: 0 };
			}
			if (limit > baseLimit) {
				admission = await admit(limit);
			}
		}

		const reject = async (currentCount: number, occupied = 0) => {
			logger.info("Org inflight limit exceeded", {
				organizationId,
				endpointKey,
				mediaClass,
				currentCount,
				occupied,
				limit,
			});
			await recordLimitHit({
				organizationId,
				limitType: "concurrency",
				endpointKey,
			});
			return { allowed: false, limit };
		};

		if (!admission.allowed) {
			return await reject(admission.currentCount);
		}

		const release = () => {
			redisClient
				.pipeline()
				.zrem(key, member)
				.exec()
				.catch((error: unknown) => {
					logger.error("Error releasing org inflight slot:", error as Error);
				});
		};

		if (getOccupied) {
			const occupied = await getOccupied();
			const total = occupied + admission.currentCount + 1;
			if (total > limit && !tierResolved && !(await raiseToTier())) {
				return { allowed: true, limit: 0, release };
			}
			if (total > limit) {
				release();
				return await reject(admission.currentCount, occupied);
			}
		}

		return { allowed: true, limit, release };
	} catch (error) {
		logger.error("Error acquiring org inflight slot:", error as Error);
		// Fail open so Redis issues never block users.
		return { allowed: true, limit: baseLimit };
	}
}
