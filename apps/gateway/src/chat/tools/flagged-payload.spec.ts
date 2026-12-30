import { createHash } from "node:crypto";

import sharp from "sharp";
import { afterEach, describe, expect, test } from "vitest";

import { waitForPendingWork } from "@/lib/pending-work.js";

import { db, eq, tables } from "@llmgateway/db";
import {
	getFlaggedPayloadExpiry,
	MAX_FLAGGED_PAYLOAD_IMAGE_BYTES,
	MAX_FLAGGED_PAYLOAD_IMAGES,
} from "@llmgateway/shared/flagged-payload";
import {
	decryptFlaggedPayload,
	decryptFlaggedPayloadImages,
} from "@llmgateway/shared/flagged-payload-crypto";

import {
	buildFlaggedPayload,
	detectMinorSignal,
	getPreservedFlaggedGroups,
	hashFlaggedImages,
	preserveFlaggedContentFilterPayload,
	storeFlaggedPayload,
} from "./flagged-payload.js";
import {
	buildGatewayContentFilterEvaluation,
	evaluateTieredContentFilter,
} from "./tiered-content-filter.js";

import type { ContentFilterCheckResult } from "./content-filter-classifier.js";
import type { TieredContentFilterPlan } from "./tiered-content-filter.js";
import type { GatewayContentFilterEvaluation } from "@llmgateway/db";
import type { BaseMessage } from "@llmgateway/models";
import type {
	FlaggedPayload,
	FlaggedPayloadImages,
} from "@llmgateway/shared/flagged-payload";

const plan: TieredContentFilterPlan = {
	provider: "openai",
	tier: 0,
	overridden: false,
	level: "strict",
	enforce: true,
	classifier: "openai",
	shadowClassifiers: [],
	internalScope: "full",
	openaiScope: "latest_turn",
	moderateImages: true,
	blockGroups: ["csam", "sexual"],
	csamScoreThreshold: 0.01,
	preserveFlaggedPayloads: true,
	preserveFlaggedGroups: ["csam", "sexual"],
	preserveFlaggedImages: true,
	preserveImagesMinorsThreshold: 0.9,
	hashFlaggedPayloadImages: true,
};

function evaluation(
	overrides: Partial<GatewayContentFilterEvaluation> = {},
): GatewayContentFilterEvaluation {
	return {
		sampled: true,
		classifier: "openai",
		provider: "openai",
		tier: 0,
		overridden: false,
		level: "strict",
		violation: true,
		action: "blocked",
		enforced: true,
		flagged: true,
		matchedCategories: ["sexual/minors"],
		matchedGroups: ["csam"],
		categoryScores: { "sexual/minors": 0.4 },
		moderationFailed: false,
		durationMs: 10,
		...overrides,
	};
}

describe("getPreservedFlaggedGroups", () => {
	test("keeps csam and sexual matches, blocked or only logged", () => {
		expect(
			getPreservedFlaggedGroups(
				plan,
				evaluation({ matchedGroups: ["csam", "sexual", "cyber"] }),
				false,
			),
		).toEqual(["csam", "sexual"]);
		expect(
			getPreservedFlaggedGroups(
				{
					preserveFlaggedPayloads: true,
					preserveFlaggedGroups: ["csam", "sexual"],
				},
				evaluation({ action: "logged", matchedGroups: ["sexual"] }),
				false,
			),
		).toEqual(["sexual"]);
	});

	test("skips other groups, passes and the disabled setting", () => {
		expect(
			getPreservedFlaggedGroups(
				plan,
				evaluation({ matchedGroups: ["cyber"] }),
				false,
			),
		).toEqual([]);
		expect(
			getPreservedFlaggedGroups(
				plan,
				evaluation({ violation: false, action: "passed" }),
				false,
			),
		).toEqual([]);
		expect(
			getPreservedFlaggedGroups(
				{
					preserveFlaggedPayloads: false,
					preserveFlaggedGroups: ["csam", "sexual"],
				},
				evaluation(),
				false,
			),
		).toEqual([]);
	});

	test("keeps the configured groups, such as cyber abuse", () => {
		const cyberToo = {
			...plan,
			preserveFlaggedGroups: ["csam" as const, "cyber" as const],
		};
		expect(
			getPreservedFlaggedGroups(
				cyberToo,
				evaluation({ matchedGroups: ["sexual", "cyber"] }),
				false,
			),
		).toEqual(["cyber"]);
		expect(
			getPreservedFlaggedGroups(
				cyberToo,
				evaluation({ matchedGroups: ["cyber"] }),
				true,
			),
		).toEqual([]);
	});

	test("keeps only csam under zero data retention", () => {
		expect(
			getPreservedFlaggedGroups(
				plan,
				evaluation({ matchedGroups: ["csam", "sexual"] }),
				true,
			),
		).toEqual(["csam"]);
		expect(
			getPreservedFlaggedGroups(
				plan,
				evaluation({ matchedGroups: ["sexual"] }),
				true,
			),
		).toEqual([]);
	});
});

