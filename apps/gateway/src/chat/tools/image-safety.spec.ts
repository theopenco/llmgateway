import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { waitForPendingWork } from "@/lib/pending-work.js";

import { db, eq, openChildSafetyReviewCase, tables } from "@llmgateway/db";
import {
	DEFAULT_CONTENT_FILTER_SETTINGS,
	defaultChildSafetyReviewSettings,
} from "@llmgateway/shared";
import { decryptFlaggedPayloadImages } from "@llmgateway/shared/flagged-payload-crypto";

import { listRequestImages } from "./flagged-payload.js";
import {
	isImageSafetyActive,
	openImageSafetyCase,
	redactImages,
	startImageSafetyScan,
} from "./image-safety.js";

import type { ImageSafetyOutcome } from "./image-safety.js";
import type { TieredContentFilterOrg } from "./tiered-content-filter.js";
import type { BaseMessage } from "@llmgateway/models";
import type { ContentFilterSettings } from "@llmgateway/shared";

// Mock service responses only: no image content is classified here. The
// "image" is a few random bytes in a data URL.
const ORG_ID = "image-safety-org";
const SERVICE_URL = "http://moderation.test";
const IMAGE_BYTES = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
const MESSAGES: BaseMessage[] = [
	{
		role: "user",
		content: [
			{ type: "text", text: "describe this" },
			{
				type: "image_url",
				image_url: {
					url: `data:image/png;base64,${IMAGE_BYTES.toString("base64")}`,
				},
			},
		],
	},
];

const CONTEXT = {
	requestId: "req-image-safety",
	organizationId: ORG_ID,
	projectId: "project-image-safety",
	apiKeyId: "key-image-safety",
};

const ORGANIZATION: TieredContentFilterOrg = {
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
	imageSafety: Partial<ContentFilterSettings["imageSafety"]> = {},
): ContentFilterSettings {
	return {
		...DEFAULT_CONTENT_FILTER_SETTINGS,
		// Keeping flagged images is opt-in.
		preserveFlaggedImages: true,
		// Review cases default to off outside the hosted service.
		childSafetyReview: {
			...DEFAULT_CONTENT_FILTER_SETTINGS.childSafetyReview,
			enabled: true,
		},
		imageSafety: {
			...DEFAULT_CONTENT_FILTER_SETTINGS.imageSafety,
			enabled: true,
			enforce: true,
			// Off by default; most tests cover the byte path.
			sendImages: true,
			...imageSafety,
		},
	};
}

function start(
	contentFilterSettings: ContentFilterSettings,
	organization: Partial<TieredContentFilterOrg> = {},
	messages: BaseMessage[] = MESSAGES,
) {
	return startImageSafetyScan({
		messages,
		settings: contentFilterSettings,
		organization: { ...ORGANIZATION, ...organization },
		context: CONTEXT,
		origin: { endpoint: "chat", model: "test-model", zeroDataRetention: false },
		provider: "test-provider",
		signal: new AbortController().signal,
	});
}

type FetchHandler = (
	body: Record<string, unknown>,
	signal: AbortSignal | undefined,
) => Response | Promise<Response>;

function mockService(handler: FetchHandler) {
	const calls: Record<string, unknown>[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (new URL(url).origin !== SERVICE_URL) {
			throw new Error(`unexpected fetch ${url}`);
		}
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		calls.push(body);
		return await handler(body, init?.signal ?? undefined);
	});
	return calls;
}

function verdict(
	decision: "allow" | "block",
	image: Record<string, unknown>,
): Response {
	return Response.json({
		decision,
		images: [{ index: 0, ...image }],
		incomplete: false,
	});
}

async function rows() {
	await waitForPendingWork(10_000);
	const [cases, payloads] = await Promise.all([
		db.query.childSafetyReviewCase.findMany({
			where: { organizationId: { eq: ORG_ID } },
		}),
		db.query.contentFilterFlaggedPayload.findMany({
			where: { organizationId: { eq: ORG_ID } },
		}),
	]);
	return { cases, payloads };
}

