import type { paths } from "@/lib/api/v1";

export type ContentFilterProvider =
	paths["/admin/settings/content-filter"]["get"]["responses"]["200"]["content"]["application/json"]["providers"][number];

/** Each stored provider list and the flag that marks its entries. */
const LIST_FLAGS = {
	providerIds: "enabled",
	enforceProviderIds: "enforced",
	devPassEnforceProviderIds: "devPassEnforced",
} as const;

export type ProviderList = keyof typeof LIST_FLAGS;

export type ProviderLists = Record<ProviderList, string[]>;

/** Unsaved clicks per list, relative to the stored ids. */
export type ProviderEdits = Partial<
	Record<ProviderList, { add: string[]; remove: string[] }>
>;

function storedIds(
	providers: ContentFilterProvider[],
	list: ProviderList,
): string[] {
	return providers.filter((p) => p[LIST_FLAGS[list]]).map((p) => p.id);
}

function selectedIds(
	providers: ContentFilterProvider[],
	edits: ProviderEdits,
	list: ProviderList,
): string[] {
	const { add = [], remove = [] } = edits[list] ?? {};
	return [...new Set([...storedIds(providers, list), ...add])].filter(
		(id) => !remove.includes(id),
	);
}

/** The lists as shown: the stored ids with the unsaved clicks applied. */
export function providerLists(
	providers: ContentFilterProvider[],
	edits: ProviderEdits,
): ProviderLists {
	return {
		providerIds: selectedIds(providers, edits, "providerIds"),
		enforceProviderIds: selectedIds(providers, edits, "enforceProviderIds"),
		devPassEnforceProviderIds: selectedIds(
			providers,
			edits,
			"devPassEnforceProviderIds",
		),
	};
}

export function withProviderSelection(
	providers: ContentFilterProvider[],
	edits: ProviderEdits,
	list: ProviderList,
	next: string[],
): ProviderEdits {
	const stored = storedIds(providers, list);
	return {
		...edits,
		[list]: {
			add: next.filter((id) => !stored.includes(id)),
			remove: stored.filter((id) => !next.includes(id)),
		},
	};
}

/**
 * Request fields for the lists. The API applies the edits to the stored lists,
 * so a save cannot drop an id this page has not loaded. The whole lists are
 * for an API version without edits, which stores an omitted list as empty.
 */
export function providerListsBody(
	providers: ContentFilterProvider[],
	edits: ProviderEdits,
): ProviderLists & { providerEdits: ProviderEdits } {
	return { ...providerLists(providers, edits), providerEdits: edits };
}

export function providerMarker(provider: ContentFilterProvider): string | null {
	if (provider.source === "unknown") {
		return "No longer exists";
	}
	if (provider.status === "inactive") {
		return "Inactive";
	}
	return provider.source === "database" ? "Not in catalogue" : null;
}

function activeProviders(
	providers: ContentFilterProvider[],
): ContentFilterProvider[] {
	return providers.filter((provider) => provider.status === "active");
}

/** Active providers, plus any other a list holds or held before the edits. */
export function offeredProviders(
	providers: ContentFilterProvider[],
	list: ProviderList,
): ContentFilterProvider[] {
	return providers.filter(
		(provider) => provider.status === "active" || provider[LIST_FLAGS[list]],
	);
}

export function allActiveSelected(
	providers: ContentFilterProvider[],
	selected: string[],
): boolean {
	const active = activeProviders(providers);
	return active.length > 0 && active.every(({ id }) => selected.includes(id));
}

/**
 * Select every active provider, or none of them. Inactive providers and
 * ids that no longer exist stay: they leave a list one by one.
 */
export function toggleAllProviders(
	providers: ContentFilterProvider[],
	selected: string[],
): string[] {
	const active = activeProviders(providers).map(({ id }) => id);
	return allActiveSelected(providers, selected)
		? selected.filter((id) => !active.includes(id))
		: [...new Set([...selected, ...active])];
}

export interface MissingProvider {
	provider: ContentFilterProvider;
	/** On the DevPass blocking list, so checked for those organizations only. */
	devPassOnly: boolean;
}

/** Active providers on neither the provider nor the blocking list. */
export function providersNotListed(
	providers: ContentFilterProvider[],
	lists: ProviderLists,
): {
	total: number;
	missing: MissingProvider[];
	/** Their share of recent requests; null while no count is known. */
	requestShare: number | null;
} {
	const active = activeProviders(providers);
	const missing = active
		.filter(
			({ id }) =>
				!lists.providerIds.includes(id) &&
				!lists.enforceProviderIds.includes(id),
		)
		.sort(
			(a, b) =>
				(b.recentRequestShare ?? 0) - (a.recentRequestShare ?? 0) ||
				a.name.localeCompare(b.name),
		)
		.map((provider) => ({
			provider,
			devPassOnly: lists.devPassEnforceProviderIds.includes(provider.id),
		}));
	return {
		total: active.length,
		missing,
		requestShare: missing.some(
			({ provider }) => provider.recentRequestShare !== null,
		)
			? missing.reduce(
					(sum, { provider }) => sum + (provider.recentRequestShare ?? 0),
					0,
				)
			: null,
	};
}

const percentFormatter = new Intl.NumberFormat("en-US", {
	style: "percent",
	maximumFractionDigits: 1,
});

export function formatRequestShare(share: number): string {
	return share > 0 && share < 0.001 ? "<0.1%" : percentFormatter.format(share);
}
