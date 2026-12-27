import { describe, expect, test } from "vitest";

import {
	mergeVisibleOrder,
	providerKeySelectionPositions,
	oldKindRuleProviders,
	providerKeySelectionOrder,
	reorderVisibleKeys,
} from "./provider-key-selection";

const key = (
	id: string,
	selectionStrategy: "ordered" | "round_robin" = "ordered",
	variant = "default",
	region: string | null = null,
	provider = "openai",
) => ({ id, selectionStrategy, variant, region, provider });

describe("provider key selection positions", () => {
	test("keeps ordered keys as individual fallbacks", () => {
		expect(
			Array.from(providerKeySelectionPositions([key("a"), key("b"), key("c")])),
		).toEqual([
			["a", 1],
			["b", 2],
			["c", 3],
		]);
	});
	test("gives an internal-only key no position among customer keys", () => {
		expect(
			Array.from(
				providerKeySelectionPositions([
					{ ...key("a"), trafficScope: "internal" },
					{ ...key("b"), trafficScope: "all" },
					{ ...key("c"), trafficScope: "customer" },
				]),
			),
		).toEqual([
			["a", 1],
			["b", 1],
			["c", 2],
		]);
	});
	test("counts a key per kind it serves, apart from dedicated ones", () => {
		const everyone = ["default", "enterprise", "plans"];
		expect(
			Array.from(
				providerKeySelectionPositions([
					{ ...key("dedicated"), dedicatedOrganizations: [{ id: "org" }] },
					{ ...key("first"), audience: everyone },
					{ ...key("no-ent"), audience: ["default", "plans"] },
					{ ...key("last"), audience: everyone },
					{ ...key("ent"), audience: ["enterprise"] },
				]),
			),
		).toEqual([
			["dedicated", 1],
			["first", 1],
			["no-ent", 2],
			["last", "2–3"],
			["ent", 3],
		]);
	});
	test("counts the same with dedicated keys hidden, also after a reorder", () => {
		const everyone = ["default", "enterprise", "plans"];
		const org = (id: string) => ({ dedicatedOrganizations: [{ id }] });
		const shared = [
			{ ...key("no-ent"), audience: ["default", "plans"] },
			{ ...key("pool-1", "round_robin"), audience: everyone },
			{ ...key("pool-2", "round_robin"), audience: everyone },
			{ ...key("last"), audience: everyone },
		];
		const all = [
			{ ...key("org-a"), ...org("a") },
			shared[0],
			shared[1],
			{
				...key("both"),
				dedicatedOrganizations: [{ id: "b" }, { id: "a" }],
			},
			shared[2],
			shared[3],
		];
		const positions = providerKeySelectionPositions(all);
		for (const [id, position] of providerKeySelectionPositions(shared)) {
			expect(positions.get(id), id).toBe(position);
		}
		expect(Object.fromEntries(positions)).toEqual({
			"org-a": 1,
			"no-ent": 1,
			"pool-1": "1–2",
			both: "1–2",
			"pool-2": "1–2",
			last: "2–3",
		});
		// "last" dragged to the top while the dedicated ones are hidden.
		const reordered = reorderVisibleKeys(
			all.map(({ id }) => id),
			[shared[3], shared[0], shared[1], shared[2]],
		);
		expect(reordered).toEqual([
			"org-a",
			"last",
			"no-ent",
			"both",
			"pool-1",
			"pool-2",
		]);
		expect(
			Object.fromEntries(
				providerKeySelectionPositions(
					reordered.flatMap((id) => all.filter((entry) => entry.id === id)),
				),
			),
		).toMatchObject({ last: 1, "no-ent": 2, "pool-1": "2–3", "pool-2": "2–3" });
	});
	test("counts an unconverted key for the kinds without a key of their own", () => {
		expect(
			Array.from(
				providerKeySelectionPositions([
					key("old"),
					{ ...key("new"), audience: ["default", "enterprise", "plans"] },
				]),
			),
		).toEqual([
			["old", 1],
			["new", "1–2"],
		]);
		expect(
			Array.from(
				providerKeySelectionPositions([
					key("old-ent", "ordered", "enterprise"),
					key("old"),
					{ ...key("ent"), audience: ["enterprise"] },
				]),
			),
		).toEqual([
			["old-ent", 1],
			["old", 1],
			["ent", 2],
		]);
	});
	test("names the providers where a key without a list follows the old rule", () => {
		const everyone = ["default", "enterprise", "plans"];
		const stored = { status: "active", skippedFor: [] };
		const old = { ...key("old"), ...stored };
		const listed = { ...key("new"), ...stored, audience: everyone };
		const providersOf = (...keys: Parameters<typeof oldKindRuleProviders>[0]) =>
			oldKindRuleProviders(keys).size;
		expect(providersOf(old)).toBe(1);
		expect(providersOf(old, { ...listed, audience: ["plans"] })).toBe(1);
		expect(providersOf(old, { ...listed, status: "inactive" })).toBe(1);
		// The old key still serves the models the list leaves out.
		expect(providersOf(old, { ...listed, allowedModels: ["a"] })).toBe(1);
		// So does one that is not skipped where the listed one is.
		const outsideEu = { skippedFor: ["eu"] };
		expect(providersOf(old, { ...listed, ...outsideEu })).toBe(1);
		expect(
			providersOf({ ...old, ...outsideEu }, { ...listed, ...outsideEu }),
		).toBe(0);
		// The lists already hold what the old key had: it is a stray one.
		expect(providersOf(old, listed)).toBe(0);
		expect(providersOf(listed)).toBe(0);
		expect(providersOf({ ...old, trafficScope: "internal" })).toBe(0);
		// A carrier's key that awaits its approval has no kinds yet.
		const waiting = { ...old, status: "inactive", kindsUnsettled: true };
		expect(providersOf(waiting, { ...listed, audience: ["plans"] })).toBe(0);
		// A new key that replaces the carrier's does not count that one.
		const replaced = [old, { ...listed, carrierKey: true }];
		expect(oldKindRuleProviders(replaced).size).toBe(0);
		expect(oldKindRuleProviders(replaced, true).size).toBe(1);
	});
	test("numbers and pools dedicated keys apart from shared ones", () => {
		const dedicated = { dedicatedOrganizations: [{ id: "org" }] };
		const keys = [
			{ ...key("a", "round_robin"), ...dedicated },
			{ ...key("b"), dedicatedOrganizations: [] },
			{ ...key("c", "round_robin"), dedicatedOrganizations: [] },
			{ ...key("d"), ...dedicated },
		];
		expect(Array.from(providerKeySelectionPositions(keys))).toEqual([
			["a", 1],
			["b", 1],
			["c", 2],
			["d", 2],
		]);
		expect(providerKeySelectionOrder(keys).map(({ id }) => id)).toEqual([
			"a",
			"b",
			"c",
			"d",
		]);
	});
	test("does not pool keys dedicated to different organizations", () => {
		const a = { id: "org-a" };
		const b = { id: "org-b" };
		const keys = [
			{ ...key("a1", "round_robin"), dedicatedOrganizations: [a] },
			{ ...key("both1", "round_robin"), dedicatedOrganizations: [a, b] },
			{ ...key("x"), dedicatedOrganizations: [b] },
			{ ...key("b1", "round_robin"), dedicatedOrganizations: [b] },
			{ ...key("both2", "round_robin"), dedicatedOrganizations: [b, a] },
		];
		expect(providerKeySelectionOrder(keys).map(({ id }) => id)).toEqual([
			"a1",
			"both1",
			"both2",
			"x",
			"b1",
		]);
	});
	test("does not pool round-robin keys that serve different kinds", () => {
		const keys = [
			{ ...key("a", "round_robin"), audience: ["default", "enterprise"] },
			{ ...key("b", "ordered", "plans"), audience: ["plans"] },
			{ ...key("c", "round_robin"), audience: ["default", "plans"] },
		];
		// Moving c next to a would put it ahead of b for plans.
		expect(providerKeySelectionOrder(keys).map(({ id }) => id)).toEqual([
			"a",
			"b",
			"c",
		]);
	});
	test("pools nonadjacent round-robin members at the earliest member", () => {
		expect(
			Array.from(
				providerKeySelectionPositions([
					key("a"),
					key("b", "round_robin"),
					key("c"),
					key("d", "round_robin"),
					key("e"),
				]),
			),
		).toEqual([
			["a", 1],
			["b", 2],
			["c", 3],
			["d", 2],
			["e", 4],
		]);
	});
	test("separates provider, variant and region scopes", () => {
		const keys = [
			key("a", "round_robin"),
			key("b", "round_robin", "enterprise"),
			key("c", "round_robin", "default", "eu"),
			key("d", "round_robin", "default", null, "anthropic"),
			key("e"),
		];
		expect(Array.from(providerKeySelectionPositions(keys))).toEqual([
			["a", 1],
			["b", 1],
			["c", 1],
			["d", 1],
			["e", 2],
		]);
		expect(keys.map(({ id }) => id)).toEqual(["a", "b", "c", "d", "e"]);
	});
	test("handles no eligible keys", () => {
		expect(providerKeySelectionPositions([]).size).toBe(0);
	});
});
function selectionOrderTests() {
	test("renders the reported pool/fallback/pool order as 1, 1, 2", () => {
		const keys = [
			key("a", "round_robin"),
			key("fallback"),
			key("b", "round_robin"),
		];
		const positions = providerKeySelectionPositions(keys);
		const displayed = providerKeySelectionOrder(keys);
		expect(displayed.map(({ id }) => id)).toEqual(["a", "b", "fallback"]);
		expect(displayed.map(({ id }) => positions.get(id))).toEqual([1, 1, 2]);
	});
	test("preserves ordered priority before the pool and order within it", () => {
		const keys = [
			key("primary"),
			key("a", "round_robin"),
			key("fallback"),
			key("b", "round_robin"),
			key("c", "round_robin"),
			key("last"),
		];
		expect(providerKeySelectionOrder(keys).map(({ id }) => id)).toEqual([
			"primary",
			"a",
			"b",
			"c",
			"fallback",
			"last",
		]);
	});
	test("does not combine pools from different providers, variants or regions", () => {
		const keys = [
			key("a", "round_robin"),
			key("other-provider", "round_robin", "default", null, "anthropic"),
			key("other-variant", "round_robin", "enterprise"),
			key("other-region", "round_robin", "default", "eu"),
			key("fallback"),
			key("b", "round_robin"),
		];
		expect(providerKeySelectionOrder(keys).map(({ id }) => id)).toEqual([
			"a",
			"b",
			"other-provider",
			"other-variant",
			"other-region",
			"fallback",
		]);
	});
	test("leaves ineligible round-robin keys outside the pool", () => {
		const keys = [
			key("inactive", "round_robin"),
			key("primary"),
			key("a", "round_robin"),
			key("capped", "round_robin"),
			key("fallback"),
			key("b", "round_robin"),
		];
		const eligible = (item: (typeof keys)[number]) =>
			!["inactive", "capped"].includes(item.id);
		expect(
			providerKeySelectionOrder(keys, eligible).map(({ id }) => id),
		).toEqual(["inactive", "primary", "a", "b", "capped", "fallback"]);
	});
	test("normalizes drag commits and allows the ordered fallback to become primary", () => {
		const keys = [
			key("a", "round_robin"),
			key("fallback"),
			key("b", "round_robin"),
		];
		expect(providerKeySelectionOrder(keys).map(({ id }) => id)).toEqual([
			"a",
			"b",
			"fallback",
		]);
		const reordered = providerKeySelectionOrder([keys[1]!, keys[0]!, keys[2]!]);
		expect(reordered.map(({ id }) => id)).toEqual(["fallback", "a", "b"]);
		expect(
			Array.from(providerKeySelectionPositions(reordered).values()),
		).toEqual([1, 2, 2]);
	});
	test("is stable, idempotent and does not mutate the original keys", () => {
		const keys = Object.freeze([
			Object.freeze(key("a", "round_robin")),
			Object.freeze(key("fallback")),
			Object.freeze(key("b", "round_robin")),
		]);
		const displayed = providerKeySelectionOrder(keys);
		expect(providerKeySelectionOrder(displayed)).toEqual(displayed);
		expect(keys.map(({ id }) => id)).toEqual(["a", "fallback", "b"]);
		expect(displayed[0]).toBe(keys[0]);
		expect(
			providerKeySelectionOrder([key("a"), key("b")]).map(({ id }) => id),
		).toEqual(["a", "b"]);
		expect(providerKeySelectionOrder([])).toEqual([]);
	});
}

