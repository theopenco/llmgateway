import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

const ORG_ID = "token-totals-org";
const PROJECT_ID = "token-totals-project";
const HOUR_MS = 60 * 60 * 1000;

function hoursAgo(hours: number): Date {
	const elapsedMs = hours * HOUR_MS;
	return new Date(Date.now() - elapsedMs);
}

/** One hour above the 32-bit limit of 2,147,483,647 in every token column. */
const LARGE_HOUR = {
	inputTokens: "3000000001",
	outputTokens: "3000000002",
	cachedTokens: "3000000003",
	cacheWriteTokens: "3000000004",
	totalTokens: "12000000010",
};

const SMALL_HOUR = {
	inputTokens: "10",
	outputTokens: "20",
	cachedTokens: "30",
	cacheWriteTokens: "40",
	totalTokens: "100",
};

const EXPECTED_TOTALS = {
	inputTokens: 3_000_000_011,
	outputTokens: 3_000_000_022,
	cachedTokens: 3_000_000_033,
	cacheWriteTokens: 3_000_000_044,
	totalTokens: 12_000_000_110,
};

describe("admin — token totals above the 32-bit limit", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Token Totals Org",
			billingEmail: "token-totals@example.com",
		});
		await db.insert(tables.project).values({
			id: PROJECT_ID,
			name: "Token Totals Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.projectHourlyStats).values([
			{
				projectId: PROJECT_ID,
				hourTimestamp: hoursAgo(2),
				...LARGE_HOUR,
			},
			{
				projectId: PROJECT_ID,
				hourTimestamp: hoursAgo(3),
				...SMALL_HOUR,
			},
		]);
	});

	afterEach(async () => {
		await deleteAll();
	});

	test.each([
		["organization", `/admin/organizations/${ORG_ID}`],
		[
			"project",
			`/admin/organizations/${ORG_ID}/projects/${PROJECT_ID}/metrics`,
		],
	])("%s metrics return exact numbers", async (_name, path) => {
		const res = await app.request(`${path}?window=1d`, {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject(EXPECTED_TOTALS);
	});
});
