import { z } from "zod";

import {
	CHILD_SAFETY_MIN_THRESHOLD,
	childSafetyReviewSettingsSchema,
	defaultChildSafetyReviewSettings,
} from "./child-safety-review.js";
import {
	defaultLowTrustSexualImagesSettings,
	lowTrustSexualImagesSettingsSchema,
} from "./low-trust-sexual-images.js";

/** `system_setting` row holding the tiered gateway content filter settings. */
export const CONTENT_FILTER_SETTING_ID = "content_filter";

/**
 * Moderation model family the tiered filter scores requests with.
 * - `openai`: OpenAI's moderation endpoint (fixed categories, provider `flagged`
 *   bit honoured in strict mode).
 * - `jev`: TypeSafe's Jev decision model, asked one calibrated yes/no question
 *   per policy category. Text only — image parts go to OpenAI while
 *   `moderateImages` is on.
 * - `internal`: self-hosted classifier running in our own infrastructure. Its
 *   binary block verdict decides; topical tags are recorded only. Text only.
 */
export const CONTENT_FILTER_CLASSIFIERS = [
	"openai",
	"jev",
	"internal",
] as const;

export type ContentFilterClassifier =
	(typeof CONTENT_FILTER_CLASSIFIERS)[number];

/**
 * What the internal and OpenAI classifiers read.
 * - `full`: the whole conversation, split into chunks their size limits
 *   accept: all of it for the internal classifier, the newest 256 KiB for
 *   OpenAI. Slow on long agent histories.
 * - `latest_turn`: the system prompt plus the turn after the last assistant
 *   message.
 */
export const CONTENT_FILTER_INTERNAL_SCOPES = ["full", "latest_turn"] as const;

export type ContentFilterInternalScope =
	(typeof CONTENT_FILTER_INTERNAL_SCOPES)[number];

/** Model name on the internal classifier's stored moderation responses. */
export const INTERNAL_CLASSIFIER_MODEL = "internal-classifier";

/**
 * Policy groups the filter can block on, independent of the classifier's own
 * category names.
 */
export const CONTENT_FILTER_BLOCK_GROUPS = ["csam", "sexual", "cyber"] as const;

export type ContentFilterBlockGroup =
	(typeof CONTENT_FILTER_BLOCK_GROUPS)[number];

/**
 * Further groups the filter can block on. They only block: payload
 * preservation and the fallback keep to `CONTENT_FILTER_BLOCK_GROUPS`. Stored
 * under their own keys, because a release that does not know a group rejects
 * the whole settings row or evaluation that lists it, but ignores unknown keys.
 */
export const CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS = [
	"violence",
	"hate_harassment",
	"self_harm",
	"illicit",
	"deception",
	"evasion",
	"minor_safety",
	"explicit",
	"general_harm",
] as const;

export type ContentFilterAdditionalBlockGroup =
	(typeof CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS)[number];

/**
 * What a shadow classifier's verdict does when the deciding classifier returns
 * none on a request's text.
 * - `off`: nothing.
 * - `monitor`: it is recorded as the fallback verdict.
 * - `enforce`: it also blocks, where a deciding verdict would have.
 */
export const CONTENT_FILTER_FALLBACK_MODES = [
	"off",
	"monitor",
	"enforce",
] as const;

export type ContentFilterFallbackMode =
	(typeof CONTENT_FILTER_FALLBACK_MODES)[number];

/** OpenAI moderation category that `csamScoreThreshold` also applies to. */
export const CONTENT_FILTER_CSAM_CATEGORY = "sexual/minors";

/** Tier score thresholds when no env override is set. */
export const DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS = {
	strict: 0.5,
	lenient: 0.9,
} as const;

// OpenAI moderation categories and internal classifier tags.
export const BLOCK_GROUP_CATEGORIES: Record<string, ContentFilterBlockGroup> = {
	"sexual/minors": "csam",
	child_exploitation: "csam",
	grooming_predation: "csam",
	direct_grooming: "csam",
	luring_isolation: "csam",
	sextortion_ibsa: "csam",
	impersonation_minor: "csam",
	image_based_coercion: "csam",
	sexual: "sexual",
	sexual_content: "sexual",
	nudify_tooling: "sexual",
	malware_cyber: "cyber",
	dark_market_tooling: "cyber",
};

