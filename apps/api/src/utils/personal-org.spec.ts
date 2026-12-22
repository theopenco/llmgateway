import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";
import { getOrCreatePersonalOrg } from "@/utils/personal-org.js";

import { db, eq, getPoolStats, tables } from "@llmgateway/db";

describe("getOrCreateChatOrg", () => {
	let cookie: string;

	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: "personal-org-devpass",
			name: "DevPass",
			kind: "devpass",
			billingEmail: "admin@example.com",
			credits: "250",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: "personal-org-devpass",
			role: "owner",
		});
	});

	afterEach(deleteAll);

	test("concurrent first calls create one chat org and leave DevPass credits", async () => {
		const responses = await Promise.all(
			Array.from({ length: 8 }, () =>
				app.request("/playground/chat-org", { headers: { Cookie: cookie } }),
			),
		);
		expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));

		const memberships = await db.query.userOrganization.findMany({
			where: { userId: "test-user-id" },
			with: { organization: true },
		});
		const chatOrgs = memberships.filter((m) => m.organization?.kind === "chat");
		expect(chatOrgs).toHaveLength(1);
		expect(new Decimal(chatOrgs[0].organization!.credits).toString()).toBe("0");

		const devpassOrg = memberships.find(
			(m) => m.organization?.kind === "devpass",
		);
		expect(new Decimal(devpassOrg!.organization!.credits).toString()).toBe(
			"250",
		);

		const gifts = await db.query.transaction.findMany({
			where: { type: { eq: "credit_gift" } },
		});
		expect(gifts).toHaveLength(0);
	});
});

describe("getOrCreatePersonalOrg", () => {
	beforeEach(deleteAll);
	afterEach(deleteAll);

	async function insertUsers(ids: string[]) {
		await db.insert(tables.user).values(
			ids.map((id) => ({
				id,
				name: id,
				email: `${id}@example.com`,
				emailVerified: true,
			})),
		);
	}

	async function devpassOrgs(userId: string) {
		const memberships = await db.query.userOrganization.findMany({
			where: { userId },
			with: { organization: { with: { projects: true } } },
		});
		return memberships
			.map((m) => m.organization)
			.filter((o) => o?.kind === "devpass");
	}

	// The risk read must run on the creation transaction: a global-pool query
	// inside it waits for a second connection while the pool is full of them.
	test("parallel first DevPass sign-ins of more users than the pool holds all succeed", async () => {
		expect(getPoolStats().max).toBe(8);
		const ids = Array.from({ length: 30 }, (_, i) => `devpass-user-${i}`);
		await insertUsers(ids);
		await db
			.update(tables.user)
			.set({ riskStatus: "flagged" })
			.where(eq(tables.user.id, ids[0]));

		const results = await Promise.allSettled(
			ids.map((id) =>
				getOrCreatePersonalOrg({ id, email: `${id}@example.com` }),
			),
		);

		expect(results.filter((r) => r.status === "rejected")).toEqual([]);
		for (const id of ids) {
			const orgs = await devpassOrgs(id);
			expect(orgs).toHaveLength(1);
			expect(orgs[0]?.projects).toHaveLength(1);
			expect(orgs[0]?.riskFlagged).toBe(id === ids[0]);
		}
	}, 30_000);

	test("parallel calls for one user create one DevPass org", async () => {
		const id = "devpass-single-user";
		await insertUsers([id]);

		const organizations = await Promise.all(
			Array.from({ length: 10 }, () =>
				getOrCreatePersonalOrg({ id, email: `${id}@example.com` }),
			),
		);

		expect(new Set(organizations.map((o) => o.id)).size).toBe(1);
		const orgs = await devpassOrgs(id);
		expect(orgs).toHaveLength(1);
		expect(orgs[0]?.projects).toHaveLength(1);
	}, 30_000);
});
