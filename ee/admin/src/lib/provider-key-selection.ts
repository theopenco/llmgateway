interface SelectionKey {
	id: string;
	provider: string;
	variant: string;
	audience?: string[] | null;
	region: string | null;
	selectionStrategy: "ordered" | "round_robin";
	trafficScope?: "all" | "customer" | "internal";
	dedicatedOrganizations?: readonly { id: string }[];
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
		const steps = servedGroups(key).map((group) => {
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

/** The groups of requests a key can be chosen for, each with its own order. */
function servedGroups(key: SelectionKey): string[] {
	// Customers never see an internal-only key, so it takes no position there.
	if (key.trafficScope === "internal") {
		return ["internal"];
	}
	if (key.dedicatedOrganizations?.length) {
		return key.dedicatedOrganizations.map(({ id }) => `organization:${id}`);
	}
	return key.audience ?? [`unconverted:${key.variant}`];
}

function selectionScope(key: SelectionKey): string {
	// Keys serving different kinds of organizations are never one pool: a kind
	// left out of one would get the other's order wrong.
	return JSON.stringify([key.provider, key.region, servedGroups(key)]);
}
/** Keep each eligible pool together at its first member without mutating persisted order. */
export function providerKeySelectionOrder<T extends SelectionKey>(
	keys: readonly T[],
	isEligible: (key: T) => boolean = () => true,
): T[] {
	const pools = new Map<string, T[]>();
	const pooledIds = new Set<string>();
	for (const key of keys) {
		if (key.selectionStrategy === "round_robin" && isEligible(key)) {
			const scope = selectionScope(key);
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
		const scope = selectionScope(key);
		if (emitted.has(scope)) {
			return [];
		}
		emitted.add(scope);
		return pools.get(scope) ?? [];
	});
}
