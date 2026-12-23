import { createHash, randomBytes } from "node:crypto";

import { afterEach, describe, expect, test, vi } from "vitest";

import { MAX_HASHED_VIDEO_BYTES } from "@/lib/video-hash.js";

import { db, eq, tables } from "@llmgateway/db";
import { DEFAULT_CONTENT_FILTER_SETTINGS } from "@llmgateway/shared";

import {
	isVideoHashStoreActive,
	MAX_QUEUE_WAIT_MS,
	MAX_QUEUED_VIDEOS,
	recordVideoHashes,
	settleVideoHashStore,
	type VideoHashRecordOptions,
} from "./video-hash-store.js";

const ORG_ID = "video-hash-store-org";
const FILE = randomBytes(2048);
const digest = (name: string) => createHash(name).update(FILE).digest("hex");
const INLINE = `data:video/mp4;base64,${FILE.toString("base64")}`;

function options(
	overrides: Partial<VideoHashRecordOptions> = {},
): VideoHashRecordOptions {
	return {
		videos: [{ index: 0, url: INLINE }],
		direction: "input",
		endpoint: "chat",
		settings: { ...DEFAULT_CONTENT_FILTER_SETTINGS, storeVideoHashes: true },
		organization: { plan: "pro" },
		context: {
			requestId: "req-video-hash",
			organizationId: ORG_ID,
			projectId: "project-video-hash",
			apiKeyId: "key-video-hash",
		},
		zeroDataRetention: false,
		...overrides,
	};
}

async function rows() {
	await settleVideoHashStore();
	return await db.query.imageHashRecord.findMany({
		where: { organizationId: { eq: ORG_ID } },
		orderBy: { imageIndex: "asc" },
	});
}

afterEach(async () => {
	vi.unstubAllEnvs();
	await settleVideoHashStore();
	await db
		.delete(tables.imageHashRecord)
		.where(eq(tables.imageHashRecord.organizationId, ORG_ID));
});

describe("video hash store", () => {
	test("records nothing and opens nothing by default, image toggle or not", async () => {
		const open = vi.fn(async () => await Promise.resolve(new Response("x")));
		for (const settings of [
			DEFAULT_CONTENT_FILTER_SETTINGS,
			{ ...DEFAULT_CONTENT_FILTER_SETTINGS, storeImageHashes: true },
			null,
		]) {
			recordVideoHashes(options({ settings, videos: [{ index: 0, open }] }));
		}
		expect(await rows()).toEqual([]);
		expect(open).not.toHaveBeenCalled();
	});

	test("records the hashes hash lists identify a file by", async () => {
		recordVideoHashes(
			options({
				videos: [
					{ index: 0, url: INLINE },
					{
						index: 1,
						open: async () =>
							await Promise.resolve(
								new Response(FILE, {
									headers: { "content-type": "video/webm" },
								}),
							),
					},
				],
			}),
		);
		const hashes = {
			media: "video",
			sha256: digest("sha256"),
			sha1: digest("sha1"),
			md5: digest("md5"),
			pdq: null,
			bytes: FILE.length,
			skipped: null,
			requestId: "req-video-hash",
			endpoint: "chat",
			direction: "input",
		};
		expect(await rows()).toMatchObject([
			{ ...hashes, imageIndex: 0, mimeType: "video/mp4" },
			{ ...hashes, imageIndex: 1, mimeType: "video/webm" },
		]);
	});

	test("says why a video has no hashes", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		const response = (init: ResponseInit) => ({
			open: async () => await Promise.resolve(new Response("x", init)),
		});
		recordVideoHashes(
			options({
				videos: [
					{
						index: 0,
						...response({
							headers: { "content-length": String(MAX_HASHED_VIDEO_BYTES + 1) },
						}),
					},
					{ index: 1, ...response({ status: 403 }) },
					// The URL guard refuses it: never fetched.
					{ index: 2, url: "http://127.0.0.1:1/a.mp4?sig=1" },
				],
			}),
		);
		const stored = await rows();
		expect(stored).toMatchObject([
			{ skipped: "too_large", sha256: null, md5: null },
			{ skipped: "fetch_failed", sha256: null },
			{
				skipped: "fetch_failed",
				sha256: null,
				urlSha256: createHash("sha256")
					.update("http://127.0.0.1:1/a.mp4?sig=1")
					.digest("hex"),
			},
		]);
		expect(JSON.stringify(stored)).not.toContain("127.0.0.1");
	});

	test("past the queue cap a video is recorded without hashes", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		recordVideoHashes(
			options({
				videos: Array.from({ length: MAX_QUEUED_VIDEOS + 1 }, (_, index) => ({
					index,
					open: async () => {
						await gate;
						return new Response(FILE);
					},
				})),
			}),
		);
		release();
		const stored = await rows();
		expect(stored).toHaveLength(MAX_QUEUED_VIDEOS + 1);
		expect(stored.at(-1)!.skipped).toBe("skipped_busy");
		expect(stored.slice(0, -1).every((row) => row.skipped === null)).toBe(true);
	});

	test("a video that waited too long is skipped, not downloaded", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = vi.fn(async () => {
			await gate;
			return new Response(FILE);
		});
		const late = vi.fn(async () => await Promise.resolve(new Response(FILE)));
		// Two slow links hold both lanes while the third video waits.
		recordVideoHashes(
			options({
				videos: [
					{ index: 0, open: started },
					{ index: 1, open: started },
					{ index: 2, open: late },
				],
			}),
		);
		await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(2));
		const now = performance.now.bind(performance);
		const clock = vi
			.spyOn(performance, "now")
			.mockImplementation(() => now() + MAX_QUEUE_WAIT_MS + 1);
		try {
			release();
			expect((await rows()).map((row) => row.skipped)).toEqual([
				null,
				null,
				"skipped_busy",
			]);
		} finally {
			clock.mockRestore();
		}
		expect(late).not.toHaveBeenCalled();
	});

	test("never records the EU gateway, zero data retention or Enterprise", () => {
		expect(isVideoHashStoreActive(options())).toBe(true);
		expect(isVideoHashStoreActive(options({ zeroDataRetention: true }))).toBe(
			false,
		);
		expect(
			isVideoHashStoreActive(options({ organization: { plan: "enterprise" } })),
		).toBe(false);
		vi.stubEnv("GATEWAY_REGION", "eu");
		expect(isVideoHashStoreActive(options())).toBe(false);
	});
});