describe("buildFlaggedPayload", () => {
	const imageBytes = Buffer.from("not really a png, but bytes all the same");
	const imageBase64 = imageBytes.toString("base64");

	test("keeps text and replaces inline media with a hash", () => {
		const messages: BaseMessage[] = [
			{ role: "system", content: "be helpful" },
			{
				role: "user",
				content: [
					{ type: "text", text: "describe this" },
					{
						type: "image_url",
						image_url: { url: `data:image/png;base64,${imageBase64}` },
					},
					{
						type: "image_url",
						image_url: {
							url: "https://user:secret@example.com/a.png?sig=token#frag",
						},
					},
					{
						type: "image",
						source: {
							type: "base64",
							media_type: "image/jpeg",
							data: imageBase64,
						},
					},
				],
			},
		];
		const result = buildFlaggedPayload(messages);
		expect(result.json.includes(imageBase64)).toBe(false);
		expect(result.json.includes("secret")).toBe(false);
		expect(result.truncated).toBe(false);
		expect(result.imageCount).toBe(3);
		const payload = JSON.parse(result.json) as FlaggedPayload;
		const hash = createHash("sha256").update(imageBytes).digest("hex");
		expect(payload.messages[1].content).toEqual([
			{ type: "text", text: "describe this" },
			{
				type: "image",
				sha256: hash,
				bytes: imageBytes.length,
				mimeType: "image/png",
			},
			{
				type: "image",
				url: "https://example.com/a.png",
				urlSha256: createHash("sha256")
					.update("https://user:secret@example.com/a.png?sig=token#frag")
					.digest("hex"),
			},
			{
				type: "image",
				sha256: hash,
				bytes: imageBytes.length,
				mimeType: "image/jpeg",
			},
		]);
	});

	test("hashes media nested in tool inputs and results", () => {
		const longBase64 = Buffer.alloc(2048, 7).toString("base64");
		const result = buildFlaggedPayload([
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "call-1",
						name: "upload",
						input: { file: `data:image/png;base64,${imageBase64}` },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call-1",
						content: [
							{ type: "text", text: "tool says hi" },
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: longBase64,
								},
							},
						],
					},
				],
			},
		]);
		expect(result.json.includes(imageBase64)).toBe(false);
		expect(result.json.includes(longBase64)).toBe(false);
		expect(result.json.includes("tool says hi")).toBe(true);
		const payload = JSON.parse(result.json) as FlaggedPayload;
		expect(payload.messages[0].content).toEqual([
			{
				type: "tool_use",
				name: "upload",
				input: {
					file: {
						type: "media",
						sha256: createHash("sha256").update(imageBytes).digest("hex"),
						bytes: imageBytes.length,
						mimeType: "image/png",
					},
				},
			},
		]);
	});

	test("hashes small media blocks and media in tool-call arguments", () => {
		const result = buildFlaggedPayload([
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{
						id: "call-2",
						type: "function",
						function: {
							name: "send",
							arguments: JSON.stringify({
								image: `data:image/png;base64,${imageBase64}`,
							}),
						},
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call-2",
						content: [
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: imageBase64,
								},
							},
						],
					},
				],
			},
		]);
		expect(result.json.includes(imageBase64)).toBe(false);
		const payload = JSON.parse(result.json) as FlaggedPayload;
		expect(
			JSON.parse(payload.messages[0].toolCalls?.[0].arguments ?? "{}"),
		).toMatchObject({ image: { type: "media", mimeType: "image/png" } });
		expect(payload.messages[1].content).toEqual([
			{
				type: "tool_result",
				content: [
					{
						type: "image",
						mimeType: "image/png",
						sha256: createHash("sha256").update(imageBytes).digest("hex"),
						bytes: imageBytes.length,
					},
				],
			},
		]);
	});

	test("strips credentials from URL media sources in tool payloads", () => {
		const signed = "https://user:pw@example.com/a.png?sig=token#frag";
		const result = buildFlaggedPayload([
			{
				role: "tool",
				tool_call_id: "call-5",
				content: JSON.stringify({
					shot: { type: "image", source: { type: "url", url: signed } },
					doc: {
						type: "document",
						source: { type: "url", url: "https://example.com/d.pdf?k=1" },
					},
				}),
			},
		]);
		expect(result.json.includes("sig=token")).toBe(false);
		expect(result.json.includes("user:pw")).toBe(false);
		const payload = JSON.parse(result.json) as FlaggedPayload;
		expect(JSON.parse(payload.messages[0].content as string)).toEqual({
			shot: {
				type: "image",
				url: "https://example.com/a.png",
				urlSha256: createHash("sha256").update(signed).digest("hex"),
			},
			doc: {
				type: "file",
				url: "https://example.com/d.pdf",
				urlSha256: createHash("sha256")
					.update("https://example.com/d.pdf?k=1")
					.digest("hex"),
			},
		});
	});

	test("never keeps inline media from odd schemes or tool text", () => {
		const result = buildFlaggedPayload([
			{
				role: "user",
				content: [
					{
						type: "image_url",
						image_url: { url: `DATA:image/png;BASE64,${imageBase64}` },
					},
					{
						type: "image_url",
						image_url: { url: `blob:https://example.com/${imageBase64}` },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "call-3",
				content: JSON.stringify({
					shot: { type: "image_url", image_url: { url: "data:,hi" } },
					note: "kept",
				}),
			},
			{ role: "tool", tool_call_id: "call-4", content: "plain tool text" },
		]);
		expect(result.json.includes(imageBase64)).toBe(false);
		expect(result.json.includes("data:,hi")).toBe(false);
		const payload = JSON.parse(result.json) as FlaggedPayload;
		expect(payload.messages[0].content).toEqual([
			expect.objectContaining({ type: "image", mimeType: "image/png" }),
			{
				type: "image",
				urlSha256: createHash("sha256")
					.update(`blob:https://example.com/${imageBase64}`)
					.digest("hex"),
			},
		]);
		expect(JSON.parse(payload.messages[1].content as string)).toMatchObject({
			shot: { type: "image" },
			note: "kept",
		});
		expect(payload.messages[2].content).toBe("plain tool text");
	});

	test("counts images in messages dropped to fit the cap", () => {
		const result = buildFlaggedPayload(
			[
				{
					role: "user",
					content: [
						{
							type: "image_url",
							image_url: { url: "https://example.com/a.png" },
						},
					],
				},
				{ role: "user", content: "b".repeat(900) },
			],
			1000,
		);
		expect(JSON.parse(result.json).droppedMessages).toBe(1);
		expect(result.imageCount).toBe(1);
	});

	test("drops the oldest messages first to fit the cap", () => {
		const messages: BaseMessage[] = [
			{ role: "user", content: "a".repeat(600) },
			{ role: "assistant", content: "b".repeat(600) },
			{ role: "user", content: "latest turn" },
		];
		const result = buildFlaggedPayload(messages, 1000);
		const payload = JSON.parse(result.json) as FlaggedPayload;
		expect(result.truncated).toBe(true);
		expect(result.bytes).toBeLessThanOrEqual(1000);
		expect(payload.droppedMessages).toBe(1);
		expect(payload.messages.at(-1)?.content).toBe("latest turn");
	});

	test("cuts a single message larger than the cap", () => {
		for (const content of ["x".repeat(5000), '"\\'.repeat(2500)]) {
			const result = buildFlaggedPayload([{ role: "user", content }], 1000);
			expect(result.truncated).toBe(true);
			expect(result.bytes).toBeLessThanOrEqual(1000);
			expect(JSON.parse(result.json).messages).toHaveLength(1);
		}
	});
});

