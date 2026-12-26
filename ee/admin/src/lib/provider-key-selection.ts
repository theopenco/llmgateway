interface SelectionKey {
	id: string;
	provider: string;
	variant: string;
	audience?: string[] | null;
	region: string | null;
	selectionStrategy: "ordered" | "round_robin";
	trafficScope?: "all" | "customer" | "internal";
	dedicatedOrganizations?: readonly { id: string }[];
	allowedModels?: readonly string[] | null;
	/** Requests the gateway skips the key for before it looks at the kinds. */
	skippedFor?: readonly string[];
	/** The key a carrier's claim points at. */
	carrierKey?: boolean;
	/** A carrier's key that awaits its approval, which settles its kinds. */
	kindsUnsettled?: boolean;
}

/**
 * Step of each key among those the same requests choose from, or a range such as
 * `1–2` when it differs between the kinds of organizations the key serves.
 * Input is eligible keys in persisted sort order, before model-specific filtering.
 */
export function providerKeySelectionPositions(keys: readonly SelectionKey[]) {
	const positions = new Map<string, number | string>();
	const scopes = new Map<string, { position: number; pool?: number }>();
	for (const key of keys) {
		const steps = servedGroups(key, keys).map((group) => {
			const scope = JSON.stringify([key.provider, key.region, group]);
			const state = scopes.get(scope) ?? { position: 0 };
			scopes.set(scope, state);
			return key.selectionStrategy === "round_robin"
				? (state.pool ??= ++state.position)
				: ++state.position;
		});
		const first = Math.min(...steps);
		const last = Math.max(...steps);
		positions.set(key.id, first === last ? first : `${first}–${last}`);
	}
	return positions;
}

function isShared(key: SelectionKey): boolean {
	return key.trafficScope !== "internal" && !key.dedicatedOrganizations?.length;
}

/**
 * Providers where a key without a list follows the old rule, as the API's
 * `defaultAudience` decides: one of their shared keys has no list, and active
 * lists do not hold enterprise and DevPass for everything it serves yet. Input
 * is all keys not deleted. A carrier's key that awaits its approval does not
 * count, nor does its current one for a new key that replaces it.
 */
export function oldKindRuleProviders(
	keys: readonly (SelectionKey & {
		status: string | null;
		skippedFor: readonly string[];
	})[],
	replacesCarrierKey = false,
): Set<string> {
	const shared = keys.filter(
		(key) =>
			isShared(key) &&
			!key.kindsUnsettled &&
			!(replacesCarrierKey && key.carrierKey),
	);
	const standsIn = (listed: (typeof keys)[number]) =>
		!listed.allowedModels?.length &&
		listed.skippedFor.every((requests) =>
			shared.every(
				(key) =>
					key.provider !== listed.provider ||
					!!key.audience ||
					key.skippedFor.includes(requests),
			),
		);
	const holds = (provider: string, kind: string) =>
		shared.some(
			(key) =>
				key.provider === provider &&
				key.status === "active" &&
				key.audience?.includes(kind) &&
				standsIn(key),
		);
	return new Set(
		shared
			.filter((key) => !key.audience)
			.map(({ provider }) => provider)
			.filter(
				(provider) =>
					!holds(provider, "enterprise") || !holds(provider, "plans"),
			),
	);
}

/** The groups of requests a key can be chosen for, each with its own order. */
function servedGroups(
	key: SelectionKey,
	keys: readonly SelectionKey[],
): string[] {
	// Customers never see an internal-only key, so it takes no position there.
	if (key.trafficScope === "internal") {
		return ["internal"];
	}
	if (key.dedicatedOrganizations?.length) {
		return key.dedicatedOrganizations
			.map(({ id }) => `organization:${id}`)
			.sort();
	}
	if (key.audience) {
		return key.audience;
	}
	if (key.variant !== "default") {
		return [key.variant];
	}
	// Not converted: it also serves the kinds without a key of their own.
	const taken = new Set(
		keys
			.filter((other) => other.provider === key.provider && isShared(other))
			.flatMap((other) => other.audience ?? [other.variant]),
	);
	return [
		"default",
		...["enterprise", "plans"].filter((kind) => !taken.has(kind)),
	];
}

function selectionScope(
	key: SelectionKey,
	keys: readonly SelectionKey[],
): string {
	// One pool only for keys the gateway chooses among for the same requests: a
	// request that takes just one of them would get the keys between them in
	// another order.
	return JSON.stringify([
		key.provider,
		key.region,
		servedGroups(key, keys),
		// Without a list a key also stands in for one that a request cannot use.
		!key.audience,
		[...(key.allowedModels ?? [])].sort(),
		key.skippedFor ?? [],
		key.trafficScope ?? "all",
	]);
}
/** Keep each eligible pool together at its first member without mutating persisted order. */
export function providerKeySelectionOrder<T extends SelectionKey>(
	keys: readonly T[],
	isEligible: (key: T) => boolean = () => true,
): T[] {
	const pools = new Map<string, T[]>();
	const pooledIds = new Set<string>();
	const eligible = keys.filter(isEligible);
	for (const key of eligible) {
		if (key.selectionStrategy === "round_robin") {
			const scope = selectionScope(key, eligible);
			const pool = pools.get(scope) ?? [];
			pool.push(key);
			pools.set(scope, pool);
			pooledIds.add(key.id);
		}
	}
	const emitted = new Set<string>();
	return keys.flatMap((key) => {
		if (!pooledIds.has(key.id)) {
			return [key];
		}
		const scope = selectionScope(key, eligible);
		if (emitted.has(scope)) {
			return [];
		}
		emitted.add(scope);
		return pools.get(scope) ?? [];
	});
}
/** Applies a new order of the visible ids to the full list; hidden ids keep their slots. */
export function mergeVisibleOrder(
	fullOrder: readonly string[],
	visibleOrder: readonly string[],
): string[] {
	const visible = new Set(visibleOrder);
	const next = visibleOrder.values();
	return fullOrder.map((id) =>
		visible.has(id) ? (next.next().value ?? id) : id,
	);
}
/** The full order to save after reordering the visible keys: pools regrouped, hidden ids in their slots. */
export function reorderVisibleKeys<T extends SelectionKey>(
	fullOrder: readonly string[],
	visibleKeys: readonly T[],
	isEligible: (key: T) => boolean = () => true,
): string[] {
	return mergeVisibleOrder(
		fullOrder,
		providerKeySelectionOrder(visibleKeys, isEligible).map(({ id }) => id),
	);
}
