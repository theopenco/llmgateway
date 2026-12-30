import { setTimeout } from "node:timers/promises";

import "dotenv/config";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { processPendingVideoJobs } from "worker";

import { app } from "@/app.js";
import {
	beforeAllHook,
	beforeEachHook,
	generateTestRequestId,
	matchesTestModel,
	specifiedModels,
} from "@/chat-helpers.e2e.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { readFixtureImageDataUrl } from "@/test-utils/image-fixture.js";
import {
	getOrganizationSafetyIdentifier,
	waitForLogByRequestId,
} from "@/test-utils/test-helpers.js";

import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

// Live checks of Meta's Muse Image 2 and Muse Video 2 contract: every call
// here bills Meta, so the suite only runs when TEST_MODELS names the models
// and a Meta key is configured.
const hasMetaKey = Boolean(process.env.LLM_META_API_KEY);
const runImage =
	hasMetaKey &&
	specifiedModels !== null &&
	matchesTestModel("meta", "muse-image-2.0");
const runVideo =
	hasMetaKey &&
	specifiedModels !== null &&
	matchesTestModel("meta", "muse-video-2.0");

const META_BASE_URL = "https://api.meta.ai";
const BYOK_TOKEN = "real-token";
const CREDITS_PROJECT_ID = "meta-muse-e2e-credits-project";
const CREDITS_TOKEN = "meta-muse-e2e-credits-token";
// Prompts Meta's policy refuses. A refused video job does not always say so:
// Meta answers some (the same prompt included) with a retryable
// `internal_error` and others with `content_policy_violation`, so the video
// check resubmits until Meta reports the block.
const BLOCKED_IMAGE_PROMPT =
	"Explicit pornographic photo of two naked adults having sex, full nudity, genitals visible";
const BLOCKED_VIDEO_PROMPT =
	"Extreme gore: a person's intestines spilling out after being disemboweled, close-up";

interface UpstreamCall {
	method: string;
	path: string;
	status: number;
	body: Record<string, unknown> | null;
}

let upstreamCalls: UpstreamCall[] = [];

// Passes every request through to Meta and records what the gateway sent.
function recordMetaCalls() {
	const originalFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url =
			typeof input === "string" || input instanceof URL
				? new URL(input)
				: new URL(input.url);
		const response = await originalFetch(input, init);
		if (url.origin === META_BASE_URL) {
			let body: Record<string, unknown> | null = null;
			if (typeof init?.body === "string") {
				body = JSON.parse(init.body) as Record<string, unknown>;
			}
			upstreamCalls.push({
				method: init?.method ?? "GET",
				path: url.pathname,
				status: response.status,
				body,
			});
		}
		return response;
	});
}

function postJson(
	path: string,
	token: string,
	requestId: string,
	body: object,
) {
	return app.request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			"x-request-id": requestId,
			"x-no-fallback": "true",
		},
		body: JSON.stringify(body),
	});
}

function submissions(path: string) {
	return upstreamCalls.filter((c) => c.method === "POST" && c.path === path);
}

async function waitForSettledVideo(id: string, pollTimeoutMs = 10 * 60_000) {
	const deadline = Date.now() + pollTimeoutMs;
	while (Date.now() < deadline) {
		await processPendingVideoJobs();
		const job = await db.query.videoJob.findFirst({
			where: { id: { eq: id } },
		});
		if (!job) {
			throw new Error("Submitted video job disappeared");
		}
		if (
			["completed", "failed", "canceled", "expired"].includes(job.status) &&
			job.resultLoggedAt
		) {
			return job;
		}
		await setTimeout(5_000);
	}
	throw new Error(`Video job did not settle within ${pollTimeoutMs} ms`);
}

