import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { deleteAll } from "@/testing.js";
import { getOrCreateDefaultOrganization } from "@/utils/default-org.js";

import { db, getPoolStats, tables } from "@llmgateway/db";

const REFERRER_ORG_ID = "default-org-referrer";

function userIds(count: number, prefix = "first-sign-in") {
	return Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
}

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

async function defaultOrganizationCounts(ids: string[]) {
	const memberships = await db.query.userOrganization.findMany({
		where: { userId: { in: ids } },
		with: { organization: { with: { projects: true } } },
	});
	return ids.map((id) => {
		const owned = memberships.filter(
			(m) => m.userId === id && m.organization?.kind === "default",
		);
		return {
			organizations: owned.length,
			projects: owned.reduce(
				(sum, m) => sum + (m.organization?.projects.length ?? 0),
				0,
			),
		};
	});
}

describe("getOrCreateDefaultOrganization", () => {
	beforeEach(deleteAll);
	afterEach(deleteAll);

	// Each creation transaction must not borrow a second pooled connection:
	// with the pool full of open transactions it would wait on itself.
	test("parallel first sign-ins of more users than the pool holds all succeed", async () => {
		expect(getPoolStats().max).toBe(8);
		const ids = userIds(30);
		await insertUsers(ids);

		const results = await Promise.allSettled(
			ids.map((id) =>
				getOrCreateDefaultOrganization({ id, email: `${id}@example.com` }),
			),
		);

		expect(results.filter((r) => r.status === "rejected")).toEqual([]);
		expect(await defaultOrganizationCounts(ids)).toEqual(
			ids.map(() => ({ organizations: 1, projects: 1 })),
		);
	}, 30_000);

	test("parallel referred sign-ups all succeed", async () => {
		await db.insert(tables.organization).values({
			id: REFERRER_ORG_ID,
			name: "Referrer",
			billingEmail: "owner@referrer.test",
			referralUnlocked: true,
		});
		const ids = userIds(30, "referred");
		await insertUsers(ids);

		const results = await Promise.allSettled(
			ids.map((id) =>
				getOrCreateDefaultOrganization(
					{ id, email: `${id}@example.com` },
					{ referralOrganizationId: REFERRER_ORG_ID },
				),
			),
		);

		expect(results.filter((r) => r.status === "rejected")).toEqual([]);
		expect(await defaultOrganizationCounts(ids)).toEqual(
			ids.map(() => ({ organizations: 1, projects: 1 })),
		);
		const referrals = await db.query.referral.findMany({
			where: { referrerOrganizationId: { eq: REFERRER_ORG_ID } },
		});
		expect(referrals).toHaveLength(10);
	}, 30_000);

	test("parallel calls for one user create one organization", async () => {
		const [id] = userIds(1);
		await insertUsers([id]);

		const organizations = await Promise.all(
			Array.from({ length: 10 }, () =>
				getOrCreateDefaultOrganization({ id, email: `${id}@example.com` }),
			),
		);

		expect(new Set(organizations.map((o) => o.id)).size).toBe(1);
		expect(await defaultOrganizationCounts([id])).toEqual([
			{ organizations: 1, projects: 1 },
		]);
	}, 30_000);
});
