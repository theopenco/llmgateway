import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { waitForPendingWork } from "@/lib/pending-work.js";
import { MAX_CONCURRENT_VIDEO_DOWNLOADS } from "@/lib/video-hash.js";

import { db, eq, tables } from "@llmgateway/db";
import { DEFAULT_CONTENT_FILTER_SETTINGS } from "@llmgateway/shared";
import { MAX_FLAGGED_PAYLOAD_VIDEO_BYTES } from "@llmgateway/shared/flagged-payload";
import { decryptFlaggedPayloadImages } from "@llmgateway/shared/flagged-payload-crypto";

import { redactImages } from "./image-safety.js";
import {
	isVideoSafetyActive,
	listRequestVideos,
	loadVideoBytes,
	MAX_SENT_VIDEO_BYTES,
	startVideoSafetyScan,
} from "./video-safety.js";

import type { TieredContentFilterOrg } from "./tiered-content-filter.js";
import type { RequestVideo } from "@/lib/video-hash.js";
import type { BaseMessage } from "@llmgateway/models";
import type { ContentFilterSettings } from "@llmgateway/shared";

// Mock service responses only: the "video" is a few random bytes.
const ORG_ID = "video-safety-org";
const SERVICE_URL = "http://moderation.test";
const VIDEO_BYTES = Buffer.from([9, 8, 7, 6, 5, 4, 3, 2, 1]);
const VIDEO_URL = `data:video/mp4;base64,${VIDEO_BYTES.toString("base64")}`;

const CONTEXT = {
	requestId: "req-video-safety",
	organizationId: ORG_ID,
	projectId: "project-video-safety",
	apiKeyId: "key-video-safety",
};

const ORGANIZATION: TieredContentFilterOrg & { plan: string | null } = {
	id: ORG_ID,
	plan: "pro",
	kind: "default",
	createdAt: new Date(),
	trustTierOverride: null,
	contentFilterExempt: false,
	contentFilterTierOverride: null,
	contentFilterLogOnly: false,
};

function settings(
	videoSafety: Partial<ContentFilterSettings["videoSafety"]> = {},
): ContentFilterSettings {
	return {
		...DEFAULT_CONTENT_FILTER_SETTINGS,
		childSafetyReview: {
			...DEFAULT_CONTENT_FILTER_SETTINGS.childSafetyReview,
			enabled: true,
		},
		// Image safety stays at its defaults (off): the switches are independent.
		videoSafety: {
			...DEFAULT_CONTENT_FILTER_SETTINGS.videoSafety,
			enabled: true,
			enforce: true,
			sendVideos: true,
			...videoSafety,
		},
	};
}

function start(
	contentFilterSettings: ContentFilterSettings,
	videos: RequestVideo[] = [{ index: 0, url: VIDEO_URL }],
	direction: "input" | "output" = "input",
) {
	return startVideoSafetyScan({
		videos,
		preserveMessages: [{ role: "user", content: "animate this" }],
		direction,
		settings: contentFilterSettings,
		organization: ORGANIZATION,
		context: CONTEXT,
		origin: {
			endpoint: "videos",
			model: "test-model",
			zeroDataRetention: false,
		},
		provider: "test-provider",
		signal: new AbortController().signal,
	});
}

function mockService(handler: (body: Record<string, unknown>) => Response) {
	const calls: { url: string; body: Record<string, unknown> }[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (new URL(url).origin !== SERVICE_URL) {
			throw new Error(`unexpected fetch ${url}`);
		}
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		calls.push({ url, body });
		return handler(body);
	});
	return calls;
}

function verdict(decision: "allow" | "block", video: Record<string, unknown>) {
	return Response.json({
		decision,
		videos: [
			{
				index: 0,
				...video,
			},
		],
		incomplete: false,
	});
}

