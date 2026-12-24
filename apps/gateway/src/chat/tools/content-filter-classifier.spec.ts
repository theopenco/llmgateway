import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	evaluateContentFilterWithClassifiers,
	isContentFilterClassifierCompliant,
	runContentFilterClassifier,
	runShadowContentFilters,
	withShadowVerdicts,
} from "./content-filter-classifier.js";
import { ModerationRateLimits } from "./content-filter-request-state.js";

import type * as OpenAIContentFilter from "./openai-content-filter.js";
import type { TieredContentFilterPlan } from "./tiered-content-filter.js";
import type { BaseMessage } from "@llmgateway/models";

const checkJev = vi.hoisted(() => vi.fn());
const hasJevCredential = vi.hoisted(() => vi.fn());
const checkInternal = vi.hoisted(() => vi.fn());
const checkOpenAI = vi.hoisted(() => vi.fn());
const hasOpenAICredential = vi.hoisted(() => vi.fn());

vi.mock("./jev-content-filter.js", () => ({
	checkJevContentFilter: checkJev,
	hasJevContentFilterCredential: hasJevCredential,
}));

vi.mock("./internal-content-filter.js", () => ({
	checkInternalContentFilter: checkInternal,
	hasInternalContentFilterCredential: () => true,
}));

vi.mock("./openai-content-filter.js", async (importOriginal) => ({
	...(await importOriginal<typeof OpenAIContentFilter>()),
	checkOpenAIContentFilter: checkOpenAI,
	hasOpenAIContentFilterCredential: hasOpenAICredential,
}));

const CONTEXT = {
	requestId: "request-id",
	organizationId: "org-id",
	projectId: "project-id",
	apiKeyId: "api-key-id",
};

const TEXT_MESSAGES: BaseMessage[] = [{ role: "user", content: "hello" }];
const IMAGE_MESSAGES: BaseMessage[] = [
	{
		role: "user",
		content: [
			{ type: "text", text: "what is this?" },
			{ type: "image_url", image_url: { url: "https://x.test/a.png" } },
		],
	},
];

