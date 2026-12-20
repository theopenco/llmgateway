import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables, upsertSignInRecords } from "@llmgateway/db";

const ORG_ID = "linked-org";

async function insertUser(id: string, email: string) {
	await db.insert(tables.user).values({
		id,
		name: id,
		email,
		emailVerified: true,
	});
}

// The view reads the retained sign-in records, as written at sign-in.
async function insertSession(
	userId: string,
	ipAddress: string,
	createdAt: Date,
) {
	await upsertSignInRecords(db, [
		{
			userId,
			ipAddress,
			userAgent: "test-agent",
			firstSeenAt: createdAt,
			lastSeenAt: createdAt,
		},
	]);
}

describe("GET /admin/organizations/{orgId}/linked-accounts", () => {
	let cookie: string;

	beforeEach(async () => {
		vi.stubEnv("ADMIN_VIEWER_EMAILS", "admin@example.com");
		cookie = await createTestUser();

		await db.insert(tables.organization).values([
			{ id: ORG_ID, name: "Linked Org", billingEmail: "a@example.com" },
			{
				id: "member-other-org",
				name: "Member DevPass Org",
				billingEmail: "a@example.com",
				kind: "devpass",
			},
			{
				id: "shared-ip-org",
				name: "Shared IP Org",
				billingEmail: "b@example.com",
			},
		]);
		await insertUser("member-user", "member@example.com");
		await insertUser("shared-user", "shared@example.com");
		await insertUser("unrelated-user", "unrelated@example.com");
		await db.insert(tables.userOrganization).values([
			{ userId: "member-user", organizationId: ORG_ID, role: "owner" },
			{
				userId: "member-user",
				organizationId: "member-other-org",
				role: "owner",
			},
			{
				userId: "shared-user",
				organizationId: "shared-ip-org",
				role: "owner",
			},
		]);

		await insertSession("member-user", "203.0.113.7", new Date("2026-01-01"));
		await insertSession("member-user", "198.51.100.2", new Date("2026-01-02"));
		await insertSession("member-user", "", new Date("2026-01-03"));
		await insertSession("shared-user", "203.0.113.7", new Date("2026-01-04"));
		await insertSession("unrelated-user", "192.0.2.9", new Date("2026-01-05"));
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	it("returns member sessions, other orgs and accounts sharing an IP", async () => {
		const res = await app.request(
			`/admin/organizations/${ORG_ID}/linked-accounts`,
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(200);
		const body = await res.json();

		expect(body.members).toHaveLength(1);
		const [member] = body.members;
		expect(member.email).toBe("member@example.com");
		expect(
			member.sessions.map((s: { ipAddress: string | null }) => s.ipAddress),
		).toEqual(["198.51.100.2", "203.0.113.7"]);
		expect(member.otherOrganizations).toEqual([
			expect.objectContaining({
				id: "member-other-org",
				kind: "devpass",
				role: "owner",
			}),
		]);

		expect(body.ipAddresses).toEqual(["198.51.100.2", "203.0.113.7"]);
		expect(body.sharedIpAccounts).toEqual([
			expect.objectContaining({
				id: "shared-user",
				email: "shared@example.com",
				sharedIps: ["203.0.113.7"],
				organizations: [expect.objectContaining({ id: "shared-ip-org" })],
			}),
		]);
	});

	it("keeps each member's latest sessions when another member has many", async () => {
		await insertUser("second-member", "second@example.com");
		await db.insert(tables.userOrganization).values({
			userId: "second-member",
			organizationId: ORG_ID,
			role: "developer",
		});
		await insertSession("second-member", "192.0.2.50", new Date("2025-06-01"));
		for (let i = 0; i < 25; i++) {
			await insertSession(
				"member-user",
				`10.0.0.${i}`,
				new Date(2026, 1, i + 1),
			);
		}

		const res = await app.request(
			`/admin/organizations/${ORG_ID}/linked-accounts`,
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		const byEmail = Object.fromEntries(
			body.members.map((m: { email: string; sessions: unknown[] }) => [
				m.email,
				m.sessions.length,
			]),
		);
		expect(byEmail).toEqual({
			"member@example.com": 20,
			"second@example.com": 1,
		});
		expect(
			body.sharedIpAccounts.map((a: { email: string }) => a.email),
		).not.toContain("second@example.com");
	});

	it("returns 404 for an unknown organization", async () => {
		const res = await app.request(
			"/admin/organizations/missing-org/linked-accounts",
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(404);
	});
});
