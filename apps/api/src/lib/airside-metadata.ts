import { z } from "zod";

import {
	REASONING_EFFORTS,
	TOOL_CHOICE_MODES,
	WEB_SEARCH_FORMATS,
} from "@llmgateway/models";

import type { AirsideModelMetadataChanges, tables } from "@llmgateway/db";

export const REASONING_EFFORT_VALUES = REASONING_EFFORTS;

export const reasoningEffortsValue = z
	.array(z.enum(REASONING_EFFORT_VALUES))
	.max(REASONING_EFFORTS.length);

export const supportedToolChoicesValue = z
	.array(z.enum(TOOL_CHOICE_MODES))
	.max(TOOL_CHOICE_MODES.length);

/** How the endpoint takes web search over Chat Completions; null leaves the
 *  provider's built-in translation, if any. */
export const webSearchFormatValue = z.enum(WEB_SEARCH_FORMATS);

export const quantizationValue = z.enum([
	"int4",
	"int8",
	"fp4",
	"fp6",
	"fp8",
	"fp16",
	"bf16",
	"fp32",
]);

/** A positive number that fits its `integer` column. */
export const positiveInteger = z.number().int().positive().max(2_147_483_647);

/** Non-price fields a carrier may change on a listing. On an active listing
 *  the diff is filed for admin approval instead of applied. */
export const airsideModelMetadataSchema = z.object({
	quantization: quantizationValue.nullish(),
	displayName: z.string().max(200).nullish(),
	description: z.string().max(2000).nullish(),
	family: z.string().min(1).max(100).optional(),
	contextSize: positiveInteger.nullish(),
	maxOutput: positiveInteger.nullish(),
	streaming: z.boolean().optional(),
	vision: z.boolean().optional(),
	audio: z.boolean().optional(),
	tools: z.boolean().optional(),
	supportedToolChoices: supportedToolChoicesValue.nullish(),
	// Inline image URLs as data URLs; request shaping, not a capability claim.
	requiresBase64Images: z.boolean().optional(),
	// Changes what is sent upstream, so a change on a listing with web search
	// needs a passing preflight in the new format.
	webSearchFormat: webSearchFormatValue.nullish(),
	// Raising any capability needs a passing preflight (see the PATCH route).
	jsonOutput: z.boolean().optional(),
	jsonOutputSchema: z.boolean().optional(),
	reasoning: z.boolean().optional(),
	reasoningMaxTokens: z.boolean().optional(),
	webSearch: z.boolean().optional(),
	reasoningEfforts: reasoningEffortsValue.nullish(),
	maxRpm: positiveInteger.nullish(),
	maxRpd: positiveInteger.nullish(),
	rateLimitScope: z.enum(["global", "per_org"]).optional(),
	rateLimitMode: z.enum(["strict", "soft"]).optional(),
});

export type AirsideModelMetadataInput = z.infer<
	typeof airsideModelMetadataSchema
>;

type DraftModelRow = typeof tables.providerDraftModel.$inferSelect;

/** Drop undefined keys so an empty diff is detectable and JSON-safe. */
export function pickMetadataChanges(
	body: AirsideModelMetadataInput,
): AirsideModelMetadataChanges {
	return Object.fromEntries(
		Object.entries(body).filter(([, value]) => value !== undefined),
	) as AirsideModelMetadataChanges;
}

/** Only the keys whose value differs from the listing's current row, so an
 *  unchanged save is a no-op instead of a filing. */
export function diffMetadataChanges(
	row: DraftModelRow,
	changes: AirsideModelMetadataChanges,
): AirsideModelMetadataChanges {
	return Object.fromEntries(
		Object.entries(changes).filter(
			([key, value]) =>
				JSON.stringify(value) !==
				JSON.stringify(row[key as keyof AirsideModelMetadataChanges]),
		),
	) as AirsideModelMetadataChanges;
}

/** The listing's current values for exactly the keys a filing proposes. */
export function currentMetadataFor(
	row: DraftModelRow,
	changes: AirsideModelMetadataChanges,
): AirsideModelMetadataChanges {
	const current: Record<string, unknown> = {};
	for (const key of Object.keys(
		changes,
	) as (keyof AirsideModelMetadataChanges)[]) {
		current[key] = row[key];
	}
	return current as AirsideModelMetadataChanges;
}

export function listingMetadataSnapshot(
	row: DraftModelRow,
): AirsideModelMetadataChanges {
	return Object.fromEntries(
		airsideModelMetadataSchema
			.keyof()
			.options.filter((key) => key !== "family" || row.family !== null)
			.map((key) => [key, row[key]]),
	) as AirsideModelMetadataChanges;
}