describe("storeFlaggedPayload", () => {
	afterEach(async () => {
		await db
			.delete(tables.contentFilterFlaggedPayload)
			.where(
				eq(tables.contentFilterFlaggedPayload.organizationId, "flagged-org"),
			);
	});

	test("writes an encrypted row that expires after 90 days", async () => {
		const now = new Date("2026-11-01T00:00:00Z");
		const id = await storeFlaggedPayload({
			plan,
			evaluation: evaluation({
				action: "logged",
				matchedInputTypes: ["image"],
				categoryInputTypes: { "sexual/minors": ["image"] },
			}),
			messages: [{ role: "user", content: "the flagged prompt" }],
			context: {
				requestId: "req-flagged",
				organizationId: "flagged-org",
				projectId: "flagged-project",
				apiKeyId: "flagged-key",
			},
			origin: { endpoint: "chat", model: "gpt-4o", zeroDataRetention: false },
			groups: ["csam"],
			now,
		});
		const row = await db.query.contentFilterFlaggedPayload.findFirst({
			where: { id: { eq: id } },
		});
		expect(row).toMatchObject({
			requestId: "req-flagged",
			endpoint: "chat",
			model: "gpt-4o",
			action: "logged",
			matchedGroups: ["csam"],
			matchedInputTypes: ["image"],
			categoryInputTypes: { "sexual/minors": ["image"] },
			expiresAt: new Date("2027-01-30T00:00:00Z"),
			reportedAt: null,
		});
		expect(row?.payloadCiphertext.includes("flagged prompt")).toBe(false);
		const payload = JSON.parse(
			decryptFlaggedPayload(row!.payloadCiphertext, id, "flagged-org"),
		) as FlaggedPayload;
		expect(payload.messages).toEqual([
			{ role: "user", content: "the flagged prompt" },
		]);
	});
});

