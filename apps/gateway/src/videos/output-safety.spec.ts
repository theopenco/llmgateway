import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { settleVideoHashStore } from "@/chat/tools/video-hash-store.js";
import { waitForPendingWork } from "@/lib/pending-work.js";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { DEFAULT_CONTENT_FILTER_SETTINGS } from "@llmgateway/shared";

import {
	isGeneratedVideoBlocked,
	screenGeneratedVideo,
	type ScreenedVideoJob,
} from "./output-safety.js";

import type { ContentFilterSettings } from "@llmgateway/shared";

const SERVICE_URL = "http://moderation.test";

let currentSettings: ContentFilterSettings = DEFAULT_CONTENT_FILTER_SETTINGS;

vi.mock("@/lib/cached-queries.js", () => ({
	getContentFilterSettings: async () => await Promise.resolve(currentSettings),
	findOrganizationCachedById: async (id: string) =>
		await Promise.resolve({
			id,
			plan: "pro",
			kind: "default",
			createdAt: new Date(),
			trustTierOverride: null,
			contentFilterExempt: false,
			contentFilterTierOverride: null,
			contentFilterLogOnly: false,
		}),
}));

function settings(
	videoSafety: Partial<ContentFilterSettings["videoSafety"]> = {},
): ContentFilterSettings {
	return {
		...DEFAULT_CONTENT_FILTER_SETTINGS,
		videoSafety: {
			...DEFAULT_CONTENT_FILTER_SETTINGS.videoSafety,
			enabled: true,
			enforce: true,
			sendVideos: true,
			failMode: "open",
			...videoSafety,
		},
	};
}

let jobCounter = 0;
function job(): ScreenedVideoJob {
	jobCounter += 1;
	return {
		id: `output-safety-job-${Date.now()}-${jobCounter}`,
		status: "completed",
		organizationId: "output-safety-org",
		projectId: "output-safety-project",
		apiKeyId: "output-safety-key",
		requestId: `output-safety-req-${jobCounter}`,
		model: "test-video-model",
		usedProvider: "test-provider",
		prompt: "a boat",
	};
}

// A few random bytes stand in for the generated video.
const content = () =>
	vi.fn(
		async () =>
			await Promise.resolve(
				new Response(Buffer.from([1, 2, 3, 4]), {
					headers: { "content-type": "video/mp4" },
				}),
			),
	);

function mockService(decision: "allow" | "block", verdict: string) {
	const calls: Record<string, unknown>[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url !== `${SERVICE_URL}/v1/videos/scan`) {
			throw new Error(`unexpected fetch ${url}`);
		}
		calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
		return await Promise.resolve(
			Response.json({
				decision,
				videos: [{ index: 0, verdict, category: "csam" }],
				incomplete: false,
			}),
		);
	});
	return calls;
}

