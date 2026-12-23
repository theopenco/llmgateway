import { describe, expect, test, vi } from "vitest";

import {
	DEFAULT_CONTENT_FILTER_SETTINGS,
	type ContentFilterClassifier,
	type ContentFilterSettings,
} from "@llmgateway/shared";

import { ShadowTextVerdicts } from "./content-filter-fallback.js";
import { resolveTieredContentFilterPlan } from "./tiered-content-filter.js";

import type {
	ContentFilterTextCheck,
	OpenAIModerationResult,
} from "./openai-content-filter.js";
import type { TieredContentFilterPlan } from "./tiered-content-filter.js";

vi.mock("@/lib/org-rate-limit.js", () => ({
	getOrganizationLifetimeSpend: vi.fn(async () => 0),
}));

async function planFor(
	settings: Partial<ContentFilterSettings> = {},
	enforceEnterpriseOrg = false,
): Promise<TieredContentFilterPlan> {
	const plan = await resolveTieredContentFilterPlan(
		{
			id: "org-id",
			plan: enforceEnterpriseOrg ? "enterprise" : "pro",
			kind: "default",
			createdAt: new Date(),
			trustTierOverride: null,
			contentFilterTierOverride: null,
			contentFilterLogOnly: false,
			contentFilterExempt: false,
		},
		"openai",
		{
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			providerIds: ["openai"],
			enforce: true,
			shadowClassifiers: ["jev", "internal"],
			decidingFailureFallback: "enforce",
			...settings,
		},
	);
	if (!plan) {
		throw new Error("expected a plan");
	}
	return plan;
}

const violating: OpenAIModerationResult = {
	flagged: true,
	category_scores: { violence: 0.99 },
};
const clean: OpenAIModerationResult = {
	flagged: false,
	category_scores: { violence: 0.01 },
};
const check = (
	results: OpenAIModerationResult[],
	expected = results.length,
): ContentFilterTextCheck => ({ expected, scored: results.length, results });

async function pick(
	reports: [ContentFilterClassifier, ContentFilterTextCheck | null][],
	timeoutMs = 10,
) {
	const verdicts = new ShadowTextVerdicts(await planFor());
	for (const [classifier, report] of reports) {
		verdicts.report(classifier, report);
	}
	const found = await verdicts.first(timeoutMs, undefined);
	return found && [found.classifier, found.evaluation.violation];
}

describe("ShadowTextVerdicts", () => {
	test("the first configured shadow wins, whichever answers first", async () => {
		expect(
			await pick([
				["internal", check([violating])],
				["jev", check([clean])],
			]),
		).toEqual(["jev", false]);
	});

	test("skips a shadow without a verdict", async () => {
		expect(
			await pick([
				["jev", null],
				["internal", check([violating])],
			]),
		).toEqual(["internal", true]);
		// Clean so far, but part of the text went unscored.
		expect(
			await pick([
				["jev", check([clean], 2)],
				["internal", check([violating])],
			]),
		).toEqual(["internal", true]);
		// A violation is a verdict whatever happened to the other chunks.
		expect(await pick([["jev", check([violating], 2)]])).toEqual(["jev", true]);
	});

	test("takes a later shadow once the time is up", async () => {
		expect(await pick([["internal", check([violating])]])).toEqual([
			"internal",
			true,
		]);
		expect(await pick([])).toBeNull();
	});

	test("waits for a verdict that is still to come", async () => {
		const verdicts = new ShadowTextVerdicts(await planFor());
		const found = verdicts.first(5_000, undefined);
		setTimeout(() => {
			verdicts.report("jev", null);
			verdicts.report("internal", check([violating]));
			// Only the first report counts.
			verdicts.report("internal", null);
		}, 5);
		expect((await found)?.classifier).toBe("internal");
	});

	test("stops waiting when the shadows have ended", async () => {
		const verdicts = new ShadowTextVerdicts(await planFor());
		const found = verdicts.first(60_000, undefined);
		verdicts.close();
		expect(await found).toBeNull();
	});

	test("rejects when the client hangs up", async () => {
		const verdicts = new ShadowTextVerdicts(await planFor());
		const controller = new AbortController();
		const found = verdicts.first(60_000, controller.signal);
		controller.abort(new Error("client gone"));
		await expect(found).rejects.toThrow("client gone");
	});
});

describe("fallback plan", () => {
	test("is set only when the setting and a shadow classifier are", async () => {
		expect((await planFor()).fallback).toEqual({
			mode: "enforce",
			groups: ["csam", "cyber"],
		});
		expect(
			(await planFor({ decidingFailureFallback: "off" })).fallback,
		).toBeUndefined();
		expect(
			(await planFor({ shadowClassifiers: ["openai"] })).fallback,
		).toBeUndefined();
	});

	test("only monitors where the plan does not enforce", async () => {
		expect((await planFor({ enforce: false })).fallback?.mode).toBe("monitor");
		expect((await planFor({}, true)).fallback?.mode).toBe("monitor");
	});
});
