import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";

import { redisClient } from "@llmgateway/cache";
import { managedKeySelectionDegradedTotal } from "@llmgateway/instrumentation/metrics";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import { isTrackedKeyHealthy } from "./api-key-health.js";

type PoolOrder = { kind: "round_robin"; ids: string[] } | { kind: "ordered" };
type SelectionState = Map<string, Promise<PoolOrder>>;
const selectionContext = new AsyncLocalStorage<SelectionState>();
const DEGRADED_REQUEST = "degraded";
const CURSOR_TTL_SECONDS = 24 * 60 * 60;
const CURSOR_TIMEOUT_MS = 100;
const ADVANCE_CURSOR =
	"local cursor = redis.call('INCR', KEYS[1])\nredis.call('EXPIRE', KEYS[1], ARGV[1])\nreturn cursor - 1";

export function withManagedKeySelection<T>(callback: () => T): T {
	return selectionContext.run(new Map(), callback);
}

interface ManagedKey {
	id: string;
	selectionStrategy?: "ordered" | "round_robin";
}

interface SelectionOptions {
	provider: string;
	variant: string;
	region: string | null;
	selectionScope?: string;
	excludedKeyIds: ReadonlySet<string>;
	advanceRoundRobin?: boolean;
	/** Rotate over the eligible keys alone, so skipped keys leave no uneven gap. */
	spreadEvenly?: boolean;
	/** A failed cursor keeps the rest of the request on ordered keys. */
	degradeRequest?: boolean;
}

function poolKey(items: ManagedKey[], options: SelectionOptions): string {
	const scope = JSON.stringify([
		options.provider,
		options.variant,
		options.region,
		options.selectionScope ?? "",
		items.map((item) => item.id).sort(),
	]);
	const digest = createHmac("sha256", getApiKeyHashSecret())
		.update("managed-key-round-robin:v1:")
		.update(scope)
		.digest("hex");
	return `managed-key-round-robin:v1:${digest}`;
}

async function rotatePool(
	items: ManagedKey[],
	key: string,
	provider: string,
): Promise<PoolOrder> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (redisClient.status !== "ready") {
			throw new Error("Round-robin cursor store is not ready");
		}
		const cursor = await Promise.race([
			redisClient.eval(ADVANCE_CURSOR, 1, key, CURSOR_TTL_SECONDS),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Round-robin cursor timed out")),
					CURSOR_TIMEOUT_MS,
				);
			}),
		]);
		if (
			typeof cursor !== "number" ||
			!Number.isSafeInteger(cursor) ||
			cursor < 0
		) {
			throw new Error("Invalid round-robin cursor");
		}
		const offset = cursor % items.length;
		return {
			kind: "round_robin",
			ids: [...items.slice(offset), ...items.slice(0, offset)].map(
				(item) => item.id,
			),
		};
	} catch (error) {
		managedKeySelectionDegradedTotal.inc();
		logger.warn("Round-robin cursor unavailable; using ordered keys", {
			provider,
			error,
		});
		return { kind: "ordered" };
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}

/** Ordered keys retain their positions; round-robin members share the first member's stage. */
export async function selectManagedProviderKey<T extends ManagedKey>(
	items: T[],
	options: SelectionOptions,
	selectOrdered: (items: T[]) => T | undefined,
): Promise<T | undefined> {
	const available = items.filter(
		(item) => !options.excludedKeyIds.has(item.id),
	);
	const healthy = new Set(
		available
			.filter((item) => isTrackedKeyHealthy(item.id, options.selectionScope))
			.map((item) => item.id),
	);
	const pool = items.filter((item) => item.selectionStrategy === "round_robin");
	const stages: T[][] = [];
	let addedPool = false;
	for (const item of items) {
		if (item.selectionStrategy === "round_robin") {
			if (!addedPool) {
				stages.push(pool);
				addedPool = true;
			}
		} else {
			const previous = stages.at(-1);
			if (previous && previous !== pool) {
				previous.push(item);
			} else {
				stages.push([item]);
			}
		}
	}
	for (const stage of stages) {
		const eligible = stage.filter((item) => healthy.has(item.id));
		if (eligible.length === 0) {
			continue;
		}
		if (stage !== pool) {
			return selectOrdered(eligible);
		}
		return await selectFromPool(eligible, pool, options, selectOrdered, true);
	}
	// Match the existing last resort when every permitted key is unhealthy.
	return selectOrdered(available);
}

/**
 * Every key in one round-robin pool, whatever its selection strategy, with the
 * cursor advanced on every call rather than once per request. For
 * gateway-internal calls (moderation) that should spread over all credentials
 * while customer traffic keeps each key's configured strategy.
 */
export async function selectRotatedManagedKey<T extends ManagedKey>(
	items: T[],
	options: SelectionOptions,
	selectOrdered: (items: T[]) => T | undefined,
): Promise<T | undefined> {
	const available = items.filter(
		(item) => !options.excludedKeyIds.has(item.id),
	);
	const eligible = available.filter((item) =>
		isTrackedKeyHealthy(item.id, options.selectionScope),
	);
	if (eligible.length === 0) {
		return selectOrdered(available);
	}
	if (options.spreadEvenly) {
		// One cursor per set of keys, whatever the scope: moderation model names
		// come from the caller.
		return await selectFromPool(
			eligible,
			eligible,
			{ ...options, selectionScope: undefined },
			selectOrdered,
			false,
		);
	}
	return await selectFromPool(eligible, items, options, selectOrdered, false);
}

async function selectFromPool<T extends ManagedKey>(
	eligible: T[],
	pool: T[],
	options: SelectionOptions,
	selectOrdered: (items: T[]) => T | undefined,
	turnPerRequest: boolean,
): Promise<T | undefined> {
	if (options.advanceRoundRobin === false || eligible.length === 1) {
		return eligible[0];
	}
	const key = poolKey(pool, options);
	const state = turnPerRequest ? selectionContext.getStore() : undefined;
	let order = state?.get(DEGRADED_REQUEST) ?? state?.get(key);
	if (!order) {
		// Per-call turns rotate over the whole pool and take the next eligible
		// key, so exclusions that change between calls cannot starve a key.
		order = rotatePool(turnPerRequest ? eligible : pool, key, options.provider);
		state?.set(key, order);
	}
	const selection = await order;
	if (selection.kind === "ordered") {
		if (options.degradeRequest) {
			selectionContext.getStore()?.set(DEGRADED_REQUEST, order);
		}
		return selectOrdered(eligible);
	}
	for (const id of selection.ids) {
		const item = eligible.find((candidate) => candidate.id === id);
		if (item) {
			return item;
		}
	}
	// A previously unhealthy member may recover during this request.
	return eligible[0];
}
