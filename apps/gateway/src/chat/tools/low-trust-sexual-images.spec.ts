import { afterEach, describe, expect, it, vi } from "vitest";

import {
	DEFAULT_CONTENT_FILTER_SETTINGS,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
} from "@llmgateway/shared";

import {
	applyLowTrustImageGate,
	detectLowTrustImageBlock,
	resolveLowTrustImageGate,
} from "./low-trust-sexual-images.js";
import { getContentFilterBlockMessage } from "./tiered-content-filter.js";

import type { ContentFilterCheckResult } from "./content-filter-classifier.js";
import type { LowTrustImageGate } from "./low-trust-sexual-images.js";
import type { OpenAIModerationResult } from "./openai-content-filter.js";
import type { GatewayContentFilterEvaluation } from "@llmgateway/db";

function check(
	classifier: ContentFilterCheckResult["classifier"],
	results: OpenAIModerationResult[],
): ContentFilterCheckResult {
	return {
		classifier,
		flagged: false,
		model: "omni-moderation-latest",
		upstreamRequestId: null,
		results,
		responses: [],
		errors: [],
		durationMs: 1,
	};
}

const image = (scores: Record<string, number>): OpenAIModerationResult => ({
	category_scores: scores,
	input_type: "image",
});
const text = (scores: Record<string, number>): OpenAIModerationResult => ({
	category_scores: scores,
});

const gate: LowTrustImageGate = {
	sexualThreshold: 0.5,
	minorsThreshold: 0.2,
	checkPrompt: false,
};
const imageGeneration: LowTrustImageGate = { ...gate, checkPrompt: true };

describe("detectLowTrustImageBlock", () => {
	it("blocks an image input at the threshold, not below it", () => {
		expect(
			detectLowTrustImageBlock(
				[check("openai", [image({ sexual: 0.5 })])],
				gate,
			),
		).toEqual({ trigger: "image_input", score: 0.5, threshold: 0.5 });
		expect(
			detectLowTrustImageBlock(
				[check("openai", [image({ sexual: 0.4999 })])],
				gate,
			),
		).toBeNull();
	});

	it("counts images a text-only classifier delegated to OpenAI", () => {
		expect(
			detectLowTrustImageBlock(
				[check("internal", [text({ sexual: 0.99 }), image({ sexual: 0.8 })])],
				gate,
			),
		).toMatchObject({ trigger: "image_input", score: 0.8 });
	});

	it("ignores the prompt unless the request generates or edits images", () => {
		const checks = [
			check("openai", [text({ sexual: 0.99, "sexual/minors": 0.99 })]),
		];
		expect(detectLowTrustImageBlock(checks, gate)).toBeNull();
		expect(detectLowTrustImageBlock(checks, imageGeneration)).toMatchObject({
			trigger: "image_prompt_minors",
			score: 0.99,
		});
	});

	it("blocks an image prompt on OpenAI sexual or sexual/minors at their thresholds", () => {
		expect(
			detectLowTrustImageBlock(
				[check("openai", [text({ sexual: 0.5, "sexual/minors": 0.19 })])],
				imageGeneration,
			),
		).toEqual({ trigger: "image_prompt", score: 0.5, threshold: 0.5 });
		expect(
			detectLowTrustImageBlock(
				[check("openai", [text({ sexual: 0.1, "sexual/minors": 0.2 })])],
				imageGeneration,
			),
		).toEqual({ trigger: "image_prompt_minors", score: 0.2, threshold: 0.2 });
		expect(
			detectLowTrustImageBlock(
				[check("openai", [text({ sexual: 0.49, "sexual/minors": 0.19 })])],
				imageGeneration,
			),
		).toBeNull();
	});

	it("never blocks on a score moderation did not return", () => {
		expect(
			detectLowTrustImageBlock([check("openai", [text({}), image({})])], {
				sexualThreshold: 0.1,
				minorsThreshold: 0,
				checkPrompt: true,
			}),
		).toBeNull();
		expect(
			detectLowTrustImageBlock([check("openai", [])], {
				sexualThreshold: 0.1,
				minorsThreshold: 0,
				checkPrompt: true,
			}),
		).toBeNull();
	});

	it("never reads another classifier's text scores as OpenAI's", () => {
		expect(
			detectLowTrustImageBlock(
				[check("jev", [text({ sexual: 1, "sexual/minors": 1 })])],
				imageGeneration,
			),
		).toBeNull();
	});
});

