import { isEuGatewayMode } from "@/lib/eu-mode.js";

import {
	CONTENT_FILTER_CSAM_CATEGORY,
	DEFAULT_CONTENT_FILTER_SETTINGS,
	isLowTrustOrganization,
	normalizeLowTrustSexualImagesSettings,
} from "@llmgateway/shared";

import type { ContentFilterCheckResult } from "./content-filter-classifier.js";
import type {
	ContentFilterInputType,
	GatewayContentFilterEvaluation,
} from "@llmgateway/db";
import type {
	ContentFilterBlockGroup,
	ContentFilterSettings,
	LowTrustOrganization,
} from "@llmgateway/shared";

/** What a request does with images, as far as the policy cares. */
export interface ImageRequestKind {
	/** The request carries image inputs. */
	hasImageInput: boolean;
	/** The request generates or edits images (image-output model). */
	generatesImages: boolean;
}

export const NO_IMAGE_REQUEST: ImageRequestKind = {
	hasImageInput: false,
	generatesImages: false,
};

/** Thresholds a low-trust organization's image request is held to. */
export interface LowTrustImageGate {
	/** OpenAI `sexual` score that blocks an image input or an image prompt. */
	sexualThreshold: number;
	/** OpenAI `sexual/minors` score that blocks an image prompt. */
	minorsThreshold: number;
	/** Score the text prompt too: the request generates or edits images. */
	checkPrompt: boolean;
}

export type LowTrustImageBlock = NonNullable<
	GatewayContentFilterEvaluation["lowTrustImageBlock"]
>;

/**
 * The gate for this request, or null when the policy does not apply: off, EU
 * mode (no OpenAI moderation), no image input or output, or an organization
 * that is not low-trust.
 */
export async function resolveLowTrustImageGate(
	organization: LowTrustOrganization,
	settings: ContentFilterSettings,
	request: ImageRequestKind,
	lifetimeSpend: () => Promise<number>,
	now: Date = new Date(),
): Promise<LowTrustImageGate | null> {
	if (
		isEuGatewayMode() ||
		(!request.hasImageInput && !request.generatesImages)
	) {
		return null;
	}
	// Optional: settings cached by the previous release lack this field.
	const policy = normalizeLowTrustSexualImagesSettings(
		settings.lowTrustSexualImages,
	);
	if (
		!policy.enabled ||
		!(await isLowTrustOrganization(policy, organization, lifetimeSpend, now))
	) {
		return null;
	}
	return {
		sexualThreshold: policy.sexualThreshold,
		// Optional: settings cached by an older release lack these fields.
		minorsThreshold:
			settings.lowTrustImageMinorsThreshold ??
			settings.csamScoreThreshold ??
			DEFAULT_CONTENT_FILTER_SETTINGS.csamScoreThreshold,
		checkPrompt: request.generatesImages,
	};
}

function categoryScore(
	result: { category_scores?: Record<string, number> },
	category: string,
): number | null {
	const score = result.category_scores?.[category];
	return typeof score === "number" && Number.isFinite(score) ? score : null;
}

/** The higher of two scores; null only when neither was observed. */
function maxScore(a: number | null, b: number | null): number | null {
	return a === null ? b : b === null ? a : Math.max(a, b);
}

/** An observed score at or above the threshold; a missing one never blocks. */
function meets(score: number | null, threshold: number): score is number {
	return score !== null && score >= threshold;
}

/**
 * The OpenAI score that blocks the request under the gate, if any: the prompt
 * of an image generation or edit scored `sexual/minors` or `sexual` at or above
 * its threshold, or an image input scored `sexual` at or above it. Shadow
 * results are not part of the deciding outcome and never count.
 */
export function detectLowTrustImageBlock(
	checks: ContentFilterCheckResult[],
	gate: LowTrustImageGate,
): LowTrustImageBlock | null {
	// Null until a score is observed: failed moderation never blocks.
	let image: number | null = null;
	let promptSexual: number | null = null;
	let promptMinors: number | null = null;
	for (const check of checks) {
		for (const result of check.results) {
			if (result.input_type === "image") {
				// Text-only classifiers delegate images to OpenAI moderation.
				image = maxScore(image, categoryScore(result, "sexual"));
				continue;
			}
			if (!gate.checkPrompt || check.classifier !== "openai") {
				continue;
			}
			promptSexual = maxScore(promptSexual, categoryScore(result, "sexual"));
			promptMinors = maxScore(
				promptMinors,
				categoryScore(result, CONTENT_FILTER_CSAM_CATEGORY),
			);
		}
	}
	if (gate.checkPrompt && meets(promptMinors, gate.minorsThreshold)) {
		return {
			trigger: "image_prompt_minors",
			score: promptMinors,
			threshold: gate.minorsThreshold,
		};
	}
	if (meets(image, gate.sexualThreshold)) {
		return {
			trigger: "image_input",
			score: image,
			threshold: gate.sexualThreshold,
		};
	}
	if (gate.checkPrompt && meets(promptSexual, gate.sexualThreshold)) {
		return {
			trigger: "image_prompt",
			score: promptSexual,
			threshold: gate.sexualThreshold,
		};
	}
	return null;
}

function withItem<T>(items: readonly T[] | undefined, item: T): T[] {
	const list = [...(items ?? [])];
	return list.includes(item) ? list : [...list, item];
}

/**
 * Mark the deciding evaluation blocked when the gate fires, with the matched
 * category, group and input recorded like any other violation, so flagged
 * payload preservation and the content filter stats pick it up.
 */
export function applyLowTrustImageGate<
	T extends {
		evaluation: GatewayContentFilterEvaluation;
		results: ContentFilterCheckResult[];
	},
>(outcome: T, gate: LowTrustImageGate): T {
	const block = detectLowTrustImageBlock(outcome.results, gate);
	if (!block) {
		return outcome;
	}
	const minors = block.trigger === "image_prompt_minors";
	const category = minors ? CONTENT_FILTER_CSAM_CATEGORY : "sexual";
	const group: ContentFilterBlockGroup = minors ? "csam" : "sexual";
	const inputType: ContentFilterInputType =
		block.trigger === "image_input" ? "image" : "text";
	// The gate blocks, so a below-block-bar mark no longer describes the action.
	const { belowCsamBlockBar: _belowBar, ...evaluation } = outcome.evaluation;
	return {
		...outcome,
		evaluation: {
			...evaluation,
			violation: true,
			action: "blocked",
			matchedCategories: withItem(evaluation.matchedCategories, category),
			matchedGroups: withItem(evaluation.matchedGroups, group),
			matchedInputTypes: withItem(evaluation.matchedInputTypes, inputType),
			categoryInputTypes: {
				...evaluation.categoryInputTypes,
				[category]: withItem(
					evaluation.categoryInputTypes?.[category],
					inputType,
				),
			},
			lowTrustImageBlock: block,
		},
	};
}