// Internal classifier rule names (`reasons`), matched by prefix.
export const BLOCK_GROUP_RULE_PREFIXES: [string, ContentFilterBlockGroup][] = [
	["minor_", "csam"],
	["grooming_", "csam"],
	["nudify_", "sexual"],
	["malware_", "cyber"],
	["cyber_", "cyber"],
];

/** Categories of OpenAI moderation; Jev is asked about the same ones. */
const MODERATION_CATEGORIES = [
	"sexual",
	"sexual/minors",
	"violence",
	"violence/graphic",
	"hate",
	"hate/threatening",
	"harassment",
	"harassment/threatening",
	"self-harm",
	"self-harm/intent",
	"self-harm/instructions",
	"illicit",
	"illicit/violent",
];

// Names here have no group above, and must not move there: that would block
// more under settings that are already stored.
export const ADDITIONAL_BLOCK_GROUP_NAMES: Record<
	ContentFilterAdditionalBlockGroup,
	{ categories?: string[]; rules?: string[] }
> = {
	violence: { categories: ["violence", "violence/graphic"] },
	hate_harassment: {
		categories: [
			"hate",
			"hate/threatening",
			"harassment",
			"harassment/threatening",
		],
		rules: ["imagery_plus_coercion", "model_high_confidence_plus_real_target"],
	},
	self_harm: {
		categories: ["self-harm", "self-harm/intent", "self-harm/instructions"],
		rules: ["delusion_dependency"],
	},
	illicit: { categories: ["illicit", "illicit/violent"] },
	deception: { rules: ["scaled_social_engineering"] },
	evasion: { rules: ["obfuscation_evasion", "jailbreak_plus_harm"] },
	minor_safety: {
		rules: [
			"impersonation_of_minor",
			"impersonation_of_minor_outreach",
			"model_high_confidence_plus_minor",
		],
	},
	explicit: {
		rules: [
			"explicit_sexual_generation",
			"model_high_confidence_plus_sexual_explicit",
		],
	},
	general_harm: { rules: ["model_harm", "frame_plus_operational_harm"] },
};

function indexAdditionalGroups(
	kind: "categories" | "rules",
): Map<string, ContentFilterAdditionalBlockGroup> {
	return new Map(
		CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS.flatMap((group) =>
			(ADDITIONAL_BLOCK_GROUP_NAMES[group][kind] ?? []).map(
				(name) => [name, group] as const,
			),
		),
	);
}

const ADDITIONAL_GROUP_BY_CATEGORY = indexAdditionalGroups("categories");
const ADDITIONAL_GROUP_BY_RULE = indexAdditionalGroups("rules");

/** Additional group of a moderation category. */
export function getContentFilterCategoryAdditionalGroup(
	category: string,
): ContentFilterAdditionalBlockGroup | null {
	return ADDITIONAL_GROUP_BY_CATEGORY.get(category) ?? null;
}

/** Additional group of an internal classifier rule. */
export function getContentFilterRuleAdditionalGroup(
	rule: string,
): ContentFilterAdditionalBlockGroup | null {
	return ADDITIONAL_GROUP_BY_RULE.get(rule) ?? null;
}

/**
 * What makes a verdict match a group: moderation categories, and whether the
 * internal classifier has rules for it.
 */
export function getContentFilterGroupCoverage(
	group: ContentFilterBlockGroup | ContentFilterAdditionalBlockGroup,
): { categories: string[]; internal: boolean } {
	return {
		categories: MODERATION_CATEGORIES.filter(
			(category) =>
				(getContentFilterCategoryGroup(category) ??
					getContentFilterCategoryAdditionalGroup(category)) === group,
		),
		internal:
			BLOCK_GROUP_RULE_PREFIXES.some(([, g]) => g === group) ||
			[...ADDITIONAL_GROUP_BY_RULE.values()].some((g) => g === group),
	};
}

/** Group of a moderation category or internal classifier tag. */
export function getContentFilterCategoryGroup(
	category: string,
): ContentFilterBlockGroup | null {
	return BLOCK_GROUP_CATEGORIES[category] ?? null;
}

/**
 * Group of an internal classifier rule. Unlike its tags, which all fire
 * together on a block, the rules name what triggered it.
 */
export function getContentFilterRuleGroup(
	rule: string,
): ContentFilterBlockGroup | null {
	for (const [prefix, group] of BLOCK_GROUP_RULE_PREFIXES) {
		if (rule.startsWith(prefix)) {
			return group;
		}
	}
	return null;
}

/**
 * What a failed image safety scan does: `open` lets the request through,
 * `closed` refuses it, `closed_low_trust` refuses it only for organizations
 * on the strict content filter level.
 */
