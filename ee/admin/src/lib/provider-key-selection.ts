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

/** Input is eligible keys in persisted sort order, before model-specific filtering. */
export function providerKeySelectionPositions(keys: readonly SelectionKey[]) {
	const positions = new Map<string, number>();
	const scopes = new Map<string, { position: number; pool?: number }>();
	for (const key of keys) {
		const scope = selectionScope(key);
		const state = scopes.get(scope) ?? { position: 0 };
		if (key.selectionStrategy === "round_robin") {
			state.pool ??= ++state.position;
			positions.set(key.id, state.pool);
		} else {
			positions.set(key.id, ++state.position);
		}
		scopes.set(scope, state);
	}
	return positions;
}
function selectionScope(key: SelectionKey): string {
	return JSON.stringify([
		key.provider,
		key.variant,
		// Keys serving different kinds of organizations are never one pool: a
		// kind left out of one would get the other's order wrong.
		key.audience ?? null,
		key.region,
		// Customers never see an internal-only key, so it takes no position there.
		key.trafficScope === "internal",
		// The gateway pools an organization's dedicated keys apart from shared
		// ones and from other organizations' keys.
		(key.dedicatedOrganizations ?? []).map(({ id }) => id).sort(),
	]);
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