describe("startImageSafetyScan", () => {
	beforeEach(() => {
		vi.stubEnv("LLM_MODERATION_URL", SERVICE_URL);
		vi.stubEnv("GATEWAY_REGION", "");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await waitForPendingWork(10_000);
		await db
			.delete(tables.childSafetyReviewHit)
			.where(eq(tables.childSafetyReviewHit.organizationId, ORG_ID));
		await db
			.delete(tables.childSafetyReviewCase)
			.where(eq(tables.childSafetyReviewCase.organizationId, ORG_ID));
		await db
			.delete(tables.contentFilterFlaggedPayload)
			.where(eq(tables.contentFilterFlaggedPayload.organizationId, ORG_ID));
		await db
			.delete(tables.childSafetyHourlyStats)
			.where(eq(tables.childSafetyHourlyStats.organizationId, ORG_ID));
	});

	test("is off by default, without the service, or without images", () => {
		expect(start(DEFAULT_CONTENT_FILTER_SETTINGS)).toBeNull();
		expect(
			start(settings(), {}, [{ role: "user", content: "text only" }]),
		).toBeNull();
		vi.stubEnv("LLM_MODERATION_URL", "");
		expect(start(settings())).toBeNull();
	});

	test("skips organizations exempt from the content filter", async () => {
		const calls = mockService(() =>
			verdict("block", { verdict: "match", category: "csam" }),
		);
		expect(start(settings(), { contentFilterExempt: true })).toBeNull();
		expect(isImageSafetyActive(settings(), { contentFilterExempt: true })).toBe(
			false,
		);
		expect(calls).toHaveLength(0);
		expect(await rows()).toEqual({ cases: [], payloads: [] });
	});

	test("a hash match blocks, opens a case and keeps the image", async () => {
		const calls = mockService(() =>
			verdict("block", {
				verdict: "match",
				category: "csam",
				matchType: "near",
				confirmedCsam: true,
				signals: [{ source: "hash:test", verdict: "match" }],
			}),
		);
		const scan = start(settings())!;
		expect(scan.blocking).toBe(true);
		const outcome = await scan.outcome;
		expect(outcome).toMatchObject({ action: "blocked", flagged: true });
		expect(await scan.imagesCleared()).toBe(false);

		const [request] = calls as [
			{
				images: { sha256: string; md5: string; data?: string }[];
				region: string;
			},
		];
		expect(request.region).toBe("us");
		expect(request.images[0]?.data).toBe(IMAGE_BYTES.toString("base64"));
		expect(request.images[0]?.sha256).toHaveLength(64);
		expect(request.images[0]?.md5).toBe(
			createHash("md5").update(IMAGE_BYTES).digest("hex"),
		);

		const { cases, payloads } = await rows();
		expect(cases).toHaveLength(1);
		const hits = await db.query.childSafetyReviewHit.findMany({
			where: { caseId: { eq: cases[0]!.id } },
		});
		expect(hits[0]).toMatchObject({
			trigger: "image_csam_match",
			source: "image_safety",
			score: 1,
		});
		expect(payloads).toHaveLength(1);
		expect(payloads[0]).toMatchObject({
			classifier: "image_safety",
			action: "blocked",
			matchedGroups: ["csam"],
		});
		const kept = JSON.parse(
			decryptFlaggedPayloadImages(
				payloads[0]!.imagesCiphertext!,
				payloads[0]!.id,
				ORG_ID,
			),
		) as { images: { data: string }[] };
		expect(kept.images[0]?.data).toBe(IMAGE_BYTES.toString("base64"));
	});

	test("a match the service does not confirm opens an unconfirmed-match case", async () => {
		// Older pods send no confirmedCsam: that reads as unconfirmed.
		mockService(() => verdict("block", { verdict: "match", category: "csam" }));
		expect((await start(settings())!.outcome).action).toBe("blocked");
		const { cases } = await rows();
		const hits = await db.query.childSafetyReviewHit.findMany({
			where: { caseId: { eq: cases[0]!.id } },
		});
		expect(hits[0]).toMatchObject({
			trigger: "image_unconfirmed_match",
			score: 1,
		});
	});

	const imageMessages = (bytes: number[]): BaseMessage[] => [
		{
			role: "user",
			content: [
				{
					type: "image_url",
					image_url: {
						url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
					},
				},
			],
		},
	];

	async function markAlerted(at: Date) {
		await waitForPendingWork(10_000);
		await db
			.update(tables.childSafetyReviewCase)
			.set({ reviewersAlertedAt: at })
			.where(eq(tables.childSafetyReviewCase.organizationId, ORG_ID));
	}

	async function alertedAt() {
		const [row] = (await rows()).cases;
		return row?.reviewersAlertedAt ?? null;
	}

	const listMatch = (confirmedCsam: boolean, source = "list-a") => ({
		verdict: "match",
		category: confirmedCsam ? "csam" : "other",
		matchType: "exact",
		confirmedCsam,
		signals: [{ source, verdict: "match" }],
	});

	test("resent and new images on one list alert reviewers once per case; a new list or a day later alerts again", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-12-01T10:15:00Z"),
		});
		let match = listMatch(true);
		mockService(() => verdict("block", match));
		await start(settings())!.outcome;
		const alerted = new Date("2026-12-01T10:16:00Z");
		await markAlerted(alerted);
		// The same image again, twice: counted, no new alert.
		await start(settings())!.outcome;
		await start(settings())!.outcome;
		expect(await alertedAt()).toEqual(alerted);
		const [joined] = (await rows()).cases;
		expect(joined?.hitCount).toBe(3);
		const stats = await db.query.childSafetyHourlyStats.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(stats).toEqual([
			expect.objectContaining({
				tier: "hash_csam",
				media: "image",
				direction: "input",
				source: "list-a",
				matchType: "exact",
				confirmed: true,
				action: "blocked",
				count: 3,
			}),
		]);
		// Nine more images on the same list, ten in all: counted, no new alert.
		for (let image = 1; image <= 9; image++) {
			await start(settings(), {}, imageMessages([image, image, image]))!
				.outcome;
		}
		expect(await alertedAt()).toEqual(alerted);
		expect((await rows()).cases[0]?.hitCount).toBe(12);
		// The same image on another list alerts again.
		match = listMatch(true, "list-b");
		await start(settings())!.outcome;
		expect(await alertedAt()).toBeNull();
		await markAlerted(alerted);
		// A day after the last alert, the same match alerts again.
		await start(settings())!.outcome;
		expect(await alertedAt()).toEqual(alerted);
		vi.setSystemTime(new Date("2026-12-02T10:17:00Z"));
		await start(settings())!.outcome;
		expect(await alertedAt()).toBeNull();
		vi.useRealTimers();
	});

	test("unconfirmed matches re-alert an open case at most once; a confirmed one after them alerts", async () => {
		// A case opened by a classifier hit, which carries no list match.
		await openChildSafetyReviewCase({
			organizationId: ORG_ID,
			source: "image_safety",
			trigger: "image_csam_classifier",
			requestId: "req-classifier",
			score: 0.99,
		});
		const alerted = new Date("2026-12-01T10:16:00Z");
		await markAlerted(alerted);
		let match = listMatch(false);
		mockService(() => verdict("block", match));
		// The case's first list match alerts.
		await start(settings())!.outcome;
		expect(await alertedAt()).toBeNull();
		await markAlerted(alerted);
		// Further unconfirmed matches, new images or lists included, do not.
		await start(settings(), {}, imageMessages([7, 7]))!.outcome;
		match = listMatch(false, "list-b");
		await start(settings())!.outcome;
		expect(await alertedAt()).toEqual(alerted);
		// A confirmed match on an image seen unconfirmed alerts.
		match = listMatch(true);
		await start(settings())!.outcome;
		expect(await alertedAt()).toBeNull();
	});

	test("keeps no image unless image keeping is on", async () => {
		mockService(() => verdict("block", { verdict: "match", category: "csam" }));
		const scan = start({ ...settings(), preserveFlaggedImages: false })!;
		expect((await scan.outcome).action).toBe("blocked");
		const { cases, payloads } = await rows();
		expect(cases).toHaveLength(1);
		expect(payloads).toEqual([]);
	});

	test("stores the image's MD5 on a finding only with image hashing on", async () => {
		mockService(() => verdict("block", { verdict: "match", category: "csam" }));
		const md5 = createHash("md5").update(IMAGE_BYTES).digest("hex");
		// Off by default: the stored entry carries no hash at all.
		await start(settings())!.outcome;
		const off = (await rows()).payloads[0]?.imageHashes?.[0];
		expect(off).toMatchObject({ index: 0, stored: true });
		expect(off).not.toHaveProperty("sha256");
		expect(off).not.toHaveProperty("md5");
		await db
			.delete(tables.contentFilterFlaggedPayload)
			.where(eq(tables.contentFilterFlaggedPayload.organizationId, ORG_ID));

		await start({ ...settings(), hashFlaggedPayloadImages: true })!.outcome;
		expect((await rows()).payloads[0]?.imageHashes?.[0]).toMatchObject({
			index: 0,
			sha256: createHash("sha256").update(IMAGE_BYTES).digest("hex"),
			md5,
		});
	});

	test("a clear image passes and records nothing", async () => {
		mockService(() => verdict("allow", { verdict: "clear" }));
		const scan = start(settings())!;
		expect(await scan.outcome).toMatchObject({
			action: "passed",
			flagged: false,
		});
		expect(await scan.imagesCleared()).toBe(true);
		expect(await rows()).toEqual({ cases: [], payloads: [] });
	});

	test("scan-only mode records a classifier hit without blocking", async () => {
		mockService(() =>
			verdict("block", {
				verdict: "suspected",
				category: "csam",
				score: 0.93,
			}),
		);
		const scan = start(settings({ enforce: false }))!;
		expect(scan.blocking).toBe(false);
		expect(await scan.outcome).toMatchObject({
			action: "logged",
			flagged: true,
		});
		// Still never handed to the general classifiers.
		expect(await scan.imagesCleared()).toBe(false);
		const { cases } = await rows();
		const hits = await db.query.childSafetyReviewHit.findMany({
			where: { caseId: { eq: cases[0]!.id } },
		});
		expect(hits[0]).toMatchObject({
			trigger: "image_csam_classifier",
			score: 0.93,
		});
	});

	test("scan-only mode never waits for the scan to clear images", async () => {
		let answer: (() => void) | undefined;
		mockService(
			async () =>
				await new Promise<Response>((resolve) => {
					answer = () => resolve(verdict("allow", { verdict: "clear" }));
				}),
		);
		const scan = start(settings({ enforce: false }))!;
		// Still pending: the images are withheld, without waiting.
		expect(await scan.imagesCleared()).toBe(false);
		await vi.waitFor(() => expect(answer).toBeDefined());
		answer!();
		expect((await scan.outcome).action).toBe("passed");
		expect(await scan.imagesCleared()).toBe(true);
	});

	test("sends only hashes when image bytes are off", async () => {
		const calls = mockService(() => verdict("allow", { verdict: "clear" }));
		await start(settings({ sendImages: false }))!.outcome;
		const [request] = calls as [{ images: Record<string, unknown>[] }];
		expect(request.images[0]).not.toHaveProperty("data");
	});

	test("sends only hashes by default, and bytes with them when on", async () => {
		expect(DEFAULT_CONTENT_FILTER_SETTINGS.imageSafety.sendImages).toBe(false);
		const calls = mockService(() => verdict("allow", { verdict: "clear" }));
		const hashes = {
			sha256: createHash("sha256").update(IMAGE_BYTES).digest("hex"),
			md5: createHash("md5").update(IMAGE_BYTES).digest("hex"),
		};
		await start(
			settings({
				sendImages: DEFAULT_CONTENT_FILTER_SETTINGS.imageSafety.sendImages,
			}),
		)!.outcome;
		await start(settings({ sendImages: true }))!.outcome;
		const [off, on] = calls as [
			{ images: Record<string, unknown>[] },
			{ images: Record<string, unknown>[] },
		];
		expect(off.images[0]).toMatchObject(hashes);
		expect(off.images[0]).not.toHaveProperty("data");
		expect(on.images[0]).toMatchObject({
			...hashes,
			data: IMAGE_BYTES.toString("base64"),
		});
		// The gateway's PDQ goes either way (a pod that does not hash still
		// matches on it); these bytes are not a decodable image.
		expect(on.images[0]).toHaveProperty("pdq");
	});

	describe("failures", () => {
		// Never answers; the scan's deadline aborts it, like a real fetch.
		const hang: FetchHandler = async (_body, signal) =>
			await new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});

		test("a timeout fails open by default", async () => {
			mockService(hang);
			const outcome = await start(settings({ timeoutMs: 200 }))!.outcome;
			expect(outcome).toMatchObject({
				action: "failed_open",
				flagged: false,
			});
		});

		test("an error response fails closed when configured", async () => {
			mockService(() => new Response("boom", { status: 500 }));
			const outcome = await start(settings({ failMode: "closed" }))!.outcome;
			expect(outcome.action).toBe("failed_closed");
		});

		test("closed_low_trust fails closed only for strict-level orgs", async () => {
			mockService(hang);
			const lowTrust = await start(
				settings({ timeoutMs: 200, failMode: "closed_low_trust" }),
				{ contentFilterTierOverride: 0 },
			)!.outcome;
			expect(lowTrust.action).toBe("failed_closed");
			const trusted = await start(
				settings({ timeoutMs: 200, failMode: "closed_low_trust" }),
				{ contentFilterTierOverride: 4 },
			)!.outcome;
			expect(trusted.action).toBe("failed_open");
		});

		test("more images than one scan screens is unchecked, never sent on", async () => {
			const calls = mockService(() => verdict("allow", { verdict: "clear" }));
			const many: BaseMessage[] = [
				{
					role: "user",
					content: Array.from({ length: 17 }, () => ({
						type: "image_url" as const,
						image_url: {
							url: `data:image/png;base64,${IMAGE_BYTES.toString("base64")}`,
						},
					})),
				},
			];
			const scan = start(settings({ failMode: "closed" }), {}, many)!;
			expect((await scan.outcome).action).toBe("failed_closed");
			expect(await scan.imagesCleared()).toBe(false);
			expect(calls).toHaveLength(0);
		});

		test("an image that cannot be fetched is unchecked", async () => {
			mockService(() => verdict("allow", { verdict: "clear" }));
			const scan = start(settings(), {}, [
				{
					role: "user",
					content: [
						{
							type: "image_url",
							image_url: { url: "https://unreachable.invalid/a.png" },
						},
					],
				},
			])!;
			expect((await scan.outcome).action).toBe("failed_open");
			// Not cleared: OpenAI moderation never gets an unscreened image.
			expect(await scan.imagesCleared()).toBe(false);
		});

		test("an incomplete or unknown answer never clears the images", async () => {
			for (const response of [
				{
					decision: "allow",
					images: [{ index: 0, verdict: "clear" }],
					incomplete: true,
				},
				{
					decision: "allow",
					images: [{ index: 0, verdict: "unknown" }],
					incomplete: false,
				},
				{ decision: "allow", images: [], incomplete: false },
			]) {
				vi.restoreAllMocks();
				mockService(() => Response.json(response));
				const scan = start(settings({ failMode: "closed" }))!;
				expect((await scan.outcome).action).toBe("failed_closed");
				expect(await scan.imagesCleared()).toBe(false);
			}
		});

		test("a match still blocks when another image went unanswered", async () => {
			mockService(() =>
				Response.json({
					decision: "block",
					images: [{ index: 0, verdict: "match" }],
					incomplete: true,
				}),
			);
			expect((await start(settings())!.outcome).action).toBe("blocked");
		});

		test("a verdict for an image the scan did not submit is ignored", async () => {
			mockService(() =>
				Response.json({
					decision: "block",
					images: [
						{ index: 0, verdict: "clear" },
						{ index: -1, verdict: "match" },
					],
					incomplete: false,
				}),
			);
			const scan = start(settings({ failMode: "closed" }))!;
			const outcome = await scan.outcome;
			// The explicit block holds, but no finding is recorded.
			expect(outcome.action).toBe("blocked");
			expect(outcome.flagged).toBe(false);
			expect(await scan.imagesCleared()).toBe(false);
		});

		test("an image is cleared only when every verdict for it is clear", async () => {
			mockService(() =>
				Response.json({
					decision: "allow",
					images: [
						{ index: 0, verdict: "clear" },
						{ index: 0, verdict: "unknown" },
					],
					incomplete: false,
				}),
			);
			const scan = start(settings({ failMode: "closed" }))!;
			expect((await scan.outcome).action).toBe("failed_closed");
			expect(await scan.imagesCleared()).toBe(false);
		});

		test("an out-of-range score is no evidence", async () => {
			mockService(() =>
				verdict("block", { verdict: "suspected", category: "csam", score: 2 }),
			);
			const outcome = await start(settings())!.outcome;
			// The service's block still holds.
			expect(outcome.action).toBe("blocked");
			expect(outcome.images[0]?.score).toBeNull();
			await waitForPendingWork(10_000);
			expect((await rows()).cases).toEqual([]);
		});

		test("a malformed response is a failure", async () => {
			mockService(() => Response.json({ nope: true }));
			const outcome = await start(settings())!.outcome;
			expect(outcome.action).toBe("failed_open");
		});
	});

	describe("EU gateway", () => {
		test("never calls the service unless allowed", () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			expect(start(settings())).toBeNull();
		});

		test("tells the service the region when allowed", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			const calls = mockService(() => verdict("allow", { verdict: "clear" }));
			await start(settings({ allowInEu: true }))!.outcome;
			expect((calls[0] as { region: string }).region).toBe("eu");
		});

		test("a match blocks but stores nothing in EU mode", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			mockService(() => verdict("block", { verdict: "match" }));
			const outcome = await start(settings({ allowInEu: true }))!.outcome;
			expect(outcome.action).toBe("blocked");
			expect(await rows()).toEqual({ cases: [], payloads: [] });
		});
	});
});