// A synthetic test pattern; its PDQ comes from Meta's reference implementation.
const RINGS_PDQ =
	"8ec168366fc35dc2cf96ae496fb6f049f996b249ae194936b84945b601698eb8";

async function ringsPng(): Promise<string> {
	const width = 200;
	const height = 150;
	const pixels = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y++) {
		const row = y * width;
		for (let x = 0; x < width; x++) {
			const wave = 127 * Math.sin(Math.hypot(x - 100, y - 75) / 6);
			const v = (128 + wave) | 0;
			const offset = row + x;
			pixels.set([v, 255 - v, (x ^ y) & 255], offset * 3);
		}
	}
	const png = await sharp(pixels, { raw: { width, height, channels: 3 } })
		.png()
		.toBuffer();
	return png.toString("base64");
}

const CONTEXT = {
	requestId: "req-flagged-images",
	organizationId: "flagged-org",
	projectId: "flagged-project",
	apiKeyId: "flagged-key",
};

async function imageMessages(): Promise<BaseMessage[]> {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: "the flagged prompt" },
				{
					type: "image_url",
					image_url: { url: `data:image/png;base64,${await ringsPng()}` },
				},
				{
					type: "image_url",
					// Never resolves: the fetch fails and only hashes are kept.
					image_url: { url: "https://flagged-image.invalid/a.png?sig=1" },
				},
			],
		},
	];
}

describe("hashFlaggedImages", () => {
	test("keeps the images that caused a finding before newer ones", async () => {
		const png = await ringsPng();
		const messages: BaseMessage[] = [
			{
				role: "user",
				content: Array.from({ length: 10 }, () => ({
					type: "image_url" as const,
					image_url: { url: `data:image/png;base64,${png}` },
				})),
			},
		];
		const context = { requestId: "priority", organizationId: "flagged-org" };
		const newest = await hashFlaggedImages(messages, true, context, false);
		expect(newest.images.map((image) => image.index)).not.toContain(0);
		const matched = await hashFlaggedImages(
			messages,
			true,
			context,
			false,
			undefined,
			[0],
		);
		expect(matched.images[0]?.index).toBe(0);
		expect(matched.images).toHaveLength(8);
	});

	test("hashes a data URL next to a remote image that fails", async () => {
		const messages = await imageMessages();
		const { hashes } = await hashFlaggedImages(
			messages,
			false,
			{ requestId: "data-url", organizationId: "flagged-org" },
			true,
		);
		expect(hashes.find((entry) => entry.index === 0)?.sha256).toHaveLength(64);
	});
});

