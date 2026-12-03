import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { DAILY_VERIFICATION_CATALOGUE_SETTING_ID } from "@llmgateway/shared";

const path = "/admin/settings/daily-verification-scope";

describe("admin daily verification scope", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		await db
			.delete(tables.systemSetting)
			.where(
				eq(tables.systemSetting.id, DAILY_VERIFICATION_CATALOGUE_SETTING_ID),
			);
		await deleteAll();
	});

	test("requires authentication", async () => {
		const res = await app.request(path);
		expect(res.status).toBe(401);
	});

	test("defaults to Airside listings only", async () => {
		const res = await app.request(path, { headers: { Cookie: cookie } });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ includeCatalogue: false });
	});

	test("stores the toggle", async () => {
		for (const includeCatalogue of [true, false]) {
			const res = await app.request(path, {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ includeCatalogue }),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ includeCatalogue });
			const setting = await db.query.systemSetting.findFirst({
				where: { id: DAILY_VERIFICATION_CATALOGUE_SETTING_ID },
			});
			expect(setting?.enabled).toBe(includeCatalogue);
		}
	});
});