describe("native image blocks", () => {
	const nativeMessages: BaseMessage[] = [
		{
			role: "tool",
			content: "tool output",
			tool_call_id: "t1",
			anthropic_native_blocks: [
				{ type: "text", text: "screenshot" },
				{
					type: "image",
					source: {
						type: "base64",
						media_type: "image/png",
						data: IMAGE_BYTES.toString("base64"),
					},
				},
				{
					type: "tool_result",
					content: [
						{
							type: "image",
							source: { type: "url", url: "https://example.com/a.png" },
						},
					],
				},
			],
		},
	];

	test("are screened like image parts", () => {
		expect(listRequestImages(nativeMessages)).toEqual([
			{
				index: 0,
				base64: IMAGE_BYTES.toString("base64"),
				mimeType: "image/png",
			},
			{ index: 1, url: "https://example.com/a.png" },
		]);
	});

	test("are redacted from logs", () => {
		const [message] = redactImages(nativeMessages);
		expect(JSON.stringify(message)).not.toContain(
			IMAGE_BYTES.toString("base64"),
		);
		expect(JSON.stringify(message)).not.toContain("example.com/a.png");
		expect(message?.anthropic_native_blocks?.[0]).toEqual({
			type: "text",
			text: "screenshot",
		});
	});
});

describe("redactImages", () => {
	test("replaces image parts and keeps text", () => {
		expect(redactImages(MESSAGES)).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "describe this" },
					{ type: "text", text: "[image removed]" },
				],
			},
		]);
	});
});

