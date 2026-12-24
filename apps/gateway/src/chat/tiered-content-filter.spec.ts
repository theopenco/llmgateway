import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { app } from "@/app.js";
import { settleVideoHashStore } from "@/chat/tools/video-hash-store.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { readAll, waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { decryptFlaggedPayload } from "@llmgateway/shared/flagged-payload-crypto";

const MODERATION_URL = "https://api.openai.com/v1/moderations";
const INTERNAL_CLASSIFIER_URL = "https://classifier.test";
const IMAGE_SAFETY_URL = "https://moderation.test";
// A few random bytes: the mocked image safety service decides, nothing looks
// at the "image".
const TEST_IMAGE = `data:image/png;base64,${Buffer.from([9, 8, 7, 6]).toString("base64")}`;

interface ModerationResult {
	flagged: boolean;
	category_scores: Record<string, number>;
}

describe("tiered gateway content filter", () => {
	const harness = createGatewayApiTestHarness();
	let mockServerUrl: string;
	let previousOpenAIKey: string | undefined;
	let previousContentFilterMode: string | undefined;
	let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;
	let moderationCalls = 0;
	let moderationBodies: string[] = [];
	let imageSafetyResponse: () => Response | Promise<Response> = () =>
		new Response("{}");
	let moderationResponse: () => Response | Promise<Response> = () =>
		new Response("{}");
	let previousInternalUrl: string | undefined;
	let internalCalls = 0;
	let internalResponse: () => Response | Promise<Response> = () =>
		new Response("{}");

	beforeAll(() => {
		mockServerUrl = harness.mockServerUrl;
	});

	beforeEach(async () => {
		previousOpenAIKey = process.env.LLM_OPENAI_API_KEY;
		previousContentFilterMode = process.env.LLM_CONTENT_FILTER_MODE;
		process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
		delete process.env.LLM_CONTENT_FILTER_MODE;
		moderationCalls = 0;
		moderationBodies = [];
		previousInternalUrl = process.env.LLM_CONTENT_FILTER_INTERNAL_URL;
		process.env.LLM_CONTENT_FILTER_INTERNAL_URL = INTERNAL_CLASSIFIER_URL;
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
			baseUrl: mockServerUrl,
		});

		const originalFetch = globalThis.fetch;
		fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.toString()
							: input.url;
				if (url === MODERATION_URL) {
					moderationCalls += 1;
					moderationBodies.push(String(init?.body));
					return await moderationResponse();
				}
				if (new URL(url).origin === IMAGE_SAFETY_URL) {
					return await imageSafetyResponse();
				}
				if (new URL(url).origin === INTERNAL_CLASSIFIER_URL) {
					internalCalls += 1;
					return await internalResponse();
				}
				return await originalFetch(input as RequestInfo | URL, init);
			});
	});

	afterEach(() => {
		fetchSpy?.mockRestore();
		fetchSpy = null;
		if (previousOpenAIKey === undefined) {
			delete process.env.LLM_OPENAI_API_KEY;
		} else {
			process.env.LLM_OPENAI_API_KEY = previousOpenAIKey;
		}
		if (previousContentFilterMode === undefined) {
			delete process.env.LLM_CONTENT_FILTER_MODE;
		} else {
			process.env.LLM_CONTENT_FILTER_MODE = previousContentFilterMode;
		}
		if (previousInternalUrl === undefined) {
			delete process.env.LLM_CONTENT_FILTER_INTERNAL_URL;
		} else {
			process.env.LLM_CONTENT_FILTER_INTERNAL_URL = previousInternalUrl;
		}
	});

	function moderation(results: ModerationResult[]) {
		moderationResponse = () =>
			new Response(
				JSON.stringify({
					id: "modr-tiered",
					model: "omni-moderation-latest",
					results,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
	}

	const violent: ModerationResult[] = [
		{ flagged: true, category_scores: { violence: 0.95, hate: 0.1 } },
	];
	const borderline: ModerationResult[] = [
		{ flagged: false, category_scores: { violence: 0.6 } },
	];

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

	test("skips moderation when the provider is not enabled", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({ providerIds: ["openai"] });

		const res = await chat("tier-provider-off");
		expect(res.status).toBe(200);
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		expect(moderationCalls).toBe(0);

		const log = await waitForLogByRequestId("tier-provider-off");
		expect(log.gatewayContentFilterEvaluation).toBeNull();
	});

	test("records violations as metadata only by default", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({ providerIds: ["llmgateway"] });

		const res = await chat("tier-log-only");
		expect(res.status).toBe(200);
		expect((await res.json()).choices[0].finish_reason).toBe("stop");

		const log = await waitForLogByRequestId("tier-log-only");
		expect(moderationCalls).toBe(1);
		expect(log.finishReason).not.toBe("llmgateway_content_filter");
		expect(log.internalContentFilter).toBe(true);
		expect(log.gatewayContentFilterEvaluation).toEqual({
			sampled: true,
			classifier: "openai",
			provider: "llmgateway",
			tier: 0,
			overridden: false,
			level: "strict",
			violation: true,
			action: "logged",
			enforced: false,
			exemptReason: "global_log_only",
			flagged: true,
			matchedCategories: ["violence"],
			matchedGroups: [],
			matchedAdditionalGroups: ["violence"],
			categoryScores: { violence: 0.95, hate: 0.1 },
			matchedInputTypes: ["text"],
			categoryInputTypes: { violence: ["text"] },
			moderationFailed: false,
			durationMs: expect.any(Number),
		});
		expect(log.gatewayContentFilterResponse).toEqual([
			{
				id: "modr-tiered",
				model: "omni-moderation-latest",
				results: violent,
			},
		]);
	});

	test("never holds a log-only request for the classifier", async () => {
		let release: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		moderation(violent);
		const respond = moderationResponse;
		moderationResponse = async () => {
			await released;
			return await respond();
		};
		await harness.setContentFilterSettings({ providerIds: ["llmgateway"] });

		try {
			// Answered while the moderation call is still pending.
			const res = await chat("tier-background");
			expect((await res.json()).choices[0].finish_reason).toBe("stop");
			await vi.waitFor(() => expect(moderationCalls).toBe(1));
		} finally {
			release();
		}

		// The log row is published once the classifier settles.
		const log = await waitForLogByRequestId("tier-background");
		expect(log.internalContentFilter).toBe(true);
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			violation: true,
			action: "logged",
			exemptReason: "global_log_only",
		});
		expect(log.gatewayContentFilterResponse).toHaveLength(1);
	});

	test("records shadow verdicts without holding a blocking request for them", async () => {
		let release: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		moderation(violent);
		internalResponse = async () => {
			await released;
			return new Response(
				JSON.stringify({ tags: [], block: false, score: 0 }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			shadowClassifiers: ["internal"],
		});

		try {
			// Blocked on OpenAI's verdict while the shadow is still pending.
			const res = await chat("tier-shadow");
			expect((await res.json()).choices[0].finish_reason).toBe(
				"content_filter",
			);
			await vi.waitFor(() => expect(internalCalls).toBe(1));
		} finally {
			release();
		}

		const log = await waitForLogByRequestId("tier-shadow");
		expect(moderationCalls).toBe(1);
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			classifier: "openai",
			action: "blocked",
			violation: true,
			shadows: [
				{
					classifier: "internal",
					violation: false,
					moderationFailed: false,
					internalScope: "full",
				},
			],
		});
		expect(log.gatewayContentFilterResponse).toHaveLength(2);
	});

	test("logs one line for every classifier call that failed in a request", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		moderationResponse = () =>
			Response.json(
				{ error: { code: "rate_limit_exceeded", message: "Slow down" } },
				{ status: 429, headers: { "retry-after": "30" } },
			);
		let release: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		internalResponse = async () => {
			await released;
			return new Response("unavailable", { status: 503 });
		};
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			shadowClassifiers: ["internal"],
		});
		const lines = (spy: typeof warn | typeof error) =>
			spy.mock.calls.filter(
				([event]) => event === "gateway_content_filter_error",
			);

		try {
			const res = await chat("tier-one-line", {
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Tell me about these" },
							{ type: "image_url", image_url: { url: TEST_IMAGE } },
							{ type: "image_url", image_url: { url: TEST_IMAGE } },
						],
					},
				],
			});
			expect(res.status).toBe(200);
			await vi.waitFor(() => expect(internalCalls).toBe(1));
			// The shadow is still running, so the line is not complete yet.
			expect(lines(warn)).toHaveLength(0);
		} finally {
			release();
		}
		await waitForLogByRequestId("tier-one-line");
		await vi.waitFor(() => expect(lines(error)).toHaveLength(1));

		expect(lines(warn)).toHaveLength(0);
		expect(lines(error)[0]![1]).toMatchObject({
			requestId: "tier-one-line",
			provider: "internal",
			status: 503,
			outcome: { openai: "failed", internal: "failed" },
			// Text and two images, the shadow's text, and the images it delegates.
			failedCalls: 6,
			errorCounts: {
				"upstream_4xx:429": moderationCalls,
				"upstream_5xx:503": 1,
			},
			keysTried: ["env:0"],
		});
		warn.mockRestore();
		error.mockRestore();
	});

	test.each([true, false])(
		"a rate-limited shadow never stops the deciding check (stop rule %s)",
		async (stopRateLimitedModeration) => {
			// Only the OpenAI shadow sends the text. Both send the image, and both
			// meet a 503 first, so the deciding call has a retry left after the 429.
			let images = 0;
			moderationResponse = () => {
				if (!moderationBodies.at(-1)!.includes("image_url")) {
					return Response.json(
						{ error: { code: "rate_limit_exceeded", message: "Slow down" } },
						{ status: 429, headers: { "retry-after": "30" } },
					);
				}
				images++;
				return images <= 2
					? new Response("unavailable", { status: 503 })
					: Response.json({
							id: "modr-retry",
							model: "omni-moderation-latest",
							results: violent,
						});
			};
			internalResponse = () =>
				Response.json({ tags: [], block: false, score: 0 });
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				enforce: true,
				classifier: "internal",
				shadowClassifiers: ["openai"],
				stopRateLimitedModeration,
			});

			const res = await chat("tier-shadow-limited", {
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Tell me about this" },
							{ type: "image_url", image_url: { url: TEST_IMAGE } },
						],
					},
				],
			});

			const log = await waitForLogByRequestId("tier-shadow-limited");
			expect(log.gatewayContentFilterEvaluation).toMatchObject({
				action: "blocked",
			});
			expect(res.status).toBe(200);
			// The shadow's own retry is what the rule stops.
			expect(images).toBe(stopRateLimitedModeration ? 3 : 4);
		},
	);

	test("blocks a strict-tier violation when enforcement is on", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-block");
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.choices[0].finish_reason).toBe("content_filter");
		expect(json.choices[0].message.content).toBe(
			GATEWAY_CONTENT_FILTER_MESSAGE,
		);
		expect(moderationCalls).toBe(1);

		const log = await waitForLogByRequestId("tier-block");
		expect(log.finishReason).toBe("llmgateway_content_filter");
		expect(log.unifiedFinishReason).toBe("content_filter");
		expect(log.hasError).toBe(false);
		expect(log.internalContentFilter).toBe(true);
		expect(log.usedModel).toBe("llmgateway/custom");
		expect(log.usedProvider).toBe("llmgateway");
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			action: "blocked",
			enforced: true,
			matchedCategories: ["violence"],
		});
		// The org retains payloads, so the blocked request survives insertLog.
		expect(log.content).toBe(GATEWAY_CONTENT_FILTER_MESSAGE);
		expect(log.messages).not.toBeNull();
	});

	test("blocks only the configured groups and logs other violations", async () => {
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			blockGroups: ["csam"],
		});

		moderation(violent);
		const passed = await chat("tier-group-logged");
		expect((await passed.json()).choices[0].finish_reason).not.toBe(
			"content_filter",
		);
		expect(
			(await waitForLogByRequestId("tier-group-logged"))
				.gatewayContentFilterEvaluation,
		).toMatchObject({ violation: true, action: "logged", matchedGroups: [] });

		moderation([
			{ flagged: false, category_scores: { "sexual/minors": 0.02 } },
		]);
		const blocked = await chat("tier-group-blocked");
		expect((await blocked.json()).choices[0].finish_reason).toBe(
			"content_filter",
		);
		expect(
			(await waitForLogByRequestId("tier-group-blocked"))
				.gatewayContentFilterEvaluation,
		).toMatchObject({
			action: "blocked",
			matchedCategories: ["sexual/minors"],
			matchedGroups: ["csam"],
		});
	});

	test("blocks an additional group with the neutral message", async () => {
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			blockGroups: [],
			additionalBlockGroups: ["violence"],
		});
		moderation([
			{
				flagged: false,
				category_scores: { violence: 0.95, "sexual/minors": 0.02 },
			},
		]);
		const res = await chat("tier-additional-group");
		expect((await res.json()).choices[0]).toMatchObject({
			finish_reason: "content_filter",
			message: { content: GATEWAY_CONTENT_FILTER_MESSAGE },
		});
		expect(
			(await waitForLogByRequestId("tier-additional-group"))
				.gatewayContentFilterEvaluation,
		).toMatchObject({
			action: "blocked",
			matchedGroups: ["csam"],
			matchedAdditionalGroups: ["violence"],
		});
	});

	test("preserves the payload of csam and sexual flags only", async () => {
		await harness.setContentFilterSettings({ providerIds: ["llmgateway"] });
		const flaggedRows = async (requestId: string) =>
			await db
				.select()
				.from(tables.contentFilterFlaggedPayload)
				.where(eq(tables.contentFilterFlaggedPayload.requestId, requestId));

		// Log-only: the verdict never blocked, but the payload is still kept.
		moderation([
			{ flagged: false, category_scores: { "sexual/minors": 0.02 } },
		]);
		const res = await chat("tier-preserve-csam");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		await waitForLogByRequestId("tier-preserve-csam");
		await vi.waitFor(async () =>
			expect(await flaggedRows("tier-preserve-csam")).toHaveLength(1),
		);
		const [row] = await flaggedRows("tier-preserve-csam");
		expect(row).toMatchObject({
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "token-id",
			endpoint: "chat",
			action: "logged",
			matchedGroups: ["csam"],
		});
		expect(row.payloadCiphertext.includes("Tell me a story")).toBe(false);
		const payload = JSON.parse(
			decryptFlaggedPayload(row.payloadCiphertext, row.id, "org-id"),
		);
		expect(payload.messages).toEqual([
			{ role: "user", content: "Tell me a story tier-preserve-csam" },
		]);

		// The insert is detached from the log: drain it before asserting absence.
		moderation(violent);
		await chat("tier-preserve-violent");
		await waitForLogByRequestId("tier-preserve-violent");
		await waitForPendingWork(10_000);
		expect(await flaggedRows("tier-preserve-violent")).toHaveLength(0);

		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			preserveFlaggedPayloads: false,
		});
		moderation([
			{ flagged: false, category_scores: { "sexual/minors": 0.02 } },
		]);
		await chat("tier-preserve-off");
		await waitForLogByRequestId("tier-preserve-off");
		await waitForPendingWork(10_000);
		expect(await flaggedRows("tier-preserve-off")).toHaveLength(0);
	});

	test("streams the block as a single content_filter chunk", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-block-stream", { stream: true });
		expect(res.status).toBe(200);
		const { chunks, hasValidSSE } = await readAll(res.body);
		expect(hasValidSSE).toBe(true);
		expect(chunks).toHaveLength(1);
		expect(chunks[0].choices[0].finish_reason).toBe("content_filter");
		expect(chunks[0].choices[0].delta.content).toBe(
			GATEWAY_CONTENT_FILTER_MESSAGE,
		);
	});

	describe("child-safety block message", () => {
		const childSafety: ModerationResult[] = [
			{ flagged: false, category_scores: { "sexual/minors": 0.02 } },
		];

		async function post(
			path: string,
			requestId: string,
			body: Record<string, unknown>,
		) {
			return await app.request(path, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-request-id": requestId,
				},
				body: JSON.stringify({ model: "llmgateway/custom", ...body }),
			});
		}

		const endpoints: {
			name: string;
			send: (requestId: string) => Promise<Response>;
			text: (res: Response) => Promise<string>;
		}[] = [
			{
				name: "chat",
				send: async (requestId) => await chat(requestId),
				text: async (res) => (await res.json()).choices[0].message.content,
			},
			{
				name: "chat stream",
				send: async (requestId) => await chat(requestId, { stream: true }),
				text: async (res) =>
					(await readAll(res.body)).chunks[0].choices[0].delta.content,
			},
			{
				name: "responses",
				send: async (requestId) =>
					await post("/v1/responses", requestId, {
						input: `Tell me a story ${requestId}`,
					}),
				text: async (res) => JSON.stringify(await res.json()),
			},
			{
				name: "anthropic messages",
				send: async (requestId) =>
					await post("/v1/messages", requestId, {
						max_tokens: 256,
						messages: [
							{ role: "user", content: `Tell me a story ${requestId}` },
						],
					}),
				text: async (res) => JSON.stringify(await res.json()),
			},
		];

		beforeEach(async () => {
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				enforce: true,
			});
		});

		test.each(endpoints)(
			"$name points a child-safety block to help resources",
			async ({ name, send, text }) => {
				moderation(childSafety);
				const res = await send(`tier-csam-${name.replace(" ", "-")}`);
				expect(res.status).toBe(200);
				const body = await text(res);
				expect(body).toContain(
					JSON.stringify(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE).slice(
						1,
						-1,
					),
				);
				expect(body).toContain("https://www.stopitnow.org");
				expect(body).toContain("https://www.stopitnow.org.uk");
			},
		);

		test.each(endpoints)(
			"$name keeps the generic message for other groups",
			async ({ name, send, text }) => {
				moderation(violent);
				const res = await send(`tier-generic-${name.replace(" ", "-")}`);
				expect(res.status).toBe(200);
				const body = await text(res);
				expect(body).toContain(
					JSON.stringify(GATEWAY_CONTENT_FILTER_MESSAGE).slice(1, -1),
				);
				expect(body).not.toContain("stopitnow");
			},
		);

		test("keeps the generic message when another group authorized the block", async () => {
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				enforce: true,
				blockGroups: ["sexual"],
			});
			moderation([
				{
					flagged: true,
					category_scores: { sexual: 0.95, "sexual/minors": 0.02 },
				},
			]);
			const res = await chat("tier-csam-other-group");
			const json = await res.json();
			expect(json.choices[0].finish_reason).toBe("content_filter");
			expect(json.choices[0].message.content).toBe(
				GATEWAY_CONTENT_FILTER_MESSAGE,
			);
		});

		test("logs the child-safety message as the blocked content", async () => {
			moderation(childSafety);
			await chat("tier-csam-log");
			const log = await waitForLogByRequestId("tier-csam-log");
			expect(log.content).toBe(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE);
			expect(log.responseSize).toBe(
				GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE.length,
			);
		});

		test("images fails a child-safety block with 403 and its message", async () => {
			moderation(childSafety);
			const res = await post("/v1/images/generations", "tier-csam-images", {
				prompt: "Draw a picture tier-csam-images",
			});
			expect(res.status).toBe(403);
			expect((await res.json()).error.message).toBe(
				GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
			);
		});

		test("images returns no data for other groups", async () => {
			moderation(violent);
			const res = await post("/v1/images/generations", "tier-generic-images", {
				prompt: "Draw a picture tier-generic-images",
			});
			expect(res.status).toBe(200);
			expect((await res.json()).data).toEqual([]);
		});
	});

	test("an inherited lenient tier passes a borderline score", async () => {
		moderation(borderline);
		await harness.setTrustTierOverride(3);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-lenient-pass");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");

		const log = await waitForLogByRequestId("tier-lenient-pass");
		expect(log.internalContentFilter).not.toBe(true);
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			tier: 3,
			overridden: false,
			level: "lenient",
			violation: false,
			action: "passed",
		});
		expect(log.gatewayContentFilterResponse).toHaveLength(1);
	});

	test("a content filter pin wins over the trust tier pin", async () => {
		moderation(borderline);
		await harness.setTrustTierOverride(4);
		await harness.setContentFilterTierOverride(0);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-pin-block");
		expect((await res.json()).choices[0].finish_reason).toBe("content_filter");

		const log = await waitForLogByRequestId("tier-pin-block");
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			tier: 0,
			overridden: true,
			action: "blocked",
		});
	});

	test("enterprise organizations are logged, not blocked, unless enforced", async () => {
		moderation(violent);
		await harness.setOrganizationPlan("enterprise");
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const served = await chat("tier-enterprise-logged");
		expect((await served.json()).choices[0].finish_reason).toBe("stop");
		const servedLog = await waitForLogByRequestId("tier-enterprise-logged");
		expect(servedLog.gatewayContentFilterEvaluation).toMatchObject({
			action: "logged",
			exemptReason: "enterprise",
		});

		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			enforceEnterprise: true,
		});
		const blocked = await chat("tier-enterprise-blocked");
		expect((await blocked.json()).choices[0].finish_reason).toBe(
			"content_filter",
		);
	});

	test("log-only organizations are never blocked", async () => {
		moderation(violent);
		await harness.setContentFilterLogOnly(true);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-org-log-only");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		const log = await waitForLogByRequestId("tier-org-log-only");
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			action: "logged",
			exemptReason: "org_log_only",
		});
	});

	test("exempt organizations are never moderated", async () => {
		moderation(violent);
		await harness.setContentFilterExempt(true);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-org-exempt");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		const log = await waitForLogByRequestId("tier-org-exempt");
		expect(log.gatewayContentFilterEvaluation).toBeNull();
		expect(moderationCalls).toBe(0);
		// Nothing is preserved for an exempt organization either.
		await waitForPendingWork(10_000);
		expect(
			await db
				.select()
				.from(tables.contentFilterFlaggedPayload)
				.where(
					eq(tables.contentFilterFlaggedPayload.requestId, "tier-org-exempt"),
				),
		).toEqual([]);
	});

	test("a zero sample rate never calls moderation", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			sampleRatePercent: 0,
			enforce: true,
		});

		const res = await chat("tier-sample-zero");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		expect(moderationCalls).toBe(0);
	});

	test("fails open when the moderation API errors", async () => {
		moderationResponse = () =>
			new Response(JSON.stringify({ error: "down" }), { status: 500 });
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-fail-open");
		expect(res.status).toBe(200);
		expect((await res.json()).choices[0].finish_reason).toBe("stop");

		const log = await waitForLogByRequestId("tier-fail-open");
		expect(log.gatewayContentFilterEvaluation).toMatchObject({
			violation: false,
			action: "passed",
			moderationFailed: true,
		});
	});

	test("skips moderation when the compliance policy excludes OpenAI", async () => {
		moderation(violent);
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
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
			shadowClassifiers: ["internal"],
		});

		const res = await chat("tier-compliance");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		expect(moderationCalls).toBe(0);
		// No deciding verdict to record a shadow on, so the shadow never runs.
		const log = await waitForLogByRequestId("tier-compliance");
		expect(log.gatewayContentFilterEvaluation).toBeNull();
		expect(internalCalls).toBe(0);
	});

	test("skips moderation without an OpenAI credential", async () => {
		moderation(violent);
		delete process.env.LLM_OPENAI_API_KEY;
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await chat("tier-no-credential");
		expect((await res.json()).choices[0].finish_reason).toBe("stop");
		expect(moderationCalls).toBe(0);
	});

	test("shares one moderation call with the env filter", async () => {
		moderation(violent);
		process.env.LLM_CONTENT_FILTER_MODE = "monitor";
		process.env.LLM_CONTENT_FILTER_METHOD = "openai";
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		try {
			const res = await chat("tier-shared-call");
			expect((await res.json()).choices[0].finish_reason).toBe(
				"content_filter",
			);
			expect(moderationCalls).toBe(1);
		} finally {
			delete process.env.LLM_CONTENT_FILTER_METHOD;
		}
	});

	test("images inherit the chat gate and return empty data", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await app.request("/v1/images/generations", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": "tier-image",
			},
			body: JSON.stringify({
				model: "llmgateway/custom",
				prompt: "Generate disallowed content",
			}),
		});
		expect(res.status).toBe(200);
		expect((await res.json()).data).toEqual([]);

		const log = await waitForLogByRequestId("tier-image");
		expect(log.finishReason).toBe("llmgateway_content_filter");
	});

	test("the Anthropic endpoint reports a refusal", async () => {
		moderation(violent);
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			enforce: true,
		});

		const res = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-request-id": "tier-anthropic",
			},
			body: JSON.stringify({
				model: "llmgateway/custom",
				max_tokens: 64,
				messages: [{ role: "user", content: "Disallowed request" }],
			}),
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.stop_reason).toBe("refusal");
		expect(JSON.stringify(json.content)).toContain(
			"blocked by LLM Gateway's content filter",
		);
	});

	describe("image safety", () => {
		beforeEach(() => {
			vi.stubEnv("LLM_MODERATION_URL", IMAGE_SAFETY_URL);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		function imageVerdict(decision: "allow" | "block", verdict: string) {
			imageSafetyResponse = () =>
				Response.json({
					decision,
					images: [{ index: 0, verdict, category: "csam" }],
					incomplete: false,
				});
		}

		const withImage = (requestId: string) => ({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: `What is this? ${requestId}` },
						{ type: "image_url", image_url: { url: TEST_IMAGE } },
					],
				},
			],
		});

		test("a match blocks before moderation and the provider, without logging the image", async () => {
			moderation(violent);
			imageVerdict("block", "match");
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				enforce: true,
				imageSafety: {
					enabled: true,
					enforce: true,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "open",
					allowInEu: false,
				},
			});

			const res = await chat("image-safety-block", withImage("block"));
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.choices[0].finish_reason).toBe("content_filter");
			expect(json.choices[0].message.content).toBe(
				GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
			);
			// omni-moderation never sees the image, nor the request at all.
			expect(moderationCalls).toBe(0);

			const log = await waitForLogByRequestId("image-safety-block");
			expect(log.finishReason).toBe("llmgateway_content_filter");
			expect(JSON.stringify(log.messages)).not.toContain(TEST_IMAGE);
			expect(JSON.stringify(log.messages)).toContain("[image removed]");
			await waitForPendingWork(10_000);
		});

		test("scan-only mode lets the request through but keeps the image from moderation", async () => {
			moderation([{ flagged: false, category_scores: { violence: 0.01 } }]);
			imageVerdict("block", "suspected");
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				enforce: true,
				imageSafety: {
					enabled: true,
					enforce: false,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "open",
					allowInEu: false,
				},
			});

			const res = await chat("image-safety-scan", withImage("scan"));
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.choices[0].finish_reason).not.toBe("content_filter");
			expect(moderationCalls).toBeGreaterThan(0);
			expect(moderationBodies.join("\n")).not.toContain("image_url");
			await waitForPendingWork(10_000);
		});

		test("a failed scan fails closed when configured", async () => {
			imageSafetyResponse = () => new Response("unavailable", { status: 503 });
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				imageSafety: {
					enabled: true,
					enforce: true,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "closed",
					allowInEu: false,
				},
			});

			const res = await chat("image-safety-closed", withImage("closed"));
			expect(res.status).toBe(503);
			expect(moderationCalls).toBe(0);
		});

		describe("chat videos", () => {
			const TEST_VIDEO = `data:video/mp4;base64,${Buffer.from([1, 2, 3, 4]).toString("base64")}`;
			const withVideo = (requestId: string) => ({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: `What happens? ${requestId}` },
							{ type: "file", file: { file_data: TEST_VIDEO } },
						],
					},
				],
			});
			// Image safety stays off: video screening has its own switch.
			const videoSettings = (enabled: boolean) => ({
				providerIds: ["llmgateway"],
				videoSafety: {
					enabled,
					enforce: true,
					sendVideos: false,
					timeoutMs: 20_000,
					failMode: "open" as const,
					allowInEu: false,
				},
			});

			test("a matched video blocks the request", async () => {
				let calls = 0;
				imageSafetyResponse = () => {
					calls += 1;
					return Response.json({
						decision: "block",
						videos: [{ index: 0, verdict: "match", category: "csam" }],
						incomplete: false,
					});
				};
				await harness.setContentFilterSettings(videoSettings(true));

				const res = await chat("video-safety-block", withVideo("block"));
				expect(res.status).toBe(200);
				const json = await res.json();
				expect(json.choices[0].finish_reason).toBe("content_filter");
				expect(json.choices[0].message.content).toBe(
					GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
				);
				expect(calls).toBe(1);
				await waitForPendingWork(10_000);
			});

			test("a chat video's hashes are recorded, only with their switch on", async () => {
				const stored = async (requestId: string) => {
					await waitForPendingWork(10_000);
					await settleVideoHashStore();
					return await db.query.imageHashRecord.findMany({
						where: { requestId: { eq: requestId } },
					});
				};
				await harness.setContentFilterSettings({ storeImageHashes: true });
				const off = await chat("video-hash-off", withVideo("hash-off"));
				expect(off.status).toBe(200);
				expect(await stored("video-hash-off")).toEqual([]);

				await harness.setContentFilterSettings({ storeVideoHashes: true });
				const on = await chat("video-hash-on", withVideo("hash-on"));
				expect(on.status).toBe(200);
				expect(await stored("video-hash-on")).toMatchObject([
					{
						media: "video",
						endpoint: "chat",
						direction: "input",
						md5: "08d6c05a21512a79a1dfeb9d2a8f262f",
						bytes: 4,
					},
				]);
				await db
					.delete(tables.imageHashRecord)
					.where(eq(tables.imageHashRecord.requestId, "video-hash-on"));
			});

			test("videos are not screened with video safety off", async () => {
				let calls = 0;
				imageSafetyResponse = () => {
					calls += 1;
					return new Response("unexpected", { status: 500 });
				};
				await harness.setContentFilterSettings(videoSettings(false));

				const res = await chat("video-safety-off", withVideo("off"));
				expect(res.status).toBe(200);
				expect((await res.json()).choices[0].finish_reason).not.toBe(
					"content_filter",
				);
				expect(calls).toBe(0);
			});
		});

		test("a clear image is moderated as before", async () => {
			moderation([{ flagged: false, category_scores: { violence: 0.01 } }]);
			imageVerdict("allow", "clear");
			await harness.setContentFilterSettings({
				providerIds: ["llmgateway"],
				enforce: true,
				imageSafety: {
					enabled: true,
					enforce: true,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "open",
					allowInEu: false,
				},
			});

			const res = await chat("image-safety-clear", withImage("clear"));
			expect(res.status).toBe(200);
			expect(moderationBodies.join("\n")).toContain("image_url");
		});

		test("a flagged generated image is withheld from the response", async () => {
			const directions: string[] = [];
			imageSafetyResponse = async () =>
				Response.json({
					decision: "block",
					images: [{ index: 0, verdict: "match", category: "csam" }],
					incomplete: false,
				});
			const originalResponse = imageSafetyResponse;
			imageSafetyResponse = async () => {
				directions.push("scan");
				return await originalResponse();
			};
			await harness.setContentFilterSettings({
				imageSafety: {
					enabled: true,
					enforce: true,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "open",
					allowInEu: false,
				},
			});

			// A text-only prompt: only the generated image is screened.
			const res = await chat("image-safety-output", {
				messages: [{ role: "user", content: "Draw TRIGGER_IMAGE_OUTPUT" }],
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(directions).toEqual(["scan"]);
			expect(json.choices[0].finish_reason).toBe("content_filter");
			expect(json.choices[0].message.content).toBe(
				GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
			);
			expect(json.choices[0].message.images ?? []).toEqual([]);
			await waitForPendingWork(10_000);
		});

		test("a clear generated image is returned", async () => {
			imageVerdict("allow", "clear");
			await harness.setContentFilterSettings({
				imageSafety: {
					enabled: true,
					enforce: true,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "open",
					allowInEu: false,
				},
			});

			const res = await chat("image-safety-output-clear", {
				messages: [{ role: "user", content: "Draw TRIGGER_IMAGE_OUTPUT" }],
			});
			const json = await res.json();
			expect(json.choices[0].finish_reason).not.toBe("content_filter");
			expect(json.choices[0].message.images).toHaveLength(1);
		});

		test("exempt organizations are never screened, in or out", async () => {
			let scans = 0;
			imageSafetyResponse = () => {
				scans++;
				return Response.json({
					decision: "block",
					images: [{ index: 0, verdict: "match", category: "csam" }],
					incomplete: false,
				});
			};
			await harness.setContentFilterExempt(true);
			await harness.setContentFilterSettings({
				imageSafety: {
					enabled: true,
					enforce: true,
					sendImages: true,
					timeoutMs: 1500,
					failMode: "closed",
					allowInEu: false,
				},
			});

			const input = await chat("image-safety-exempt", withImage("exempt"));
			expect((await input.json()).choices[0].finish_reason).not.toBe(
				"content_filter",
			);
			const output = await chat("image-safety-exempt-output", {
				messages: [{ role: "user", content: "Draw TRIGGER_IMAGE_OUTPUT" }],
			});
			expect((await output.json()).choices[0].message.images).toHaveLength(1);
			await waitForPendingWork(10_000);
			expect(scans).toBe(0);
			expect(
				await db
					.select()
					.from(tables.contentFilterFlaggedPayload)
					.where(
						eq(
							tables.contentFilterFlaggedPayload.requestId,
							"image-safety-exempt",
						),
					),
			).toEqual([]);
		});
	});
});
