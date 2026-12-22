import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	db,
	eq,
	inArray,
	SIGN_IN_RECORDS_SETTING_ID,
	tables,
} from "@llmgateway/db";

import {
	cleanupExpiredSignInRecords,
	copyNewSessionsToSignInRecords,
	SIGN_IN_RECORD_COPY_CURSOR_ID,
} from "./sign-in-record-retention.js";

const USERS = ["sir-active", "sir-blocked"];
const ORG_ID = "sir-org";
const HOUR_MS = 60 * 60 * 1000;

async function insertUsers() {
	await db.insert(tables.user).values([
		{ id: "sir-active", email: "sir-active@example.com" },
		{
			id: "sir-blocked",
			email: "sir-blocked@example.com",
			status: "deactivated",
		},
	]);
}

describe("sign-in records", () => {
	afterEach(async () => {
		await db.delete(tables.user).where(inArray(tables.user.id, USERS));
		await db
			.delete(tables.systemSetting)
			.where(
				inArray(tables.systemSetting.id, [
					SIGN_IN_RECORDS_SETTING_ID,
					SIGN_IN_RECORD_COPY_CURSOR_ID,
				]),
			);
	});

	async function insertSession(ipAddress: string, createdAt: Date) {
		await db.insert(tables.session).values({
			id: `sir-${ipAddress}`,
			token: `sir-token-${ipAddress}`,
			userId: "sir-active",
			ipAddress,
			userAgent: "test agent",
			createdAt,
			updatedAt: createdAt,
		});
	}

	async function recorded() {
		const rows = await db.query.signInRecord.findMany({
			where: { userId: { eq: "sir-active" } },
		});
		return rows.map((row) => row.ipAddress).sort();
	}

	test("copies nothing while the switch is off", async () => {
		await insertUsers();
		await insertSession("192.0.2.10", new Date());
		expect(await copyNewSessionsToSignInRecords()).toBe(0);
		expect(await recorded()).toEqual([]);
	});

	test("copies only sessions from after the switch, each pass the new ones", async () => {
		await insertUsers();
		const enabledAt = new Date("2026-12-20T00:00:00Z");
		const at = (hours: number) => {
			const offset = hours * HOUR_MS;
			return new Date(enabledAt.getTime() + offset);
		};
		await db.insert(tables.systemSetting).values({
			id: SIGN_IN_RECORDS_SETTING_ID,
			enabled: true,
			value: enabledAt.toISOString(),
		});
		await insertSession("192.0.2.10", at(-1));
		await insertSession("192.0.2.11", at(1));

		await copyNewSessionsToSignInRecords(undefined, at(2));
		expect(await recorded()).toEqual(["192.0.2.11"]);

		await insertSession("192.0.2.12", at(3));
		await db.delete(tables.signInRecord);
		// At most one pass an hour.
		expect(await copyNewSessionsToSignInRecords(undefined, at(2.5))).toBe(0);
		await copyNewSessionsToSignInRecords(undefined, at(4));
		expect(await recorded()).toEqual(["192.0.2.12"]);
	});

	describe("cleanup", () => {
		const now = new Date("2026-12-20T00:00:00Z");
		const old = new Date("2024-11-01T00:00:00Z");
		const recent = new Date("2025-01-10T00:00:00Z");

		async function blockedAt(createdAt: Date) {
			await db.insert(tables.organizationBlock).values({
				createdAt,
				organizationId: ORG_ID,
				category: "other",
				internalComment: "Test",
				source: "admin",
				deactivatedUserIds: ["sir-blocked"],
			});
		}

		async function left() {
			const rows = await db.query.signInRecord.findMany({
				where: { userId: { in: USERS } },
			});
			return rows.map((row) => row.ipAddress).sort();
		}

		beforeEach(async () => {
			await insertUsers();
			await db
				.insert(tables.organization)
				.values({ id: ORG_ID, name: ORG_ID, billingEmail: "sir@example.com" });
			await db.insert(tables.signInRecord).values([
				{ userId: "sir-active", ipAddress: "192.0.2.1", lastSeenAt: old },
				{ userId: "sir-active", ipAddress: "192.0.2.2", lastSeenAt: recent },
				{ userId: "sir-blocked", ipAddress: "192.0.2.3", lastSeenAt: old },
				{ userId: "sir-blocked", ipAddress: "192.0.2.4", lastSeenAt: recent },
			]);
		});

		afterEach(async () => {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, ORG_ID));
		});

		test("keeps a deactivated account's records for 24 months after the deactivation", async () => {
			await blockedAt(new Date("2024-12-21T00:00:00Z"));
			expect(await cleanupExpiredSignInRecords(now)).toBe(1);
			expect(await left()).toEqual(["192.0.2.2", "192.0.2.3", "192.0.2.4"]);
		});

		test("then deletes them, except those last used within 24 months", async () => {
			await blockedAt(new Date("2024-12-19T00:00:00Z"));
			expect(await cleanupExpiredSignInRecords(now)).toBe(2);
			expect(await left()).toEqual(["192.0.2.2", "192.0.2.4"]);
		});

		test("counts from the latest deactivation", async () => {
			await blockedAt(new Date("2024-11-02T00:00:00Z"));
			await blockedAt(new Date("2025-06-01T00:00:00Z"));
			expect(await cleanupExpiredSignInRecords(now)).toBe(1);
			expect(await left()).toContain("192.0.2.3");
		});

		test("counts from the last use without a known deactivation date", async () => {
			expect(await cleanupExpiredSignInRecords(now)).toBe(2);
			expect(await left()).toEqual(["192.0.2.2", "192.0.2.4"]);
		});

		test("brings nothing back when the account is reactivated", async () => {
			await db.insert(tables.systemSetting).values({
				id: SIGN_IN_RECORDS_SETTING_ID,
				enabled: true,
				value: new Date("2024-10-01T00:00:00Z").toISOString(),
			});
			await blockedAt(new Date("2024-12-19T00:00:00Z"));
			await cleanupExpiredSignInRecords(now);
			await db
				.update(tables.user)
				.set({ status: "active" })
				.where(eq(tables.user.id, "sir-blocked"));
			await copyNewSessionsToSignInRecords(undefined, now);
			expect(await cleanupExpiredSignInRecords(now)).toBe(0);
			expect(await left()).toEqual(["192.0.2.2", "192.0.2.4"]);
		});

		test("counts only the last use once a blocked account is active again", async () => {
			await blockedAt(new Date("2025-06-01T00:00:00Z"));
			await db
				.update(tables.user)
				.set({ status: "active" })
				.where(eq(tables.user.id, "sir-blocked"));
			expect(await cleanupExpiredSignInRecords(now)).toBe(2);
			expect(await left()).toEqual(["192.0.2.2", "192.0.2.4"]);
		});
	});
});
