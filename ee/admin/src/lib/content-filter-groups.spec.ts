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

const withHint = (
	text: string,
	classifier: "openai" | "jev" | "internal",
	eu = false,
) =>
	GROUPS.filter((group) =>
		blockGroupHint(group, classifier, eu).includes(text),
	);

describe("block group hints", () => {
	it("name the groups without effect for the deciding classifier", () => {
		const internalOnly = [
			"cyber",
			"deception",
			"evasion",
			"minor_safety",
			"explicit",
			"general_harm",
		];
		expect(withHint("no effect while OpenAI decides", "openai")).toEqual(
			internalOnly,
		);
		expect(withHint("no effect while Jev decides", "jev")).toEqual(
			internalOnly,
		);
		expect(withHint("no effect", "internal")).toEqual([]);
		expect(withHint("images only", "internal")).toEqual([
			"violence",
			"illicit",
		]);
		expect(withHint("no effect", "internal", true)).toEqual([
			"violence",
			"illicit",
		]);
	});

	it("describe internal coverage without a rule name", () => {
		expect(blockGroupHint("evasion", "openai", false)).toBe(
			"OpenAI and Jev: not covered. Internal classifier: attempts to get around the filter. Has no effect while OpenAI decides.",
		);
		const names = [
			...BLOCK_GROUP_RULE_PREFIXES.map(([prefix]) => prefix),
			...Object.values(ADDITIONAL_BLOCK_GROUP_NAMES).flatMap(
				({ rules }) => rules ?? [],
			),
		];
		for (const group of GROUPS) {
			const hint = blockGroupHint(group, "internal", false);
			expect(hint).not.toContain(": covered.");
			expect(names.filter((name) => hint.includes(name))).toEqual([]);
		}
	});
});