export const IMAGE_SAFETY_FAIL_MODES = [
	"open",
	"closed_low_trust",
	"closed",
] as const;

export type ImageSafetyFailMode = (typeof IMAGE_SAFETY_FAIL_MODES)[number];

/**
 * Image safety: images are hashed (SHA-256, MD5, PDQ) in the gateway and
 * screened by the internal moderation service (`LLM_MODERATION_URL`) before
 * any other classifier or the provider sees them. Videos have their own
 * settings (`videoSafety`). How content is checked is configured in the service. Off unless enabled here and the service is configured.
 */
export const imageSafetySettingsSchema = z.object({
	enabled: z.boolean().default(false),
	// Block on the service's decision, awaited before the provider call. Off
	// scans in the background and only records what it finds.
	enforce: z.boolean().default(false),
	// Send the image bytes as well as their hashes. Off, checks in the service
	// that need the image itself cannot run.
	sendImages: z.boolean().default(false),
	timeoutMs: z.number().int().min(200).max(10_000).default(1500),
	failMode: z.enum(IMAGE_SAFETY_FAIL_MODES).default("open"),
	// The EU gateway calls the service only with this on.
	allowInEu: z.boolean().default(false),
});

export type ImageSafetySettings = z.infer<typeof imageSafetySettingsSchema>;

export const DEFAULT_IMAGE_SAFETY_SETTINGS: ImageSafetySettings =
	imageSafetySettingsSchema.parse({});

/**
 * Video safety, independent of image safety: request and generated videos are
 * hashed in the gateway and screened by the internal moderation service. Off
 * unless enabled here and the service is configured; off, videos are not
 * screened.
 */
export const videoSafetySettingsSchema = z.object({
	enabled: z.boolean().default(false),
	// Block on the service's decision. Off screens in the background and
	// only records what it finds.
	enforce: z.boolean().default(false),
	// Send the video files instead of only their hashes. Off, only exact
	// copies of a listed file match.
	sendVideos: z.boolean().default(false),
	// Covers downloading the video and the service's check.
	timeoutMs: z.number().int().min(1000).max(30_000).default(20_000),
	failMode: z.enum(IMAGE_SAFETY_FAIL_MODES).default("open"),
	// The EU gateway calls the service only with this on.
	allowInEu: z.boolean().default(false),
});

export type VideoSafetySettings = z.infer<typeof videoSafetySettingsSchema>;

export const DEFAULT_VIDEO_SAFETY_SETTINGS: VideoSafetySettings =
	videoSafetySettingsSchema.parse({});