describe("applyLowTrustImageGate", () => {
	const evaluation: GatewayContentFilterEvaluation = {
		sampled: true,
		classifier: "openai",
		provider: "openai",
		tier: 0,
		overridden: false,
		level: "strict",
		violation: false,
		action: "passed",
		enforced: false,
		exemptReason: "global_log_only",
		flagged: false,
		matchedCategories: [],
		matchedGroups: [],
		categoryScores: { sexual: 0.6 },
		moderationFailed: false,
	};

	it("marks the evaluation blocked and records what matched", () => {
		const outcome = applyLowTrustImageGate(
			{ evaluation, results: [check("openai", [image({ sexual: 0.6 })])] },
			gate,
		);
		expect(outcome.evaluation).toMatchObject({
			violation: true,
			action: "blocked",
			matchedCategories: ["sexual"],
			matchedGroups: ["sexual"],
			matchedInputTypes: ["image"],
			categoryInputTypes: { sexual: ["image"] },
			lowTrustImageBlock: { trigger: "image_input", score: 0.6 },
		});
	});

	it("records a minors prompt under the child-safety group", () => {
		const outcome = applyLowTrustImageGate(
			{
				evaluation,
				results: [check("openai", [text({ "sexual/minors": 0.3 })])],
			},
			imageGeneration,
		);
		expect(outcome.evaluation).toMatchObject({
			matchedCategories: ["sexual/minors"],
			matchedGroups: ["csam"],
			matchedInputTypes: ["text"],
		});
	});

	it("drops the below-block-bar mark when the gate blocks", () => {
		const outcome = applyLowTrustImageGate(
			{
				evaluation: {
					...evaluation,
					violation: true,
					action: "logged",
					belowCsamBlockBar: true,
				},
				results: [check("openai", [image({ sexual: 0.6 })])],
			},
			gate,
		);
		expect(outcome.evaluation.action).toBe("blocked");
		expect(outcome.evaluation).not.toHaveProperty("belowCsamBlockBar");
	});

	it("leaves a passing outcome untouched", () => {
		const outcome = {
			evaluation,
			results: [check("openai", [image({ sexual: 0.1 })])],
		};
		expect(applyLowTrustImageGate(outcome, gate)).toBe(outcome);
	});
});

describe("getContentFilterBlockMessage with a low-trust block", () => {
	const image = { trigger: "image_input", score: 0.6, threshold: 0.5 } as const;
	const minors = {
		trigger: "image_prompt_minors",
		score: 0.3,
		threshold: 0.2,
	} as const;

	it("ignores the log-only general filter's groups", () => {
		expect(
			getContentFilterBlockMessage(
				{ blockGroups: null, enforce: false },
				["sexual", "csam"],
				image,
			),
		).toBe(GATEWAY_CONTENT_FILTER_MESSAGE);
	});

	it("names child safety for the minors trigger, or an enforced csam match", () => {
		expect(
			getContentFilterBlockMessage(
				{ blockGroups: ["sexual"], enforce: false },
				["csam"],
				minors,
			),
		).toBe(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE);
		expect(
			getContentFilterBlockMessage(
				{ blockGroups: null, enforce: true },
				["sexual", "csam"],
				image,
			),
		).toBe(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE);
	});
});

describe("resolveLowTrustImageGate", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	const young = {
		plan: "pro",
		createdAt: new Date(),
		trustTierOverride: null,
		contentFilterLogOnly: false,
		contentFilterExempt: false,
	};
	const settings = {
		...DEFAULT_CONTENT_FILTER_SETTINGS,
		csamScoreThreshold: 0.05,
		lowTrustSexualImages: {
			enabled: true,
			maxOrgAgeDays: 30,
			minLifetimeSpend: 100,
			sexualThreshold: 0.6,
		},
	};
	const spend = async () => 0;

	it("applies to a low-trust organization's image request", async () => {
		expect(
			await resolveLowTrustImageGate(
				young,
				settings,
				{ hasImageInput: false, generatesImages: true },
				spend,
			),
		).toEqual({
			sexualThreshold: 0.6,
			minorsThreshold: 0.05,
			checkPrompt: true,
		});
	});

	it("reads the flag bar unless its own minors bar is set", async () => {
		const request = { hasImageInput: true, generatesImages: false };
		expect(
			(await resolveLowTrustImageGate(young, settings, request, spend))
				?.minorsThreshold,
		).toBe(0.05);
		expect(
			(
				await resolveLowTrustImageGate(
					young,
					{ ...settings, lowTrustImageMinorsThreshold: 0.3 },
					request,
					spend,
				)
			)?.minorsThreshold,
		).toBe(0.3);
	});

	it("skips text-only requests, disabled settings, exempt organizations and the EU gateway", async () => {
		const images = { hasImageInput: true, generatesImages: false };
		expect(
			await resolveLowTrustImageGate(
				young,
				settings,
				{ hasImageInput: false, generatesImages: false },
				spend,
			),
		).toBeNull();
		expect(
			await resolveLowTrustImageGate(
				young,
				{
					...settings,
					lowTrustSexualImages: {
						...settings.lowTrustSexualImages,
						enabled: false,
					},
				},
				images,
				spend,
			),
		).toBeNull();
		expect(
			await resolveLowTrustImageGate(
				{ ...young, plan: "enterprise" },
				settings,
				images,
				spend,
			),
		).toBeNull();
		vi.stubEnv("GATEWAY_REGION", "eu");
		expect(
			await resolveLowTrustImageGate(young, settings, images, spend),
		).toBeNull();
	});
});
