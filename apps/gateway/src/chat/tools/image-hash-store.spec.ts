import { createHash } from "node:crypto";

import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { computeImagePdq, PdqBusyError } from "@/lib/image-pdq.js";

import { db, eq, tables } from "@llmgateway/db";
import { DEFAULT_CONTENT_FILTER_SETTINGS } from "@llmgateway/shared";

import {
	isImageHashStoreActive,
	MAX_QUEUED_REQUESTS,
	recordImageHashes,
	settleImageHashStore,
	type ImageHashRecordOptions,
} from "./image-hash-store.js";

import type * as ImagePdq from "@/lib/image-pdq.js";
import type { BaseMessage } from "@llmgateway/models";

vi.mock("@/lib/image-pdq.js", async (importOriginal) => {
	const original = await importOriginal<typeof ImagePdq>();
	return { ...original, computeImagePdq: vi.fn(original.computeImagePdq) };
});

const ORG_ID = "image-hash-store-org";
const REMOTE_URL = "https://images.invalid/a.png?sig=1";
let png: Buffer;

beforeAll(async () => {
	png = await sharp({
		create: {
			width: 640,
			height: 480,
			channels: 3,
			background: { r: 40, g: 120, b: 200 },
		},
	})
		.composite([
			{
				input: Buffer.from(
					'<svg width="640" height="480"><circle cx="320" cy="240" r="150" fill="#e33"/></svg>',
				),
			},
		])
		.png()
		.toBuffer();
});

function messages(): BaseMessage[] {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: "describe these" },
				{
					type: "image_url",
					image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
				},
				{ type: "image_url", image_url: { url: REMOTE_URL } },
				{
					type: "image",
					source: {
						type: "base64",
						media_type: "image/png",
						data: png.toString("base64"),
					},
				},
			],
		},
	];
}

function options(
	overrides: Partial<ImageHashRecordOptions> = {},
): ImageHashRecordOptions {
	return {
		messages: messages(),
		direction: "input",
		endpoint: "chat",
		settings: { ...DEFAULT_CONTENT_FILTER_SETTINGS, storeImageHashes: true },
		organization: { plan: "pro" },
		context: {
			requestId: "req-image-hash",
			organizationId: ORG_ID,
			projectId: "project-image-hash",
			apiKeyId: "key-image-hash",
		},
		zeroDataRetention: false,
		...overrides,
	};
}

async function rows() {
	await settleImageHashStore();
	return await db.query.imageHashRecord.findMany({
		where: { organizationId: { eq: ORG_ID } },
		orderBy: { imageIndex: "asc" },
	});
}

const fetchSpy = vi.spyOn(globalThis, "fetch");

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.mocked(computeImagePdq).mockClear();
	fetchSpy.mockClear();
	await settleImageHashStore();
	await db
		.delete(tables.imageHashRecord)
		.where(eq(tables.imageHashRecord.organizationId, ORG_ID));
});