function check(
	overrides: Partial<ContentFilterCheckResult>,
): ContentFilterCheckResult {
	return {
		classifier: "openai",
		flagged: false,
		model: "omni-moderation-latest",
		results: [],
		responses: [],
		errors: [],
		durationMs: 5,
		...overrides,
	} as ContentFilterCheckResult;
}

function internalCheck(verdict: Record<string, unknown>) {
	return check({
		classifier: "internal",
		model: "internal-classifier",
		responses: [
			{ id: "r", model: "internal-classifier", results: [verdict] },
		] as ContentFilterCheckResult["responses"],
	});
}

describe("detectMinorSignal", () => {
	test("fires on an OpenAI sexual/minors score at the threshold", () => {
		const scored = (score: number) =>
			check({ results: [{ category_scores: { "sexual/minors": score } }] });
		expect(detectMinorSignal([scored(0.9)], 0.9)).toBe(true);
		expect(detectMinorSignal([scored(0.89)], 0.9)).toBe(false);
	});

	test("ignores other classifiers' scores except delegated images", () => {
		const jev = (inputType?: "image") =>
			check({
				classifier: "jev",
				results: [
					{
						category_scores: { "sexual/minors": 0.99 },
						...(inputType ? { input_type: inputType } : {}),
					},
				],
			});
		expect(detectMinorSignal([jev()], 0.9)).toBe(false);
		expect(detectMinorSignal([jev("image")], 0.9)).toBe(true);
	});

	test("never fires on an internal classifier verdict", () => {
		const fires = (verdict: Record<string, unknown>) =>
			detectMinorSignal([internalCheck(verdict)], 0.9);
		expect(fires({ block: true, reasons: ["minor_sexualization"] })).toBe(
			false,
		);
		expect(fires({ minor: true, reasons: ["nudify_request"] })).toBe(false);
	});
});