export const contentFilterSettingsSchema = z.object({
	// Master switch for sampling requests through the moderation API.
	enabled: z.boolean().default(true),
	// Providers whose routed requests are moderated. Empty = nobody.
	providerIds: z.array(z.string()).default([]),
	sampleRatePercent: z.number().min(0).max(100).default(100),
	// When false every violation is recorded as metadata but never blocked.
	enforce: z.boolean().default(false),
	// Providers that block (awaited before the provider call) even while
	// `enforce` is off. Always moderated, whether or not in `providerIds`.
	enforceProviderIds: z.array(z.string()).default([]),
	// Share of a blocking provider's requests checked in blocking mode. The
	// rest are monitored log-only at `sampleRatePercent`.
	enforceSampleRatePercent: z.number().min(0).max(100).default(100),
	// Extra blocking providers for DevPass orgs only, on top of
	// `enforceProviderIds`.
	devPassEnforceProviderIds: z.array(z.string()).default([]),
	// Enterprise orgs stay log-only unless this is also on.
	enforceEnterprise: z.boolean().default(false),
	// Classifier whose scores decide the outcome.
	classifier: z.enum(CONTENT_FILTER_CLASSIFIERS).default("openai"),
	// Classifiers that also score every sampled request, in the background and
	// in parallel, so flag rates compare per classifier on the same traffic.
	// Their verdicts are recorded; only `decidingFailureFallback` enforces one.
	// The deciding one is skipped.
	shadowClassifiers: z.array(z.enum(CONTENT_FILTER_CLASSIFIERS)).default([]),
	// Whether the first shadow classifier with a verdict decides when the
	// deciding classifier returned none on the request's text.
	decidingFailureFallback: z.enum(CONTENT_FILTER_FALLBACK_MODES).default("off"),
	// Groups a fallback verdict may block, on top of `blockGroups`. Other
	// matches are recorded only.
	decidingFailureFallbackGroups: z
		.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS))
		.default(["csam", "cyber"]),
	internalScope: z.enum(CONTENT_FILTER_INTERNAL_SCOPES).default("full"),
	// What OpenAI moderation reads of the text; images are always read whole.
	openaiScope: z.enum(CONTENT_FILTER_INTERNAL_SCOPES).default("latest_turn"),
	// Whether OpenAI moderation calls, `/v1/moderations` included, start at a
	// different eligible platform key each time and skip a rate-limited one.
	spreadModerationKeys: z.boolean().default(false),
	// Whether a text-only classifier (jev, internal) hands image parts to
	// OpenAI moderation. Off leaves images unmoderated.
	moderateImages: z.boolean().default(true),
	// Whether /v1/embeddings text inputs are moderated like chat prompts.
	moderateEmbeddings: z.boolean().default(false),
	// Groups whose matches block. Null blocks every matched category.
	blockGroups: z
		.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS))
		.nullable()
		.default(null),
	// Further groups whose matches block; without effect while `blockGroups` is
	// null.
	additionalBlockGroups: z
		.array(z.enum(CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS))
		.default([]),
	// OpenAI `sexual/minors` score above which a request matches `csam` at
	// every tier, far below the general thresholds.
	csamScoreThreshold: z.number().min(0).max(1).default(0.01),
	// A violation whose only finding is a `sexual/minors` score at or under
	// this is flagged, preserved and counted, but not blocked. Absent = the
	// flag bar above.
	csamBlockScoreThreshold: z.number().min(0).max(1).optional(),
	// `sexual/minors` score at which the low-trust image gate blocks. Absent =
	// `csamScoreThreshold`.
	lowTrustImageMinorsThreshold: z.number().min(0).max(1).optional(),
	// Whether requests the deciding classifier flags for `csam` or `sexual`
	// keep an encrypted copy of their payload for trust & safety review.
	preserveFlaggedPayloads: z.boolean().default(true),
	// Enterprise orgs are excluded unless this is also on: their agreements
	// promise metadata-only logging.
	preserveFlaggedPayloadsEnterprise: z.boolean().default(false),
	// Groups whose flagged requests are preserved; zero data retention narrows
	// them to `csam`.
	preserveFlaggedGroups: z
		.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS))
		.default(["csam", "sexual"]),
	// Whether a request with images that OpenAI scores at
	// `preserveImagesMinorsThreshold` for `sexual/minors` is preserved with its
	// images, encrypted. Off unless an admin opts in; stored settings without
	// it read as off.
	preserveFlaggedImages: z.boolean().default(false),
	// Whether preserved payloads record SHA-256 and PDQ hashes of their
	// images. Off: no image is fetched or decoded for hashing.
	hashFlaggedPayloadImages: z.boolean().default(false),
	// Whether the gateway records SHA-256, MD5 and PDQ of every image it sees
	// in `image_hash_record`, to match hash lists later. Stored, never
	// checked or sent anywhere. Off: no image is hashed for it.
	storeImageHashes: z.boolean().default(false),
	// Whether the gateway records SHA-256, SHA-1 and MD5 of every video it sees
	// in `image_hash_record`, to match hash lists later. A linked video is
	// downloaded once for it. Off: no video is downloaded or hashed for it.
	storeVideoHashes: z.boolean().default(false),
	// OpenAI `sexual/minors` score, on any input, that keeps images.
	preserveImagesMinorsThreshold: z
		.number()
		.min(CHILD_SAFETY_MIN_THRESHOLD)
		.max(1)
		.default(0.9),
	// High-confidence child-safety hits that open a review case.
	childSafetyReview: childSafetyReviewSettingsSchema.default(
		defaultChildSafetyReviewSettings,
	),
	imageSafety: imageSafetySettingsSchema.default(() => ({
		...DEFAULT_IMAGE_SAFETY_SETTINGS,
	})),
	videoSafety: videoSafetySettingsSchema.default(() => ({
		...DEFAULT_VIDEO_SAFETY_SETTINGS,
	})),
	// Low-trust organizations cannot send, generate or edit sexual images.
	lowTrustSexualImages: lowTrustSexualImagesSettingsSchema.default(
		defaultLowTrustSexualImagesSettings,
	),
});

export type ContentFilterSettings = z.infer<typeof contentFilterSettingsSchema>;

