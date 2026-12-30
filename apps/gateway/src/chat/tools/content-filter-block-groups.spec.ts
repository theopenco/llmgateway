import { describe, expect, test, vi } from "vitest";

import {
	ADDITIONAL_BLOCK_GROUP_NAMES,
	BLOCK_GROUP_CATEGORIES,
	BLOCK_GROUP_RULE_PREFIXES,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
	parseContentFilterSettings,
	type ContentFilterAdditionalBlockGroup,
	type ContentFilterBlockGroup,
} from "@llmgateway/shared";

import {
	ShadowTextVerdicts,
	withFallbackVerdict,
} from "./content-filter-fallback.js";
import { getPreservedFlaggedGroups } from "./flagged-payload.js";
import { toInternalModerationResult } from "./internal-content-filter.js";
import {
	buildGatewayContentFilterEvaluation,
	evaluateTieredContentFilter,
	getContentFilterEvaluationMessage,
	resolveTieredContentFilterPlan,
} from "./tiered-content-filter.js";

import type { OpenAIModerationResult } from "./openai-content-filter.js";
import type { TieredContentFilterPlan } from "./tiered-content-filter.js";

vi.mock("@/lib/org-rate-limit.js", () => ({
	getOrganizationLifetimeSpend: vi.fn(async () => 0),
}));

type Original = ContentFilterBlockGroup | null;
type Additional = ContentFilterAdditionalBlockGroup | null;

// Name, its group in `blockGroups`, its group in `additionalBlockGroups`. The
// second column is fixed: a change there alters what stored settings block.
type Row = [string, Original, Additional];

const CATEGORIES: Row[] = [
	["sexual/minors", "csam", null],
	["sexual", "sexual", null],
	["violence", null, "violence"],
	["violence/graphic", null, "violence"],
	["harassment", null, "hate_harassment"],
	["harassment/threatening", null, "hate_harassment"],
	["hate", null, "hate_harassment"],
	["hate/threatening", null, "hate_harassment"],
	["illicit", null, "illicit"],
	["illicit/violent", null, "illicit"],
	["self-harm", null, "self_harm"],
	["self-harm/intent", null, "self_harm"],
	["self-harm/instructions", null, "self_harm"],
	["invented", null, null],
];

/**
 * Rows for the internal names in the mapping, which only the mapping spells
 * out: their groups are fixed here by position.
 */
function rows(names: string[], groups: [Original, Additional, number][]) {
	const fixed = groups.flatMap(([group, additional, count]) =>
		Array.from({ length: count }, () => [group, additional] as const),
	);
	expect(names).toHaveLength(fixed.length);
	return names.map((name, index): Row => [name, ...fixed[index]]);
}

const RULES: Row[] = [
	...rows(
		BLOCK_GROUP_RULE_PREFIXES.map(([prefix]) => `${prefix}invented`),
		[
			["csam", null, 2],
			["sexual", null, 1],
			["cyber", null, 2],
		],
	),
	...rows(
		Object.values(ADDITIONAL_BLOCK_GROUP_NAMES).flatMap(
			({ rules }) => rules ?? [],
		),
		[
			[null, "hate_harassment", 2],
			[null, "self_harm", 1],
			[null, "deception", 1],
			[null, "evasion", 2],
			[null, "minor_safety", 3],
			[null, "explicit", 2],
			[null, "general_harm", 2],
		],
	),
	["invented", null, null],
];

const TAGS = Object.keys(BLOCK_GROUP_CATEGORIES).filter(
	(name) => !CATEGORIES.some(([category]) => category === name),
);

const openai = (...categories: string[]): OpenAIModerationResult => ({
	flagged: true,
	categories: Object.fromEntries(categories.map((name) => [name, true])),
	category_scores: Object.fromEntries(categories.map((name) => [name, 0.95])),
});

const internal = (reasons: string[], tags: string[] = []) =>
	toInternalModerationResult({ block: true, reasons, tags });

interface Case {
	name: string;
	results: OpenAIModerationResult[];
	groups: ContentFilterBlockGroup[];
}

const groupsOf = (...entries: Row[]) => [
	...new Set(entries.flatMap(([, group]) => group ?? [])),
];

const pairs = (entries: Row[]) =>
	entries.flatMap((a, index) =>
		entries.slice(index + 1).map((b): [Row, Row] => [a, b]),
	);

/** Every name alone and in pairs, with the `blockGroups` groups it matches. */
const CASES: Case[] = [
	...CATEGORIES.map((a) => ({
		name: a[0],
		results: [openai(a[0])],
		groups: groupsOf(a),
	})),
	...RULES.map((a) => ({
		name: a[0],
		results: [internal([a[0]], TAGS)],
		groups: groupsOf(a),
	})),
	...TAGS.map((tag) => ({
		name: tag,
		results: [internal([], [tag])],
		groups: [],
	})),
	...pairs(CATEGORIES).map(([a, b]) => ({
		name: `${a[0]} + ${b[0]}`,
		results: [openai(a[0], b[0])],
		groups: groupsOf(a, b),
	})),
	...pairs(RULES).map(([a, b]) => ({
		name: `${a[0]} + ${b[0]}`,
		results: [internal([a[0], b[0]], TAGS)],
		groups: groupsOf(a, b),
	})),
	// A text block next to an image that OpenAI flagged.
	...RULES.flatMap((a) =>
		CATEGORIES.map((b) => ({
			name: `${a[0]} + image ${b[0]}`,
			results: [
				internal([a[0]]),
				{ ...openai(b[0]), input_type: "image" as const },
			],
			groups: groupsOf(a, b),
		})),
	),
];

