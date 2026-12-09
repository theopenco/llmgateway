import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { OrganizationRole } from "@llmgateway/shared/organization-roles";

const orgId = "deactivation-org";
const membershipId = "deactivation-membership";
const projectId = "deactivation-project";
const keyId = "deactivation-key";

describe("admin API key deactivation", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: orgId,
			name: "Deactivation Organization",
			billingEmail: "billing@example.com",
			plan: "pro",
		});
		await db.insert(tables.userOrganization).values({
			id: membershipId,
			userId: "test-user-id",
			organizationId: orgId,
			role: "developer",
		});
		await db.insert(tables.project).values({
			id: projectId,
			name: "Deactivation Project",
			organizationId: orgId,
		});
		await db.insert(tables.userProject).values({
			userOrganizationId: membershipId,
			projectId,
		});
		await db.insert(tables.apiKey).values({
			id: keyId,
			...hashApiKeyForStorage("deactivation-token"),
			projectId,
			createdBy: "test-user-id",
			description: "Developer key",
		});
	});

	afterEach(deleteAll);

	async function setRole(role: OrganizationRole) {
		await db
			.update(tables.userOrganization)
			.set({ role })
			.where(eq(tables.userOrganization.id, membershipId));
	}

	function setStatus(status: "active" | "inactive") {
		return app.request(`/keys/api/${keyId}`, {
			method: "PATCH",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ status }),
		});
	}

	function bulk(action: "deactivate" | "reactivate") {
		return app.request("/keys/api/bulk", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ action, ids: [keyId] }),
		});
	}

	async function readKey() {
		const key = await db.query.apiKey.findFirst({
			where: { id: { eq: keyId } },
			columns: { status: true, deactivatedByRole: true },
		});
		return key;
	}

	test("a developer cannot re-enable a key an organization admin deactivated", async () => {
		await setRole("admin");
		expect((await setStatus("inactive")).status).toBe(200);
		expect(await readKey()).toEqual({
			status: "inactive",
			deactivatedByRole: "admin",
		});

		await setRole("developer");
		expect((await setStatus("active")).status).toBe(403);
		const bulkResponse = await bulk("reactivate");
		expect(bulkResponse.status).toBe(200);
		expect((await bulkResponse.json()).failed).toEqual([
			expect.objectContaining({ id: keyId, reason: "admin_deactivated" }),
		]);
		// Re-deactivating must not weaken the admin's lock.
		expect((await setStatus("inactive")).status).toBe(200);
		expect((await readKey())?.deactivatedByRole).toBe("admin");

		await setRole("project_admin");
		expect((await setStatus("active")).status).toBe(403);
		expect((await readKey())?.status).toBe("inactive");

		await setRole("owner");
		expect((await setStatus("active")).status).toBe(200);
		expect(await readKey()).toEqual({
			status: "active",
			deactivatedByRole: null,
		});
	});

	test("a project admin's deactivation binds developers but not project admins", async () => {
		await setRole("project_admin");
		expect((await bulk("deactivate")).status).toBe(200);
		expect((await readKey())?.deactivatedByRole).toBe("project_admin");

		await setRole("developer");
		expect((await setStatus("active")).status).toBe(403);

		await setRole("project_admin");
		const response = await bulk("reactivate");
		expect((await response.json()).succeeded).toEqual([keyId]);
		expect(await readKey()).toEqual({
			status: "active",
			deactivatedByRole: null,
		});
	});

	test("a deactivation never weakens a lock recorded at write time", async () => {
		// Stands in for an admin deactivation committed after the route read the key.
		await db
			.update(tables.apiKey)
			.set({ deactivatedByRole: "admin" })
			.where(eq(tables.apiKey.id, keyId));

		await setRole("project_admin");
		expect((await bulk("deactivate")).status).toBe(200);
		expect(await readKey()).toEqual({
			status: "inactive",
			deactivatedByRole: "admin",
		});
		expect((await setStatus("active")).status).toBe(403);
	});

	test("a developer can toggle a key they deactivated themselves", async () => {
		expect((await setStatus("inactive")).status).toBe(200);
		expect(await readKey()).toEqual({
			status: "inactive",
			deactivatedByRole: null,
		});
		expect((await setStatus("active")).status).toBe(200);
		expect((await bulk("deactivate")).status).toBe(200);
		expect((await (await bulk("reactivate")).json()).succeeded).toEqual([
			keyId,
		]);
		expect((await readKey())?.status).toBe("active");
	});
});