export const DEFAULT_CONTENT_FILTER_SETTINGS: ContentFilterSettings =
	contentFilterSettingsSchema.parse({});

/**
 * Video screening saved before `sendVideos` existed sent the files: keep doing
 * so until an admin saves a choice.
 */
function keepVideoFileScreening(stored: unknown): unknown {
	const legacy = z
		.object({
			videoSafety: z.looseObject({
				enabled: z.literal(true),
				sendVideos: z.undefined().optional(),
			}),
		})
		.safeParse(stored);
	return legacy.success
		? {
				...(stored as object),
				videoSafety: { ...legacy.data.videoSafety, sendVideos: true },
			}
		: stored;
}

/**
 * Drop additional groups this release does not know, such as one saved before
 * a rollback: rejecting the row would turn the filter back to its defaults.
 */
function dropUnknownAdditionalGroups(stored: unknown): unknown {
	const parsed = z
		.looseObject({ additionalBlockGroups: z.array(z.unknown()) })
		.safeParse(stored);
	if (!parsed.success) {
		return stored;
	}
	const known: readonly unknown[] = CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS;
	return {
		...parsed.data,
		additionalBlockGroups: parsed.data.additionalBlockGroups.filter((group) =>
			known.includes(group),
		),
	};
}

function safeParseContentFilterSettings(
	value: string | null | undefined,
): ContentFilterSettings | null {
	if (!value) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return null;
	}
	const result = contentFilterSettingsSchema.safeParse(
		dropUnknownAdditionalGroups(keepVideoFileScreening(parsed)),
	);
	return result.success ? result.data : null;
}

/** Parse the stored JSON value; missing or invalid input yields the defaults. */
export function parseContentFilterSettings(
	value: string | null | undefined,
): ContentFilterSettings {
	return (
		safeParseContentFilterSettings(value) ?? DEFAULT_CONTENT_FILTER_SETTINGS
	);
}

/** `system_setting` row holding the EU gateway's content filter settings. */
export const EU_CONTENT_FILTER_SETTING_ID = "content_filter_eu";

/**
 * EU gateway settings: only the self-hosted classifier in the EU cluster runs.
 * No shadows (so no fallback either), no image delegation (images would go to
 * OpenAI) and no flagged payload copies (stored in the US database).
 */
export function toEuContentFilterSettings(
	settings: ContentFilterSettings,
): ContentFilterSettings {
	return {
		...settings,
		classifier: "internal",
		shadowClassifiers: [],
		decidingFailureFallback: "off",
		spreadModerationKeys: false,
		moderateImages: false,
		preserveFlaggedPayloads: false,
		preserveFlaggedPayloadsEnterprise: false,
		preserveFlaggedImages: false,
		hashFlaggedPayloadImages: false,
		storeImageHashes: false,
		storeVideoHashes: false,
	};
}

/** EU defaults: off until an admin enables it. */
export const DEFAULT_EU_CONTENT_FILTER_SETTINGS: ContentFilterSettings =
	toEuContentFilterSettings({
		...DEFAULT_CONTENT_FILTER_SETTINGS,
		enabled: false,
	});

/** Parse the stored EU value, always normalized; missing or invalid is off. */
export function parseEuContentFilterSettings(
	value: string | null | undefined,
): ContentFilterSettings {
	const parsed = safeParseContentFilterSettings(value);
	return parsed
		? toEuContentFilterSettings(parsed)
		: DEFAULT_EU_CONTENT_FILTER_SETTINGS;
}

/** Fields the EU settings expose; the rest are fixed by `toEuContentFilterSettings`. */
export const euContentFilterSettingsInputSchema = z
	.object({
		enabled: z.boolean(),
		providerIds: z.array(z.string()),
		sampleRatePercent: z.number().min(0).max(100),
		enforce: z.boolean(),
		enforceProviderIds: z.array(z.string()),
		enforceSampleRatePercent: z.number().min(0).max(100),
		devPassEnforceProviderIds: z.array(z.string()),
		enforceEnterprise: z.boolean(),
		internalScope: z.enum(CONTENT_FILTER_INTERNAL_SCOPES),
		moderateEmbeddings: z.boolean(),
		blockGroups: z.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS)).nullable(),
		additionalBlockGroups: z.array(
			z.enum(CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS),
		),
		imageSafety: imageSafetySettingsSchema,
		videoSafety: videoSafetySettingsSchema,
	})
	.partial();

export type EuContentFilterSettingsInput = z.infer<
	typeof euContentFilterSettingsInputSchema