const ORG = {
	id: "org-id",
	plan: "pro" as const,
	kind: "default" as const,
	createdAt: new Date(),
	trustTierOverride: null,
	contentFilterTierOverride: null,
	contentFilterLogOnly: false,
	contentFilterExempt: false,
};

async function planFor(stored: object): Promise<TieredContentFilterPlan> {
	const plan = await resolveTieredContentFilterPlan(
		ORG,
		"openai",
		parseContentFilterSettings(
			JSON.stringify({ providerIds: ["openai"], enforce: true, ...stored }),
		),
	);
	expect(plan?.enforce).toBe(true);
	return plan!;
}

function decide(
	plan: TieredContentFilterPlan,
	results: OpenAIModerationResult[],
	level: "strict" | "lenient" = "strict",
) {
	const evaluation = buildGatewayContentFilterEvaluation(
		plan,
		evaluateTieredContentFilter(results, level, plan.csamScoreThreshold),
		false,
		1,
	);
	return {
		evaluation,
		action: evaluation.action,
		message: getContentFilterEvaluationMessage(plan, evaluation),
	};
}

describe("settings stored without additional groups", () => {
	test.each([
		[null],
		[[]],
		[["csam"]],
		[["sexual"]],
		[["cyber"]],
		[["csam", "sexual"]],
		[["csam", "cyber"]],
		[["sexual", "cyber"]],
		[["csam", "sexual", "cyber"]],
	] as [ContentFilterBlockGroup[] | null][])(
		"decide every name as before with %j",
		async (blockGroups) => {
			const plan = await planFor({ blockGroups });
			expect(plan).not.toHaveProperty("additionalBlockGroups");
			for (const level of ["strict", "lenient"] as const) {
				expect(
					CASES.map(({ name, results }) => {
						const { action, message, evaluation } = decide(
							plan,
							results,
							level,
						);
						return {
							name,
							groups: [...(evaluation.matchedGroups ?? [])].sort(),
							action,
							message,
						};
					}),
				).toEqual(
					CASES.map(({ name, groups }) => {
						const authorized = blockGroups
							? groups.filter((group) => blockGroups.includes(group))
							: groups;
						return {
							name,
							groups: [...groups].sort(),
							action:
								blockGroups === null || authorized.length > 0
									? "blocked"
									: "logged",
							message: authorized.includes("csam")
								? GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE
								: GATEWAY_CONTENT_FILTER_MESSAGE,
						};
					}),
				);
			}
			expect(decide(plan, []).action).toBe("passed");
		},
	);

	test("additional groups do nothing while every violation blocks", async () => {
		expect(
			await planFor({ blockGroups: null, additionalBlockGroups: ["violence"] }),
		).not.toHaveProperty("additionalBlockGroups");
	});
});

describe("additional block groups", () => {
	test("block exactly their own names, with the neutral message", async () => {
		const names = [
			...CATEGORIES.map((entry) => ({
				entry,
				results: [openai(entry[0])],
			})),
			...RULES.map((entry) => ({ entry, results: [internal([entry[0]])] })),
		];
		const groups = new Set(names.map(({ entry }) => entry[2]).filter(Boolean));
		expect(groups.size).toBe(9);
		for (const group of groups) {
			const plan = await planFor({
				blockGroups: [],
				additionalBlockGroups: [group],
			});
			for (const { entry, results } of names) {
				const { action, message } = decide(plan, results);
				expect({ name: entry[0], group, action }).toEqual({
					name: entry[0],
					group,
					action: entry[2] === group ? "blocked" : "logged",
				});
				expect(message).toBe(GATEWAY_CONTENT_FILTER_MESSAGE);
			}
		}
	});

	test("an unselected child-safety match does not name the policy", async () => {
		const results = [openai("sexual/minors", "violence")];
		const only = { blockGroups: [], additionalBlockGroups: ["violence"] };
		expect(decide(await planFor(only), results)).toMatchObject({
			action: "blocked",
			message: GATEWAY_CONTENT_FILTER_MESSAGE,
		});
		expect(
			decide(await planFor({ ...only, blockGroups: ["csam"] }), results),
		).toMatchObject({
			action: "blocked",
			message: GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		});
	});

	test("never preserve a payload or let the fallback block", async () => {
		const plan = await planFor({
			blockGroups: ["csam"],
			additionalBlockGroups: ["violence"],
			shadowClassifiers: ["jev"],
			decidingFailureFallback: "enforce",
		});
		const violence = [openai("violence")];
		const { evaluation } = decide(plan, violence);
		expect(evaluation).toMatchObject({
			action: "blocked",
			matchedGroups: [],
			matchedAdditionalGroups: ["violence"],
		});
		expect(getPreservedFlaggedGroups(plan, evaluation, false)).toEqual([]);

		const shadows = new ShadowTextVerdicts(plan);
		shadows.report("jev", { expected: 1, scored: 1, results: violence });
		const outcome = await withFallbackVerdict(
			plan,
			plan.fallback!,
			{ evaluation: decide(plan, []).evaluation, results: [] },
			shadows,
			undefined,
		);
		expect(outcome.evaluation.fallback).toMatchObject({
			mode: "enforce",
			violation: true,
			action: "logged",
		});
	});
});