describe("provider key selection display order", selectionOrderTests);

describe("merging a reorder of the visible keys", () => {
	test("keeps hidden keys in their slots and every id in the payload", () => {
		expect(
			mergeVisibleOrder(["hidden1", "a", "hidden2", "b", "c"], ["c", "a", "b"]),
		).toEqual(["hidden1", "c", "hidden2", "a", "b"]);
	});
	test("regroups pools without moving a hidden key", () => {
		const full = ["a", "c", "hidden", "b"];
		const visible = [
			key("b"),
			key("a", "round_robin"),
			key("c", "round_robin"),
		];
		expect(reorderVisibleKeys(full, visible)).toEqual([
			"b",
			"a",
			"hidden",
			"c",
		]);
		const split = [key("a", "round_robin"), key("b"), key("c", "round_robin")];
		expect(reorderVisibleKeys(full, split)).toEqual(["a", "c", "hidden", "b"]);
	});
	test("never swaps two keys that nobody moved", () => {
		const kinds = { audience: ["enterprise", "plans"], allowedModels: ["a"] };
		const B = key("B");
		const A = key("A", "round_robin");
		const D = { ...key("D"), ...kinds };
		const dedicated = { dedicatedOrganizations: [{ id: "org" }] };
		const hidden = [
			{ ...key("h1", "round_robin"), ...dedicated },
			{ ...key("h2"), ...dedicated },
		];
		// Each takes requests that A does not, or the other way round, so B is
		// tried between the two for some of them.
		for (const difference of [
			{ audience: ["default"] },
			{ allowedModels: ["a"] },
			{ skippedFor: ["eu"] },
			{ trafficScope: "customer" as const },
		]) {
			const C = { ...key("C", "round_robin"), ...difference };
			expect(
				providerKeySelectionOrder([C, B, A, D]).map(({ id }) => id),
			).toEqual(["C", "B", "A", "D"]);
			for (const stored of [
				[C, B, A, D],
				[hidden[0], C, B, hidden[1], A, D],
			]) {
				const saved = reorderVisibleKeys(
					stored.map(({ id }) => id),
					[D, ...providerKeySelectionOrder([C, B, A])],
				);
				expect(saved.filter((id) => !id.startsWith("h"))).toEqual([
					"D",
					"C",
					"B",
					"A",
				]);
				expect(saved.map((id, slot) => id.startsWith("h") && slot)).toEqual(
					stored.map(({ id }, slot) => id.startsWith("h") && slot),
				);
			}
		}
	});
	test("is the new order when nothing is hidden", () => {
		expect(mergeVisibleOrder(["a", "b"], ["b", "a"])).toEqual(["b", "a"]);
	});
});
