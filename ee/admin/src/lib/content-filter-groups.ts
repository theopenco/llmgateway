import {
	CONTENT_FILTER_BLOCK_GROUPS,
	getContentFilterGroupCoverage,
} from "@llmgateway/shared";

import type { ContentFilterSettingsInput } from "./admin-settings";
import type { ContentFilterAdditionalBlockGroup } from "@llmgateway/shared";

export type BlockGroup = NonNullable<
	ContentFilterSettingsInput["blockGroups"]
>[number];

export type AnyBlockGroup = BlockGroup | ContentFilterAdditionalBlockGroup;

// Plain words only: the classifier's own rule names stay out of the form.
const INTERNAL_COVERAGE: Partial<Record<AnyBlockGroup, string>> = {
	csam: "sexual content about minors and grooming",
	sexual: "undressing people in images",
	cyber: "malware and attacks on systems",
	hate_harassment: "pressure on or harm to a real person",
	self_harm: "beliefs or reliance on the assistant that put the user at risk",
	deception: "manipulating many people",
	evasion: "attempts to get around the filter",
	minor_safety: "posing as a minor and other risks to minors",
	explicit: "requests for explicit content",
	general_harm: "harm without a more specific group",
};

const DECIDING_LABELS: Record<
	ContentFilterSettingsInput["classifier"],
	string
> = {
	openai: "OpenAI",
	jev: "Jev",
	internal: "the internal classifier",
};

/**
 * What a block group covers and whether it takes effect with the deciding
 * classifier and its fallback. The EU runs only the internal classifier.
 */
export function blockGroupHint(
	group: AnyBlockGroup,
	classifier: ContentFilterSettingsInput["classifier"],
	fallback: ContentFilterSettingsInput["decidingFailureFallback"],
	eu: boolean,
): string {
	const { categories, internal } = getContentFilterGroupCoverage(group);
	const parts = [
		internal
			? `Internal classifier: ${INTERNAL_COVERAGE[group] ?? "covered"}.`
			: "Internal classifier: not covered.",
	];
	if (eu) {
		return [...parts, ...(internal ? [] : ["Has no effect here."])].join(" ");
	}
	parts.unshift(
		categories.length > 0
			? `OpenAI and Jev: ${categories.join(", ")}.`
			: "OpenAI and Jev: not covered.",
	);
	// An enforcing fallback also blocks the original groups, if selected here.
	const fallbackBlocks =
		fallback === "enforce" &&
		CONTENT_FILTER_BLOCK_GROUPS.some((original) => original === group);
	if (classifier !== "internal" && categories.length === 0 && !fallbackBlocks) {
		parts.push(`Has no effect while ${DECIDING_LABELS[classifier]} decides.`);
	}
	// Images go to OpenAI whichever classifier decides on the text.
	if (classifier === "internal" && !internal) {
		parts.push(
			`Covers images only while ${DECIDING_LABELS[classifier]} decides.`,
		);
	}
	return parts.join(" ");
}