describe("video safety", () => {
	beforeEach(() => {
		vi.stubEnv("LLM_MODERATION_URL", SERVICE_URL);
		vi.stubEnv("GATEWAY_REGION", "");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await waitForPendingWork(10_000);
		await db
			.delete(tables.contentFilterFlaggedPayload)
			.where(eq(tables.contentFilterFlaggedPayload.organizationId, ORG_ID));
		await db
			.delete(tables.childSafetyReviewHit)
			.where(eq(tables.childSafetyReviewHit.organizationId, ORG_ID));
		await db
			.delete(tables.childSafetyReviewCase)
			.where(eq(tables.childSafetyReviewCase.organizationId, ORG_ID));
	});

	test("is off by default and independent of image safety", () => {
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.videoSafety.enabled).toBe(false);
		expect(start(DEFAULT_CONTENT_FILTER_SETTINGS)).toBeNull();
		expect(start(settings({ enabled: false }))).toBeNull();
		// Image safety on (with bytes) never turns video screening on.
		expect(
			isVideoSafetyActive({
				...DEFAULT_CONTENT_FILTER_SETTINGS,
				imageSafety: {
					...DEFAULT_CONTENT_FILTER_SETTINGS.imageSafety,
					enabled: true,
					sendImages: true,
				},
			}),
		).toBe(false);
		// Video screening needs no image safety.
		expect(settings().imageSafety.enabled).toBe(false);
		expect(isVideoSafetyActive(settings())).toBe(true);
		expect(isVideoSafetyActive(settings(), { contentFilterExempt: true })).toBe(
			false,
		);
		expect(start(settings(), [])).toBeNull();
		vi.stubEnv("LLM_MODERATION_URL", "");
		expect(start(settings())).toBeNull();
	});

	test("sends only the hashes unless files are switched on", async () => {
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.videoSafety.sendVideos).toBe(false);
		const calls = mockService(() => verdict("allow", { verdict: "clear" }));
		const outcome = await start(settings({ sendVideos: false }))!.outcome;
		expect(outcome).toMatchObject({ action: "passed" });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe(`${SERVICE_URL}/v1/videos/match`);
		expect(calls[0]!.body.videos).toEqual([
			{
				index: 0,
				mimeType: "video/mp4",
				bytes: VIDEO_BYTES.length,
				sha256: createHash("sha256").update(VIDEO_BYTES).digest("hex"),
				md5: createHash("md5").update(VIDEO_BYTES).digest("hex"),
			},
		]);
	});

	test("slow links in the background never hold up a blocking scan", async () => {
		mockService(() => verdict("allow", { verdict: "clear" }));
		const stalled = Array.from(
			{ length: MAX_CONCURRENT_VIDEO_DOWNLOADS + 1 },
			() =>
				start(
					settings({ sendVideos: false, enforce: false, timeoutMs: 1500 }),
					[{ index: 0, open: async () => await new Promise(() => {}) }],
				)!.outcome,
		);
		const startedAt = performance.now();
		const outcome = await start(settings({ sendVideos: false }), [
			{
				index: 0,
				open: async () => await Promise.resolve(new Response(VIDEO_BYTES)),
			},
		])!.outcome;
		expect(outcome.action).toBe("passed");
		expect(performance.now() - startedAt).toBeLessThan(1000);
		for (const { action } of await Promise.all(stalled)) {
			expect(action).toBe("failed_open");
		}
	});

	test("slow blocking scans never hold up each other", async () => {
		mockService(() => verdict("allow", { verdict: "clear" }));
		const enforced = settings({ sendVideos: false, timeoutMs: 1500 });
		const stalled = Array.from(
			{ length: MAX_CONCURRENT_VIDEO_DOWNLOADS },
			() =>
				start(enforced, [
					{ index: 0, open: async () => await new Promise(() => {}) },
				])!.outcome,
		);
		const startedAt = performance.now();
		const outcome = await start(enforced, [
			{
				index: 0,
				open: async () => await Promise.resolve(new Response(VIDEO_BYTES)),
			},
		])!.outcome;
		expect(outcome.action).toBe("passed");
		expect(performance.now() - startedAt).toBeLessThan(1000);
		await Promise.all(stalled);
	});

	test.each([
		[true, 0],
		[false, 1],
	])(
		"hashing pauses only when no request waits (blocking %s)",
		async (enforce, minimum) => {
			mockService(() => verdict("allow", { verdict: "clear" }));
			// Every hashed slice seems to take 5 ms.
			let clock = 0;
			const now = vi
				.spyOn(performance, "now")
				.mockImplementation(() => (clock += 5));
			const timers = vi.spyOn(globalThis, "setTimeout");
			try {
				await start(settings({ sendVideos: false, enforce }), [
					{
						index: 0,
						open: async () => await Promise.resolve(new Response(VIDEO_BYTES)),
					},
				])!.outcome;
			} finally {
				now.mockRestore();
			}
			const pauses = timers.mock.calls.filter(([, ms]) => ms === 20);
			timers.mockRestore();
			expect(pauses).toHaveLength(minimum);
		},
	);

	test("a match keeps the request and the video, encrypted, like an image", async () => {
		const big = Buffer.alloc(MAX_FLAGGED_PAYLOAD_VIDEO_BYTES + 1);
		mockService(() =>
			Response.json({
				decision: "block",
				videos: [0, 1, 2].map((index) => ({
					index,
					verdict: index === 2 ? "clear" : "match",
					category: "csam",
					confirmedCsam: true,
				})),
				incomplete: false,
			}),
		);
		await start(
			{ ...settings({ sendVideos: false }), preserveFlaggedImages: true },
			[
				{ index: 0, url: VIDEO_URL },
				{
					index: 1,
					open: async () => await Promise.resolve(new Response(big)),
				},
				{ index: 2, url: VIDEO_URL },
			],
		)!.outcome;
		await waitForPendingWork(10_000);
		const payloads = await db.query.contentFilterFlaggedPayload.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(payloads).toHaveLength(1);
		const [payload] = payloads;
		expect(payload).toMatchObject({
			classifier: "video_safety",
			matchedGroups: ["csam"],
			action: "blocked",
			imageHashes: [
				{
					index: 0,
					media: "video",
					stored: true,
					sha256: createHash("sha256").update(VIDEO_BYTES).digest("hex"),
				},
				{
					index: 1,
					media: "video",
					stored: false,
					error: "over_size_cap",
					sha256: createHash("sha256").update(big).digest("hex"),
				},
			],
		});
		expect(
			JSON.parse(
				decryptFlaggedPayloadImages(
					payload!.imagesCiphertext!,
					payload!.id,
					ORG_ID,
				),
			).images,
		).toEqual([
			{ index: 0, mimeType: "video/mp4", data: VIDEO_BYTES.toString("base64") },
		]);
		const hits = await db.query.childSafetyReviewHit.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(hits[0]).toMatchObject({ trigger: "video_csam_match" });
	});

	test("a suspected video that changed since the scan is not kept", async () => {
		mockService(() =>
			Response.json({
				decision: "allow",
				videos: [
					{ index: 0, verdict: "clear" },
					{ index: 1, verdict: "suspected", score: 0.5 },
				],
				incomplete: false,
			}),
		);
		let opened = 0;
		await start({ ...settings(), preserveFlaggedImages: true }, [
			{ index: 0, url: VIDEO_URL },
			{
				index: 1,
				open: async () => await Promise.resolve(new Response(`v${opened++}`)),
			},
		])!.outcome;
		await waitForPendingWork(10_000);
		const [payload] = await db.query.contentFilterFlaggedPayload.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(opened).toBe(2);
		// The clear first video keeps its place: this one is video 1.
		expect(payload).toMatchObject({
			matchedCategories: ["video_csam/1/suspected"],
			imagesCiphertext: null,
			imageHashes: [
				{
					index: 1,
					media: "video",
					stored: false,
					error: "fetch_failed",
					sha256: createHash("sha256").update("v0").digest("hex"),
				},
			],
		});
	});

	test("nothing is kept while image keeping is off", async () => {
		mockService(() => verdict("block", { verdict: "match" }));
		await start(settings())!.outcome;
		await waitForPendingWork(10_000);
		expect(
			await db.query.contentFilterFlaggedPayload.findMany({
				where: { organizationId: { eq: ORG_ID } },
			}),
		).toEqual([]);
	});

	test("sends the video bytes to the video endpoint", async () => {
		const calls = mockService(() => verdict("allow", { verdict: "clear" }));
		const outcome = await start(settings())!.outcome;
		expect(outcome).toMatchObject({ action: "passed", flagged: false });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe(`${SERVICE_URL}/v1/videos/scan`);
		expect(calls[0]!.body).toMatchObject({
			requestId: CONTEXT.requestId,
			direction: "input",
			videos: [
				{
					index: 0,
					mimeType: "video/mp4",
					bytes: VIDEO_BYTES.length,
					data: VIDEO_BYTES.toString("base64"),
				},
			],
		});
	});

	test("an unconfirmed match blocks and opens a review case only", async () => {
		mockService(() =>
			verdict("block", {
				verdict: "match",
				category: "csam",
				matchType: "near",
				signals: [{ source: "hash:test", verdict: "match" }],
			}),
		);
		const scan = start(settings(), undefined, "output")!;
		expect(scan.blocking).toBe(true);
		expect(await scan.outcome).toMatchObject({
			action: "blocked",
			flagged: true,
		});
		await waitForPendingWork(10_000);
		const cases = await db.query.childSafetyReviewCase.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(cases).toHaveLength(1);
		expect(cases[0]!.autoSuspended).toBe(false);
		const hits = await db.query.childSafetyReviewHit.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(hits[0]).toMatchObject({
			source: "video_safety_output",
			// The service did not confirm it: review only.
			trigger: "video_unconfirmed_match",
		});
	});

	test("an unknown verdict is no all-clear", async () => {
		mockService(() =>
			Response.json({
				decision: "allow",
				videos: [{ index: 0, verdict: "unknown" }],
				incomplete: true,
			}),
		);
		expect(
			(await start(settings({ failMode: "closed" }))!.outcome).action,
		).toBe("failed_closed");
	});

	test("a video over the byte cap fails the scan", async () => {
		const calls = mockService(() => verdict("allow", { verdict: "clear" }));
		const outcome = await start(settings({ failMode: "closed" }), [
			{
				index: 0,
				open: async () =>
					await Promise.resolve(
						new Response(Buffer.alloc(MAX_SENT_VIDEO_BYTES + 1)),
					),
			},
		])!.outcome;
		expect(outcome.action).toBe("failed_closed");
		expect(calls).toHaveLength(0);
	});

	test("refuses to read more than the cap", async () => {
		await expect(
			loadVideoBytes(
				{ index: 0, url: VIDEO_URL },
				4,
				AbortSignal.timeout(1000),
			),
		).rejects.toThrow("too large");
	});

	test("counts a padded data URL by its decoded size", async () => {
		const bytes = Buffer.from([1, 2, 3, 4]);
		const url = `data:video/mp4;base64,${bytes.toString("base64")}`;
		const loaded = await loadVideoBytes(
			{ index: 0, url },
			4,
			AbortSignal.timeout(1000),
		);
		expect(loaded.bytes).toEqual(bytes);
	});

	test("redacts video file parts from rejection logs", () => {
		const [message] = redactImages([
			{
				role: "user",
				content: [
					{ type: "text", text: "keep" },
					{ type: "file", file: { file_data: VIDEO_URL } },
				],
			},
		]);
		expect(JSON.stringify(message)).not.toContain(VIDEO_URL);
		expect(JSON.stringify(message)).toContain("[video removed]");
		expect(JSON.stringify(message)).toContain("keep");
	});

	test("lists base64 video file parts of a chat request", () => {
		const messages: BaseMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "what happens here?" },
					{ type: "file", file: { file_data: VIDEO_URL } },
					{
						type: "file",
						file: { file_data: "data:application/pdf;base64,AAAA" },
					},
					{ type: "file", file: { file_id: "file-123" } },
				],
			},
		];
		expect(listRequestVideos(messages)).toEqual([{ index: 0, url: VIDEO_URL }]);
	});
});
