import { describe, expect, it } from "vitest";

import {
	ADDITIONAL_BLOCK_GROUP_NAMES,
	BLOCK_GROUP_RULE_PREFIXES,
	CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS,
	CONTENT_FILTER_BLOCK_GROUPS,
} from "@llmgateway/shared";

import { blockGroupHint } from "./content-filter-groups";

const GROUPS = [
	...CONTENT_FILTER_BLOCK_GROUPS,
	...CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS,
];

type HintSettings = Parameters<typeof blockGroupHint>[1];

const hint = (
	group: (typeof GROUPS)[number],
	classifier: HintSettings["classifier"],
	settings: Partial<HintSettings> = {},
) =>
	blockGroupHint(group, {
		classifier,
		fallback: "off",
		moderateImages: true,
		lowTrustImages: false,
		eu: false,
		...settings,
	});

const withHint = (
	text: string,
	classifier: HintSettings["classifier"],
	settings?: Partial<HintSettings>,
) => GROUPS.filter((group) => hint(group, classifier, settings).includes(text));

describe("block group hints", () => {
	it("name the groups without effect for the deciding classifier", () => {
		const additional = [
			"deception",
			"evasion",
			"minor_safety",
			"explicit",
			"general_harm",
		];
		for (const [classifier, text] of [
			["openai", "no effect while OpenAI decides"],
			["jev", "no effect while Jev decides"],
		] as const) {
			for (const fallback of ["off", "monitor"] as const) {
				expect(withHint(text, classifier, { fallback })).toEqual([
					"cyber",
					...additional,
				]);
			}
			// An enforcing fallback blocks the original groups, if selected.
			expect(withHint(text, classifier, { fallback: "enforce" })).toEqual(
				additional,
			);
		}
		expect(withHint("no effect", "internal", { eu: true })).toEqual([
			"violence",
			"illicit",
		]);
	});

	it("follow image moderation while the internal classifier decides", () => {
		const imageHints = [
			"Covers images only while the internal classifier decides.",
			"Has no effect while image moderation is off.",
			"Covers only images of low-trust organizations while image moderation is off.",
		];
		for (const [moderateImages, lowTrustImages, expected] of [
			[true, false, imageHints[0]],
			[true, true, imageHints[0]],
			[false, false, imageHints[1]],
			[false, true, imageHints[2]],
		] as const) {
			const settings = { moderateImages, lowTrustImages };
			for (const text of imageHints) {
				expect(withHint(text, "internal", settings)).toEqual(
					text === expected ? ["violence", "illicit"] : [],
				);
				// OpenAI and Jev have both groups' categories for text as well.
				expect(withHint(text, "openai", settings)).toEqual([]);
				expect(withHint(text, "jev", settings)).toEqual([]);
				expect(withHint(text, "internal", { ...settings, eu: true })).toEqual(
					[],
				);
			}
		}
	});

	it("describe internal coverage without a rule name", () => {
		expect(hint("evasion", "openai")).toBe(
			"OpenAI and Jev: not covered. Internal classifier: attempts to get around the filter. Has no effect while OpenAI decides.",
		);
		const names = [
			...BLOCK_GROUP_RULE_PREFIXES.map(([prefix]) => prefix),
			...Object.values(ADDITIONAL_BLOCK_GROUP_NAMES).flatMap(
				({ rules }) => rules ?? [],
			),
		];
		for (const group of GROUPS) {
			const text = hint(group, "internal");
			expect(text).not.toContain(": covered.");
			expect(names.filter((name) => text.includes(name))).toEqual([]);
		}
	});
});