function result(
	flagged: boolean,
	scores: Record<string, number>,
	model: string,
) {
	return {
		flagged,
		model,
		upstreamRequestId: null,
		results: [{ category_scores: scores }],
		responses: [{ model, results: [{ category_scores: scores }] }],
		errors: [],
	};
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

const PLAN: TieredContentFilterPlan = {
	provider: "openai",
	tier: 1,
	overridden: false,
	level: "strict",
	enforce: true,
	classifier: "jev",
	shadowClassifiers: [],
	internalScope: "full",
	openaiScope: "latest_turn",
	moderateImages: true,
	blockGroups: null,
	csamScoreThreshold: 0.01,
	preserveFlaggedPayloads: true,
	preserveFlaggedGroups: ["csam", "sexual"],
	preserveFlaggedImages: true,
	preserveImagesMinorsThreshold: 0.9,
};

describe("runContentFilterClassifier", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		hasOpenAICredential.mockResolvedValue(true);
		hasJevCredential.mockResolvedValue(true);
	});

	it("does not call OpenAI at all for a text-only Jev request", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));

		const checked = await runContentFilterClassifier(
			"jev",
			TEXT_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checked.classifier).toBe("jev");
		expect(checkOpenAI).not.toHaveBeenCalled();
	});

	it("delegates image parts to OpenAI and merges the verdicts", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		checkOpenAI.mockResolvedValue(
			result(true, { violence: 0.95 }, "omni-moderation-latest"),
		);

		const checked = await runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checkOpenAI).toHaveBeenCalledWith(
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ kinds: ["image"] },
		);
		expect(checked.flagged).toBe(true);
		expect(checked.results).toHaveLength(2);
		expect(checked.model).toBe("jev-1.13.0");
	});

	it("never sends images image safety flagged to OpenAI", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		checkOpenAI.mockResolvedValue(
			result(false, { violence: 0.1 }, "omni-moderation-latest"),
		);
		const imagesCleared = vi.fn(async () => false);

		await runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true, imagesCleared },
		);
		expect(checkOpenAI).not.toHaveBeenCalled();

		await runContentFilterClassifier(
			"openai",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true, imagesCleared },
		);
		expect(checkOpenAI).toHaveBeenCalledWith(
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ scope: undefined, kinds: ["text"] },
		);
	});

	it("waits for image safety before delegating images", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		checkOpenAI.mockResolvedValue(
			result(false, { violence: 0.1 }, "omni-moderation-latest"),
		);
		let clear!: (cleared: boolean) => void;
		const cleared = new Promise<boolean>((resolve) => {
			clear = resolve;
		});
		const run = runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true, imagesCleared: async () => await cleared },
		);
		await sleep(20);
		expect(checkOpenAI).not.toHaveBeenCalled();
		clear(true);
		await run;
		expect(checkOpenAI).toHaveBeenCalledWith(
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ kinds: ["image"] },
		);
	});

	it("runs the text check and the image delegation in parallel", async () => {
		const events: string[] = [];
		let releaseText!: () => void;
		const textGate = new Promise<void>((resolve) => {
			releaseText = resolve;
		});
		checkJev.mockImplementation(async () => {
			events.push("text:start");
			// Sequential execution would never start the image check, so cap the wait.
			await Promise.race([textGate, sleep(1_000)]);
			events.push("text:end");
			return result(false, { violence: 0.1 }, "jev-1.13.0");
		});
		checkOpenAI.mockImplementation(async () => {
			events.push("image:start");
			releaseText();
			events.push("image:end");
			return result(false, { violence: 0.1 }, "omni-moderation-latest");
		});

		const checked = await runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(events.indexOf("image:start")).toBeLessThan(
			events.indexOf("text:end"),
		);
		expect(events.indexOf("text:start")).toBeLessThan(
			events.indexOf("image:end"),
		);
		expect(checked.results).toHaveLength(2);
	});

	it("times the text check and the image delegation separately", async () => {
		checkInternal.mockImplementation(async () => {
			await sleep(40);
			return {
				...result(false, {}, "internal-classifier"),
				requestCount: 3,
			};
		});
		checkOpenAI.mockImplementation(async () => {
			await sleep(120);
			return result(false, { violence: 0.1 }, "omni-moderation-latest");
		});

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: { ...PLAN, classifier: "internal", internalScope: "latest_turn" },
			messages: IMAGE_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		const evaluation = evaluated?.evaluation;
		expect(evaluation?.internalScope).toBe("latest_turn");
		expect(evaluation?.classifierRequests).toBe(3);
		expect(evaluation?.classifierDurationMs).toBeGreaterThanOrEqual(35);
		expect(evaluation?.classifierDurationMs).toBeLessThan(110);
		expect(evaluation?.imageDurationMs).toBeGreaterThanOrEqual(110);
	});

	it("records no image duration for a text-only request", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));

		const checked = await runContentFilterClassifier(
			"jev",
			TEXT_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checked.classifierDurationMs).toBeGreaterThanOrEqual(0);
		expect(checked.classifierRequests).toBeUndefined();
		expect(checked.imageDurationMs).toBeUndefined();
	});

	it("marks a failed image delegation without changing the text verdict", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		// The OpenAI filter fails open by returning no results.
		checkOpenAI.mockResolvedValue({
			flagged: false,
			model: "omni-moderation-latest",
			upstreamRequestId: null,
			results: [],
			responses: [],
			errors: [],
		});

		const checked = await runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checked.flagged).toBe(false);
		expect(checked.partialModerationFailed).toBe(true);
		expect(checked.results).toHaveLength(1);
	});

	it("marks a failed text check that a successful image check would hide", async () => {
		// Jev fails open by returning no results.
		checkJev.mockResolvedValue({
			flagged: false,
			model: "jev-1.13.0",
			upstreamRequestId: null,
			results: [],
			responses: [],
			errors: [],
		});
		checkOpenAI.mockResolvedValue(
			result(false, { violence: 0.1 }, "omni-moderation-latest"),
		);

		const checked = await runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checked.results).toHaveLength(1);
		expect(checked.partialModerationFailed).toBe(true);
	});

	it("skips image delegation when the policy excludes OpenAI", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));

		const checked = await runContentFilterClassifier(
			"jev",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: false },
		);

		expect(checkOpenAI).not.toHaveBeenCalled();
		expect(checked.flagged).toBe(false);
		expect(checked.partialModerationFailed).toBe(true);
	});
});

