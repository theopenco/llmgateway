import { countActiveVideoJobs } from "@/lib/active-video-jobs.js";
import {
	isDetachedInternalRequest,
	isInternalApiOrigin,
} from "@/lib/api-origin.js";
import { findOrganizationCachedById } from "@/lib/cached-queries.js";
import {
	buildAnthropicErrorBody,
	buildOpenAIErrorBody,
} from "@/lib/error-response.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import {
	acquireMediaSlot,
	createInflightScope,
	type InflightScope,
	releaseInflightScope,
	renderConcurrencyLimit,
	runInInflightScope,
} from "@/lib/inflight-scope.js";
import {
	acquireOrgInflightSlot,
	checkEndCustomerRateLimit,
	checkOrgRateLimit,
	findEndCustomerIdForToken,
	getMediaInflightClass,
	getOrganizationLifetimeSpend,
	getOrgInflightLimit,
	getOrgSpendTier,
	getPlanClass,
	getWindowSeconds,
	INFLIGHT_LIMITED_KEYS,
	IP_RESTRICTION_DENIED,
	isClientIpDeniedForToken,
	isOrgRateLimitEnabled,
	resolveOrganizationIdForToken,
	resolvePathRateLimit,
	type PlanClass,
	type ResolvedSpendTier,
} from "@/lib/org-rate-limit.js";
import { getRateLimitHeaders } from "@/lib/rate-limit-headers.js";
import { runWithResponseCleanup } from "@/lib/response-cleanup.js";

import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";

import type { ServerTypes } from "@/vars.js";
import type { Context, Next } from "hono";

function errorResponse(
	c: Context<ServerTypes>,
	status: 403 | 429,
	message: string,
	headers?: Record<string, string>,
) {
	if (c.req.path.startsWith("/v1/messages")) {
		return c.json(
			buildAnthropicErrorBody({ message, status }),
			status,
			headers,
		);
	}
	return c.json(buildOpenAIErrorBody({ message, status }), status, headers);
}

function rateLimited(
	c: Context<ServerTypes>,
	limit: number,
	retryAfterSeconds: number | undefined,
) {
	const retryAfter = retryAfterSeconds ?? 60;
	return errorResponse(
		c,
		429,
		`Rate limit exceeded for ${c.req.path}. Please retry after ${retryAfter} seconds.`,
		{
			"Retry-After": String(retryAfter),
			...getRateLimitHeaders({
				limit,
				remaining: 0,
				reset: retryAfter,
				window: getWindowSeconds(),
			}),
		},
	);
}

/**
 * Per-organization rate and concurrency limiting middleware for the gateway.
 *
 * Two limit families are enforced from one token → org resolution:
 *
 * Per-path RPM (sliding window):
 * - Only `/v1/*` endpoints with a configured limit are throttled; other paths
 *   (health, metrics, docs, mcp/oauth) pass through.
 * - Enterprise organizations are exempt.
 * - Dev ("devpass") and chat plan orgs get their own, much tighter per-path
 *   limits and are not eligible for the spend-tier multiplier.
 * - Regular (pay-as-you-go) org limits scale with their lifetime spend tier.
 *
 * In-flight concurrency (fleet-wide, inference endpoints only):
 * - One budget per org across all inference POSTs; a slot is held for the
 *   response's full lifetime (including streaming) and released on close.
 * - Image and video generation also hold a slot in a per-class budget; video
 *   jobs still running upstream count against it.
 * - Regular (pay-as-you-go) org ceilings scale with the trust tier; dev and
 *   chat plans stay on a flat, tight limit.
 * - Enterprise organizations are NOT exempt — they get an elevated ceiling.
 * - Over-limit requests get a retryable 429 with `Retry-After: 1`.
 *
 * Requests without a resolvable API token are passed through so the
 * downstream handler can return the appropriate auth error.
 */