// Only a match the service confirms as CSAM may lead to auto-suspension;
// other matches only open a case.
describe("image safety case severity", () => {
	const SUSPEND_ORG = "image-safety-suspend-org";
	const review = {
		...defaultChildSafetyReviewSettings(),
		enabled: true,
		autoSuspend: true,
		autoSuspendMinHits: 2,
	};

	beforeEach(async () => {
		await db.insert(tables.organization).values({
			id: SUSPEND_ORG,
			name: "Test Organization",
			billingEmail: "admin@example.com",
			plan: "pro",
		});
	});

	afterEach(async () => {
		await waitForPendingWork(10_000);
		await db
			.delete(tables.childSafetyReviewHit)
			.where(eq(tables.childSafetyReviewHit.organizationId, SUSPEND_ORG));
		await db
			.delete(tables.childSafetyReviewCase)
			.where(eq(tables.childSafetyReviewCase.organizationId, SUSPEND_ORG));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, SUSPEND_ORG));
	});

	function match(confirmedCsam: boolean): ImageSafetyOutcome {
		return {
			action: "blocked",
			flagged: true,
			incomplete: false,
			durationMs: 0,
			images: [
				{
					index: 0,
					verdict: "match",
					category: "csam",
					score: 1,
					matchType: "exact",
					confirmedCsam,
				},
			],
		};
	}

	async function hit(...confirmed: boolean[]) {
		return await hitWith("image", ...confirmed);
	}

	async function hitWith(kind: "image" | "video", ...confirmed: boolean[]) {
		for (const [i, confirmedCsam] of confirmed.entries()) {
			const requestId = `severity-${kind}-${i}`;
			await openImageSafetyCase(
				match(confirmedCsam),
				{
					context: { ...CONTEXT, organizationId: SUSPEND_ORG, requestId },
					origin: {
						endpoint: "chat",
						model: "test-model",
						zeroDataRetention: false,
					},
					provider: "test-provider",
				},
				review,
				kind,
			);
		}
		const [reviewCase] = await db.query.childSafetyReviewCase.findMany({
			where: { organizationId: { eq: SUSPEND_ORG } },
		});
		const hits = await db.query.childSafetyReviewHit.findMany({
			where: { organizationId: { eq: SUSPEND_ORG } },
		});
		return { reviewCase, triggers: hits.map((hit) => hit.trigger).sort() };
	}

	test("a confirmed CSAM match can auto-suspend", async () => {
		const { reviewCase, triggers } = await hit(true, true);
		expect(triggers).toEqual(["image_csam_match", "image_csam_match"]);
		expect(reviewCase).toMatchObject({ autoSuspended: true, hitCount: 2 });
	});

	test("a video match opens a case but never auto-suspends", async () => {
		const { reviewCase, triggers } = await hitWith("video", true, true, false);
		expect(triggers).toEqual([
			"video_csam_match",
			"video_csam_match",
			"video_unconfirmed_match",
		]);
		expect(reviewCase).toMatchObject({ autoSuspended: false, hitCount: 3 });
	});

	test("video matches do not count toward an image match's suspension", async () => {
		await hitWith("video", true);
		const { reviewCase, triggers } = await hitWith("image", true);
		expect(triggers).toEqual(["image_csam_match", "video_csam_match"]);
		expect(reviewCase).toMatchObject({ autoSuspended: false });
	});

	test("an unconfirmed match opens a case but never auto-suspends", async () => {
		const { reviewCase, triggers } = await hit(false, false);
		expect(triggers).toEqual([
			"image_unconfirmed_match",
			"image_unconfirmed_match",
		]);
		expect(reviewCase).toMatchObject({ autoSuspended: false, hitCount: 2 });
	});

	test("an unconfirmed hit never counts toward the suspension threshold", async () => {
		// Threshold 2: one unconfirmed, then one confirmed hit does not suspend,
		// but the case still shows both.
		const { reviewCase, triggers } = await hit(false, true);
		expect(triggers).toEqual(["image_csam_match", "image_unconfirmed_match"]);
		expect(reviewCase).toMatchObject({ autoSuspended: false, hitCount: 2 });
		const organization = await db.query.organization.findFirst({
			where: { id: { eq: SUSPEND_ORG } },
		});
		expect(organization?.status).toBe("active");
	});
});
