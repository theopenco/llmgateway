import { describe, expect, it } from "vitest";

import {
	providerLists,
	providerListsBody,
	providerMarker,
	providersNotListed,
	toggleAllProviders,
	withProviderSelection,
	type ContentFilterProvider,
} from "./content-filter-providers";

function provider(
	id: string,
	overrides: Partial<ContentFilterProvider> = {},
): ContentFilterProvider {
	return {
		id,
		name: `Name ${id}`,
		color: null,
		source: "catalogue",
		status: "active",
		recentRequestShare: 0,
		enabled: false,
		enforced: false,
		devPassEnforced: false,
		...overrides,
	};
}

const alpha = provider("alpha", { enabled: true });
const beta = provider("beta", { recentRequestShare: 0.25 });
const carrier = provider("carrier", {
	source: "database",
	recentRequestShare: 0.5,
});
const retired = provider("retired", {
	source: "database",
	status: "inactive",
	recentRequestShare: null,
});
const gone = provider("gone", {
	source: "unknown",
	status: "inactive",
	recentRequestShare: null,
	enabled: true,
});
const all = [alpha, beta, carrier, retired, gone];

describe("content filter provider lists", () => {
	it("marks providers outside the catalogue", () => {
		expect(all.map(providerMarker)).toEqual([
			null,
			null,
			"Not in catalogue",
			"Inactive",
			"Unknown provider",
		]);
	});

	it("sends what was clicked, next to the lists as shown", () => {
		const stored = {
			providerIds: ["alpha", "gone"],
			enforceProviderIds: [],
			devPassEnforceProviderIds: [],
		};
		expect(providerListsBody(all, {})).toEqual({
			...stored,
			providerEdits: {},
		});
		const added = withProviderSelection(all, {}, "providerIds", [
			"alpha",
			"gone",
			"carrier",
		]);
		expect(providerListsBody(all, added)).toEqual({
			...stored,
			providerIds: ["alpha", "gone", "carrier"],
			providerEdits: { providerIds: { add: ["carrier"], remove: [] } },
		});
		// Clicked back: nothing to change.
		const undone = withProviderSelection(all, added, "providerIds", [
			"alpha",
			"gone",
		]);
		expect(providerListsBody(all, undone)).toEqual({
			...stored,
			providerEdits: { providerIds: { add: [], remove: [] } },
		});
	});

	it("shows ids saved elsewhere next to the pending clicks", () => {
		const edits = withProviderSelection(all, {}, "providerIds", ["gone"]);
		const refreshed = all.map((entry) =>
			entry.id === "beta" ? { ...entry, enabled: true } : entry,
		);
		expect(providerListsBody(refreshed, edits)).toMatchObject({
			providerIds: ["beta", "gone"],
			providerEdits: { providerIds: { add: [], remove: ["alpha"] } },
		});
		expect(providerLists(refreshed, edits).providerIds).toEqual([
			"beta",
			"gone",
		]);
	});

	it("selects and unselects active providers in bulk, never the others", () => {
		const selected = toggleAllProviders(all, ["alpha", "gone"]);
		expect([...selected].sort()).toEqual(["alpha", "beta", "carrier", "gone"]);
		expect(toggleAllProviders(all, selected)).toEqual(["gone"]);
	});

	it("counts and names the active providers on neither general list", () => {
		const gap = providersNotListed(all, {
			providerIds: ["alpha"],
			enforceProviderIds: [],
			devPassEnforceProviderIds: ["beta"],
		});
		expect(gap.total).toBe(3);
		expect(gap.missing).toEqual([
			{ provider: carrier, devPassOnly: false },
			{ provider: beta, devPassOnly: true },
		]);
		expect(gap.requestShare).toBeCloseTo(0.75, 6);

		expect(
			providersNotListed(all, {
				providerIds: ["alpha", "beta"],
				enforceProviderIds: ["carrier"],
				devPassEnforceProviderIds: [],
			}).missing,
		).toEqual([]);
	});

	it("leaves the share out while no recent requests are known", () => {
		const quiet = [provider("a", { recentRequestShare: null })];
		expect(
			providersNotListed(quiet, {
				providerIds: [],
				enforceProviderIds: [],
				devPassEnforceProviderIds: [],
			}).requestShare,
		).toBeNull();
	});
});
