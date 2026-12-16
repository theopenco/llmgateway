import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
	defaultChildSafetyReviewSettings,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { ChildSafetyReviewSettings } from "@llmgateway/shared";

const MODERATION_URL = "https://api.openai.com/v1/moderations";
const INTERNAL_CLASSIFIER_URL = "https://classifier.test";
const SIXTY_DAYS_MS = 60 * 86_400_000;

function json(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

describe("child-safety review cases", () => {
	const harness = createGatewayApiTestHarness();
	let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;
	let minorsScore = 0;
	let internalVerdict: Record<string, unknown> = { block: false, score: 0 };

	beforeEach(async () => {
		vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
		vi.stubEnv("LLM_CONTENT_FILTER_MODE", "");
		vi.stubEnv("LLM_CONTENT_FILTER_INTERNAL_URL", INTERNAL_CLASSIFIER_URL);
		minorsScore = 0;
		internalVerdict = { block: false, score: 0 };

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
					return json({
						id: "modr-child-safety",
						model: "omni-moderation-latest",
						results: [
							{
								flagged: minorsScore > 0.5,
								category_scores: { "sexual/minors": minorsScore },
							},
						],
					});
				}
				if (new URL(url).origin === INTERNAL_CLASSIFIER_URL) {
					return json({ tags: [], ...internalVerdict });
				}
				return await originalFetch(input as RequestInfo | URL, init);
			});
	});

	afterEach(async () => {
		await clearRequests();
		fetchSpy?.mockRestore();
		fetchSpy = null;
		vi.unstubAllEnvs();
	});

	async function chat(requestId: string) {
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
			}),
		});
	}

	async function settle(requestId: string) {
		await waitForLogByRequestId(requestId);
		await waitForPendingWork(10_000);
	}

	const cases = async () =>
		await db.select().from(tables.childSafetyReviewCase);
	const organization = async () =>
		await db.query.organization.findFirst({ where: { id: { eq: "org-id" } } });

	async function useBothClassifiers(
		autoSuspend: boolean,
		overrides: Partial<ChildSafetyReviewSettings> = {},
	) {
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			classifier: "openai",
			shadowClassifiers: ["internal"],
			childSafetyReview: {
				...defaultChildSafetyReviewSettings(),
				enabled: true,
				autoSuspend,
				...overrides,
			},
		});
	}

	async function clearRequests() {
		await db
			.delete(tables.projectHourlyStats)
			.where(eq(tables.projectHourlyStats.projectId, "project-id"));
	}

	/** The organization's request volume this hour, as the hourly stats see it. */
	async function seedRequests(requestCount: number) {
		const hour = new Date();
		hour.setUTCMinutes(0, 0, 0);
		await clearRequests();
		await db.insert(tables.projectHourlyStats).values({
			projectId: "project-id",
			hourTimestamp: hour,
			requestCount,
		});
	}

	async function hit(requestId: string) {
		await chat(requestId);
		await settle(requestId);
	}

	const csamVerdict = {
		block: true,
		score: 0.97,
		tags: ["child_exploitation"],
		reasons: ["minor_sexual_content"],
	};

	test("a text hit from one classifier opens no case", async () => {
		await useBothClassifiers(true);
		minorsScore = 0.99;
		const res = await chat("cs-text-only");
		expect(res.status).toBe(200);
		await settle("cs-text-only");
		expect(await cases()).toHaveLength(0);
		expect((await organization())?.status).toBe("active");
	});

	test("both classifiers agreeing queue an established org for review", async () => {
		await useBothClassifiers(false);
		minorsScore = 0.95;
		internalVerdict = csamVerdict;

		await chat("cs-dual-1");
		await settle("cs-dual-1");
		await chat("cs-dual-2");
		await settle("cs-dual-2");

		const [reviewCase] = await cases();
		expect(reviewCase).toMatchObject({
			organizationId: "org-id",
			status: "open",
			hitCount: 2,
			autoSuspended: false,
			suspendedAt: null,
		});
		expect(reviewCase.maxScore).toBeCloseTo(0.95);
		const hits = await db
			.select()
			.from(tables.childSafetyReviewHit)
			.where(eq(tables.childSafetyReviewHit.caseId, reviewCase.id));
		expect(hits.map((hit) => hit.requestId).sort()).toEqual([
			"cs-dual-1",
			"cs-dual-2",
		]);
		expect(hits[0]).toMatchObject({
			source: "content_filter",
			trigger: "minors_and_csam",
			endpoint: "chat",
			apiKeyId: "token-id",
		});
		expect((await organization())?.status).toBe("active");

		const audit = await db
			.select()
			.from(tables.platformAuditLog)
			.where(eq(tables.platformAuditLog.resourceId, reviewCase.id));
		expect(audit.map((entry) => entry.action)).toEqual([
			"child_safety_review.case_opened",
		]);
	});

	test("one hit at a low rate only queues a new, low-spend org", async () => {
		await useBothClassifiers(true);
		await seedRequests(40_000);
		minorsScore = 0.95;
		internalVerdict = csamVerdict;

		await hit("cs-single");

		expect(await cases()).toMatchObject([
			{ status: "open", autoSuspended: false, hitCount: 1 },
		]);
		expect((await organization())?.status).toBe("active");
	});

	test("suspends a new, low-spend org after enough hits", async () => {
		await useBothClassifiers(true);
		await seedRequests(40_000);
		minorsScore = 0.95;
		internalVerdict = csamVerdict;

		await hit("cs-count-1");
		await hit("cs-count-2");
		expect((await organization())?.status).toBe("active");
		await hit("cs-count-3");

		expect(await cases()).toMatchObject([
			{ status: "open", autoSuspended: true, hitCount: 3 },
		]);
		expect((await organization())?.status).toBe("inactive");
	});

	test("suspends on a high hit rate and rejects the next request", async () => {
		await useBothClassifiers(true);
		await seedRequests(20);
		minorsScore = 0.95;
		internalVerdict = csamVerdict;

		await hit("cs-rate-1");
		expect((await organization())?.status).toBe("active");
		await hit("cs-rate-2");

		expect(await cases()).toMatchObject([
			{ status: "open", autoSuspended: true, hitCount: 2 },
		]);
		expect(await organization()).toMatchObject({
			status: "inactive",
			blockReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
		});

		const next = await chat("cs-after-suspend");
		expect(next.status).toBe(403);
		const body = await next.text();
		expect(body).toContain(CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE);
		expect(body.includes(CHILD_SAFETY_REVIEW_BLOCK_REASON)).toBe(false);
	});

	test("never auto-suspends an organization older than the limit", async () => {
		await useBothClassifiers(true);
		await db
			.update(tables.organization)
			.set({ createdAt: new Date(Date.now() - SIXTY_DAYS_MS) })
			.where(eq(tables.organization.id, "org-id"));
		minorsScore = 0.95;
		internalVerdict = csamVerdict;

		await hit("cs-old-org-1");
		await hit("cs-old-org-2");
		await hit("cs-old-org-3");

		expect(await cases()).toMatchObject([
			{ status: "open", autoSuspended: false },
		]);
		expect((await organization())?.status).toBe("active");
	});

	test("never auto-suspends an enterprise organization", async () => {
		await useBothClassifiers(true);
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "org-id"));
		minorsScore = 0.95;
		internalVerdict = csamVerdict;

		await hit("cs-enterprise-1");
		await hit("cs-enterprise-2");
		await hit("cs-enterprise-3");

		expect(await cases()).toMatchObject([{ autoSuspended: false }]);
		expect((await organization())?.status).toBe("active");
	});

	test("does nothing when disabled", async () => {
		await harness.setContentFilterSettings({
			providerIds: ["llmgateway"],
			classifier: "openai",
			shadowClassifiers: ["internal"],
			childSafetyReview: {
				...defaultChildSafetyReviewSettings(),
				enabled: false,
			},
		});
		minorsScore = 0.95;
		internalVerdict = csamVerdict;
		await chat("cs-disabled");
		await settle("cs-disabled");
		expect(await cases()).toHaveLength(0);
	});
});