describe("image hash store", () => {
	test("is off by default and then hashes, decodes and writes nothing", async () => {
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.storeImageHashes).toBe(false);
		recordImageHashes(options({ settings: DEFAULT_CONTENT_FILTER_SETTINGS }));
		recordImageHashes(options({ settings: null }));
		expect(await rows()).toEqual([]);
		expect(computeImagePdq).not.toHaveBeenCalled();
	});

	test("records SHA-256, MD5 and PDQ of inline images, and only the URL hash of a remote one", async () => {
		recordImageHashes(options());
		const stored = await rows();
		const sha256 = createHash("sha256").update(png).digest("hex");
		const md5 = createHash("md5").update(png).digest("hex");
		const expected = await computeImagePdq(png);
		expect(stored).toHaveLength(3);
		for (const index of [0, 2]) {
			expect(stored[index]).toMatchObject({
				requestId: "req-image-hash",
				projectId: "project-image-hash",
				apiKeyId: "key-image-hash",
				endpoint: "chat",
				direction: "input",
				imageIndex: index,
				sha256,
				md5,
				pdq: expected.hash,
				pdqQuality: expected.quality,
				bytes: png.length,
				mimeType: "image/png",
				urlSha256: null,
				skipped: null,
			});
		}
		// Never fetched: no bytes, so no byte hashes.
		expect(stored[1]).toMatchObject({
			imageIndex: 1,
			sha256: null,
			md5: null,
			pdq: null,
			urlSha256: createHash("sha256").update(REMOTE_URL).digest("hex"),
			skipped: "remote",
		});
		expect(fetchSpy).not.toHaveBeenCalled();
		// No content or URL is stored.
		expect(JSON.stringify(stored)).not.toContain("images.invalid");
		expect(JSON.stringify(stored)).not.toContain(
			png.toString("base64").slice(0, 32),
		);
	});

	test("records generated images as output", async () => {
		recordImageHashes(
			options({
				direction: "output",
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "image_url",
								image_url: {
									url: `data:image/png;base64,${png.toString("base64")}`,
								},
							},
						],
					},
				],
			}),
		);
		expect(await rows()).toEqual([
			expect.objectContaining({ direction: "output", imageIndex: 0 }),
		]);
	});

	test("skips the EU gateway, zero data retention and Enterprise", async () => {
		expect(isImageHashStoreActive(options())).toBe(true);
		recordImageHashes(options({ zeroDataRetention: true }));
		recordImageHashes(options({ organization: { plan: "enterprise" } }));
		vi.stubEnv("GATEWAY_REGION", "eu");
		expect(isImageHashStoreActive(options())).toBe(false);
		recordImageHashes(options());
		expect(await rows()).toEqual([]);
		expect(computeImagePdq).not.toHaveBeenCalled();
	});

	test("keeps SHA-256 and MD5 and marks the image when no decode slot is free", async () => {
		vi.mocked(computeImagePdq).mockRejectedValue(new PdqBusyError("busy"));
		recordImageHashes(options());
		const stored = await rows();
		// Background work: never waits for, or takes the last, decode slot.
		expect(computeImagePdq).toHaveBeenCalledWith(expect.any(Buffer), {
			background: true,
		});
		vi.mocked(computeImagePdq).mockReset();
		expect(stored[0]).toMatchObject({
			sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
			md5: expect.stringMatching(/^[0-9a-f]{32}$/),
			pdq: null,
			skipped: "pdq_busy",
		});
	});

	test("keeps SHA-256 and MD5 of every inline image past the queue cap", async () => {
		const sha256 = createHash("sha256").update(png).digest("hex");
		const md5 = createHash("md5").update(png).digest("hex");
		for (let i = 0; i <= MAX_QUEUED_REQUESTS + 1; i++) {
			recordImageHashes(options());
		}
		const stored = await rows();
		const busy = stored.filter((row) => row.skipped === "skipped_busy");
		expect(busy.length).toBeGreaterThan(0);
		for (const row of busy) {
			// Hashed when recorded; only PDQ was skipped.
			expect(row).toMatchObject({ sha256, md5, pdq: null });
		}
		for (const row of stored.filter((r) => r.skipped === "remote")) {
			expect(row).toMatchObject({ sha256: null, md5: null });
		}
	});

	test("hashes large images in slices, and keeps SHA-256 and MD5 past the cap", async () => {
		// Two 4.5 MiB "photos" per request: over a slice and over the old
		// per-request budget. Past the cap they still get both hashes.
		const big = Buffer.alloc(Math.round(4.5 * 1024 * 1024), 7);
		const part = {
			type: "image" as const,
			source: {
				type: "base64" as const,
				media_type: "image/jpeg",
				data: big.toString("base64"),
			},
		};
		for (let i = 0; i <= MAX_QUEUED_REQUESTS + 1; i++) {
			recordImageHashes(
				options({ messages: [{ role: "user", content: [part, part] }] }),
			);
		}
		const stored = await rows();
		const sha256 = createHash("sha256").update(big).digest("hex");
		const md5 = createHash("md5").update(big).digest("hex");
		expect(stored).toHaveLength(2 * (MAX_QUEUED_REQUESTS + 2));
		for (const row of stored) {
			expect(row).toMatchObject({ sha256, md5, bytes: big.length });
		}
		expect(stored.some((row) => row.skipped === "skipped_busy")).toBe(true);
	});
});