export async function orgRateLimitMiddleware(
	c: Context<ServerTypes>,
	next: Next,
) {
	if (!isOrgRateLimitEnabled()) {
		return await next();
	}

	// Trusted internal forwards (e.g. images/responses/messages handlers calling
	// `/v1/chat/completions`) already counted against their own endpoint budget;
	// don't double-count them against the forwarded endpoint's bucket. Detected
	// via the internal api-origin token those handlers stamp on the hop. A
	// detached hop (a background response) outlives its caller's in-flight slot,
	// so it still takes one below.
	const detached = isDetachedInternalRequest(c);
	if (isInternalApiOrigin(c) && !detached) {
		return await next();
	}

	const config = resolvePathRateLimit(c.req.path, c.req.method);
	if (!config) {
		return await next();
	}

	const token = parseApiToken(c);
	if (!token) {
		return await next();
	}

	const organizationId = await resolveOrganizationIdForToken(token);
	if (!organizationId) {
		return await next();
	}

	// Handlers refuse it with the same 403; refusing here keeps a leaked,
	// IP-restricted key from spending the organization's buckets.
	if (
		await isClientIpDeniedForToken(
			token,
			organizationId,
			getClientIpFromRequest(c),
		)
	) {
		return errorResponse(c, 403, IP_RESTRICTION_DENIED);
	}

	// Use the cached-only lookup: the enterprise check needs `plan`, not fresh
	// credits, so this stays a Redis cache hit even for zero-credit orgs (which
	// findOrganizationById would otherwise refetch from Postgres every request).
	const organization = await findOrganizationCachedById(organizationId);
	if (!organization) {
		return await next();
	}

	const isEnterprise = organization.plan === "enterprise";
	const planClass = getPlanClass(organization);

	// Enterprise organizations are excluded from the per-path RPM limits, but
	// still get the (elevated) in-flight concurrency check below — unbounded
	// concurrency from a single tenant can exhaust shared gateway capacity
	// regardless of plan.
	if (!isEnterprise && !detached) {
		// Only regular (pay-as-you-go) orgs get a spend-tier boost; dev/chat plans
		// stay on their flat, tight limit.
		const getMultiplier = async () => {
			if (planClass !== "regular") {
				return 1;
			}
			const lifetimeSpend = await getOrganizationLifetimeSpend(organizationId);
			return getOrgSpendTier(organization, lifetimeSpend).rpmMultiplier;
		};

		// An end customer spends only a share of the budget first, so one end
		// user cannot lock out the developer and its other end users.
		const endCustomerId = await findEndCustomerIdForToken(token);
		if (endCustomerId) {
			const perCustomer = await checkEndCustomerRateLimit(
				endCustomerId,
				config,
				planClass,
				getMultiplier,
			);
			if (!perCustomer.allowed) {
				return rateLimited(c, perCustomer.limit, perCustomer.retryAfter);
			}
		}

		const result = await checkOrgRateLimit(
			organizationId,
			config,
			planClass,
			getMultiplier,
		);

		if (!result.allowed) {
			return rateLimited(c, result.limit, result.retryAfter);
		}

		// Surface the remaining request budget on successful responses too, so
		// clients can self-throttle before ever hitting a 429. `limit` is 0 on
		// the disabled/error bypass paths, where there is nothing to report.
		if (result.limit > 0) {
			for (const [header, value] of Object.entries(
				getRateLimitHeaders({
					limit: result.limit,
					remaining: result.remaining,
					reset: getWindowSeconds(),
					window: getWindowSeconds(),
				}),
			)) {
				c.header(header, value);
			}
		}
	}

	// Per-org fleet-wide in-flight concurrency limit: one budget across all
	// inference endpoints, since those are the requests that hold connections
	// open for the duration of a model call. Unlike the RPM window, a slot is
	// released when the response settles, so the count tracks live concurrency
	// (Little's law: it binds throughput × duration, which RPM alone cannot).
	// Image and video generation also take a slot in their own, much tighter
	// budget: they are expensive per request, so a small balance must not fan
	// out into many of them before billing catches up. Regular (PAYG) orgs get
	// trust-tier-elevated ceilings, resolved lazily only once the org reaches
	// the tier-0 base; dev/chat/enterprise stay flat.
	if (c.req.method === "POST" && INFLIGHT_LIMITED_KEYS.has(config.key)) {
		const mediaClass = getMediaInflightClass(config.key);
		const { scope, resolveTier } = createOrgInflightScope(
			organizationId,
			organization,
			planClass,
			config.key,
		);

		const baseLimit = getOrgInflightLimit(planClass, isEnterprise);
		const acquisition = await acquireOrgInflightSlot(
			organizationId,
			baseLimit,
			async () => {
				if (isEnterprise || planClass !== "regular") {
					return baseLimit;
				}
				return (await resolveTier()).inflightLimit;
			},
			config.key,
		);
		if (!acquisition.allowed) {
			return renderConcurrencyLimit(c, acquisition.limit);
		}
		if (acquisition.release) {
			scope.releases.push(acquisition.release);
		}

		if (mediaClass) {
			// A video submission returns once the job is queued; its job keeps
			// running upstream and still counts against the video budget.
			const media = await acquireMediaSlot(
				scope,
				mediaClass,
				mediaClass === "videos"
					? async () => await countActiveVideoJobs(organizationId)
					: undefined,
			);
			if (!media.allowed) {
				releaseInflightScope(scope);
				return renderConcurrencyLimit(c, media.limit, mediaClass);
			}
		}

		return await runWithResponseCleanup(
			c,
			async () => await runInInflightScope(scope, next),
			() => releaseInflightScope(scope),
		);
	}

	return await next();
}

/**
 * Built outside `orgRateLimitMiddleware` on purpose: the scope lives in
 * AsyncLocalStorage, so sockets and timers opened during the request keep it
 * reachable after the response ends. A closure created inside the middleware
 * would share its context with `next`, which reaches the whole Hono context,
 * and pin every request body that way.
 */
function createOrgInflightScope(
	organizationId: string,
	organization: CachedOrganization,
	planClass: PlanClass,
	endpointKey: string,
): { scope: InflightScope; resolveTier: () => Promise<ResolvedSpendTier> } {
	let tierPromise: Promise<ResolvedSpendTier> | undefined;
	const resolveTier = async () => {
		tierPromise ??= getOrganizationLifetimeSpend(organizationId).then(
			(lifetimeSpend) => getOrgSpendTier(organization, lifetimeSpend),
		);
		return await tierPromise;
	};
	const scope = createInflightScope({
		organizationId,
		endpointKey,
		planClass,
		isEnterprise: organization.plan === "enterprise",
		resolveTier,
	});
	return { scope, resolveTier };
}

type CachedOrganization = NonNullable<
	Awaited<ReturnType<typeof findOrganizationCachedById>>
>;