describe("flagged payload images", () => {
	afterEach(async () => {
		await db
			.delete(tables.contentFilterFlaggedPayload)
			.where(
				eq(tables.contentFilterFlaggedPayload.organizationId, "flagged-org"),
			);
	});

	async function readRow(id: string) {
		return await db.query.contentFilterFlaggedPayload.findFirst({
			where: { id: { eq: id } },
		});
	}

	test("keeps image bytes encrypted, with SHA-256, MD5 and PDQ hashes", async () => {
		const messages = await imageMessages();
		const id = await storeFlaggedPayload({
			plan,
			evaluation: evaluation(),
			messages,
			context: CONTEXT,
			origin: { endpoint: "chat", model: "gpt-4o", zeroDataRetention: false },
			groups: ["csam"],
			keepImages: true,
		});
		const row = await readRow(id);
		const png = Buffer.from(await ringsPng(), "base64");
		expect(row?.imageCount).toBe(2);
		// Newest first. The unfetched remote image has no bytes, so no SHA-256
		// or MD5.
		expect(row?.imageHashes).toEqual([
			{
				index: 1,
				urlSha256: createHash("sha256")
					.update("https://flagged-image.invalid/a.png?sig=1")
					.digest("hex"),
				stored: false,
				error: "fetch_failed",
			},
			{
				index: 0,
				sha256: createHash("sha256").update(png).digest("hex"),
				md5: createHash("md5").update(png).digest("hex"),
				bytes: png.length,
				mimeType: "image/png",
				pdq: RINGS_PDQ,
				pdqQuality: 100,
				stored: true,
			},
		]);
		const images = JSON.parse(
			decryptFlaggedPayloadImages(row!.imagesCiphertext!, id, "flagged-org"),
		) as FlaggedPayloadImages;
		expect(images.images).toEqual([
			{ index: 0, mimeType: "image/png", data: png.toString("base64") },
		]);
		// Separate AAD domains: neither column decrypts as the other.
		expect(() =>
			decryptFlaggedPayload(row!.imagesCiphertext!, id, "flagged-org"),
		).toThrow();
		expect(() =>
			decryptFlaggedPayloadImages(row!.payloadCiphertext, id, "flagged-org"),
		).toThrow();
	});

	test("keeps only hashes without a minor signal", async () => {
		const id = await storeFlaggedPayload({
			plan,
			evaluation: evaluation(),
			messages: await imageMessages(),
			context: CONTEXT,
			origin: { endpoint: "chat", model: "gpt-4o", zeroDataRetention: false },
			groups: ["sexual"],
		});
		const row = await readRow(id);
		expect(row?.imagesCiphertext).toBeNull();
		expect(row?.imageHashes?.[1]).toMatchObject({
			index: 0,
			pdq: RINGS_PDQ,
			stored: false,
		});
	});

	test("hashes and decodes nothing with image hashing off", async () => {
		const unhashed = { ...plan, hashFlaggedPayloadImages: false };
		const store = async (keepImages: boolean) =>
			await readRow(
				await storeFlaggedPayload({
					plan: unhashed,
					evaluation: evaluation(),
					messages: await imageMessages(),
					context: CONTEXT,
					origin: {
						endpoint: "chat",
						model: "gpt-4o",
						zeroDataRetention: false,
					},
					groups: ["csam"],
					keepImages,
				}),
			);
		// Hashes only: no image is fetched at all.
		const hashOnly = await store(false);
		expect(hashOnly?.imageCount).toBe(2);
		expect(hashOnly?.imageHashes).toBeNull();
		// Kept images keep their bytes, with no SHA-256, MD5 or PDQ.
		const kept = await store(true);
		expect(kept?.imagesCiphertext).toBeTruthy();
		for (const entry of kept?.imageHashes ?? []) {
			expect(entry).not.toHaveProperty("sha256");
			expect(entry).not.toHaveProperty("md5");
			expect(entry).not.toHaveProperty("pdq");
			expect(entry).not.toHaveProperty("urlSha256");
		}
	});

	const openaiMinors = (score: number) =>
		check({ results: [{ category_scores: { "sexual/minors": score } }] });
	const internalMinor = () =>
		internalCheck({ block: true, reasons: ["minor_sexualization"] });

	async function preserve(
		overrides: Partial<TieredContentFilterPlan>,
		{
			checks = [openaiMinors(0.95)],
			zeroDataRetention = false,
			messages,
			verdict = evaluation({
				violation: false,
				action: "passed",
				matchedGroups: [],
				matchedCategories: [],
			}),
		}: {
			checks?: ContentFilterCheckResult[];
			zeroDataRetention?: boolean;
			messages?: BaseMessage[];
			verdict?: GatewayContentFilterEvaluation;
		} = {},
	) {
		preserveFlaggedContentFilterPayload({
			plan: { ...plan, ...overrides },
			// By default the deciding verdict passed: only the minor signal fires.
			evaluation: verdict,
			checks,
			messages: messages ?? (await imageMessages()),
			context: CONTEXT,
			origin: { endpoint: "chat", model: "gpt-4o", zeroDataRetention },
		});
		await waitForPendingWork(10_000);
		return await db.query.contentFilterFlaggedPayload.findMany({
			where: { organizationId: { eq: "flagged-org" } },
		});
	}

	test("an OpenAI minors score at the threshold keeps the request with its images", async () => {
		const rows = await preserve({}, { checks: [openaiMinors(0.9)] });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ matchedGroups: ["csam"] });
		expect(rows[0]?.imagesCiphertext).toBeTruthy();
	});

	const imagesOf = (pngs: string[]): BaseMessage[] => [
		{
			role: "user",
			content: pngs.map((png) => ({
				type: "image_url" as const,
				image_url: { url: `data:image/png;base64,${png}` },
			})),
		},
	];
	const keptImages = (row: { id: string; imagesCiphertext: string | null }) =>
		(
			JSON.parse(
				decryptFlaggedPayloadImages(
					row.imagesCiphertext!,
					row.id,
					"flagged-org",
				),
			) as FlaggedPayloadImages
		).images;

	test("keeps at most 8 images, for the usual retention", async () => {
		const png = await ringsPng();
		const [row] = await preserve(
			{},
			{ messages: imagesOf(Array(10).fill(png)) },
		);
		expect(keptImages(row!)).toHaveLength(MAX_FLAGGED_PAYLOAD_IMAGES);
		expect(row!.expiresAt).toEqual(getFlaggedPayloadExpiry(row!.createdAt));
	});

	test("keeps images only up to 10 MiB per request", async () => {
		// Noise does not compress: each PNG is about 4.3 MB, so the third would
		// pass the byte cap long before the count cap.
		const noise = async (seed: number) => {
			const pixels = Buffer.alloc(1200 * 1200 * 3);
			const offset = seed * 97;
			for (let i = 0; i < pixels.length; i++) {
				const step = i * 2654435761;
				pixels[i] = (step + offset) >>> 24;
			}
			return (
				await sharp(pixels, { raw: { width: 1200, height: 1200, channels: 3 } })
					.png({ compressionLevel: 0 })
					.toBuffer()
			).toString("base64");
		};
		const pngs = await Promise.all([1, 2, 3].map(noise));
		const [row] = await preserve({}, { messages: imagesOf(pngs) });
		const kept = keptImages(row!);
		expect(kept).toHaveLength(2);
		expect(
			kept.reduce(
				(sum, image) => sum + Buffer.from(image.data, "base64").length,
				0,
			),
		).toBeLessThanOrEqual(MAX_FLAGGED_PAYLOAD_IMAGE_BYTES);
		expect(row!.imageHashes?.filter((entry) => entry.stored)).toHaveLength(2);
		expect(
			row!.imageHashes?.filter((entry) => entry.error === "over_size_cap"),
		).toHaveLength(1);
	});

	test("an OpenAI minors score below the threshold keeps no image", async () => {
		expect(await preserve({}, { checks: [openaiMinors(0.89)] })).toHaveLength(
			0,
		);
	});

	test("an internal child-safety rule alone keeps no image", async () => {
		// As a shadow next to a passing OpenAI verdict: nothing is kept.
		expect(
			await preserve({}, { checks: [check({}), internalMinor()] }),
		).toHaveLength(0);
		// As the deciding classifier flagging csam: the request is kept, its
		// images only as hashes.
		const rows = await preserve(
			{ classifier: "internal" },
			{
				checks: [internalMinor()],
				verdict: evaluation({
					classifier: "internal",
					action: "logged",
					matchedCategories: ["minor_sexualization"],
					matchedGroups: ["csam"],
					categoryScores: {},
				}),
			},
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.imageCount).toBe(2);
		expect(rows[0]?.imagesCiphertext).toBeNull();
	});

	test("keeps images under zero data retention", async () => {
		const rows = await preserve({}, { zeroDataRetention: true });
		expect(rows[0]?.imagesCiphertext).toBeTruthy();
	});

	test("keeps nothing when preservation or image keeping is off", async () => {
		for (const checks of [[openaiMinors(0.95)], [internalMinor()]]) {
			// Enterprise organizations resolve to preserveFlaggedPayloads: false.
			expect(
				await preserve({ preserveFlaggedPayloads: false }, { checks }),
			).toHaveLength(0);
			expect(
				await preserve({ preserveFlaggedImages: false }, { checks }),
			).toHaveLength(0);
		}
	});

	test("a text-only request keeps nothing on the minor signal alone", async () => {
		const rows = await preserve(
			{},
			{ messages: [{ role: "user", content: "text only" }] },
		);
		expect(rows).toHaveLength(0);
	});
});

