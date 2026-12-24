import { AsyncLocalStorage } from "node:async_hooks";

import { gatewayRequestsShedTotal } from "@llmgateway/instrumentation";

import {
	buildAnthropicErrorBody,
	buildOpenAIErrorBody,
} from "./error-response.js";
import {
	acquireOrgInflightSlot,
	getOrgMediaInflightLimit,
	getTierMediaInflightLimit,
	type InflightAcquisition,
	type MediaInflightClass,
	type PlanClass,
	type ResolvedSpendTier,
} from "./org-rate-limit.js";
import { getRateLimitHeaders } from "./rate-limit-headers.js";

import type { WalletOwner } from "@llmgateway/actions";
import type { Context } from "hono";

/**
 * Concurrency slots one inference request holds, set up by the org rate
 * limiter. Trusted internal hops (messages/responses/images to chat
 * completions) run in their caller's scope, so a slot taken deep in a handler
 * is released with the outer response and never taken twice.
 *
 * Sockets and timers opened during the request keep the scope reachable after
 * the response ends, so it must never reference the request itself.
 */
export interface InflightScope {
	organizationId: string;
	endpointKey: string;
	planClass: PlanClass;
	isEnterprise: boolean;
	/** Cleared on release; a released scope uses the base ceilings. */
	resolveTier?: () => Promise<ResolvedSpendTier>;
	held: Set<MediaInflightClass>;
	releases: Array<() => void>;
	closed: boolean;
	/** The scope's in-flight spend hold, once one is taken. */
	spendHold?: ScopeSpendHold;
}

/**
 * One in-flight spend hold per scope (see spend-reservation.ts). `pending` is
 * the latest reservation round trip; a release waits for it, so a hold
 * written after the response closed is still deleted.
 */
export interface ScopeSpendHold {
	key: string;
	field: string;
	state: "reserving" | "held" | "released";
	pending?: Promise<unknown>;
	/** Epoch ms the hold was created; bounds how long it may be renewed. */
	createdAt: number;
	/** The end-user wallet that pays; `key` then holds only what it cannot. */
	wallet?: WalletOwner;
	/** Whether the wallet's holds were read for this request. */
	judged: boolean;
	/** The logs whose cost is held apart from this request's estimate. */
	heldLogIds: Set<string>;
}

const storage = new AsyncLocalStorage<InflightScope>();

export function createInflightScope(
	scope: Omit<InflightScope, "held" | "releases" | "closed" | "resolveTier"> & {
		resolveTier: () => Promise<ResolvedSpendTier>;
	},
): InflightScope {
	return { ...scope, held: new Set(), releases: [], closed: false };
}

export async function runInInflightScope<T>(
	scope: InflightScope,
	fn: () => Promise<T>,
): Promise<T> {
	return await storage.run(scope, fn);
}

/** The in-flight scope of the current request, if the org limiter set one. */
export function getCurrentInflightScope(): InflightScope | undefined {
	return storage.getStore();
}

export function releaseInflightScope(scope: InflightScope): void {
	scope.closed = true;
	scope.resolveTier = undefined;
	for (const release of scope.releases.splice(0)) {
		release();
	}
}

/**
 * Take a slot in the scope's media budget for `mediaClass`. A no-op when the
 * scope already holds one. Regular orgs resolve their trust tier only once at
 * the tier-0 base, like the general budget.
 */
export async function acquireMediaSlot(
	scope: InflightScope,
	mediaClass: MediaInflightClass,
	getOccupied?: () => Promise<number>,
): Promise<InflightAcquisition> {
	if (scope.held.has(mediaClass)) {
		return { allowed: true, limit: 0 };
	}
	const baseLimit = getOrgMediaInflightLimit(
		mediaClass,
		scope.planClass,
		scope.isEnterprise,
	);
	const acquisition = await acquireOrgInflightSlot(
		scope.organizationId,
		baseLimit,
		async () => {
			const { resolveTier } = scope;
			return scope.isEnterprise || scope.planClass !== "regular" || !resolveTier
				? baseLimit
				: getTierMediaInflightLimit(await resolveTier(), mediaClass);
		},
		scope.endpointKey,
		{ mediaClass, getOccupied },
	);
	if (acquisition.allowed) {
		scope.held.add(mediaClass);
		if (acquisition.release) {
			// The response may already have closed (client disconnect mid-handler).
			if (scope.closed) {
				acquisition.release();
			} else {
				scope.releases.push(acquisition.release);
			}
		}
	}
	return acquisition;
}

/**
 * Take a media slot in the current request's scope. Allowed without a scope:
 * the org limiter is off, or the request bypassed it.
 */
export async function acquireCurrentMediaSlot(
	mediaClass: MediaInflightClass,
): Promise<InflightAcquisition> {
	const scope = storage.getStore();
	if (!scope) {
		return { allowed: true, limit: 0 };
	}
	return await acquireMediaSlot(scope, mediaClass);
}

const VIDEO_RETRY_AFTER_SECONDS = 15;

const MEDIA_LABELS: Record<MediaInflightClass, string> = {
	images: "image generations",
	videos: "video generations",
};

/** Client-facing 429 message for a concurrency rejection. */
export function concurrencyLimitMessage(
	limit: number,
	mediaClass?: MediaInflightClass,
): string {
	return mediaClass
		? `Too many concurrent ${MEDIA_LABELS[mediaClass]} for this organization (limit: ${limit}). Retry shortly, or reduce ${mediaClass === "videos" ? "the number of running video jobs" : "image request concurrency"}. Limits rise with your trust tier.`
		: `Too many concurrent requests for this organization (limit: ${limit}). Retry shortly, or reduce request concurrency.`;
}

/**
 * Retryable 429 for a concurrency rejection, in the Anthropic error shape on
 * `/v1/messages` and the OpenAI shape elsewhere.
 */
export function renderConcurrencyLimit(
	c: Context,
	limit: number,
	mediaClass?: MediaInflightClass,
): Response {
	gatewayRequestsShedTotal.inc({ scope: "org" });
	const message = concurrencyLimitMessage(limit, mediaClass);
	// A video slot frees when a job finishes, minutes away.
	const retryAfter = mediaClass === "videos" ? VIDEO_RETRY_AFTER_SECONDS : 1;
	const headers: Record<string, string> = {
		"Retry-After": String(retryAfter),
		...getRateLimitHeaders({
			policy: "concurrency",
			limit,
			remaining: 0,
			reset: retryAfter,
		}),
	};
	const body = c.req.path.startsWith("/v1/messages")
		? buildAnthropicErrorBody({ message, status: 429 })
		: buildOpenAIErrorBody({ message, status: 429 });
	return c.json(body, 429, headers);
}
