import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

function hoursAgo(hours: number): Date {
	const date = new Date();
	date.setUTCMinutes(0, 0, 0);
	const offsetMs = hours * 3_600_000;
	date.setTime(date.getTime() - offsetMs);
	return date;
}

describe("admin organization content filter activity", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{ id: "cf-org-a", name: "Org A", billingEmail: "a@test.example" },
			{ id: "cf-org-b", name: "Org B", billingEmail: "b@test.example" },
		]);
		await db.insert(tables.contentFilterHourlyStats).values([
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				category: "all",
				sampledCount: 10,
				violationCount: 4,
				blockedCount: 1,
			},
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-a",
				projectId: "proj-a2",
				category: "all",
				sampledCount: 5,
				violationCount: 0,
				blockedCount: 0,
			},
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				category: "violence",
				sampledCount: 0,
				violationCount: 3,
				blockedCount: 0,
			},
			{
				hourTimestamp: hoursAgo(3),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				category: "all",
				sampledCount: 20,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				hourTimestamp: hoursAgo(3),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				category: "hate",
				sampledCount: 0,
				violationCount: 1,
				blockedCount: 0,
			},
			// Another org: never mixed in.
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-b",
				projectId: "proj-b",
				category: "all",
				sampledCount: 100,
				violationCount: 50,
				blockedCount: 50,
			},
			// Outside a 4h window.
			{
				hourTimestamp: hoursAgo(30),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				category: "all",
				sampledCount: 100,
				violationCount: 50,
				blockedCount: 0,
			},
		]);
		await db.insert(tables.contentFilterHourlyModelStats).values([
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				usedModel: "openai/gpt-5.6-sol",
				usedProvider: "openai",
				category: "all",
				sampledCount: 10,
				violationCount: 4,
				blockedCount: 1,
			},
			{
				hourTimestamp: hoursAgo(3),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				usedModel: "openai/gpt-5.6-sol",
				usedProvider: "openai",
				category: "all",
				sampledCount: 15,
				violationCount: 1,
				blockedCount: 0,
			},
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-a",
				projectId: "proj-a2",
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				category: "all",
				sampledCount: 5,
				violationCount: 0,
				blockedCount: 0,
			},
			// Another org: never mixed in.
			{
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-b",
				projectId: "proj-b",
				usedModel: "openai/gpt-5.6-sol",
				usedProvider: "openai",
				category: "all",
				sampledCount: 100,
				violationCount: 50,
				blockedCount: 50,
			},
		]);
		await db.insert(tables.project).values({
			id: "proj-a",
			name: "Project A",
			organizationId: "cf-org-a",
		});
		await db.insert(tables.apiKey).values({
			id: "cf-key-a1",
			description: "Key A1",
			tokenHash: "cf-key-a1-hash",
			tokenMasked: "masked",
			projectId: "proj-a",
			createdBy: "test-user-id",
		});
		const keyRow = {
			organizationId: "cf-org-a",
			projectId: "proj-a",
			apiKeyId: "cf-key-a1",
			classifier: "openai",
		};
		await db.insert(tables.contentFilterHourlyApiKeyStats).values([
			{
				...keyRow,
				hourTimestamp: hoursAgo(1),
				category: "all",
				sampledCount: 10,
				violationCount: 4,
				blockedCount: 1,
			},
			{
				...keyRow,
				hourTimestamp: hoursAgo(1),
				category: "violence",
				violationCount: 3,
			},
			{
				...keyRow,
				hourTimestamp: hoursAgo(3),
				category: "all",
				sampledCount: 20,
				violationCount: 1,
			},
			{
				...keyRow,
				hourTimestamp: hoursAgo(3),
				category: "hate",
				violationCount: 1,
			},
			// Another project's key, no longer in api_key.
			{
				...keyRow,
				projectId: "proj-a2",
				apiKeyId: "cf-key-gone",
				hourTimestamp: hoursAgo(1),
				category: "all",
				sampledCount: 5,
			},
			// Another org: never mixed in.
			{
				...keyRow,
				organizationId: "cf-org-b",
				projectId: "proj-b",
				apiKeyId: "cf-key-b",
				hourTimestamp: hoursAgo(1),
				category: "all",
				sampledCount: 100,
				violationCount: 50,
				blockedCount: 50,
			},
			// Outside a 4h window.
			{
				...keyRow,
				hourTimestamp: hoursAgo(30),
				category: "all",
				sampledCount: 100,
				violationCount: 50,
			},
		]);
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await deleteAll();
	});

	test("returns a zero-filled hourly series with totals and categories", async () => {
		const res = await app.request(
			"/admin/organizations/cf-org-a/content-filter?window=4h",
			{ headers: { Cookie: cookie } },
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.window).toBe("4h");
		expect(body.bucket).toBe("hour");
		expect(body.totals).toMatchObject({
			sampledCount: 35,
			violationCount: 5,
			blockedCount: 1,
			violationRate: 5 / 35,
		});
		expect(body.topCategories).toEqual([
			{ category: "violence", violationCount: 3 },
			{ category: "hate", violationCount: 1 },
		]);
		expect(body.topModels).toMatchObject([
			{
				usedModel: "openai/gpt-5.6-sol",
				usedProvider: "openai",
				sampledCount: 25,
				violationCount: 5,
				blockedCount: 1,
				violationRate: 0.2,
			},
			{
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
				sampledCount: 5,
				violationCount: 0,
				blockedCount: 0,
				violationRate: 0,
			},
		]);
		expect(body.topApiKeys).toEqual([
			{
				apiKeyId: "cf-key-a1",
				description: "Key A1",
				status: "active",
				projectId: "proj-a",
				projectName: "Project A",
				sampledCount: 30,
				violationCount: 5,
				blockedCount: 1,
				violationRate: 5 / 30,
				topCategories: [
					{ category: "violence", violationCount: 3 },
					{ category: "hate", violationCount: 1 },
				],
			},
			{
				apiKeyId: "cf-key-gone",
				description: null,
				status: null,
				projectId: "proj-a2",
				projectName: null,
				sampledCount: 5,
				violationCount: 0,
				blockedCount: 0,
				violationRate: 0,
				topCategories: [],
			},
		]);
		// Five bucket boundaries fall inside a 4h window; quiet ones are zero.
		expect(body.data).toHaveLength(5);
		const byTimestamp = new Map<string, Record<string, number>>(
			body.data.map((point: { timestamp: string }) => [point.timestamp, point]),
		);
		expect(byTimestamp.get(hoursAgo(1).toISOString())).toMatchObject({
			sampledCount: 15,
			violationCount: 4,
			blockedCount: 1,
		});
		expect(byTimestamp.get(hoursAgo(3).toISOString())).toMatchObject({
			sampledCount: 20,
			violationCount: 1,
			blockedCount: 0,
		});
		expect(byTimestamp.get(hoursAgo(2).toISOString())).toMatchObject({
			sampledCount: 0,
			violationCount: 0,
			blockedCount: 0,
		});
	});

	test("returns every model in a stable order", async () => {
		const usedModels = Array.from(
			{ length: 30 },
			(_, i) => `openai/tied-model-${String(i).padStart(2, "0")}`,
		);
		await db.insert(tables.contentFilterHourlyModelStats).values(
			[...usedModels].reverse().map((usedModel) => ({
				hourTimestamp: hoursAgo(1),
				organizationId: "cf-org-a",
				projectId: "proj-a",
				usedModel,
				usedProvider: "openai",
				category: "all",
				sampledCount: 1,
			})),
		);

		const res = await app.request(
			"/admin/organizations/cf-org-a/content-filter?window=4h",
			{ headers: { Cookie: cookie } },
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(
			body.topModels.map((model: { usedModel: string }) => model.usedModel),
		).toEqual([
			"openai/gpt-5.6-sol",
			"anthropic/claude-sonnet-5",
			...usedModels,
		]);
	});

	test("rolls longer windows up to days", async () => {
		const res = await app.request(
			"/admin/organizations/cf-org-a/content-filter?window=7d",
			{ headers: { Cookie: cookie } },
		);
		const body = await res.json();
		expect(body.bucket).toBe("day");
		expect(body.totals.sampledCount).toBe(135);
		expect(body.data).toHaveLength(8);
		expect(
			body.data.every((point: { timestamp: string }) =>
				point.timestamp.endsWith("T00:00:00.000Z"),
			),
		).toBe(true);
	});

	test("404s for an unknown organization", async () => {
		const res = await app.request(
			"/admin/organizations/nope/content-filter?window=7d",
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(404);
	});

	test("requires authentication", async () => {
		const res = await app.request(
			"/admin/organizations/cf-org-a/content-filter",
		);
		expect(res.status).toBe(401);
	});
});
