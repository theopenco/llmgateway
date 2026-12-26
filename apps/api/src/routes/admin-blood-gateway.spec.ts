import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import { BLOOD_GATEWAY_CACHE_TAG, cdb, db, eq, tables } from "@llmgateway/db";

const TEAM = "blood-team";
const SOLO = "blood-solo";
const DELETED = "blood-deleted";

describe("admin Blood gateway", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.user).values([
			{ id: "blood-ada", name: "Ada Byron", email: "ada@people.example" },
			{ id: "blood-bob", name: "Bob", email: "bob_1@people.example" },
		]);
		await db.insert(tables.organization).values([
			{ id: TEAM, name: "Analytical Team", billingEmail: "a@bills.example" },
			{ id: SOLO, name: "Bob alone", billingEmail: "b@bills.example" },
			{
				id: DELETED,
				name: "Gone Team",
				billingEmail: "c@bills.example",
				status: "deleted",
			},
		]);
		await db.insert(tables.userOrganization).values([
			{ userId: "blood-ada", organizationId: TEAM, role: "owner" },
			{ userId: "blood-bob", organizationId: TEAM, role: "developer" },
			{ userId: "blood-bob", organizationId: SOLO, role: "owner" },
			{ userId: "blood-bob", organizationId: DELETED, role: "owner" },
		]);
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function call(method: string, path: string, body?: unknown) {
		return await app.request(`/admin${path}`, {
			method,
			headers: { "Content-Type": "application/json", Cookie: cookie },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	const turn = (orgId: string, bloodGatewayEnabled: boolean) =>
		call("PATCH", `/organizations/${orgId}/blood-gateway`, {
			bloodGatewayEnabled,
		});

	async function listed() {
		const response = await call("GET", "/blood-gateway/organizations");
		expect(response.status).toBe(200);
		return (await response.json()).organizations;
	}

	test("requires an admin, and a full one to write", async () => {
		const anonymous = await app.request("/admin/blood-gateway/organizations");
		expect(anonymous.status).toBe(401);

		process.env.ADMIN_FULL_ACCESS_EMAILS = "";
		process.env.ADMIN_VIEWER_EMAILS = "admin@example.com";
		try {
			expect(await listed()).toEqual([]);
			expect((await turn(TEAM, true)).status).toBe(403);
			const off = await call("PUT", "/settings/blood-gateway", {
				enabled: false,
			});
			expect(off.status).toBe(403);
		} finally {
			delete process.env.ADMIN_VIEWER_EMAILS;
		}
	});

	test("turns an organization on and off and says who did it", async () => {
		expect(await listed()).toEqual([]);
		expect((await turn(TEAM, true)).status).toBe(200);
		// Again: nothing changes, so nothing is audited.
		expect((await turn(TEAM, true)).status).toBe(200);

		expect(await listed()).toEqual([
			{
				id: TEAM,
				name: "Analytical Team",
				kind: "default",
				plan: "free",
				devPlan: "none",
				ownerEmail: "ada@people.example",
				bloodGatewayEnabled: true,
				enabledAt: expect.any(String),
				enabledBy: "admin@example.com",
			},
		]);
		const page = await call("GET", `/organizations/${TEAM}/transactions`);
		expect((await page.json()).organization.bloodGatewayEnabled).toBe(true);

		expect((await turn(TEAM, false)).status).toBe(200);
		expect(await listed()).toEqual([]);

		const audits = await db.query.auditLog.findMany({
			where: {
				organizationId: TEAM,
				action: "organization.blood_gateway.update",
			},
			orderBy: { createdAt: "asc" },
		});
		expect(audits.map((audit) => audit.metadata)).toEqual([
			{ changes: { bloodGatewayEnabled: { old: false, new: true } } },
			{ changes: { bloodGatewayEnabled: { old: true, new: false } } },
		]);
	});

	test("refuses unknown and deleted organizations", async () => {
		expect((await turn("nope", true)).status).toBe(404);
		expect((await turn(DELETED, true)).status).toBe(404);
		expect((await turn(DELETED, false)).status).toBe(404);
	});

	test("finds a person's organizations with the role, and organizations", async () => {
		const search = async (q: string) =>
			await (
				await call("GET", `/blood-gateway/search?q=${encodeURIComponent(q)}`)
			).json();

		const byEmail = await search("BOB_1@people");
		expect(byEmail.organizations).toEqual([]);
		expect(byEmail.users).toHaveLength(1);
		expect(byEmail.users[0]).toMatchObject({
			email: "bob_1@people.example",
			organizations: [
				{ id: TEAM, role: "developer", ownerEmail: "ada@people.example" },
				{ id: SOLO, role: "owner", ownerEmail: "bob_1@people.example" },
			],
		});

		const byName = await search("ada byr");
		expect(byName.users[0].organizations).toMatchObject([
			{ id: TEAM, role: "owner", bloodGatewayEnabled: false },
		]);

		const byOrganization = await search("analytical");
		expect(byOrganization.users).toEqual([]);
		expect(byOrganization.organizations).toMatchObject([{ id: TEAM }]);
		expect((await search(SOLO)).organizations).toMatchObject([{ id: SOLO }]);
		expect((await search("gone team")).organizations).toEqual([]);

		const tooShort = await call("GET", "/blood-gateway/search?q=a");
		expect(tooShort.status).toBe(400);
	});

	test("the master switch is on by default and keeps the list when off", async () => {
		const state = async () =>
			await (await call("GET", "/settings/blood-gateway")).json();
		expect(await state()).toEqual({ enabled: true });
		await turn(TEAM, true);

		const off = await call("PUT", "/settings/blood-gateway", {
			enabled: false,
		});
		expect(off.status).toBe(200);
		expect(await state()).toEqual({ enabled: false });
		expect(await listed()).toHaveLength(1);

		const audits = await db.query.platformAuditLog.findMany({
			where: { action: "blood_gateway_settings.update" },
		});
		expect(audits.map((audit) => audit.metadata)).toEqual([
			{ actorEmail: "admin@example.com", enabled: false },
		]);
	});

	test("every change evicts the list the gateways cache", async () => {
		const cached = async () => {
			await cdb
				.select({ id: tables.organization.id })
				.from(tables.organization)
				.where(eq(tables.organization.bloodGatewayEnabled, true))
				.$withCache({ tag: BLOOD_GATEWAY_CACHE_TAG, autoInvalidate: false });
			return await redisClient.exists(
				`drizzle:tags:${BLOOD_GATEWAY_CACHE_TAG}`,
			);
		};
		const isEvicted = async () =>
			(await redisClient.exists(`drizzle:tags:${BLOOD_GATEWAY_CACHE_TAG}`)) ===
			0;

		expect(await cached()).toBe(1);
		await turn(TEAM, true);
		expect(await isEvicted()).toBe(true);

		expect(await cached()).toBe(1);
		await call("PUT", "/settings/blood-gateway", { enabled: false });
		expect(await isEvicted()).toBe(true);
	});
});
