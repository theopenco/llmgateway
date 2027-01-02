import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	calculateContentFilterErrorStatsForHour,
	calculateContentFilterStatsForHour,
} from "worker";

import { app } from "@/app.js";
import { resetContentFilterCredentialCooldowns } from "@/chat/tools/content-filter-credential.js";
import { imageModerationCacheKey } from "@/chat/tools/moderation-cache.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import {
	encryptProviderKeyForStorage,
	INTERNAL_CREDENTIAL_CALLS_KEY,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { and, asc, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type {
	ContentFilterClassifier,
	ContentFilterSettings,
} from "@llmgateway/shared";

const MODERATION_URL = "https://api.openai.com/v1/moderations";
const INTERNAL_CLASSIFIER_URL = "https://classifier.test";
const JEV_URL = "https://jev.test";
const IMAGE_SAFETY_URL = "https://image-safety.test";
const image = (name: string) =>
	`data:image/png;base64,${Buffer.from(name).toString("base64")}`;
const CAT = image("cat");
const DOG = image("dog");
const FISH = image("fish");

const CLEAN_IMAGE = { violence: 0.01 };
const VIOLENT_IMAGE = { violence: 0.95 };

type Respond = (call: ImageCall) => Response | Promise<Response>;

interface ImageCall {
	url: string;
	signal: AbortSignal | null | undefined;
	/** 1 for the image's first call. */
	attempt: number;
}

const answer = (id: string, categoryScores: Record<string, number>) =>
	Response.json({
		id,
		model: "omni-moderation-latest",
		results: [{ flagged: false, category_scores: categoryScores }],
	});
const scored =
	(categoryScores: Record<string, number>): Respond =>
	() =>
		answer("modr-image", categoryScores);
const refused =
	(status: number): Respond =>
	() =>
		Response.json({ error: { message: `refused ${status}` } }, { status });
const hanging: Respond = async () => await new Promise(() => {});

/** Rejects once the caller gives up, as `fetch` does. */
async function aborted({ signal }: ImageCall): Promise<never> {
	return await new Promise((_, reject) => {
		signal?.addEventListener("abort", () => reject(signal.reason as Error));
	});
}

interface Setup {
	classifier: ContentFilterClassifier;
	shadowClassifiers: ContentFilterClassifier[];
}

const SETUPS: [string, Setup][] = [
	[
		"openai decides, internal shadows",
		{ classifier: "openai", shadowClassifiers: ["internal"] },
	],
	[
		"internal decides, openai shadows",
		{ classifier: "internal", shadowClassifiers: ["openai"] },
	],
	[
		"internal decides, jev shadows: both delegate",
		{ classifier: "internal", shadowClassifiers: ["jev"] },
	],
	[
		"openai decides, internal and jev shadow",
		{ classifier: "openai", shadowClassifiers: ["internal", "jev"] },
	],
];

describe("content filter image calls", () => {
	const harness = createGatewayApiTestHarness();
	let imageCalls: ImageCall[];
	let textCalls: number;
	let images: Record<string, Respond>;

	const sent = () => imageCalls.map((call) => call.url).sort();

	beforeEach(async () => {
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
		vi.stubEnv("LLM_TYPESAFE_API_KEY", "ts-test");
		vi.stubEnv("LLM_TYPESAFE_BASE_URL", JEV_URL);
		vi.stubEnv("LLM_CONTENT_FILTER_MODE", "");
		vi.stubEnv("LLM_CONTENT_FILTER_INTERNAL_URL", INTERNAL_CLASSIFIER_URL);
		resetContentFilterCredentialCooldowns();
		await redisClient.del(INTERNAL_CREDENTIAL_CALLS_KEY);
		imageCalls = [];
		textCalls = 0;
		images = {};

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"provider-key-id",
				"org-id",
			),
			provider: "llmgateway",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const target = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (target.href === MODERATION_URL) {
				// As `fetch`: nothing goes out once the caller gave up.
				init?.signal?.throwIfAborted();
				const { input: parts } = JSON.parse(String(init?.body)) as {
					input: (string | { image_url: { url: string } })[];
				};
				const [first] = parts;
				if (typeof first !== "object") {
					textCalls += 1;
					return answer("modr-text", { hate: 0.02 });
				}
				const imageUrl = first.image_url.url;
				const call: ImageCall = {
					url: imageUrl,
					signal: init?.signal,
					attempt: sent().filter((url) => url === imageUrl).length + 1,
				};
				imageCalls.push(call);
				const respond = images[imageUrl] ?? scored(CLEAN_IMAGE);
				return await Promise.race([respond(call), aborted(call)]);
			}
			if (target.origin === INTERNAL_CLASSIFIER_URL) {
				return Response.json({ tags: [], block: false, score: 0 });
			}
			if (target.origin === JEV_URL) {
				return Response.json({
					model: "jev-1.13.0",
					answers: { hate: { type: "noul", noul: 0.03 } },
				});
			}
			if (target.origin === IMAGE_SAFETY_URL) {
				return Response.json({
					decision: "block",
					images: [{ index: 0, verdict: "suspected", category: "csam" }],
					incomplete: false,
				});
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(async () => {
		await waitForPendingWork(10_000);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function configure(settings: Partial<ContentFilterSettings>) {
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			...settings,
		});
	}

	async function chat(
		requestId: string,
		urls: string[],
		signal?: AbortSignal,
	): Promise<Response> {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "llmgateway/custom",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: `Describe this ${requestId}` },
							...urls.map((url) => ({
								type: "image_url",
								image_url: { url },
							})),
						],
					},
				],
			}),
			signal,
		});
	}

	async function finishReason(res: Response): Promise<string> {
		expect(res.status).toBe(200);
		return (await res.json()).choices[0].finish_reason;
	}

	/** The deciding check, then each shadow, as stored on the log. */
	async function checksOf(requestId: string) {
		const log = await waitForLogByRequestId(requestId);
		const evaluation = log.gatewayContentFilterEvaluation;
		expect(evaluation).not.toBeNull();
		const { shadows = [], ...deciding } = evaluation!;
		return {
			checks: [deciding, ...shadows],
			responses: log.gatewayContentFilterResponse,
		};
	}

	/** OpenAI moderation's overall timeout, 60 s, cut to 500 ms. */
	function shortenTimeout() {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
			timeout(ms === 60_000 ? 500 : ms),
		);
	}

	describe("sends each image once", () => {
		test.each(SETUPS)("%s", async (name, setup) => {
			await configure(setup);
			await finishReason(await chat(`once ${name}`, [CAT]));
			await checksOf(`once ${name}`);
			expect(sent()).toEqual([CAT]);
		});

		test("several images", async () => {
			await configure(SETUPS[0][1]);
			await finishReason(await chat("once-several", [CAT, DOG, FISH]));
			await checksOf("once-several");
			expect(sent()).toEqual([CAT, DOG, FISH].sort());
		});

		test("the same image twice in one request", async () => {
			await configure(SETUPS[0][1]);
			await finishReason(await chat("once-repeated", [CAT, CAT]));
			const { checks } = await checksOf("once-repeated");
			expect(checks.map((check) => check.moderationFailed)).toEqual([
				false,
				false,
			]);
			expect(sent()).toEqual([CAT]);
		});

		test("an image whose call failed", async () => {
			images[CAT] = refused(400);
			await configure(SETUPS[0][1]);
			await finishReason(await chat("once-failed", [CAT]));
			await checksOf("once-failed");
			expect(sent()).toEqual([CAT]);
		});

		test("plus one retry after a rate limit", async () => {
			images[CAT] = (call) =>
				call.attempt === 1 ? refused(429)(call) : scored(CLEAN_IMAGE)(call);
			await configure(SETUPS[0][1]);
			await finishReason(await chat("once-limited", [CAT]));
			await checksOf("once-limited");
			expect(sent()).toEqual([CAT, CAT]);
		});

		test("an image whose call timed out", async () => {
			shortenTimeout();
			images[CAT] = hanging;
			await configure(SETUPS[0][1]);
			await finishReason(await chat("once-timeout", [CAT]));
			await checksOf("once-timeout");
			expect(sent()).toEqual([CAT]);
		});

		test("when the client hangs up, and keeps the call for the shadow", async () => {
			let release: () => void = () => {};
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			images[CAT] = async (call) => {
				await released;
				return await scored(CLEAN_IMAGE)(call);
			};
			await configure(SETUPS[0][1]);
			const client = new AbortController();
			const pending = chat("once-hang-up", [CAT], client.signal);
			try {
				await vi.waitFor(() => expect(imageCalls).not.toHaveLength(0));
				// Let the other check ask for the image too.
				await new Promise((resolve) => setTimeout(resolve, 100));
				client.abort();
				// Ends without waiting for OpenAI's answer.
				await Promise.allSettled([pending]);
				expect(imageCalls.map((call) => call.signal?.aborted)).toEqual([false]);
			} finally {
				release();
			}
			await waitForPendingWork(10_000);
			expect(sent()).toEqual([CAT]);
		});

		test.each<[string, Setup]>([
			["and its result is reused", SETUPS[0][1]],
			["and another classifier decides", SETUPS[2][1]],
		])("when the env filter moderated it, %s", async (name, setup) => {
			vi.stubEnv("LLM_CONTENT_FILTER_MODE", "monitor");
			vi.stubEnv("LLM_CONTENT_FILTER_METHOD", "openai");
			await configure(setup);
			await finishReason(await chat(`once env ${name}`, [CAT]));
			await checksOf(`once env ${name}`);
			expect(sent()).toEqual([CAT]);
		});

		test("and counts that one call for the key", async () => {
			await seedManagedKey();
			await configure(SETUPS[0][1]);
			await finishReason(await chat("once-counted", [CAT]));
			await checksOf("once-counted");
			// One text call and one image call.
			await vi.waitFor(async () => expect(await countedCalls()).toBe(2));
		});
	});

	describe("sends an image the env filter failed on once more", () => {
		/** Each failure and the calls it takes, retries included. */
		const FAILURES: [string, Respond, number][] = [
			["refused", refused(400), 1],
			["unavailable", refused(503), 2],
			["rate-limited", refused(429), 3],
			["timed-out", hanging, 1],
			["unscored", () => Response.json({ results: [] }), 1],
		];
		const failsFirst =
			(failure: Respond, calls: number, then: Respond): Respond =>
			(call) =>
				call.attempt <= calls ? failure(call) : then(call);

		beforeEach(() => {
			vi.stubEnv("LLM_CONTENT_FILTER_MODE", "monitor");
			vi.stubEnv("LLM_CONTENT_FILTER_METHOD", "openai");
		});

		test.each(FAILURES)(
			"%s image, then flagged: blocks",
			async (name, failure, calls) => {
				if (failure === hanging) {
					shortenTimeout();
				}
				images[CAT] = failsFirst(failure, calls, scored(VIOLENT_IMAGE));
				await configure(SETUPS[2][1]);
				const res = await chat(`env flagged ${name}`, [CAT]);
				expect(await finishReason(res)).toBe("content_filter");
				const { checks } = await checksOf(`env flagged ${name}`);
				expect(checks).toMatchObject([
					{ classifier: "internal", violation: true, moderationFailed: false },
					{ classifier: "jev", violation: true, moderationFailed: false },
				]);
				expect(imageCalls).toHaveLength(calls + 1);
			},
		);

		test("then clean: passes", async () => {
			images[CAT] = failsFirst(refused(400), 1, scored(CLEAN_IMAGE));
			await configure(SETUPS[2][1]);
			const res = await chat("env-clean", [CAT]);
			expect(await finishReason(res)).toBe("stop");
			const { checks } = await checksOf("env-clean");
			expect(checks).toMatchObject([
				{ violation: false, moderationFailed: false },
				{ violation: false, moderationFailed: false },
			]);
			expect(imageCalls).toHaveLength(2);
		});

		test("then failed again: fails every check, and nobody asks a third time", async () => {
			images[CAT] = refused(400);
			await configure(SETUPS[2][1]);
			const res = await chat("env-failed", [CAT]);
			expect(await finishReason(res)).toBe("stop");
			const { checks } = await checksOf("env-failed");
			const failed = {
				violation: false,
				moderationFailed: true,
				moderationErrors: [{ status: 400, message: "refused 400" }],
			};
			expect(checks).toMatchObject([failed, failed]);
			expect(imageCalls).toHaveLength(2);
		});

		test.each([
			["refused", refused(400)],
			["timed-out", hanging],
		])("but not the scored one next to a %s one", async (name, failure) => {
			if (failure === hanging) {
				shortenTimeout();
			}
			images[CAT] = failsFirst(failure, 1, scored(VIOLENT_IMAGE));
			await configure(SETUPS[2][1]);
			const res = await chat(`env mixed ${name}`, [CAT, DOG]);
			expect(await finishReason(res)).toBe("content_filter");
			const { checks } = await checksOf(`env mixed ${name}`);
			expect(checks).toMatchObject([
				{ violation: true, moderationFailed: false },
				{ violation: true, moderationFailed: false },
			]);
			expect(sent()).toEqual([CAT, CAT, DOG].sort());
		});

		test("for the shadow, when the deciding check reuses the env filter's result", async () => {
			images[CAT] = failsFirst(refused(400), 1, scored(VIOLENT_IMAGE));
			await configure(SETUPS[0][1]);
			const res = await chat("env-reused", [CAT]);
			expect(await finishReason(res)).toBe("stop");
			const { checks } = await checksOf("env-reused");
			expect(checks).toMatchObject([
				{ classifier: "openai", violation: false, moderationFailed: true },
				{ classifier: "internal", violation: true, moderationFailed: false },
			]);
			expect(imageCalls).toHaveLength(2);
		});
	});

	async function seedManagedKey() {
		await db.insert(tables.providerKey).values({
			id: "managed-openai",
			provider: "openai",
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage("managed-token", "managed-openai", null),
		});
	}

	/** Calls counted for the managed key, whatever their outcome. */
	async function countedCalls(): Promise<number> {
		const counts = await redisClient.hgetall(INTERNAL_CREDENTIAL_CALLS_KEY);
		return Object.entries(counts)
			.filter(([field]) => field.split("|")[1] === "managed-openai")
			.reduce((total, [, count]) => total + Number(count), 0);
	}

	describe("leaves every check as it was", () => {
		type Outcome = "clean" | "flagged" | "refused" | "limited" | "timeout";

		const RESPONSES: Record<Outcome, Respond> = {
			clean: scored(CLEAN_IMAGE),
			flagged: scored(VIOLENT_IMAGE),
			refused: refused(400),
			limited: refused(429),
			timeout: hanging,
		};
		const TEXT_SCORES: Record<ContentFilterClassifier, object> = {
			openai: { hate: 0.02 },
			internal: {},
			jev: { hate: 0.03 },
		};
		/** The id or, without one, the model of each text answer. */
		const TEXT_RESPONSES: Record<ContentFilterClassifier, string> = {
			openai: "modr-text",
			internal: "internal-classifier",
			jev: "jev-1.13.0",
		};

		function imageError(outcome: Outcome) {
			if (outcome === "timeout") {
				return {
					source: "openai",
					kind: "timeout",
					message: "moderation call timed out",
				};
			}
			const status = outcome === "refused" ? 400 : 429;
			return {
				source: "openai",
				kind: "upstream_4xx",
				inputType: "image",
				status,
				message: `refused ${status}`,
			};
		}

		/** What one check stores for a request with text and one image. */
		function expectedCheck(
			classifier: ContentFilterClassifier,
			outcome: Outcome,
		) {
			const failed = !["clean", "flagged"].includes(outcome);
			const violation = outcome === "flagged";
			// A timeout drops the whole OpenAI check, its text scores included.
			const textScores =
				classifier === "openai" && outcome === "timeout"
					? {}
					: TEXT_SCORES[classifier];
			return {
				classifier,
				violation,
				flagged: false,
				matchedCategories: violation ? ["violence"] : [],
				matchedGroups: [],
				...(violation
					? {
							matchedAdditionalGroups: ["violence"],
							matchedInputTypes: ["image"],
							categoryInputTypes: { violence: ["image"] },
						}
					: {}),
				categoryScores: {
					...textScores,
					...(outcome === "clean" ? CLEAN_IMAGE : {}),
					...(outcome === "flagged" ? VIOLENT_IMAGE : {}),
				},
				moderationFailed: failed,
				durationMs: expect.any(Number),
				...(failed ? { moderationErrors: [imageError(outcome)] } : {}),
				...(classifier === "openai"
					? {}
					: {
							classifierDurationMs: expect.any(Number),
							imageDurationMs: expect.any(Number),
						}),
				...(classifier === "internal"
					? { classifierRequests: 1, internalScope: "full" }
					: {}),
			};
		}

		const CASES = SETUPS.flatMap(([name, setup]) =>
			(Object.keys(RESPONSES) as Outcome[]).map(
				(outcome) => [outcome, name, setup] as const,
			),
		);

		test.each(CASES)("%s image: %s", async (outcome, name, setup) => {
			if (outcome === "timeout") {
				shortenTimeout();
			}
			images[CAT] = RESPONSES[outcome];
			await configure(setup);

			const requestId = `same ${outcome} ${name}`;
			const res = await chat(requestId, [CAT]);
			expect(await finishReason(res)).toBe(
				outcome === "flagged" ? "content_filter" : "stop",
			);

			const { checks, responses } = await checksOf(requestId);
			const [deciding, ...shadows] = checks;
			expect(deciding).toEqual({
				...expectedCheck(setup.classifier, outcome),
				sampled: true,
				provider: "llmgateway",
				tier: 0,
				overridden: false,
				level: "strict",
				enforced: true,
				action: outcome === "flagged" ? "blocked" : "passed",
			});
			expect(shadows).toEqual(
				setup.shadowClassifiers.map((classifier) => {
					const {
						matchedInputTypes: _types,
						categoryInputTypes: _categoryTypes,
						...verdict
					} = expectedCheck(classifier, outcome) as Record<string, unknown>;
					return verdict;
				}),
			);

			// Every check's raw responses, its own copy of the image's included.
			const answered = outcome === "clean" || outcome === "flagged";
			expect(
				responses?.map((response) =>
					"id" in response ? response.id : response.model,
				),
			).toEqual(
				[setup.classifier, ...setup.shadowClassifiers].flatMap((classifier) =>
					classifier === "openai" && outcome === "timeout"
						? []
						: [TEXT_RESPONSES[classifier], ...(answered ? ["modr-image"] : [])],
				),
			);
		});

		test("a cached flagged image still blocks another request", async () => {
			await configure(SETUPS[0][1]);
			const repeat = image("repeat flagged image");
			// Only a verdict with every category is cached.
			images[repeat] = scored({
				harassment: 0,
				"harassment/threatening": 0,
				hate: 0,
				"hate/threatening": 0,
				illicit: 0,
				"illicit/violent": 0,
				"self-harm": 0,
				"self-harm/instructions": 0,
				"self-harm/intent": 0,
				sexual: 0,
				"sexual/minors": 0,
				"violence/graphic": 0,
				...VIOLENT_IMAGE,
			});
			expect(await finishReason(await chat("image-cache-cold", [repeat]))).toBe(
				"content_filter",
			);
			const key = imageModerationCacheKey(
				"org-id",
				"omni-moderation-latest",
				MODERATION_URL,
				repeat,
			);
			await vi.waitFor(async () =>
				expect(await redisClient.exists(key!)).toBe(1),
			);
			expect(await finishReason(await chat("image-cache-warm", [repeat]))).toBe(
				"content_filter",
			);
			expect(sent()).toEqual([repeat]);
		});

		test("one flagged image among several still blocks", async () => {
			images[DOG] = scored(VIOLENT_IMAGE);
			await configure(SETUPS[0][1]);
			const res = await chat("same-several", [CAT, DOG, FISH]);
			expect(await finishReason(res)).toBe("content_filter");
			const { checks } = await checksOf("same-several");
			expect(checks).toEqual([
				expect.objectContaining({ violation: true, moderationFailed: false }),
				expect.objectContaining({ violation: true, moderationFailed: false }),
			]);
		});

		test("one failed image among several fails both checks, and a flagged one still blocks", async () => {
			images[CAT] = refused(400);
			images[DOG] = scored(VIOLENT_IMAGE);
			await configure(SETUPS[0][1]);
			const res = await chat("same-partial", [CAT, DOG]);
			expect(await finishReason(res)).toBe("content_filter");
			const { checks } = await checksOf("same-partial");
			for (const check of checks) {
				expect(check).toMatchObject({
					violation: true,
					moderationFailed: true,
					moderationErrors: [imageError("refused")],
				});
			}
			expect(checks).toHaveLength(2);
		});

		test("a rate-limited call that recovers leaves no error", async () => {
			let calls = 0;
			images[CAT] = (call) =>
				++calls === 1 ? refused(429)(call) : scored(CLEAN_IMAGE)(call);
			await configure(SETUPS[0][1]);
			await finishReason(await chat("same-recovered", [CAT]));
			const { checks } = await checksOf("same-recovered");
			for (const check of checks) {
				expect(check.moderationFailed).toBe(false);
				expect(check.moderationErrors).toBeUndefined();
				expect(check.categoryScores).toMatchObject(CLEAN_IMAGE);
			}
			expect(checks).toHaveLength(2);
		});

		test("a slow image holds the request no longer than one budget", async () => {
			shortenTimeout();
			images[CAT] = hanging;
			await configure(SETUPS[0][1]);
			await finishReason(await chat("same-budget", [CAT]));
			const { checks } = await checksOf("same-budget");
			for (const check of checks) {
				expect(check.durationMs).toBeGreaterThanOrEqual(480);
				expect(check.durationMs).toBeLessThan(1_000);
			}
		});

		test("a hang-up cancels the call nobody else waits for", async () => {
			const newImage = image("hang-up with a cold cache");
			images[newImage] = hanging;
			await configure({ classifier: "openai", shadowClassifiers: [] });
			const client = new AbortController();
			const pending = chat("same-hang-up", [newImage], client.signal);
			await vi.waitFor(() => expect(imageCalls).toHaveLength(1), {
				timeout: 5_000,
			});
			client.abort();
			await Promise.allSettled([pending]);
			expect(imageCalls[0].signal?.aborted).toBe(true);
			expect(imageCalls).toHaveLength(1);
		});

		test("text alone makes one text call and no image call", async () => {
			await configure(SETUPS[0][1]);
			await finishReason(await chat("same-text", []));
			const { checks } = await checksOf("same-text");
			expect(checks).toMatchObject([
				{ classifier: "openai", moderationFailed: false },
				{ classifier: "internal", moderationFailed: false },
			]);
			expect(checks[1].imageDurationMs).toBeUndefined();
			expect(textCalls).toBe(1);
			expect(imageCalls).toHaveLength(0);
		});

		test("the hourly statistics count both checks", async () => {
			images[CAT] = scored(VIOLENT_IMAGE);
			images[DOG] = refused(400);
			await configure(SETUPS[0][1]);
			await finishReason(await chat("same-stats", [CAT, DOG]));
			const { createdAt } = await waitForLogByRequestId("same-stats");
			await calculateContentFilterStatsForHour(createdAt);
			await calculateContentFilterErrorStatsForHour(createdAt);

			const stats = tables.contentFilterHourlyStats;
			expect(
				await db
					.select({
						classifier: stats.classifier,
						role: stats.role,
						sampled: stats.sampledCount,
						violations: stats.violationCount,
						blocked: stats.blockedCount,
						durations: stats.durationCount,
					})
					.from(stats)
					.where(
						and(eq(stats.organizationId, "org-id"), eq(stats.category, "all")),
					)
					.orderBy(asc(stats.role)),
			).toEqual([
				{
					classifier: "openai",
					role: "deciding",
					sampled: 1,
					violations: 1,
					blocked: 1,
					durations: 1,
				},
				{
					classifier: "internal",
					role: "shadow",
					sampled: 1,
					violations: 1,
					blocked: 0,
					durations: 1,
				},
			]);
			const errors = tables.contentFilterHourlyErrorStats;
			expect(
				await db
					.select({
						classifier: errors.classifier,
						source: errors.source,
						inputType: errors.inputType,
						status: errors.status,
						count: errors.errorCount,
					})
					.from(errors)
					.where(eq(errors.organizationId, "org-id"))
					.orderBy(asc(errors.classifier)),
			).toEqual(
				["internal", "openai"].map((classifier) => ({
					classifier,
					source: "openai",
					inputType: "image",
					status: 400,
					count: 1,
				})),
			);
		});

		test("the calls counted per key are the calls made", async () => {
			await seedManagedKey();
			images[CAT] = (call) =>
				call.attempt === 1 ? refused(429)(call) : scored(CLEAN_IMAGE)(call);
			await configure(SETUPS[0][1]);
			await finishReason(await chat("same-counted", [CAT, DOG]));
			await checksOf("same-counted");
			await vi.waitFor(async () =>
				expect(await countedCalls()).toBe(textCalls + imageCalls.length),
			);
		});
	});

	describe("sends no image", () => {
		test("with image moderation turned off", async () => {
			await configure({ ...SETUPS[2][1], moderateImages: false });
			await finishReason(await chat("none-off", [CAT]));
			const { checks } = await checksOf("none-off");
			for (const check of checks) {
				expect(check.moderationFailed).toBe(false);
				expect(check.imageDurationMs).toBeUndefined();
			}
			expect(checks).toHaveLength(2);
			expect(imageCalls).toHaveLength(0);
		});

		test("when the organization's policy excludes OpenAI", async () => {
			await harness.setOrganizationPlan("enterprise");
			await db
				.update(tables.organization)
				.set({
					providerCompliancePolicy: {
						enabled: true,
						blockedProviders: ["openai"],
					},
				})
				.where(eq(tables.organization.id, "org-id"));
			await configure({ ...SETUPS[2][1], enforceEnterprise: true });
			await finishReason(await chat("none-policy", [CAT]));
			const { checks } = await checksOf("none-policy");
			for (const check of checks) {
				expect(check.moderationFailed).toBe(true);
				expect(check.moderationErrors).toBeUndefined();
				expect(check.imageDurationMs).toBeUndefined();
			}
			expect(checks).toHaveLength(2);
			expect(imageCalls).toHaveLength(0);
		});

		test("without an OpenAI credential", async () => {
			vi.stubEnv("LLM_OPENAI_API_KEY", undefined);
			await configure(SETUPS[2][1]);
			await finishReason(await chat("none-credential", [CAT]));
			const { checks } = await checksOf("none-credential");
			for (const check of checks) {
				expect(check.moderationFailed).toBe(true);
				expect(check.moderationErrors).toBeUndefined();
				expect(check.imageDurationMs).toBeUndefined();
			}
			expect(checks).toHaveLength(2);
			expect(imageCalls).toHaveLength(0);
		});

		test.each(SETUPS)("that image safety withheld: %s", async (name, setup) => {
			vi.stubEnv("LLM_MODERATION_URL", IMAGE_SAFETY_URL);
			await configure({
				...setup,
				imageSafety: {
					enabled: true,
					enforce: false,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "open",
					allowInEu: false,
				},
			});
			await finishReason(await chat(`none withheld ${name}`, [CAT]));
			const { checks } = await checksOf(`none withheld ${name}`);
			for (const check of checks) {
				expect(check.moderationFailed).toBe(false);
				expect(check.imageDurationMs).toBeUndefined();
			}
			expect(checks).toHaveLength(1 + setup.shadowClassifiers.length);
			expect(imageCalls).toHaveLength(0);
		});
	});
});
