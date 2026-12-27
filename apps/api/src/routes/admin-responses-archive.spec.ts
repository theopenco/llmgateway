import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { RESPONSES_ARCHIVE_SETTING_ID } from "@llmgateway/shared";

const path = "/admin/settings/responses-archive";

describe("admin responses archive", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		await db
			.delete(tables.systemSetting)
			.where(eq(tables.systemSetting.id, RESPONSES_ARCHIVE_SETTING_ID));
		await deleteAll();
	});

	test("requires authentication", async () => {
		const res = await app.request(path);
		expect(res.status).toBe(401);
	});

	test("is off by default", async () => {
		const res = await app.request(path, { headers: { Cookie: cookie } });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ enabled: false });
	});

	test("stores the toggle", async () => {
		for (const enabled of [true, false]) {
			const res = await app.request(path, {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ enabled }),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ enabled });
			const setting = await db.query.systemSetting.findFirst({
				where: { id: RESPONSES_ARCHIVE_SETTING_ID },
			});
			expect(setting?.enabled).toBe(enabled);
		}
	});
});
