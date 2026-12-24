import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { revokeMemberApiKeys } from "@/lib/revoke-member-api-keys.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, drizzleCache, eq, getTableName, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

import type * as RevokeMemberApiKeys from "@/lib/revoke-member-api-keys.js";

vi.mock("@/lib/revoke-member-api-keys.js", async (importOriginal) => {
	const actual = await importOriginal<typeof RevokeMemberApiKeys>();
	return { ...actual, revokeMemberApiKeys: vi.fn(actual.revokeMemberApiKeys) };
});

const ORG_ID = "revoke-org";
const MEMBER_ID = "revoke-member";
const MEMBERSHIP_ID = "revoke-membership";
const PROJECT_ID = "revoke-project";
const OTHER_PROJECT_ID = "revoke-other-project";
const TEAM_ID = "revoke-team";
const SCIM_TOKEN = "scim_revoke_token";

describe("ending a member's access", () => {
	let cookie: string;

	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Revoke Organization",
			billingEmail: "billing@example.com",
			plan: "enterprise",
		});
		await db.insert(tables.user).values({
			id: MEMBER_ID,
			name: "Member",
			email: "member@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values([
			{ userId: "test-user-id", organizationId: ORG_ID, role: "owner" },
			{
				id: MEMBERSHIP_ID,
				userId: MEMBER_ID,
				organizationId: ORG_ID,
				role: "developer",
			},
		]);
		await db.insert(tables.project).values(
			[PROJECT_ID, OTHER_PROJECT_ID].map((id) => ({
				id,
				name: id,
				organizationId: ORG_ID,
			})),
		);
		await db
			.insert(tables.userProject)
			.values({ userOrganizationId: MEMBERSHIP_ID, projectId: PROJECT_ID });
		await db.insert(tables.apiKey).values({
			id: "revoke-key",
			...hashApiKeyForStorage("revoke-token"),
			projectId: PROJECT_ID,
			createdBy: MEMBER_ID,
			description: "Member key",
		});
		await db.insert(tables.organizationTeam).values({
			id: TEAM_ID,
			organizationId: ORG_ID,
			name: "Team",
		});
		await db
			.insert(tables.organizationTeamProject)
			.values({ teamId: TEAM_ID, projectId: PROJECT_ID });
		await db.insert(tables.scimToken).values({
			tokenHash: getApiKeyFingerprint(SCIM_TOKEN),
			maskedToken: "scim_revoke",
			organizationId: ORG_ID,
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	function request(path: string, method: string, body?: unknown) {
		return app.request(`/team/${ORG_ID}${path}`, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: body ? JSON.stringify(body) : undefined,
		});
	}

	async function getAccess() {
		const membership = await db.query.userOrganization.findFirst({
			where: { id: { eq: MEMBERSHIP_ID } },
			with: { userProjects: true },
		});
		const key = await db.query.apiKey.findFirst({
			where: { id: { eq: "revoke-key" } },
		});
		return {
			member: !!membership,
			role: membership?.role,
			teamId: membership?.teamId,
			projects: membership?.userProjects.map(({ projectId }) => projectId),
			key: key?.status,
		};
	}

	/** Per table: whether its last eviction already saw the change committed. */
	function watchEvictions(isCommitted: () => Promise<boolean>) {
		const evictedAfterCommit = new Map<string, boolean>();
		const evict = drizzleCache.onMutate.bind(drizzleCache);
		vi.spyOn(drizzleCache, "onMutate").mockImplementation(async (params) => {
			const committed = await isCommitted();
			for (const table of [params.tables ?? []].flat()) {
				evictedAfterCommit.set(String(table), committed);
			}
			await evict(params);
		});
		return evictedAfterCommit;
	}

	test.each([
		{
			source: "the Team page",
			remove: () => request(`/members/${MEMBERSHIP_ID}`, "DELETE"),
		},
		{
			source: "the directory",
			remove: () =>
				app.request(`/scim/v2/Users/${MEMBER_ID}`, {
					method: "DELETE",
					headers: { Authorization: `Bearer ${SCIM_TOKEN}` },
				}),
		},
	])(
		"removal by $source takes the membership and the keys, or neither",
		async ({ remove }) => {
			vi.mocked(revokeMemberApiKeys).mockRejectedValueOnce(
				new Error("connection lost"),
			);
			expect((await remove()).status).toBe(500);
			expect(await getAccess()).toMatchObject({ member: true, key: "active" });

			const evicted = watchEvictions(async () => !(await getAccess()).member);
			expect((await remove()).ok).toBe(true);
			expect(await getAccess()).toMatchObject({
				member: false,
				key: "deleted",
			});
			for (const table of [
				tables.apiKey,
				tables.userOrganization,
				tables.userProject,
			]) {
				expect(evicted.get(getTableName(table))).toBe(true);
			}
		},
	);

	test("a repeated removal by the directory evicts again", async () => {
		const push = () =>
			app.request(`/scim/v2/Users/${MEMBER_ID}`, {
				method: "DELETE",
				headers: { Authorization: `Bearer ${SCIM_TOKEN}` },
			});
		expect((await push()).ok).toBe(true);
		const evicted = watchEvictions(async () => true);
		expect((await push()).ok).toBe(true);
		expect(evicted.has(getTableName(tables.apiKey))).toBe(true);
		expect(evicted.has(getTableName(tables.userOrganization))).toBe(true);
	});

	test.each([
		{
			access: "a member's role",
			table: getTableName(tables.userOrganization),
			change: async () => {
				await db
					.update(tables.userOrganization)
					.set({ role: "admin" })
					.where(eq(tables.userOrganization.id, MEMBERSHIP_ID));
				return await request(`/members/${MEMBERSHIP_ID}`, "PATCH", {
					role: "developer",
					projectIds: [OTHER_PROJECT_ID],
				});
			},
			isCommitted: async () => (await getAccess()).role === "developer",
		},
		{
			access: "a member's projects",
			table: getTableName(tables.userProject),
			change: () =>
				request(`/members/${MEMBERSHIP_ID}`, "PATCH", {
					role: "developer",
					projectIds: [OTHER_PROJECT_ID],
				}),
			isCommitted: async () =>
				!(await getAccess()).projects?.includes(PROJECT_ID),
		},
		{
			access: "a team's projects",
			table: getTableName(tables.organizationTeamProject),
			change: () =>
				request(`/teams/${TEAM_ID}/projects`, "PUT", { projectIds: [] }),
			isCommitted: async () =>
				!(await db.query.organizationTeamProject.findFirst()),
		},
		{
			access: "the default team",
			table: getTableName(tables.userOrganization),
			change: () =>
				request(`/teams/${TEAM_ID}/default`, "PUT", {
					isDefault: true,
					assignUnassignedDevelopers: true,
				}),
			isCommitted: async () => (await getAccess()).teamId === TEAM_ID,
		},
	])(
		"a change to $access is evicted after it is committed",
		async ({ table, change, isCommitted }) => {
			const evicted = watchEvictions(isCommitted);
			expect((await change()).status).toBe(200);
			expect(evicted.get(table)).toBe(true);
		},
	);
});
