import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	computeChildSafetyBackfill,
	db,
	openChildSafetyReviewCase,
	recordChildSafetyStats,
	tables,
	writeChildSafetyBackfill,
} from "@llmgateway/db";

const BASE = "/admin/content-filter/child-safety-stats";
const HASH_ORG = "cs-stats-hash-org";
const TEXT_ORG = "cs-stats-text-org";

describe("admin child-safety stats", () => {
	let cookie: string;

	const request = async (path: string, headers: Record<string, string> = {}) =>
		await app.request(path, { headers });

	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "");
		vi.stubEnv("ADMIN_VIEWER_EMAILS", "");
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{ id: HASH_ORG, name: "Hash Org", billingEmail: "hash@test.example" },
			{ id: TEXT_ORG, name: "Text Org", billingEmail: "text@test.example" },
		]);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("counts tiers apart and lists hash-match organizations first", async () => {
		await recordChildSafetyStats([
			...Array.from({ length: 5 }, () => ({
				organizationId: TEXT_ORG,
				tier: "text" as const,
				media: "text",
				kind: "text_only",
				action: "logged" as const,
			})),
			{
				organizationId: TEXT_ORG,
				tier: "text",
				media: "text",
				kind: "image_attached",
				action: "blocked",
			},
			{
				organizationId: HASH_ORG,
				tier: "hash_csam",
				media: "image",
				kind: "csam",
				source: "list-a",
				matchType: "exact",
				confirmed: true,
				action: "blocked",
			},
			{
				organizationId: HASH_ORG,
				tier: "hash_log_only",
				media: "image",
				source: "list-b",
				action: "log_only",
			},
		]);
		const response = await request(BASE, { Cookie: cookie });
		expect(response.status).toBe(200);
		const body = await response.json();
		const totals = Object.fromEntries(
			["hash_csam", "hash_log_only", "text"].map((tier) => [
				tier,
				body.tiers
					.filter((row: { tier: string }) => row.tier === tier)
					.reduce((sum: number, row: { count: number }) => sum + row.count, 0),
			]),
		);
		expect(totals).toEqual({ hash_csam: 1, hash_log_only: 1, text: 6 });
		expect(body.tiers).toContainEqual(
			expect.objectContaining({
				tier: "text",
				kind: "image_attached",
				action: "blocked",
				count: 1,
			}),
		);
		expect(
			body.organizations.map(
				(row: { organizationId: string }) => row.organizationId,
			),
		).toEqual([HASH_ORG, TEXT_ORG]);
		expect(body.organizations[0]).toMatchObject({
			hashCsam: 1,
			hashLogOnly: 1,
			text: 0,
		});

		const scoped = await (
			await request(`${BASE}?orgId=${TEXT_ORG}`, { Cookie: cookie })
		).json();
		expect(
			scoped.tiers.every((row: { tier: string }) => row.tier === "text"),
		).toBe(true);
	});

	test("tracks each hash match with its case, view and report status", async () => {
		const { caseId } = await openChildSafetyReviewCase({
			organizationId: HASH_ORG,
			source: "image_safety",
			trigger: "image_csam_match",
			requestId: "req-hash",
			score: 1,
			details: {
				action: "blocked",
				images: [
					{
						index: 0,
						verdict: "match",
						category: "csam",
						matchType: "near",
						sources: ["list-a"],
					},
				],
			},
		});
		const body = await (await request(BASE, { Cookie: cookie })).json();
		expect(body.hashMatches).toMatchObject({
			total: 1,
			unreviewed: 1,
			unreported: 1,
		});
		expect(body.hashMatches.oldestUnreviewedAt).not.toBeNull();
		expect(body.hashMatches.items[0]).toMatchObject({
			organizationId: HASH_ORG,
			caseId,
			caseStatus: "open",
			matches: [{ lists: ["list-a"], matchType: "near", confirmed: true }],
			flaggedPayloadId: null,
			viewed: false,
			reportedAt: null,
		});
	});

	test("summaries count every match, and payloads are matched per organization", async () => {
		for (const [org, requestId] of [
			[HASH_ORG, "shared-request"],
			[TEXT_ORG, "shared-request"],
		] as const) {
			await openChildSafetyReviewCase({
				organizationId: org,
				source: "image_safety",
				trigger: "image_unconfirmed_match",
				requestId,
				score: 1,
				details: {
					images: [
						{
							index: 0,
							verdict: "match",
							confirmedCsam: false,
							sources: ["list-b"],
						},
						{
							index: 1,
							verdict: "match",
							confirmedCsam: false,
							sources: ["list-c"],
						},
					],
				},
			});
		}
		// Only the other organization's copy of the same request id is reported.
		await db.insert(tables.contentFilterFlaggedPayload).values({
			requestId: "shared-request",
			organizationId: TEXT_ORG,
			projectId: "project",
			apiKeyId: "key",
			endpoint: "chat",
			provider: "openai",
			classifier: "image_safety",
			tier: 1,
			level: "standard",
			action: "blocked",
			matchedGroups: ["csam"],
			matchedCategories: [],
			categoryScores: {},
			payloadCiphertext: "x",
			payloadBytes: 1,
			expiresAt: new Date("2027-03-01T00:00:00Z"),
			reportedAt: new Date(),
		});
		const body = await (
			await request(`${BASE}?orgId=${HASH_ORG}`, { Cookie: cookie })
		).json();
		expect(body.hashMatches).toMatchObject({
			total: 1,
			unreviewed: 1,
			unreported: 1,
		});
		expect(body.hashMatches.items[0]).toMatchObject({
			flaggedPayloadId: null,
			reportedAt: null,
			matches: [
				{ lists: ["list-b"], confirmed: false },
				{ lists: ["list-c"], confirmed: false },
			],
		});
		const all = await (await request(BASE, { Cookie: cookie })).json();
		expect(all.hashMatches).toMatchObject({ total: 2, unreported: 1 });
	});

	test("is admin only: no session is refused, a customer is refused", async () => {
		expect((await request(BASE)).status).toBe(401);
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "someone-else@example.com");
		expect((await request(BASE, { Cookie: cookie })).status).toBe(403);
	});

	test("backfills from stored payloads and hits, replacing on rerun", async () => {
		const createdAt = new Date("2026-12-01T10:15:00Z");
		await db.insert(tables.contentFilterFlaggedPayload).values({
			createdAt,
			requestId: "req-text",
			organizationId: TEXT_ORG,
			projectId: "project",
			apiKeyId: "key",
			endpoint: "chat",
			provider: "openai",
			model: "gpt-4o",
			classifier: "openai",
			tier: 1,
			level: "standard",
			action: "logged",
			matchedGroups: ["csam"],
			matchedCategories: ["sexual/minors"],
			categoryScores: { "sexual/minors": 0.9 },
			matchedInputTypes: ["text"],
			payloadCiphertext: "x",
			payloadBytes: 1,
			imageCount: 1,
			expiresAt: new Date("2027-03-01T00:00:00Z"),
		});
		const until = new Date("2026-12-02T00:00:00Z");
		const rows = await computeChildSafetyBackfill(until);
		expect(rows).toEqual([
			expect.objectContaining({
				organizationId: TEXT_ORG,
				tier: "text",
				kind: "image_attached",
				action: "logged",
				count: 1,
			}),
		]);
		await writeChildSafetyBackfill(rows);
		await writeChildSafetyBackfill(rows);
		const stored = await db.select().from(tables.childSafetyHourlyStats);
		expect(stored).toEqual([
			expect.objectContaining({
				hourTimestamp: new Date("2026-12-01T10:00:00Z"),
				count: 1,
			}),
		]);
	});
});