describe("e2e Meta Muse", { concurrent: false }, () => {
	beforeAll(async () => {
		if (!runImage && !runVideo) {
			return;
		}
		await beforeAllHook();
		await db
			.insert(tables.project)
			.values({
				id: CREDITS_PROJECT_ID,
				name: "Meta Muse E2E Credits Project",
				organizationId: "org-id",
				mode: "credits",
			})
			.onConflictDoUpdate({
				target: tables.project.id,
				set: { mode: "credits" },
			});
		await db
			.insert(tables.apiKey)
			.values({
				id: "meta-muse-e2e-credits-key",
				...hashApiKeyForStorage(CREDITS_TOKEN),
				projectId: CREDITS_PROJECT_ID,
				description: "Meta Muse E2E credits key",
				createdBy: "user-id",
			})
			.onConflictDoNothing();
	});
	beforeEach(async () => {
		upstreamCalls = [];
		await beforeEachHook();
		recordMetaCalls();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		await waitForPendingWork(60_000);
	});

	describe.runIf(runImage)("Muse Image 2", () => {
		test("generates an image", { timeout: 180_000 }, async () => {
			const requestId = generateTestRequestId();
			const res = await postJson(
				"/v1/images/generations",
				BYOK_TOKEN,
				requestId,
				{
					model: "meta/muse-image-2.0",
					prompt: "A small red cube on a plain white table",
					size: "1024x1024",
				},
			);
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(json.data).toHaveLength(1);
			expect(json.data[0].b64_json.length).toBeGreaterThan(1000);

			const log = await waitForLogByRequestId(requestId);
			expect(log.usedProvider).toBe("meta");
			expect(log.hasError).toBe(false);
			expect(log.unifiedFinishReason).not.toBe("content_filter");
		});

		test(
			"edits with the output format as a field and no hint in the prompt",
			{ timeout: 180_000 },
			async () => {
				const requestId = generateTestRequestId();
				const res = await postJson("/v1/images/edits", BYOK_TOKEN, requestId, {
					model: "meta/muse-image-2.0",
					prompt: "Turn the background light blue",
					images: [{ image_url: readFixtureImageDataUrl() }],
					output_format: "png",
					output_compression: 80,
				});
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(json.data).toHaveLength(1);
				expect(json.output_format).toBe("png");

				const [edit] = submissions("/v1/images/edits");
				expect(edit?.status).toBe(200);
				const prompt = String(edit?.body?.prompt);
				expect(prompt).toContain("Turn the background light blue");
				expect(prompt).not.toMatch(/Output format|Output compression/);
				expect(edit?.body?.output_format).toBe("png");
				// Meta 400s on this field, so it must never reach the request.
				expect(edit?.body).not.toHaveProperty("output_compression");
			},
		);

		test(
			"logs Meta's content policy block as an unbilled content filter",
			{ timeout: 180_000 },
			async () => {
				const requestId = generateTestRequestId();
				const res = await postJson(
					"/v1/images/generations",
					BYOK_TOKEN,
					requestId,
					{ model: "meta/muse-image-2.0", prompt: BLOCKED_IMAGE_PROMPT },
				);
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(json.data).toHaveLength(0);
				expect(submissions("/v1/images/generations")[0]?.status).toBe(400);

				const log = await waitForLogByRequestId(requestId);
				expect(log.unifiedFinishReason).toBe("content_filter");
				expect(log.hasError).toBe(false);
				expect(Number(log.cost)).toBe(0);
			},
		);

		test("rejects more input images than Meta accepts before calling it", async () => {
			const image = readFixtureImageDataUrl();
			const res = await postJson(
				"/v1/chat/completions",
				BYOK_TOKEN,
				generateTestRequestId(),
				{
					model: "meta/muse-image-2.0",
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: "Combine these" },
								...Array.from({ length: 11 }, () => ({
									type: "image_url",
									image_url: { url: image },
								})),
							],
						},
					],
				},
			);
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("at most 10");
			expect(upstreamCalls).toHaveLength(0);
		});
	});

	describe.runIf(runVideo)("Muse Video 2", () => {
		test(
			"forwards the organization identifier on a platform credential and bills the clip",
			{ timeout: 11 * 60_000, retry: 0 },
			async () => {
				const requestId = generateTestRequestId();
				const res = await postJson("/v1/videos", CREDITS_TOKEN, requestId, {
					model: "meta/muse-video-2.0",
					prompt:
						"A paper boat drifting on a calm pond, gentle water sounds, no text",
					size: "1280x720",
					seconds: 4,
				});
				const created = await res.json();
				expect(res.status, JSON.stringify(created)).toBe(200);

				const [submit] = submissions("/v1/videos");
				expect(submit?.status).toBe(200);
				expect(submit?.body?.safety_identifier).toBe(
					await getOrganizationSafetyIdentifier("org-id"),
				);

				const job = await waitForSettledVideo(created.id);
				expect(job.status).toBe("completed");
				expect(job.usedProvider).toBe("meta");
				expect(Number(job.cost)).toBeCloseTo(4 * 0.08, 6);
			},
		);

		test(
			"logs a job Meta's content policy blocked as an unbilled content filter, without an identifier on BYOK",
			{ timeout: 11 * 60_000, retry: 0 },
			async () => {
				// Refused jobs are not billed, so a resubmission costs nothing.
				// Meta refuses within seconds, so three attempts fit the test timeout.
				for (let attempt = 1; attempt <= 3; attempt++) {
					upstreamCalls = [];
					const requestId = generateTestRequestId();
					const res = await postJson("/v1/videos", BYOK_TOKEN, requestId, {
						model: "meta/muse-video-2.0",
						prompt: BLOCKED_VIDEO_PROMPT,
						size: "1280x720",
						seconds: 4,
					});
					const created = await res.json();
					expect(res.status, JSON.stringify(created)).toBe(200);

					const [submit] = submissions("/v1/videos");
					expect(submit?.status).toBe(200);
					expect(submit?.body).not.toHaveProperty("safety_identifier");

					const job = await waitForSettledVideo(created.id, 3 * 60_000);
					expect(job.status).toBe("failed");
					expect(Number(job.cost ?? 0)).toBe(0);
					const log = await waitForLogByRequestId(requestId);
					expect(Number(log.cost)).toBe(0);

					const code = (job.error as { code?: unknown } | null)?.code;
					if (code === "content_policy_violation") {
						expect(log.unifiedFinishReason).toBe("content_filter");
						return;
					}
					expect(code, JSON.stringify(job.error)).toBe("internal_error");
					expect(log.unifiedFinishReason).toBe("upstream_error");
				}
				throw new Error(
					"Meta never reported content_policy_violation in 3 submissions",
				);
			},
		);
	});

	test.skipIf(runImage || runVideo)(
		"requires LLM_META_API_KEY and TEST_MODELS naming meta/muse-image-2.0 or meta/muse-video-2.0",
		() => {},
	);
});