describe("generated video screening", () => {
	beforeEach(() => {
		vi.stubEnv("LLM_MODERATION_URL", SERVICE_URL);
		vi.stubEnv("GATEWAY_REGION", "");
	});

	afterEach(async () => {
		await waitForPendingWork(10_000);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		currentSettings = DEFAULT_CONTENT_FILTER_SETTINGS;
	});

	test("does nothing while video safety is off", async () => {
		currentSettings = settings({ enabled: false });
		const load = content();
		await screenGeneratedVideo(job(), load);
		expect(load).not.toHaveBeenCalled();
	});

	test("records a generated video's hashes once, with its own switch", async () => {
		currentSettings = {
			...DEFAULT_CONTENT_FILTER_SETTINGS,
			storeVideoHashes: true,
		};
		const generated = job();
		const load = content();
		try {
			// A player asks for the content several times.
			for (let i = 0; i < 3; i++) {
				await screenGeneratedVideo(generated, load);
				await waitForPendingWork(10_000);
			}
			await settleVideoHashStore();
			expect(load).toHaveBeenCalledTimes(1);
			const rows = await db.query.imageHashRecord.findMany({
				where: { requestId: { eq: generated.requestId } },
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				media: "video",
				direction: "output",
				endpoint: "videos",
				md5: "08d6c05a21512a79a1dfeb9d2a8f262f",
				bytes: 4,
			});
		} finally {
			await redisClient.del(`video-hash:output:${generated.id}`);
			await db
				.delete(tables.imageHashRecord)
				.where(eq(tables.imageHashRecord.requestId, generated.requestId));
		}
	});

	test("blocks a matched video and remembers the answer", async () => {
		currentSettings = settings();
		const calls = mockService("block", "match");
		const screened = job();
		const load = content();
		await expect(screenGeneratedVideo(screened, load)).rejects.toMatchObject({
			status: 403,
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			direction: "output",
			requestId: screened.requestId,
			videos: [{ index: 0, mimeType: "video/mp4", bytes: 4 }],
		});
		expect(await isGeneratedVideoBlocked(screened)).toBe(true);
		// The second request reads the stored answer.
		await expect(screenGeneratedVideo(screened, load)).rejects.toMatchObject({
			status: 403,
		});
		expect(calls).toHaveLength(1);
		expect(load).toHaveBeenCalledTimes(1);
		await redisClient.del(`video-safety:output:${screened.id}`);
	});

	test("serves a clear video", async () => {
		currentSettings = settings();
		mockService("allow", "clear");
		const screened = job();
		await screenGeneratedVideo(screened, content());
		expect(await isGeneratedVideoBlocked(screened)).toBe(false);
		await redisClient.del(`video-safety:output:${screened.id}`);
	});

	test("scan-only mode never holds the download, and a later block applies", async () => {
		currentSettings = settings({ enforce: false });
		const calls = mockService("block", "match");
		const screened = job();
		await screenGeneratedVideo(screened, content());
		await waitForPendingWork(10_000);
		expect(calls).toHaveLength(1);
		// The service's decision is kept, not the scan-only action.
		expect(await redisClient.get(`video-safety:output:${screened.id}`)).toBe(
			"block",
		);
		expect(await isGeneratedVideoBlocked(screened)).toBe(false);

		currentSettings = settings({ enforce: true });
		await expect(
			screenGeneratedVideo(screened, content()),
		).rejects.toMatchObject({ status: 403 });
		expect(await isGeneratedVideoBlocked(screened)).toBe(true);
		expect(calls).toHaveLength(1);
		await redisClient.del(`video-safety:output:${screened.id}`);
	});

	test("scan-only mode does not wait on a stalled Redis", async () => {
		currentSettings = settings({ enforce: false });
		const calls = mockService("allow", "clear");
		vi.spyOn(redisClient, "get").mockReturnValue(new Promise(() => {}));
		const screened = job();
		const started = performance.now();
		await screenGeneratedVideo(screened, content());
		expect(performance.now() - started).toBeLessThan(100);
		// The scan still runs once the read gives up.
		await waitForPendingWork(10_000);
		expect(calls).toHaveLength(1);
		await redisClient.del(`video-safety:output:${screened.id}`);
	});

	test("blocking mode bounds a stalled Redis read and still screens", async () => {
		currentSettings = settings();
		const calls = mockService("block", "match");
		vi.spyOn(redisClient, "get").mockReturnValue(new Promise(() => {}));
		const screened = job();
		await expect(
			screenGeneratedVideo(screened, content()),
		).rejects.toMatchObject({ status: 403 });
		expect(calls).toHaveLength(1);
		vi.restoreAllMocks();
		await redisClient.del(`video-safety:output:${screened.id}`);
	});

	test("a kept fail-open is screened again once the fail mode can refuse", async () => {
		const screened = job();
		const key = `video-safety:output:${screened.id}`;
		await redisClient.set(key, "failed_open", "EX", 60);
		const calls = mockService("block", "match");

		// Fail-open mode reuses it: no new scan.
		currentSettings = settings({ failMode: "open" });
		await screenGeneratedVideo(screened, content());
		expect(calls).toHaveLength(0);

		currentSettings = settings({ failMode: "closed" });
		await expect(
			screenGeneratedVideo(screened, content()),
		).rejects.toMatchObject({ status: 403 });
		expect(calls).toHaveLength(1);
		await redisClient.del(key);
	});

	test("a failed download fails closed when configured", async () => {
		currentSettings = settings({ failMode: "closed" });
		mockService("allow", "clear");
		const screened = job();
		await expect(
			screenGeneratedVideo(
				screened,
				async () =>
					await Promise.resolve(new Response("gone", { status: 404 })),
			),
		).rejects.toMatchObject({ status: 503 });
		// Not remembered: the next request screens again.
		expect(await redisClient.get(`video-safety:output:${screened.id}`)).toBe(
			null,
		);
	});
});
