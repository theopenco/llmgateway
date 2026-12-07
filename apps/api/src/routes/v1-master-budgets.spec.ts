import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	redisClient,
	swrMirrorKey,
	swrWrap,
	waitForSwrMirrorWrites,
} from "@llmgateway/cache";
import { cdb, db, eq, getTableName, sql, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

const ORG_ID = "mk-budget-org";
const OTHER_ORG_ID = "mk-budget-other-org";
const OWNER_UO_ID = "mk-budget-owner-uo";
const ADMIN_USER_ID = "mk-budget-admin-user";
const ADMIN_UO_ID = "mk-budget-admin-uo";
const DEV_USER_ID = "mk-budget-dev-user";
const DEV_UO_ID = "mk-budget-dev-uo";
const DEV_EMAIL = "mk-budget-dev@example.com";
const OTHER_USER_ID = "mk-budget-other-user";
const OTHER_UO_ID = "mk-budget-other-uo";
const OTHER_EMAIL = "mk-budget-other@example.com";
const TEAM_ID = "mk-budget-team";
const OTHER_TEAM_ID = "mk-budget-other-team";
const PROJECT_ID = "mk-budget-project";

const EMPTY_BUDGET = {
	maxApiKeys: null,
	usageLimit: null,
	periodUsageLimit: null,
	periodUsageDurationValue: null,
	periodUsageDurationUnit: null,
};

describe("v1/master member and team budgets", () => {
	let ownerToken: string;
	let adminToken: string;

	beforeEach(async () => {
		await createTestUser();

		await db.insert(tables.organization).values([
			{
				id: ORG_ID,
				name: "Master Budget Organization",
				plan: "enterprise",
				billingEmail: "billing@example.com",
				defaultDeveloperUsageLimit: "50",
			},
			{
				id: OTHER_ORG_ID,
				name: "Other Budget Organization",
				plan: "enterprise",
				billingEmail: "other-billing@example.com",
			},
		]);

		await db.insert(tables.user).values([
			{
				id: ADMIN_USER_ID,
				name: "Admin User",
				email: "mk-budget-admin@example.com",
				emailVerified: true,
			},
			{
				id: DEV_USER_ID,
				name: "Dev User",
				email: DEV_EMAIL,
				emailVerified: true,
			},
			{
				id: OTHER_USER_ID,
				name: "Other User",
				email: OTHER_EMAIL,
				emailVerified: true,
			},
		]);

		await db.insert(tables.organizationTeam).values([
			{
				id: TEAM_ID,
				organizationId: ORG_ID,
				name: "Inference",
				usageLimit: "100",
			},
			{
				id: OTHER_TEAM_ID,
				organizationId: OTHER_ORG_ID,
				name: "Other",
				usageLimit: "7",
			},
		]);

		await db.insert(tables.userOrganization).values([
			{
				id: OWNER_UO_ID,
				userId: "test-user-id",
				organizationId: ORG_ID,
				role: "owner",
			},
			{
				id: ADMIN_UO_ID,
				userId: ADMIN_USER_ID,
				organizationId: ORG_ID,
				role: "admin",
			},
			{
				id: DEV_UO_ID,
				userId: DEV_USER_ID,
				organizationId: ORG_ID,
				role: "developer",
				teamId: TEAM_ID,
			},
			{
				id: OTHER_UO_ID,
				userId: OTHER_USER_ID,
				organizationId: OTHER_ORG_ID,
				role: "developer",
				usageLimit: "9",
				teamId: OTHER_TEAM_ID,
			},
		]);

		await db.insert(tables.project).values({
			id: PROJECT_ID,
			name: "Budget Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values({
			id: "mk-budget-dev-key",
			...hashApiKeyForStorage(`mk-budget-dev-key-${crypto.randomUUID()}`),
			projectId: PROJECT_ID,
			description: "Dev key",
			createdBy: DEV_USER_ID,
			usage: "5",
		});

		ownerToken = `mk-${crypto.randomUUID()}`;
		adminToken = `mk-${crypto.randomUUID()}`;
		await db.insert(tables.masterKey).values([
			{
				id: "mk-budget-owner-key",
				tokenHash: getApiKeyFingerprint(ownerToken),
				maskedToken: "mk-****",
				description: "Owner Master Key",
				status: "active",
				organizationId: ORG_ID,
				createdBy: "test-user-id",
			},
			{
				id: "mk-budget-admin-key",
				tokenHash: getApiKeyFingerprint(adminToken),
				maskedToken: "mk-****",
				description: "Admin Master Key",
				status: "active",
				organizationId: ORG_ID,
				createdBy: ADMIN_USER_ID,
			},
		]);
	});

	afterEach(async () => {
		await deleteAll();
	});

	function request(
		path: string,
		method: "GET" | "PATCH" = "GET",
		body?: unknown,
		token = ownerToken,
	) {
		return app.request(`/v1/master${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	async function memberRow(id: string) {
		return await db.query.userOrganization.findFirst({
			where: { id: { eq: id } },
		});
	}

	// Wait until `count` connections of this test database block on a lock.
	async function waitForLockWaiters(count: number) {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const waiting = await db.execute<{ count: number }>(
				sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
			);
			if (waiting.rows[0]?.count === count) {
				return;
			}
			if (Date.now() > deadline) {
				throw new Error(`expected ${count} requests blocked on row locks`);
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}

	async function teamRow(id: string) {
		return await db.query.organizationTeam.findFirst({
			where: { id: { eq: id } },
		});
	}

	describe("members", () => {
		test("GET resolves a member by membership id or email", async () => {
			for (const ref of [DEV_UO_ID, DEV_EMAIL, DEV_EMAIL.toUpperCase()]) {
				const res = await request(`/members/${encodeURIComponent(ref)}/budget`);
				expect(res.status).toBe(200);
				const json = await res.json();
				expect(json.member).toEqual({
					id: DEV_UO_ID,
					userId: DEV_USER_ID,
					email: DEV_EMAIL,
					role: "developer",
					team: { id: TEAM_ID, name: "Inference" },
				});
				expect(json.budget).toEqual(EMPTY_BUDGET);
				// The org default developer budget applies.
				expect(json.effectiveBudget.usageLimit).toBe("50");
				expect(json.teamBudget.usageLimit).toBe("100");
				expect(json.spend).toMatchObject({ lifetime: 5, activeApiKeys: 1 });
			}
		});

		test("PATCH updates, keeps omitted fields, clears with null and audits", async () => {
			const set = await request(
				`/members/${encodeURIComponent(DEV_EMAIL)}/budget`,
				"PATCH",
				{
					usageLimit: "25.5",
					periodUsageLimit: "10",
					periodUsageDurationValue: 7,
					periodUsageDurationUnit: "day",
				},
			);
			expect(set.status).toBe(200);
			const setJson = await set.json();
			expect(setJson.budget).toEqual({
				maxApiKeys: null,
				usageLimit: "25.5",
				periodUsageLimit: "10",
				periodUsageDurationValue: 7,
				periodUsageDurationUnit: "day",
			});
			expect(setJson.effectiveBudget.usageLimit).toBe("25.5");
			expect(setJson.spend.currentPeriods).toEqual([
				expect.objectContaining({ durationValue: 7, durationUnit: "day" }),
			]);

			const keep = await request(`/members/${DEV_UO_ID}/budget`, "PATCH", {
				maxApiKeys: 3,
			});
			expect(keep.status).toBe(200);
			expect((await keep.json()).budget).toMatchObject({
				maxApiKeys: 3,
				usageLimit: "25.5",
				periodUsageLimit: "10",
			});

			// Clearing the period limit alone clears its duration too.
			const clear = await request(`/members/${DEV_UO_ID}/budget`, "PATCH", {
				usageLimit: null,
				periodUsageLimit: null,
			});
			expect(clear.status).toBe(200);
			expect((await clear.json()).budget).toEqual({
				...EMPTY_BUDGET,
				maxApiKeys: 3,
			});
			expect(await memberRow(DEV_UO_ID)).toMatchObject({
				maxApiKeys: 3,
				usageLimit: null,
				periodUsageLimit: null,
				periodUsageDurationValue: null,
				periodUsageDurationUnit: null,
			});

			const audits = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: ORG_ID },
					action: { eq: "team_member.budget_update" },
				},
				orderBy: { createdAt: "asc" },
			});
			expect(audits).toHaveLength(3);
			expect(audits[0]).toMatchObject({
				userId: "test-user-id",
				resourceType: "team_member",
				resourceId: DEV_UO_ID,
				metadata: {
					targetUserId: DEV_USER_ID,
					targetUserEmail: DEV_EMAIL,
					changes: {
						budget: {
							old: EMPTY_BUDGET,
							new: expect.objectContaining({ usageLimit: "25.5" }),
						},
					},
				},
			});
		});

		test("PATCH clears the recurring limit when its duration is sent as null", async () => {
			await db
				.update(tables.userOrganization)
				.set({
					periodUsageLimit: "10",
					periodUsageDurationValue: 7,
					periodUsageDurationUnit: "day",
				})
				.where(eq(tables.userOrganization.id, DEV_UO_ID));

			const res = await request(`/members/${DEV_UO_ID}/budget`, "PATCH", {
				periodUsageLimit: null,
				periodUsageDurationValue: null,
			});
			expect(res.status).toBe(200);
			expect((await res.json()).budget).toEqual(EMPTY_BUDGET);
		});

		test("concurrent partial PATCHes keep each other's fields", async () => {
			// Hold both rows locked until all four requests are blocked on them.
			// A handler that read its snapshot before locking would then write
			// stale fields back once released; a locked read-merge-write cannot.
			let pending: Array<Response | Promise<Response>> = [];
			await db.transaction(async (tx) => {
				await tx
					.select()
					.from(tables.userOrganization)
					.where(eq(tables.userOrganization.id, DEV_UO_ID))
					.for("update");
				await tx
					.select()
					.from(tables.organizationTeam)
					.where(eq(tables.organizationTeam.id, TEAM_ID))
					.for("update");

				pending = [
					request(`/members/${DEV_UO_ID}/budget`, "PATCH", {
						usageLimit: "25",
					}),
					request(`/members/${DEV_UO_ID}/budget`, "PATCH", { maxApiKeys: 3 }),
					request(`/teams/${TEAM_ID}/budget`, "PATCH", { usageLimit: "30" }),
					request(`/teams/${TEAM_ID}/budget`, "PATCH", { maxApiKeys: 2 }),
				];

				await waitForLockWaiters(4);
			});

			const results = await Promise.all(pending);
			expect(results.map((res) => res.status)).toEqual([200, 200, 200, 200]);
			expect(await memberRow(DEV_UO_ID)).toMatchObject({
				usageLimit: "25",
				maxApiKeys: 3,
			});
			expect(await teamRow(TEAM_ID)).toMatchObject({
				usageLimit: "30",
				maxApiKeys: 2,
			});
		});

		test.each([
			["non-numeric limit", { usageLimit: "abc" }],
			["negative limit", { usageLimit: "-1" }],
			["period limit without duration", { periodUsageLimit: "5" }],
			[
				"duration without period limit",
				{ periodUsageDurationValue: 1, periodUsageDurationUnit: "day" },
			],
			[
				"zero duration",
				{
					periodUsageLimit: "5",
					periodUsageDurationValue: 0,
					periodUsageDurationUnit: "day",
				},
			],
			["unknown unit", { periodUsageLimit: "5", periodUsageDurationUnit: "x" }],
			["negative maxApiKeys", { maxApiKeys: -1 }],
			["empty body", {}],
		])("PATCH rejects %s", async (_name, body) => {
			const res = await request(`/members/${DEV_UO_ID}/budget`, "PATCH", body);
			expect(res.status).toBe(400);
			expect(await memberRow(DEV_UO_ID)).toMatchObject({
				usageLimit: null,
				periodUsageLimit: null,
				maxApiKeys: null,
			});
			expect(
				await db.query.auditLog.findMany({
					where: { action: { eq: "team_member.budget_update" } },
				}),
			).toHaveLength(0);
		});

		test("PATCH invalidates the gateway member budget cache", async () => {
			const cacheKey = `uoBudget:${ORG_ID}:${DEV_USER_ID}:${crypto.randomUUID()}`;
			await swrWrap(
				cacheKey,
				[
					getTableName(tables.userOrganization),
					getTableName(tables.organizationTeam),
				],
				async () => ({ usageLimit: null }),
			);
			await waitForSwrMirrorWrites();
			expect(await redisClient.get(swrMirrorKey(cacheKey))).not.toBeNull();

			const res = await request(`/members/${DEV_UO_ID}/budget`, "PATCH", {
				usageLimit: "1",
			});
			expect(res.status).toBe(200);

			expect(await redisClient.get(swrMirrorKey(cacheKey))).toBeNull();
			const fresh = await cdb
				.select()
				.from(tables.userOrganization)
				.where(eq(tables.userOrganization.id, DEV_UO_ID));
			expect(fresh[0]?.usageLimit).toBe("1");
		});

		test("admin-issued key can read but not modify owner budgets", async () => {
			const read = await request(
				`/members/${OWNER_UO_ID}/budget`,
				"GET",
				undefined,
				adminToken,
			);
			expect(read.status).toBe(200);

			const write = await request(
				`/members/${OWNER_UO_ID}/budget`,
				"PATCH",
				{ usageLimit: "0" },
				adminToken,
			);
			expect(write.status).toBe(403);
			expect((await memberRow(OWNER_UO_ID))?.usageLimit).toBeNull();

			const developer = await request(
				`/members/${DEV_UO_ID}/budget`,
				"PATCH",
				{ usageLimit: "2" },
				adminToken,
			);
			expect(developer.status).toBe(200);
			const audit = await db.query.auditLog.findFirst({
				where: { action: { eq: "team_member.budget_update" } },
			});
			expect(audit?.userId).toBe(ADMIN_USER_ID);
		});

		test("admin-issued key is rejected if the member became owner before the write", async () => {
			let pending: Response | Promise<Response> | undefined;
			await db.transaction(async (tx) => {
				await tx
					.select()
					.from(tables.userOrganization)
					.where(eq(tables.userOrganization.id, DEV_UO_ID))
					.for("update");
				pending = request(
					`/members/${DEV_UO_ID}/budget`,
					"PATCH",
					{ usageLimit: "0" },
					adminToken,
				);
				await waitForLockWaiters(1);
				await tx
					.update(tables.userOrganization)
					// Only developers may belong to a team.
					.set({ role: "owner", teamId: null })
					.where(eq(tables.userOrganization.id, DEV_UO_ID));
			});

			expect((await pending!).status).toBe(403);
			expect((await memberRow(DEV_UO_ID))?.usageLimit).toBeNull();
		});

		test("cannot read or modify another organization's member", async () => {
			for (const ref of [OTHER_UO_ID, OTHER_EMAIL, "missing@example.com"]) {
				const path = `/members/${encodeURIComponent(ref)}/budget`;
				expect((await request(path)).status).toBe(404);
				expect((await request(path, "PATCH", { usageLimit: "0" })).status).toBe(
					404,
				);
			}
			expect((await memberRow(OTHER_UO_ID))?.usageLimit).toBe("9");
		});
	});

	describe("teams", () => {
		test("GET /teams lists only this organization's teams with budgets", async () => {
			const res = await request("/teams");
			expect(res.status).toBe(200);
			const { teams } = await res.json();
			expect(teams).toEqual([
				expect.objectContaining({
					id: TEAM_ID,
					name: "Inference",
					isDefault: false,
					memberCount: 1,
					budget: { ...EMPTY_BUDGET, usageLimit: "100" },
				}),
			]);
		});

		test("GET and PATCH /teams/{id}/budget update, clear and audit", async () => {
			const read = await request(`/teams/${TEAM_ID}/budget`);
			expect(read.status).toBe(200);
			expect((await read.json()).team.budget.usageLimit).toBe("100");

			const set = await request(`/teams/${TEAM_ID}/budget`, "PATCH", {
				maxApiKeys: 4,
				periodUsageLimit: "20",
				periodUsageDurationValue: 1,
				periodUsageDurationUnit: "month",
			});
			expect(set.status).toBe(200);
			expect((await set.json()).team.budget).toEqual({
				maxApiKeys: 4,
				usageLimit: "100",
				periodUsageLimit: "20",
				periodUsageDurationValue: 1,
				periodUsageDurationUnit: "month",
			});

			const clear = await request(`/teams/${TEAM_ID}/budget`, "PATCH", {
				maxApiKeys: null,
				usageLimit: null,
				periodUsageLimit: null,
				periodUsageDurationValue: null,
				periodUsageDurationUnit: null,
			});
			expect(clear.status).toBe(200);
			expect((await clear.json()).team.budget).toEqual(EMPTY_BUDGET);
			expect(await teamRow(TEAM_ID)).toMatchObject(EMPTY_BUDGET);

			const audits = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: ORG_ID },
					action: { eq: "organization_team.budget_update" },
				},
				orderBy: { createdAt: "asc" },
			});
			expect(audits).toHaveLength(2);
			expect(audits[0]).toMatchObject({
				userId: "test-user-id",
				resourceType: "organization_team",
				resourceId: TEAM_ID,
				metadata: {
					changes: {
						budget: {
							old: { ...EMPTY_BUDGET, usageLimit: "100" },
							new: expect.objectContaining({ periodUsageLimit: "20" }),
						},
					},
				},
			});
		});

		test("PATCH rejects invalid input without writing", async () => {
			for (const body of [
				{ usageLimit: "1e3" },
				{ periodUsageLimit: "5" },
				{},
			]) {
				const res = await request(`/teams/${TEAM_ID}/budget`, "PATCH", body);
				expect(res.status).toBe(400);
			}
			expect((await teamRow(TEAM_ID))?.usageLimit).toBe("100");
		});

		test("PATCH invalidates the gateway team budget cache", async () => {
			const cacheKey = `uoBudget:${ORG_ID}:${DEV_USER_ID}:${crypto.randomUUID()}`;
			await swrWrap(
				cacheKey,
				[
					getTableName(tables.userOrganization),
					getTableName(tables.organizationTeam),
				],
				async () => ({ teamUsageLimit: "100" }),
			);
			await waitForSwrMirrorWrites();
			expect(await redisClient.get(swrMirrorKey(cacheKey))).not.toBeNull();

			const res = await request(`/teams/${TEAM_ID}/budget`, "PATCH", {
				usageLimit: "3",
			});
			expect(res.status).toBe(200);

			expect(await redisClient.get(swrMirrorKey(cacheKey))).toBeNull();
			const fresh = await cdb
				.select()
				.from(tables.organizationTeam)
				.where(eq(tables.organizationTeam.id, TEAM_ID));
			expect(fresh[0]?.usageLimit).toBe("3");
		});

		test("cannot read or modify another organization's team", async () => {
			expect((await request(`/teams/${OTHER_TEAM_ID}/budget`)).status).toBe(
				404,
			);
			expect(
				(
					await request(`/teams/${OTHER_TEAM_ID}/budget`, "PATCH", {
						usageLimit: "0",
					})
				).status,
			).toBe(404);
			expect((await teamRow(OTHER_TEAM_ID))?.usageLimit).toBe("7");
		});

		test("setting a team budget requires the access_control feature", async () => {
			await db
				.update(tables.organization)
				.set({ enterpriseFeatures: ["master_keys"] })
				.where(eq(tables.organization.id, ORG_ID));

			expect((await request(`/teams/${TEAM_ID}/budget`)).status).toBe(200);
			const res = await request(`/teams/${TEAM_ID}/budget`, "PATCH", {
				usageLimit: "1",
			});
			expect(res.status).toBe(403);
			expect((await teamRow(TEAM_ID))?.usageLimit).toBe("100");
		});

		test("personal organizations have no team management", async () => {
			await db
				.update(tables.organization)
				.set({ kind: "devpass" })
				.where(eq(tables.organization.id, ORG_ID));

			expect((await request("/teams")).status).toBe(403);
			expect((await request(`/members/${DEV_UO_ID}/budget`)).status).toBe(403);
		});
	});
});
