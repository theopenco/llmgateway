import { describe, expect, test } from "vitest";

import { defaultChildSafetyReviewSettings } from "./child-safety-review.js";
import {
	CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS,
	CONTENT_FILTER_BLOCK_GROUPS,
	contentFilterSettingsSchema,
	DEFAULT_CONTENT_FILTER_SETTINGS,
	DEFAULT_IMAGE_SAFETY_SETTINGS,
	DEFAULT_EU_CONTENT_FILTER_SETTINGS,
	DEFAULT_VIDEO_SAFETY_SETTINGS,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
	getContentFilterGroupCoverage,
	getGatewayContentFilterMessage,
	isContentFilterErrorText,
	parseContentFilterSettings,
	parseEuContentFilterSettings,
	toEuContentFilterSettings,
} from "./content-filter.js";
import { defaultLowTrustSexualImagesSettings } from "./low-trust-sexual-images.js";

describe("parseContentFilterSettings", () => {
	test("defaults to log-only sampling with no providers", () => {
		expect(DEFAULT_CONTENT_FILTER_SETTINGS).toEqual({
			enabled: true,
			providerIds: [],
			sampleRatePercent: 100,
			enforce: false,
			enforceProviderIds: [],
			devPassEnforceProviderIds: [],
			enforceSampleRatePercent: 100,
			enforceEnterprise: false,
			classifier: "openai",
			shadowClassifiers: [],
			decidingFailureFallback: "off",
			decidingFailureFallbackGroups: ["csam", "cyber"],
			internalScope: "full",
			openaiScope: "latest_turn",
			spreadModerationKeys: false,
			moderateImages: true,
			moderateEmbeddings: false,
			blockGroups: null,
			additionalBlockGroups: [],
			csamScoreThreshold: 0.01,
			preserveFlaggedPayloads: true,
			preserveFlaggedPayloadsEnterprise: false,
			preserveFlaggedGroups: ["csam", "sexual"],
			preserveFlaggedImages: false,
			preserveImagesMinorsThreshold: 0.9,
			hashFlaggedPayloadImages: false,
			storeImageHashes: false,
			storeVideoHashes: false,
			childSafetyReview: defaultChildSafetyReviewSettings(),
			imageSafety: DEFAULT_IMAGE_SAFETY_SETTINGS,
			videoSafety: DEFAULT_VIDEO_SAFETY_SETTINGS,
			lowTrustSexualImages: defaultLowTrustSexualImagesSettings(),
		});
		expect(parseContentFilterSettings(null)).toEqual(
			DEFAULT_CONTENT_FILTER_SETTINGS,
		);
		expect(parseContentFilterSettings("not json")).toEqual(
			DEFAULT_CONTENT_FILTER_SETTINGS,
		);
	});

	test("parses stored settings and fills missing fields", () => {
		expect(
			parseContentFilterSettings(
				JSON.stringify({ providerIds: ["openai"], sampleRatePercent: 10 }),
			),
		).toEqual({
			enabled: true,
			providerIds: ["openai"],
			sampleRatePercent: 10,
			enforce: false,
			enforceProviderIds: [],
			devPassEnforceProviderIds: [],
			enforceSampleRatePercent: 100,
			enforceEnterprise: false,
			classifier: "openai",
			shadowClassifiers: [],
			decidingFailureFallback: "off",
			decidingFailureFallbackGroups: ["csam", "cyber"],
			internalScope: "full",
			openaiScope: "latest_turn",
			spreadModerationKeys: false,
			moderateImages: true,
			moderateEmbeddings: false,
			blockGroups: null,
			additionalBlockGroups: [],
			csamScoreThreshold: 0.01,
			preserveFlaggedPayloads: true,
			preserveFlaggedPayloadsEnterprise: false,
			preserveFlaggedGroups: ["csam", "sexual"],
			preserveFlaggedImages: false,
			preserveImagesMinorsThreshold: 0.9,
			hashFlaggedPayloadImages: false,
			storeImageHashes: false,
			storeVideoHashes: false,
			childSafetyReview: defaultChildSafetyReviewSettings(),
			imageSafety: DEFAULT_IMAGE_SAFETY_SETTINGS,
			videoSafety: DEFAULT_VIDEO_SAFETY_SETTINGS,
			lowTrustSexualImages: defaultLowTrustSexualImagesSettings(),
		});
	});

	test("reads the internal classifier scope", () => {
		expect(
			parseContentFilterSettings(
				JSON.stringify({
					classifier: "internal",
					internalScope: "latest_turn",
				}),
			),
		).toMatchObject({ classifier: "internal", internalScope: "latest_turn" });
	});

	test("reads the OpenAI scope", () => {
		expect(
			parseContentFilterSettings(JSON.stringify({ openaiScope: "full" })),
		).toMatchObject({ openaiScope: "full" });
	});

	test("ignores the removed shadowClassifier field on stored settings", () => {
		expect(
			parseContentFilterSettings(
				JSON.stringify({ classifier: "jev", shadowClassifier: "openai" }),
			),
		).toEqual({ ...DEFAULT_CONTENT_FILTER_SETTINGS, classifier: "jev" });
	});

	test("reads the shadow classifiers", () => {
		expect(
			parseContentFilterSettings(
				JSON.stringify({ shadowClassifiers: ["internal", "jev"] }),
			),
		).toMatchObject({ shadowClassifiers: ["internal", "jev"] });
	});

	test("falls back to defaults on out-of-range values", () => {
		expect(
			parseContentFilterSettings(JSON.stringify({ sampleRatePercent: 250 })),
		).toEqual(DEFAULT_CONTENT_FILTER_SETTINGS);
	});

	test("screen images, send image bytes and screen videos are off by default", () => {
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.imageSafety.enabled).toBe(false);
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.imageSafety.sendImages).toBe(false);
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.videoSafety.enabled).toBe(false);
		expect(parseContentFilterSettings("{}").videoSafety.enabled).toBe(false);
	});

	test("a stored image safety record keeps its settings; video stays off", () => {
		// Shapes saved by the admin form before video screening existed.
		const stored = [
			{
				enabled: true,
				enforce: true,
				timeoutMs: 1500,
				failMode: "open",
				allowInEu: false,
			},
			{
				enabled: true,
				enforce: false,
				sendImages: true,
				timeoutMs: 2000,
				failMode: "closed",
				allowInEu: true,
			},
			{
				enabled: true,
				enforce: true,
				sendImages: false,
				timeoutMs: 1500,
				failMode: "closed_low_trust",
				allowInEu: false,
			},
		];
		for (const imageSafety of stored) {
			const parsed = parseContentFilterSettings(
				JSON.stringify({ imageSafety }),
			).imageSafety;
			expect(parsed).toEqual({
				// Bytes go only where the record turned them on.
				sendImages: false,
				...imageSafety,
			});
			// Video screening is new and separate: off until someone turns it on.
			expect(
				parseContentFilterSettings(JSON.stringify({ imageSafety })).videoSafety,
			).toEqual(DEFAULT_VIDEO_SAFETY_SETTINGS);
		}
	});
});

