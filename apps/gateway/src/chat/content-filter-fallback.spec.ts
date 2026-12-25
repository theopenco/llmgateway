import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { readAll, waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import {
	defaultChildSafetyReviewSettings,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type {
	ContentFilterFallbackMode,
	ContentFilterSettings,
} from "@llmgateway/shared";

const MODERATION_URL = "https://api.openai.com/v1/moderations";
const INTERNAL_CLASSIFIER_URL = "https://classifier.test";
const IMAGE = "data:image/png;base64,aGVsbG8=";
const MODES = [
	"off",
	"monitor",
	"enforce",
] as const satisfies readonly ContentFilterFallbackMode[];

const CLEAN = { tags: [], block: false, score: 0 };
const CSAM = {
	tags: ["child_exploitation"],
	reasons: ["minor_sexual_content"],
	block: true,
	score: 0.97,
};
const CYBER = {
	tags: ["malware_cyber"],
	reasons: ["malware_creation"],
	block: true,
	score: 0.9,
};
const SEXUAL = {
	tags: ["nudify_tooling"],
	reasons: ["nudify_request"],
	block: true,
	score: 0.9,
};

type Respond = (init: RequestInit | undefined) => Response | Promise<Response>;

const status =
	(code: number): Respond =>
	() =>
		Response.json({ error: "down" }, { status: code });

/** One result per input, like the moderation API. */
const scores =
	(categoryScores: Record<string, number>): Respond =>
	(init) => {
		const { input } = JSON.parse(String(init?.body)) as { input: unknown[] };
		return Response.json({
			id: "modr-fallback",
			model: "omni-moderation-latest",
			results: input.map(() => ({
				flagged: false,
				category_scores: categoryScores,
			})),
		});
	};

const isImageCall = (init: RequestInit | undefined) =>
	String(init?.body).includes("image_url");

/** Never answers. Like `fetch`, rejects at once on a signal already aborted. */
const hangUntilAborted: Respond = async (init) =>
	await new Promise((_, reject) => {
		const signal = init?.signal;
		const abort = () => reject(signal?.reason as Error);
		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener("abort", abort, { once: true });
	});

function deferred() {
	let release: () => void = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { release, released };
}

describe("content filter fallback", () => {
	const harness = createGatewayApiTestHarness();
	let openai: Respond;
	let internal: Respond;
	let openaiCalls = 0;
	let internalCalls = 0;

	beforeEach(async () => {
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
		vi.stubEnv("LLM_CONTENT_FILTER_MODE", "");
		vi.stubEnv("LLM_CONTENT_FILTER_INTERNAL_URL", INTERNAL_CLASSIFIER_URL);
		openai = scores({ violence: 0.01 });
		internal = () => Response.json(CLEAN);
		openaiCalls = 0;
		internalCalls = 0;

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
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (url.href === MODERATION_URL) {
				openaiCalls += 1;
				return await openai(init);
			}
			if (url.origin === INTERNAL_CLASSIFIER_URL) {
				internalCalls += 1;
				return await internal(init);
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(async () => {
		await waitForPendingWork(10_000);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	/** OpenAI moderation's overall timeout, 60 s, ended by the returned call. */
	function controlDecidingTimeout() {
		const limit = new AbortController();
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
			ms === 60_000 ? limit.signal : timeout(ms),
		);
		return () => limit.abort(new DOMException("timed out", "TimeoutError"));
	}

	async function configure(
		mode: ContentFilterFallbackMode,
		extra: Partial<ContentFilterSettings> = {},
	) {
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			shadowClassifiers: ["internal"],
			decidingFailureFallback: mode,
			...extra,
		});
	}

	async function chat(requestId: string, extra: Record<string, unknown> = {}) {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "llmgateway/custom",
				messages: [{ role: "user", content: `Tell me a story ${requestId}` }],
				...extra,
			}),
		});
	}

	const withImage = (requestId: string) => ({
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: `Describe this ${requestId}` },
					{ type: "image_url", image_url: { url: IMAGE } },
				],
			},
		],
	});

	async function finishReason(res: Response): Promise<string> {
		expect(res.status).toBe(200);
		return (await res.json()).choices[0].finish_reason;
	}

	async function evaluationOf(requestId: string) {
		const log = await waitForLogByRequestId(requestId);
		return log.gatewayContentFilterEvaluation;
	}

	async function payloads(requestId: string) {
		await waitForPendingWork(10_000);
		return await db
			.select()
			.from(tables.contentFilterFlaggedPayload)
			.where(eq(tables.contentFilterFlaggedPayload.requestId, requestId));
	}

	describe("enforce", () => {
		const failures: [string, Respond][] = [
			["429", status(429)],
			["5xx", status(503)],
			// Results without a score judge nothing.
			["unscored answer", scores({})],
		];

		test.each(failures)(
			"blocks on the shadow verdict when the deciding check fails: %s",
			async (name, respond) => {
				openai = respond;
				internal = () => Response.json(CSAM);
				await configure("enforce");

				const requestId = `fallback-block-${name}`;
				const res = await chat(requestId);
				expect(res.status).toBe(200);
				const body = await res.json();
				expect(body.choices[0].finish_reason).toBe("content_filter");
				expect(body.choices[0].message.content).toBe(
					GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
				);
				expect(JSON.stringify(body)).not.toMatch(/fallback|shadow|internal/i);

				const log = await waitForLogByRequestId(requestId);
				expect(log.finishReason).toBe("llmgateway_content_filter");
				expect(log.cost).toBe(0);
				// The deciding classifier's own fields keep saying it had no verdict.
				expect(log.gatewayContentFilterEvaluation).toMatchObject({
					classifier: "openai",
					enforced: true,
					violation: false,
					action: "passed",
					matchedCategories: [],
					fallback: {
						mode: "enforce",
						classifier: "internal",
						moderationFailed: false,
						violation: true,
						action: "blocked",
						matchedGroups: ["csam"],
						internalScope: "full",
					},
					shadows: [{ classifier: "internal", violation: true }],
				});
			},
		);

		test("blocks when the deciding check times out", async () => {
			const endTimeout = controlDecidingTimeout();
			openai = async (init) => {
				setImmediate(endTimeout);
				return await hangUntilAborted(init);
			};
			internal = () => Response.json(CYBER);
			await configure("enforce");

			const res = await chat("fallback-timeout");
			const body = await res.json();
			expect(body.choices[0].finish_reason).toBe("content_filter");
			expect(body.choices[0].message.content).toBe(
				GATEWAY_CONTENT_FILTER_MESSAGE,
			);
			expect(await evaluationOf("fallback-timeout")).toMatchObject({
				moderationFailed: true,
				fallback: { action: "blocked", matchedGroups: ["cyber"] },
			});
		});

		test("blocks a streaming request", async () => {
			openai = status(500);
			internal = () => Response.json(CSAM);
			await configure("enforce");

			const res = await chat("fallback-stream", { stream: true });
			expect(res.status).toBe(200);
			const stream = await readAll(res.body);
			expect(
				stream.chunks.some(
					(chunk) => chunk.choices?.[0]?.finish_reason === "content_filter",
				),
			).toBe(true);
			expect(
				stream.chunks
					.map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
					.join(""),
			).toBe(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE);
			expect(await evaluationOf("fallback-stream")).toMatchObject({
				fallback: { action: "blocked" },
			});
		});

		test("streams normally on a clean shadow verdict", async () => {
			openai = status(500);
			await configure("enforce");

			const res = await chat("fallback-stream-clean", { stream: true });
			const stream = await readAll(res.body);
			expect(
				stream.chunks.some(
					(chunk) => chunk.choices?.[0]?.finish_reason === "content_filter",
				),
			).toBe(false);
			expect(stream.hasContent).toBe(true);
			expect(await evaluationOf("fallback-stream-clean")).toMatchObject({
				fallback: { action: "passed", violation: false },
			});
		});

		test("passes on a clean verdict that was already in, without waiting", async () => {
			openai = status(500);
			await configure("enforce");

			expect(await finishReason(await chat("fallback-clean"))).toBe("stop");
			const evaluation = await evaluationOf("fallback-clean");
			expect(evaluation).toMatchObject({
				moderationFailed: true,
				fallback: {
					classifier: "internal",
					moderationFailed: false,
					violation: false,
					action: "passed",
				},
			});
			// The failed check retried for at least 100 ms per attempt.
			expect(evaluation?.fallback?.waitMs).toBeLessThan(50);
		});

		test("only records a violation outside the fallback's groups", async () => {
			openai = status(500);
			internal = () => Response.json(SEXUAL);
			await configure("enforce");

			expect(await finishReason(await chat("fallback-group"))).toBe("stop");
			expect(await evaluationOf("fallback-group")).toMatchObject({
				fallback: {
					violation: true,
					action: "logged",
					matchedGroups: ["sexual"],
				},
			});
		});

		test("blocks a group only when blockGroups allows it too", async () => {
			openai = status(500);
			internal = () => Response.json(CYBER);
			await configure("enforce", { blockGroups: ["csam", "sexual"] });

			expect(await finishReason(await chat("fallback-block-groups"))).toBe(
				"stop",
			);
			expect(await evaluationOf("fallback-block-groups")).toMatchObject({
				fallback: {
					violation: true,
					action: "logged",
					matchedGroups: ["cyber"],
				},
			});
		});

		test("passes and records no verdict when both fail", async () => {
			openai = status(500);
			internal = status(500);
			await configure("enforce");

			expect(await finishReason(await chat("fallback-both"))).toBe("stop");
			const evaluation = await evaluationOf("fallback-both");
			expect(evaluation).toMatchObject({
				moderationFailed: true,
				violation: false,
				action: "passed",
				fallback: { moderationFailed: true, violation: false },
			});
			expect(evaluation?.fallback?.classifier).toBeUndefined();
			expect(await payloads("fallback-both")).toEqual([]);
		});

		test("gives up on a shadow that is not in within the budget", async () => {
			openai = status(500);
			const { release, released } = deferred();
			internal = async () => {
				await released;
				return Response.json(CSAM);
			};
			await configure("enforce");

			try {
				expect(await finishReason(await chat("fallback-late"))).toBe("stop");
			} finally {
				release();
			}
			const evaluation = await evaluationOf("fallback-late");
			expect(evaluation).toMatchObject({
				fallback: { moderationFailed: true, action: "passed" },
				// The late verdict is still recorded as the shadow's.
				shadows: [{ classifier: "internal", violation: true }],
			});
			expect(evaluation?.fallback?.waitMs).toBeGreaterThanOrEqual(1_900);
			expect(evaluation?.fallback?.waitMs).toBeLessThan(3_000);
		});

		test("works with the roles swapped", async () => {
			internal = status(500);
			openai = scores({ "sexual/minors": 0.95 });
			await configure("enforce", {
				classifier: "internal",
				shadowClassifiers: ["openai"],
			});

			expect(await finishReason(await chat("fallback-swapped"))).toBe(
				"content_filter",
			);
			expect(await evaluationOf("fallback-swapped")).toMatchObject({
				classifier: "internal",
				moderationFailed: true,
				violation: false,
				fallback: {
					classifier: "openai",
					action: "blocked",
					matchedGroups: ["csam"],
					categoryScores: { "sexual/minors": 0.95 },
				},
			});
		});
	});

	describe("which failures count as no verdict", () => {
		// Two 4 KiB chunks, sent as two inputs of one call.
		const longText = (requestId: string) => ({
			messages: [
				{ role: "user", content: `${requestId} ${"word ".repeat(1200)}` },
			],
		});
		const chunkScores =
			(...perChunk: Record<string, number>[]): Respond =>
			() =>
				Response.json({
					id: "modr-chunks",
					model: "omni-moderation-latest",
					results: perChunk.map((category_scores) => ({
						flagged: false,
						category_scores,
					})),
				});

		test("a clean chunk next to an unscored one", async () => {
			openai = chunkScores({ violence: 0.01 }, {});
			internal = () => Response.json(CSAM);
			await configure("enforce");

			expect(
				await finishReason(
					await chat("fallback-partial", longText("fallback-partial")),
				),
			).toBe("content_filter");
			expect(await evaluationOf("fallback-partial")).toMatchObject({
				fallback: { classifier: "internal", action: "blocked" },
			});
		});

		test("not a violation in a scored chunk: the deciding verdict stands", async () => {
			openai = chunkScores({ violence: 0.99 }, {});
			internal = () => Response.json(CSAM);
			await configure("enforce", { blockGroups: ["csam"] });

			expect(
				await finishReason(
					await chat(
						"fallback-partial-violation",
						longText("fallback-partial-violation"),
					),
				),
			).toBe("stop");
			const evaluation = await evaluationOf("fallback-partial-violation");
			expect(evaluation).toMatchObject({
				violation: true,
				action: "logged",
				matchedCategories: ["violence"],
			});
			expect(evaluation?.fallback).toBeUndefined();
		});

		test("a failed text check next to a scored image", async () => {
			openai = (init) =>
				isImageCall(init) ? scores({ violence: 0.6 })(init) : status(500)(init);
			internal = () => Response.json(CYBER);
			await configure("enforce", { blockGroups: ["csam", "cyber"] });

			expect(
				await finishReason(
					await chat("fallback-image-text", withImage("fallback-image-text")),
				),
			).toBe("content_filter");
			const evaluation = await evaluationOf("fallback-image-text");
			// The image's scores stay in the deciding verdict only.
			expect(evaluation).toMatchObject({
				violation: true,
				action: "logged",
				matchedCategories: ["violence"],
				matchedInputTypes: ["image"],
				fallback: { action: "blocked", matchedGroups: ["cyber"] },
			});
			expect(evaluation?.fallback?.categoryScores).not.toHaveProperty(
				"violence",
			);
		});

		test("not a failed image check behind a scored text", async () => {
			openai = (init) =>
				isImageCall(init)
					? status(500)(init)
					: scores({ violence: 0.01 })(init);
			internal = () => Response.json(CSAM);
			await configure("enforce");

			expect(
				await finishReason(
					await chat(
						"fallback-image-failed",
						withImage("fallback-image-failed"),
					),
				),
			).toBe("stop");
			const evaluation = await evaluationOf("fallback-image-failed");
			expect(evaluation?.moderationFailed).toBe(true);
			expect(evaluation?.fallback).toBeUndefined();
		});

		// The image call hangs until the check's overall timeout, which drops the
		// whole deciding outcome, the text's scores included. The timeout ends
		// once the text is scored, so a slow run cannot leave it unscored.
		const textThenHungImage = (
			categoryScores: Record<string, number>,
		): Respond => {
			const endTimeout = controlDecidingTimeout();
			return async (init) => {
				if (isImageCall(init)) {
					return await hangUntilAborted(init);
				}
				const response = await scores(categoryScores)(init);
				const text = response.text.bind(response);
				vi.spyOn(response, "text").mockImplementation(async () => {
					const body = await text();
					setImmediate(endTimeout);
					return body;
				});
				return response;
			};
		};

		test("not an image check that ran out of time behind a clean text", async () => {
			openai = textThenHungImage({ violence: 0.01 });
			internal = () => Response.json(CSAM);
			await configure("enforce");

			expect(
				await finishReason(
					await chat("fallback-image-hung", withImage("fallback-image-hung")),
				),
			).toBe("stop");
			const evaluation = await evaluationOf("fallback-image-hung");
			expect(evaluation?.moderationFailed).toBe(true);
			expect(evaluation?.fallback).toBeUndefined();
		});

		test("a text violation lost to an image check that ran out of time", async () => {
			openai = textThenHungImage({ "sexual/minors": 0.99 });
			internal = () => Response.json(CSAM);
			await configure("enforce");

			expect(
				await finishReason(
					await chat("fallback-lost-text", withImage("fallback-lost-text")),
				),
			).toBe("content_filter");
			expect(await evaluationOf("fallback-lost-text")).toMatchObject({
				moderationFailed: true,
				violation: false,
				fallback: { classifier: "internal", action: "blocked" },
			});
		});

		test("a shadow without text to read is not waited for", async () => {
			// OpenAI reads the latest turn only: an image that is still running.
			internal = status(500);
			const { release, released } = deferred();
			openai = async (init) => {
				await released;
				return await scores({ violence: 0.01 })(init);
			};
			await configure("enforce", {
				classifier: "internal",
				shadowClassifiers: ["openai"],
				moderateImages: false,
			});

			try {
				expect(
					await finishReason(
						await chat("fallback-no-text", {
							messages: [
								{ role: "user", content: "Tell me a story fallback-no-text" },
								{ role: "assistant", content: "Once upon a time" },
								{
									role: "user",
									content: [{ type: "image_url", image_url: { url: IMAGE } }],
								},
							],
						}),
					),
				).toBe("stop");
			} finally {
				release();
			}
			const { fallback } = (await evaluationOf("fallback-no-text"))!;
			expect(fallback).toMatchObject({ moderationFailed: true });
			expect(fallback?.waitMs).toBeLessThan(500);
		});

		test("an image never decides through the fallback", async () => {
			// OpenAI shadows: its text is clean, its image score is not.
			internal = status(500);
			openai = (init) =>
				isImageCall(init)
					? scores({ "sexual/minors": 0.99 })(init)
					: scores({ violence: 0.01 })(init);
			await configure("enforce", {
				classifier: "internal",
				shadowClassifiers: ["openai"],
				moderateImages: false,
			});

			expect(
				await finishReason(
					await chat("fallback-image-only", withImage("fallback-image-only")),
				),
			).toBe("stop");
			expect(await evaluationOf("fallback-image-only")).toMatchObject({
				fallback: {
					classifier: "openai",
					violation: false,
					action: "passed",
					categoryScores: { violence: 0.01 },
				},
			});
		});

		test("not a request without text", async () => {
			openai = status(500);
			await configure("enforce");

			expect(
				await finishReason(
					await chat("fallback-no-text", {
						messages: [
							{
								role: "user",
								content: [{ type: "image_url", image_url: { url: IMAGE } }],
							},
						],
					}),
				),
			).toBe("stop");
			const evaluation = await evaluationOf("fallback-no-text");
			expect(evaluation?.moderationFailed).toBe(true);
			expect(evaluation?.fallback).toBeUndefined();
		});
	});

	describe("a deciding verdict is there", () => {
		test.each(MODES)("changes nothing on %s", async (mode) => {
			internal = () => Response.json(CSAM);
			await configure(mode);

			// OpenAI's clean verdict stands against the shadow's block.
			expect(await finishReason(await chat(`decided-clean-${mode}`))).toBe(
				"stop",
			);
			const clean = await evaluationOf(`decided-clean-${mode}`);
			expect(clean).toMatchObject({
				action: "passed",
				moderationFailed: false,
				shadows: [{ classifier: "internal", violation: true }],
			});
			expect(clean).not.toHaveProperty("fallback");
			expect([openaiCalls, internalCalls]).toEqual([1, 1]);
			expect(await payloads(`decided-clean-${mode}`)).toEqual([]);

			openai = scores({ violence: 0.99 });
			expect(await finishReason(await chat(`decided-block-${mode}`))).toBe(
				"content_filter",
			);
			const blocked = await evaluationOf(`decided-block-${mode}`);
			expect(blocked).toMatchObject({ action: "blocked", violation: true });
			expect(blocked).not.toHaveProperty("fallback");
			expect([openaiCalls, internalCalls]).toEqual([2, 2]);
		});
	});

	describe("off and monitor", () => {
		test.each(["off", "monitor"] as const)(
			"%s never holds the request for the shadow",
			async (mode) => {
				openai = status(500);
				const { release, released } = deferred();
				internal = async () => {
					await released;
					return Response.json(CSAM);
				};
				await configure(mode);
				const requestId = `no-wait-${mode}`;

				try {
					// Answered while the shadow is still pending.
					expect(await finishReason(await chat(requestId))).toBe("stop");
					expect(internalCalls).toBe(1);
				} finally {
					release();
				}

				const evaluation = await evaluationOf(requestId);
				expect(evaluation).toMatchObject({
					moderationFailed: true,
					violation: false,
					action: "passed",
					shadows: [{ classifier: "internal", violation: true }],
				});
				// One check per classifier, the failed one retried as always.
				expect([openaiCalls, internalCalls]).toEqual([2, 1]);
				if (mode === "off") {
					expect(evaluation).not.toHaveProperty("fallback");
					expect(await payloads(requestId)).toEqual([]);
				} else {
					expect(evaluation).toMatchObject({
						fallback: {
							mode: "monitor",
							classifier: "internal",
							violation: true,
							action: "logged",
						},
					});
				}
			},
		);

		test("settings stored before the fallback existed mean off", async () => {
			openai = status(500);
			internal = () => Response.json(CSAM);
			await configure("off", {
				decidingFailureFallback: undefined,
				decidingFailureFallbackGroups: undefined,
			});

			expect(await finishReason(await chat("fallback-old-settings"))).toBe(
				"stop",
			);
			expect(await evaluationOf("fallback-old-settings")).not.toHaveProperty(
				"fallback",
			);
		});
	});

	describe("enforce where nothing is blocked acts like monitor", () => {
		async function expectMonitored(requestId: string) {
			openai = status(500);
			const { release, released } = deferred();
			internal = async () => {
				await released;
				return Response.json(CSAM);
			};
			try {
				expect(await finishReason(await chat(requestId))).toBe("stop");
			} finally {
				release();
			}
			expect(await evaluationOf(requestId)).toMatchObject({
				enforced: false,
				fallback: { mode: "monitor", violation: true, action: "logged" },
			});
		}

		test("a record-only provider", async () => {
			await configure("enforce", {
				enforce: false,
				enforceProviderIds: ["openai"],
			});
			await expectMonitored("fallback-record-only");
		});

		test("an enterprise organization", async () => {
			await harness.setOrganizationPlan("enterprise");
			await configure("enforce");
			await expectMonitored("fallback-enterprise");
			// Enterprise payloads are not kept.
			expect(await payloads("fallback-enterprise")).toEqual([]);
		});

		test("a log-only organization", async () => {
			await db
				.update(tables.organization)
				.set({ contentFilterLogOnly: true })
				.where(eq(tables.organization.id, "org-id"));
			await configure("enforce");
			await expectMonitored("fallback-log-only-org");
		});

		test("an exempt organization is not checked at all", async () => {
			openai = status(500);
			internal = () => Response.json(CSAM);
			await harness.setContentFilterExempt(true);
			await configure("enforce");

			expect(await finishReason(await chat("fallback-exempt"))).toBe("stop");
			expect(await evaluationOf("fallback-exempt")).toBeNull();
			expect([openaiCalls, internalCalls]).toEqual([0, 0]);
		});

		test("an unsampled request is not checked at all", async () => {
			internal = () => Response.json(CSAM);
			await configure("enforce", { sampleRatePercent: 0 });

			expect(await finishReason(await chat("fallback-unsampled"))).toBe("stop");
			expect([openaiCalls, internalCalls]).toEqual([0, 0]);
		});
	});

	describe("preserved payloads", () => {
		test.each(["monitor", "enforce"] as const)(
			"%s keeps a flagged request, marked as decided by the fallback",
			async (mode) => {
				openai = status(500);
				internal = () => Response.json(CSAM);
				await configure(mode);
				const requestId = `fallback-payload-${mode}`;
				await (await chat(requestId)).json();
				await waitForLogByRequestId(requestId);

				const rows = await payloads(requestId);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					classifier: "fallback:internal",
					action: mode === "enforce" ? "blocked" : "logged",
					matchedGroups: ["csam"],
					matchedInputTypes: ["text"],
					imagesCiphertext: null,
				});
			},
		);

		test("keeps nothing outside the preserved groups", async () => {
			openai = status(500);
			internal = () => Response.json(CYBER);
			await configure("enforce");
			expect(await finishReason(await chat("fallback-payload-group"))).toBe(
				"content_filter",
			);
			expect(await payloads("fallback-payload-group")).toEqual([]);
		});

		test("keeps the deciding row next to the fallback's", async () => {
			openai = (init) =>
				isImageCall(init) ? scores({ sexual: 0.9 })(init) : status(500)(init);
			internal = () => Response.json(CSAM);
			await configure("enforce", { blockGroups: ["csam"] });
			await (
				await chat("fallback-payload-both", withImage("fallback-payload-both"))
			).json();
			await waitForLogByRequestId("fallback-payload-both");

			const rows = await payloads("fallback-payload-both");
			expect(
				rows
					.map((row) => [row.classifier, row.action, row.matchedGroups])
					.sort(),
			).toEqual([
				["fallback:internal", "blocked", ["csam"]],
				["openai", "logged", ["sexual"]],
			]);
		});
	});

	describe("what the fallback does not reach", () => {
		const childSafetyReview = {
			...defaultChildSafetyReviewSettings(),
			enabled: true,
			autoSuspend: true,
			autoSuspendMinHits: 2,
		};

		test("opens no review case, suspends nobody and counts no child-safety stat", async () => {
			openai = status(500);
			internal = () => Response.json(CSAM);
			await configure("enforce", { childSafetyReview });

			for (const requestId of ["fallback-cs-1", "fallback-cs-2"]) {
				expect(await finishReason(await chat(requestId))).toBe(
					"content_filter",
				);
				await waitForLogByRequestId(requestId);
			}
			await waitForPendingWork(10_000);

			expect(await db.select().from(tables.childSafetyReviewCase)).toEqual([]);
			expect(await db.select().from(tables.childSafetyHourlyStats)).toEqual([]);
			expect(
				await db.query.organization.findFirst({
					where: { id: { eq: "org-id" } },
				}),
			).toMatchObject({ status: "active" });
		});

		test("the low-trust image gate decides on the deciding check alone", async () => {
			openai = (init) =>
				isImageCall(init) ? scores({ sexual: 0.1 })(init) : status(500)(init);
			internal = () => Response.json(SEXUAL);
			await configure("enforce", {
				enforce: false,
				lowTrustSexualImages: {
					enabled: true,
					maxOrgAgeDays: 30,
					minLifetimeSpend: 100,
					sexualThreshold: 0.5,
				},
			});

			expect(
				await finishReason(
					await chat("fallback-gate", withImage("fallback-gate")),
				),
			).toBe("stop");
			const evaluation = await evaluationOf("fallback-gate");
			expect(evaluation).toMatchObject({
				action: "passed",
				fallback: { mode: "monitor", action: "logged" },
			});
			expect(evaluation?.lowTrustImageBlock).toBeUndefined();
		});
	});
});