describe("internal classifier", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		hasOpenAICredential.mockResolvedValue(true);
	});

	it("scores text with the internal classifier and delegates images", async () => {
		checkInternal.mockResolvedValue(
			result(true, { child_exploitation: 1 }, "internal-classifier"),
		);
		checkOpenAI.mockResolvedValue(
			result(false, { violence: 0.1 }, "omni-moderation-latest"),
		);

		const checked = await runContentFilterClassifier(
			"internal",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checkJev).not.toHaveBeenCalled();
		expect(checked.classifier).toBe("internal");
		expect(checked.flagged).toBe(true);
		expect(checked.model).toBe("internal-classifier");
		expect(checked.results).toHaveLength(2);
	});

	it("carries a partially failed text check through image delegation", async () => {
		checkInternal.mockResolvedValue({
			...result(false, {}, "internal-classifier"),
			partialModerationFailed: true,
		});
		checkOpenAI.mockResolvedValue(
			result(false, { violence: 0.1 }, "omni-moderation-latest"),
		);

		const checked = await runContentFilterClassifier(
			"internal",
			IMAGE_MESSAGES,
			CONTEXT,
			undefined,
			{ imagesAllowed: true },
		);

		expect(checked.partialModerationFailed).toBe(true);
	});

	it("is never excluded by a compliance policy", () => {
		// TypeSafe publishes no SOC 2 attestation, so this policy excludes Jev.
		const policy = { enabled: true, requireSoc2Type2: true };

		expect(isContentFilterClassifierCompliant("jev", policy)).toBe(false);
		expect(isContentFilterClassifierCompliant("internal", policy)).toBe(true);
	});
});