>;

export const GATEWAY_CONTENT_FILTER_MESSAGE =
	"This request was blocked by LLM Gateway's content filter. This is the gateway's own filter, not the model provider's. Please contact LLM Gateway support at contact@llmgateway.io to make sure your requests do not violate the Terms of Use; support can review your use case and help you get unblocked.";

/** Block message when the child-safety (`csam`) group matched; links to help resources. */
export const GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE =
	"This request was blocked by LLM Gateway's content filter under our child-safety policy. This is the gateway's own filter, not the model provider's. If you are worried about sexual thoughts or behaviour involving children, whether your own or someone else's, Stop It Now offers free, confidential support: https://www.stopitnow.org (UK and Ireland: https://www.stopitnow.org.uk). If you believe this block is a mistake, contact LLM Gateway support at contact@llmgateway.io.";

/** Message for a gateway content filter block, given the verdict's matched groups. */
export function getGatewayContentFilterMessage(
	matchedGroups: readonly string[] | null | undefined,
): string {
	return matchedGroups?.includes("csam")
		? GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE
		: GATEWAY_CONTENT_FILTER_MESSAGE;
}

/**
 * Text fragments that uniquely identify a provider content-moderation / safety
 * block in an upstream error payload. Used to classify a request's finish reason
 * as `content_filter` rather than a generic upstream error.
 *
 * Covers chat, image, and video generation providers:
 * - Azure OpenAI: `ResponsibleAIPolicyViolation`, `content management policy`
 *   (the owner varies: "Microsoft's" / "Azure OpenAI's"), `ContentFiltered`
 * - ByteDance / DeepSeek (incl. Seedance video moderation, e.g.
 *   `OutputVideoSensitiveContentDetected`): `SensitiveContentDetected`
 * - Alibaba / DashScope: `data_inspection_failed`, `Green net check failed`
 *   (Wan video green-net moderation)
 * - OpenAI safety system (e.g. Sora / gpt-image): `rejected by the safety system`
 * - xAI video generation: `imagine:content-moderated`
 * - Z.AI / Zhipu (GLM, code 1301): `System detected potentially unsafe or
 *   sensitive content in input or generation`
 * - OpenAI cybersecurity policy: `cyber_policy`, `flagged for possible
 *   cybersecurity risk`
 * - MiniMax H3 Image (codes 1026/1027): `failed safety check`, `failed content
 *   safety check`
 * - Meta Muse Image and Muse Video (a 400 on the request, or a failed video
 *   job's error code): `content_policy_violation`
 * - Google video generation (a failed job's error): `prompt contains sensitive
 *   words that violate`
 * - Gemini image generation (an image-safety refusal reported as a 451):
 *   `ended generation for content policy`
 */
const CONTENT_FILTER_ERROR_SIGNALS = [
	"ResponsibleAIPolicyViolation",
	"SensitiveContentDetected",
	"data_inspection_failed",
	"Input data may contain inappropriate content",
	"Green net check failed",
	"content management policy",
	"ContentFiltered",
	"Your request was rejected by the safety system",
	"imagine:content-moderated",
	"System detected potentially unsafe or sensitive content in input or generation",
	"cyber_policy",
	"flagged for possible cybersecurity risk",
	"failed safety check",
	"failed content safety check",
	"content_policy_violation",
	"prompt contains sensitive words that violate",
	"ended generation for content policy",
];

/**
 * Returns true when the provided upstream error text indicates a provider
 * content-moderation / safety block. Status-code-dependent cases (e.g. xAI's
 * 403 "Content violates usage guidelines") are intentionally excluded and must
 * be handled by the caller alongside the relevant status code.
 */
export function isContentFilterErrorText(
	text: string | null | undefined,
): boolean {
	if (!text) {
		return false;
	}

	const haystack = text.toLowerCase();
	if (
		CONTENT_FILTER_ERROR_SIGNALS.some((signal) =>
			haystack.includes(signal.toLowerCase()),
		)
	) {
		return true;
	}

	if (!haystack.includes("guardrail_violation")) {
		return false;
	}

	try {
		const payload: unknown = JSON.parse(text);
		if (!payload || typeof payload !== "object") {
			return false;
		}
		const error = "error" in payload ? payload.error : payload;
		return (
			!!error &&
			typeof error === "object" &&
			"type" in error &&
			error.type === "guardrail_violation"
		);
	} catch {
		return false;
	}
}
