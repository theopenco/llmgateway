import { describe, expect, test } from "vitest";

import {
	type CoverageKey,
	judgeCoverageChange,
	PROVIDER_KEY_VARIANTS,
} from "./internal-check-coverage.js";

function key(overrides: Partial<CoverageKey>): CoverageKey {
	return {
		id: "key",
		provider: "openai",
		status: "active",
		variant: "default",
		audience: null,
		trafficScope: "all",
		dedicatedOrganizationIds: null,
		...overrides,
	};
}

/** The rule before credentials could have an audience. */
function coveredBefore(keys: CoverageKey[], hasEnvKey: boolean): boolean {
	const shared = keys.filter(
		(entry) =>
			entry.status === "active" && !entry.dedicatedOrganizationIds?.length,
	);
	return (
		shared.some(
			(entry) =>
				entry.trafficScope !== "customer" && entry.variant === "default",
		) ||
		(hasEnvKey && shared.every((entry) => entry.trafficScope === "internal"))
	);
}

describe("judgeCoverageChange", () => {
	test("judges every change between credentials without an audience as before", () => {
		const shapes = [
			...PROVIDER_KEY_VARIANTS.flatMap((variant) => [
				key({ variant }),
				key({ variant, trafficScope: "customer" }),
			]),
			key({ trafficScope: "internal" }),
			key({ status: "inactive" }),
			key({ dedicatedOrganizationIds: ["org"] }),
		];
		const sets = [
			[],
			...shapes.map((shape) => [shape]),
			...shapes.flatMap((first, index) =>
				shapes.slice(index).map((second) => [first, second]),
			),
		];
		for (const hasEnvKey of [false, true]) {
			for (const before of sets) {
				for (const after of sets) {
					expect(judgeCoverageChange(before, after, hasEnvKey)).toEqual({
						gap: [],
						losesAll:
							coveredBefore(before, hasEnvKey) &&
							!coveredBefore(after, hasEnvKey),
					});
				}
			}
		}
	});

	const everyone = key({ id: "everyone" });
	const payg = key({ id: "payg", audience: ["default"] });
	const notEnterprise = key({
		id: "no-ent",
		audience: ["default", "plans"],
	});

	test("reports the kinds left out while others stay covered", () => {
		const gap = (before: CoverageKey[], after: CoverageKey[]) =>
			judgeCoverageChange(before, after, false).gap;
		expect(gap([everyone], [notEnterprise])).toEqual(["enterprise"]);
		expect(gap([everyone], [payg])).toEqual(["enterprise", "plans"]);
		// Also when nothing was checked before.
		expect(gap([], [notEnterprise])).toEqual(["enterprise"]);
		// An existing gap may stay or shrink, never grow or move.
		expect(gap([notEnterprise], [notEnterprise])).toEqual([]);
		expect(gap([payg], [notEnterprise])).toEqual([]);
		expect(gap([notEnterprise], [payg])).toEqual(["enterprise", "plans"]);
		expect(gap([notEnterprise], [key({ audience: ["enterprise"] })])).toEqual([
			"default",
			"plans",
		]);
	});

	test("judges a converted credential as the one for all organizations", () => {
		const listed = key({
			id: "everyone",
			audience: [...PROVIDER_KEY_VARIANTS],
		});
		const others = [
			payg,
			notEnterprise,
			key({ id: "ent", audience: ["enterprise"] }),
			key({ id: "customer", trafficScope: "customer" }),
			key({ id: "internal", trafficScope: "internal" }),
		];
		for (const hasEnvKey of [false, true]) {
			for (const other of others) {
				for (const [before, after] of [
					[[everyone], [other]],
					[[everyone, other], [other]],
					[[other], [everyone, other]],
				]) {
					const convert = (keys: CoverageKey[]) =>
						keys.map((entry) => (entry === everyone ? listed : entry));
					expect(
						judgeCoverageChange(convert(before), convert(after), hasEnvKey),
					).toEqual(judgeCoverageChange(before, after, hasEnvKey));
				}
			}
		}
	});

	test("counts an internal-only credential for every kind", () => {
		const internal = key({ id: "internal", trafficScope: "internal" });
		expect(
			judgeCoverageChange([everyone], [notEnterprise, internal], false),
		).toEqual({ gap: [], losesAll: false });
	});
});