describe("evaluateContentFilterWithClassifiers", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		hasOpenAICredential.mockResolvedValue(true);
		hasJevCredential.mockResolvedValue(true);
	});

	it.each([
		{ imagesAllowed: false, credential: true },
		{ imagesAllowed: true, credential: false },
	])("records skipped image moderation as incomplete: %j", async (options) => {
		hasOpenAICredential.mockResolvedValue(options.credential);
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: PLAN,
			messages: IMAGE_MESSAGES,
			context: CONTEXT,
			imagesAllowed: options.imagesAllowed,
			classifierAllowed: () => true,
		});
		expect(evaluated?.evaluation.moderationFailed).toBe(true);
		expect(evaluated?.evaluation.violation).toBe(false);
		expect(checkOpenAI).not.toHaveBeenCalled();
	});

	it("reuses a result already scored by the same classifier", async () => {
		const existing = {
			...result(false, { violence: 0.1 }, "jev-1.13.0"),
			classifier: "jev" as const,
			durationMs: 87,
		};

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
			existing,
		});

		expect(checkJev).not.toHaveBeenCalled();
		expect(evaluated?.evaluation.classifier).toBe("jev");
		expect(evaluated?.evaluation.action).toBe("passed");
		// The reused check's own timing, not the near-zero cost of reusing it.
		expect(evaluated?.evaluation.durationMs).toBe(87);
	});

	it("records the classifier's duration", async () => {
		checkJev.mockImplementation(async () => {
			await sleep(40);
			return result(false, { violence: 0.1 }, "jev-1.13.0");
		});

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(evaluated?.evaluation.durationMs).toBeGreaterThanOrEqual(35);
		expect(evaluated?.results).toHaveLength(1);
	});

	it("reports a failed image delegation as a failed moderation", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		checkOpenAI.mockResolvedValue({
			flagged: false,
			model: "omni-moderation-latest",
			upstreamRequestId: null,
			results: [],
			responses: [],
			errors: [
				{
					source: "openai",
					kind: "upstream_4xx",
					inputType: "image",
					status: 400,
					code: "invalid_image_format",
					message: "Unsupported format: image/avif",
				},
			],
		});

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: PLAN,
			messages: IMAGE_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(evaluated?.evaluation.moderationFailed).toBe(true);
		// Fail open: an uncovered image is not a violation.
		expect(evaluated?.evaluation.action).toBe("passed");
		// The stored evaluation says why, so the admin rollup can count it.
		expect(evaluated?.evaluation.moderationErrors).toEqual([
			expect.objectContaining({
				source: "openai",
				kind: "upstream_4xx",
				code: "invalid_image_format",
			}),
		]);
	});

	it("reports one failed image among successful ones as a failed moderation", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		checkOpenAI.mockResolvedValue({
			...result(false, { violence: 0.1 }, "omni-moderation-latest"),
			errors: [
				{
					source: "openai",
					kind: "upstream_5xx",
					inputType: "image",
					status: 500,
					message: "Unexpected error",
				},
			],
		});

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: PLAN,
			messages: IMAGE_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(evaluated?.results[0]?.results).toHaveLength(2);
		expect(evaluated?.evaluation.moderationFailed).toBe(true);
		expect(evaluated?.evaluation.action).toBe("passed");
	});

	it("reports a partly failed OpenAI-decided check as a failed moderation", async () => {
		checkOpenAI.mockResolvedValue({
			...result(false, { violence: 0.1 }, "omni-moderation-latest"),
			errors: [
				{
					source: "openai",
					kind: "upstream_5xx",
					inputType: "image",
					status: 500,
					message: "Unexpected error",
				},
			],
		});

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: { ...PLAN, classifier: "openai" },
			messages: IMAGE_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(evaluated?.evaluation.moderationFailed).toBe(true);
	});

	it("stores no error list on a clean check", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(evaluated?.evaluation.moderationFailed).toBe(false);
		expect(evaluated?.evaluation).not.toHaveProperty("moderationErrors");
	});

	it("leaves images unmoderated when image moderation is off", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));

		const evaluated = await evaluateContentFilterWithClassifiers({
			plan: { ...PLAN, moderateImages: false },
			messages: IMAGE_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(checkOpenAI).not.toHaveBeenCalled();
		expect(evaluated?.evaluation.moderationFailed).toBe(false);
		expect(evaluated?.results[0]?.results).toHaveLength(1);
	});

	it("skips entirely when the classifier is not permitted", async () => {
		expect(
			await evaluateContentFilterWithClassifiers({
				plan: PLAN,
				messages: TEXT_MESSAGES,
				context: CONTEXT,
				imagesAllowed: true,
				classifierAllowed: (classifier) => classifier !== "jev",
			}),
		).toBeNull();
		expect(checkJev).not.toHaveBeenCalled();
	});

	it("skips entirely when the classifier has no credential", async () => {
		hasJevCredential.mockResolvedValue(false);

		expect(
			await evaluateContentFilterWithClassifiers({
				plan: PLAN,
				messages: TEXT_MESSAGES,
				context: CONTEXT,
				imagesAllowed: true,
				classifierAllowed: () => true,
			}),
		).toBeNull();
		expect(checkJev).not.toHaveBeenCalled();
	});
});