describe("EU content filter settings", () => {
	const euFixed = {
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

	test("defaults to off with the internal classifier only", () => {
		expect(DEFAULT_EU_CONTENT_FILTER_SETTINGS).toEqual({
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			...euFixed,
			enabled: false,
		});
	});

	test.each([null, undefined, "", "not json", '{"sampleRatePercent":250}'])(
		"missing or invalid %j is off",
		(value) => {
			expect(parseEuContentFilterSettings(value)).toEqual(
				DEFAULT_EU_CONTENT_FILTER_SETTINGS,
			);
		},
	);

	test("forces the internal classifier whatever is stored", () => {
		const stored = JSON.stringify({
			enabled: true,
			providerIds: ["openai"],
			enforce: true,
			classifier: "openai",
			shadowClassifiers: ["jev", "internal"],
			moderateImages: true,
			preserveFlaggedPayloads: true,
			preserveFlaggedPayloadsEnterprise: true,
			internalScope: "latest_turn",
		});
		expect(parseEuContentFilterSettings(stored)).toMatchObject({
			...euFixed,
			enabled: true,
			providerIds: ["openai"],
			enforce: true,
			internalScope: "latest_turn",
		});
	});

	test("the normalizer keeps the editable fields", () => {
		const settings = {
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			sampleRatePercent: 5,
			blockGroups: ["csam" as const],
			moderateEmbeddings: true,
		};
		expect(toEuContentFilterSettings(settings)).toEqual({
			...settings,
			...euFixed,
		});
	});
});

describe("isContentFilterErrorText", () => {
	test("detects ByteDance Seedance video output moderation", () => {
		expect(
			isContentFilterErrorText("OutputVideoSensitiveContentDetected"),
		).toBe(true);
		expect(
			isContentFilterErrorText(
				"OutputVideoSensitiveContentDetected.PolicyViolation: the output video may be related to copyright restrictions",
			),
		).toBe(true);
	});

	test("detects other provider moderation signals", () => {
		expect(isContentFilterErrorText("ResponsibleAIPolicyViolation")).toBe(true);
		expect(isContentFilterErrorText("data_inspection_failed")).toBe(true);
		expect(
			isContentFilterErrorText(
				"Your request was rejected by the safety system",
			),
		).toBe(true);
		expect(
			isContentFilterErrorText(
				"Blocked by Microsoft's content management policy",
			),
		).toBe(true);
	});

	test("detects Azure prompt filtering regardless of policy owner or casing", () => {
		expect(
			isContentFilterErrorText(
				"The response was filtered due to the prompt triggering Azure OpenAI\u2019s content management policy.",
			),
		).toBe(true);
		expect(
			isContentFilterErrorText('"innererror": { "code": "ContentFiltered" }'),
		).toBe(true);
		expect(isContentFilterErrorText("responsibleaipolicyviolation")).toBe(true);
	});

	test("detects Alibaba DashScope Wan green-net moderation", () => {
		expect(
			isContentFilterErrorText("Green net check failed for input text"),
		).toBe(true);
	});

	test("detects xAI video moderation", () => {
		expect(
			isContentFilterErrorText(
				'{"code":"imagine:content-moderated","error":"Generated video rejected by content moderation."}',
			),
		).toBe(true);
	});

	test("detects Meta Muse image and video content policy blocks", () => {
		expect(
			isContentFilterErrorText(
				'{"error":{"code":"content_policy_violation","message":"The request was blocked by the content policy.","type":"invalid_request_error"}}',
			),
		).toBe(true);
	});

	test("detects Z.AI / Zhipu GLM content moderation (code 1301)", () => {
		expect(
			isContentFilterErrorText(
				"System detected potentially unsafe or sensitive content in input or generation. Please avoid using prompts that may generate sensitive content.",
			),
		).toBe(true);
	});

	test("detects OpenAI cybersecurity policy blocks", () => {
		expect(
			isContentFilterErrorText(
				'{"type":"error","error":{"type":"invalid_request","code":"cyber_policy","message":"This content was flagged for possible cybersecurity risk."}}',
			),
		).toBe(true);
	});

	const googleVideoBlock =
		"Input blocked: The prompt could not be submitted. The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy. Try rephrasing the prompt.";

	test.each([
		googleVideoBlock,
		googleVideoBlock.toUpperCase(),
		googleVideoBlock.replace("Google's", "Google\u2019s"),
		JSON.stringify({
			code: "13",
			message: googleVideoBlock,
			details: { code: 13, message: googleVideoBlock },
		}),
	])("detects a video prompt refused by Google: %s", (text) => {
		expect(isContentFilterErrorText(text)).toBe(true);
	});

	test.each([
		"The prompt could not be submitted. Try again.",
		"Input blocked: the image could not be read. Try another image.",
		"The prompt contains words that are not supported. Try rephrasing the prompt.",
		"The prompt contains sensitive words",
		"Usage is subject to Google's Generative AI Prohibited Use policy.",
		"This model is not available to accounts that violate Google's Generative AI Prohibited Use policy.",
	])("does not read a similar text as a refused prompt: %s", (text) => {
		expect(isContentFilterErrorText(text)).toBe(false);
	});

	const imageSafetyBlock =
		'{"error":{"message":"prompt or image unsafe: ended generation for content policy: IMAGE_SAFETY: Unable to show the generated image. The image was filtered out because it violated the provider\\u0027s Generative AI Prohibited Use policy.","type":"upstream_error","code":451}}';

	test.each([
		imageSafetyBlock,
		imageSafetyBlock.toUpperCase(),
		imageSafetyBlock.replace("IMAGE_SAFETY", "PROHIBITED_CONTENT"),
		"prompt or image unsafe: ended generation for content policy",
	])("detects an image-safety refusal: %s", (text) => {
		expect(isContentFilterErrorText(text)).toBe(true);
	});

	test.each([
		"the task ended the run early.",
		"prompt or image unsafe: image generation failed: NO_MEDIA_AFTER_STOP (finishReason=STOP)",
		'{"error":{"message":"aspect_ratio not supported","type":"upstream_error","code":400}}',
	])("does not read a similar text as an image-safety refusal: %s", (text) => {
		expect(isContentFilterErrorText(text)).toBe(false);
	});

	test("returns false for generic upstream errors and empty input", () => {
		expect(isContentFilterErrorText("Internal server error")).toBe(false);
		expect(isContentFilterErrorText("the task id was not found")).toBe(false);
		expect(isContentFilterErrorText(null)).toBe(false);
		expect(isContentFilterErrorText(undefined)).toBe(false);
		expect(isContentFilterErrorText("")).toBe(false);
	});
});

describe("Mistral guardrail errors", () => {
	test("detects the provider's guardrail violation payload", () => {
		expect(
			isContentFilterErrorText(
				'{"object":"error","message":"Request blocked by guardrail policy","type":"guardrail_violation","param":null,"code":"1920","raw_status_code":403}',
			),
		).toBe(true);
	});
	test.each([
		'{"object":"error","message":"Forbidden","type":"permission_error","code":"1920","raw_status_code":403}',
		'{"object":"error","message":"Invalid API key","type":"authentication_error"}',
		'{"type":"permission_error","message":"Access to guardrail_violation is disabled"}',
		'{"type":"authentication_error","message":"guardrail_violation requires a valid API key"}',
		"guardrail_violation",
		"Access denied by policy",
		"Guardrail policy configuration is unavailable",
	])(
		"does not treat unrelated permission or policy errors as moderation: %s",
		(text) => {
			expect(isContentFilterErrorText(text)).toBe(false);
		},
	);
});

describe("structured guardrail types", () => {
	test.each([
		JSON.stringify({ type: "guardrail_violation" }, null, 2),
		JSON.stringify({ error: { type: "guardrail_violation" } }),
	])("matches the error type in JSON: %s", (text) => {
		expect(isContentFilterErrorText(text)).toBe(true);
	});
	test.each([
		JSON.stringify({ type: "permission_error", error: "guardrail_violation" }),
		JSON.stringify({ message: 'Expected type: "guardrail_violation"' }),
		'{"type":"guardrail_violation"',
		JSON.stringify(["guardrail_violation"]),
	])("ignores a token outside a parsed error type: %s", (text) => {
		expect(isContentFilterErrorText(text)).toBe(false);
	});
});

describe("video safety's file switch", () => {
	const sendVideos = (videoSafety: object) =>
		parseContentFilterSettings(JSON.stringify({ videoSafety })).videoSafety
			.sendVideos;

	test("stays on for screening saved before it existed, off otherwise", () => {
		expect(sendVideos({ enabled: true, timeoutMs: 5000 })).toBe(true);
		expect(sendVideos({ enabled: true, sendVideos: false })).toBe(false);
		expect(sendVideos({ enabled: false })).toBe(false);
		expect(sendVideos({})).toBe(false);
	});
});

describe("additional block groups", () => {
	const stored = {
		enforce: true,
		blockGroups: ["csam"],
		additionalBlockGroups: ["violence"],
	};

	test("a release without them keeps the rest of the row", () => {
		expect(
			contentFilterSettingsSchema
				.omit({ additionalBlockGroups: true })
				.parse(stored),
		).toMatchObject({ enforce: true, blockGroups: ["csam"] });
		// That release rejects the row over an unknown value in this list.
		expect(CONTENT_FILTER_BLOCK_GROUPS).toEqual(["csam", "sexual", "cyber"]);
	});

	test.each([parseContentFilterSettings, parseEuContentFilterSettings])(
		"an unknown group is dropped, not the settings",
		(parse) => {
			expect(
				parse(
					JSON.stringify({
						...stored,
						additionalBlockGroups: ["violence", "from_a_later_release"],
					}),
				),
			).toMatchObject(stored);
		},
	);

	test("cover every moderation category once", () => {
		expect(getContentFilterGroupCoverage("csam")).toEqual({
			categories: ["sexual/minors"],
			internal: true,
		});
		expect(getContentFilterGroupCoverage("violence")).toEqual({
			categories: ["violence", "violence/graphic"],
			internal: false,
		});
		const covered = [
			...CONTENT_FILTER_BLOCK_GROUPS,
			...CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS,
		].map((group) => ({ group, ...getContentFilterGroupCoverage(group) }));
		const categories = covered.flatMap((entry) => entry.categories);
		expect(categories).toHaveLength(13);
		expect(new Set(categories).size).toBe(13);
		for (const entry of covered) {
			expect(entry.internal || entry.categories.length > 0).toBe(true);
		}
	});
});

describe("getGatewayContentFilterMessage", () => {
	test("points a child-safety block to help resources", () => {
		expect(getGatewayContentFilterMessage(["csam"])).toBe(
			GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		);
		expect(getGatewayContentFilterMessage(["sexual", "csam"])).toBe(
			GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		);
		expect(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE).toContain(
			"https://www.stopitnow.org (",
		);
		expect(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE).toContain(
			"https://www.stopitnow.org.uk",
		);
	});

	test.each([[[]], [["sexual"]], [["cyber"]], [null], [undefined]])(
		"keeps the generic message for %j",
		(groups) => {
			expect(getGatewayContentFilterMessage(groups)).toBe(
				GATEWAY_CONTENT_FILTER_MESSAGE,
			);
		},
	);
});