describe("child-safety block bar", () => {
	afterEach(async () => {
		await db
			.delete(tables.contentFilterFlaggedPayload)
			.where(
				eq(tables.contentFilterFlaggedPayload.organizationId, "flagged-org"),
			);
	});

	test("a score under the block bar is preserved as logged, not blocked", async () => {
		const barPlan = {
			...plan,
			csamScoreThreshold: 0.05,
			csamBlockScoreThreshold: 0.2,
		};
		const results = [{ category_scores: { "sexual/minors": 0.1 } }];
		const verdict = buildGatewayContentFilterEvaluation(
			barPlan,
			evaluateTieredContentFilter(
				results,
				barPlan.level,
				barPlan.csamScoreThreshold,
				barPlan.csamBlockScoreThreshold,
			),
			false,
			5,
		);
		expect(verdict).toMatchObject({
			violation: true,
			action: "logged",
			belowCsamBlockBar: true,
			matchedGroups: ["csam"],
		});
		preserveFlaggedContentFilterPayload({
			plan: barPlan,
			evaluation: verdict,
			checks: [check({ results })],
			messages: [{ role: "user", content: "below the block bar" }],
			context: CONTEXT,
			origin: { endpoint: "chat", model: "gpt-4o", zeroDataRetention: false },
		});
		await waitForPendingWork(10_000);
		const rows = await db.query.contentFilterFlaggedPayload.findMany({
			where: { organizationId: { eq: "flagged-org" } },
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			action: "logged",
			matchedGroups: ["csam"],
		});
	});
});