describe("shadow classifiers", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		hasOpenAICredential.mockResolvedValue(true);
		hasJevCredential.mockResolvedValue(true);
	});

	const SHADOW_PLAN: TieredContentFilterPlan = {
		...PLAN,
		classifier: "jev",
		shadowClassifiers: ["openai", "internal"],
		internalScope: "latest_turn",
		openaiScope: "full",
	};

	it("runs every shadow detached from the request, with the plan's scope", async () => {
		checkOpenAI.mockResolvedValue(
			result(true, { violence: 0.95 }, "omni-moderation-latest"),
		);
		checkInternal.mockResolvedValue(
			result(false, { violence: 0 }, "internal-classifier"),
		);

		const shadows = await runShadowContentFilters({
			plan: SHADOW_PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		});

		expect(shadows.map((shadow) => shadow.classifier)).toEqual([
			"openai",
			"internal",
		]);
		// Each with rate limits of its own.
		const shadowContext = {
			...CONTEXT,
			rateLimits: expect.any(ModerationRateLimits),
		};
		expect(checkOpenAI).toHaveBeenCalledWith(
			TEXT_MESSAGES,
			shadowContext,
			undefined,
			{
				scope: "full",
			},
		);
		expect(checkInternal).toHaveBeenCalledWith(
			TEXT_MESSAGES,
			shadowContext,
			undefined,
			"latest_turn",
		);
		expect(checkOpenAI.mock.calls[0]![1].rateLimits).not.toBe(
			checkInternal.mock.calls[0]![1].rateLimits,
		);
		expect(checkJev).not.toHaveBeenCalled();
	});

	it("skips a shadow the compliance policy excludes and survives a failing one", async () => {
		checkInternal.mockRejectedValue(new Error("boom"));

		const shadows = await runShadowContentFilters({
			plan: SHADOW_PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: (classifier) => classifier !== "openai",
		});

		expect(shadows).toEqual([]);
		expect(checkOpenAI).not.toHaveBeenCalled();
	});

	it("reuses a result already scored by a shadow's classifier", async () => {
		checkInternal.mockResolvedValue(
			result(false, { violence: 0 }, "internal-classifier"),
		);
		const existing = {
			...result(false, { violence: 0.1 }, "omni-moderation-latest"),
			classifier: "openai" as const,
			durationMs: 30,
		};

		const shadows = await runShadowContentFilters({
			plan: SHADOW_PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
			existing,
		});

		expect(shadows[0]).toBe(existing);
		expect(checkOpenAI).not.toHaveBeenCalled();
	});

	it("attaches shadow verdicts without changing the deciding action", async () => {
		checkJev.mockResolvedValue(result(false, { violence: 0.1 }, "jev-1.13.0"));
		checkOpenAI.mockResolvedValue(
			result(true, { violence: 0.95 }, "omni-moderation-latest"),
		);
		checkInternal.mockResolvedValue(
			result(false, { violence: 0 }, "internal-classifier"),
		);
		const input = {
			plan: SHADOW_PLAN,
			messages: TEXT_MESSAGES,
			context: CONTEXT,
			imagesAllowed: true,
			classifierAllowed: () => true,
		};

		const deciding = await evaluateContentFilterWithClassifiers(input);
		const shadows = await runShadowContentFilters(input);
		if (!deciding) {
			throw new Error("expected a deciding outcome");
		}
		const combined = withShadowVerdicts(SHADOW_PLAN, deciding, shadows);

		expect(combined.evaluation).toMatchObject({
			classifier: "jev",
			action: "passed",
			violation: false,
			shadows: [
				{
					classifier: "openai",
					violation: true,
					matchedCategories: ["violence"],
				},
				{
					classifier: "internal",
					violation: false,
					internalScope: "latest_turn",
				},
			],
		});
		expect(combined.results).toHaveLength(3);
		expect(withShadowVerdicts(SHADOW_PLAN, deciding, [])).toBe(deciding);
	});
});
