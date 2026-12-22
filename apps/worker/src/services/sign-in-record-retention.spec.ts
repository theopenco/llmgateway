import { afterEach, describe, expect, test } from "vitest";

import { db, eq, inArray, tables } from "@llmgateway/db";

import {
	backfillSignInRecordsFromSessions,
	cleanupExpiredSignInRecords,
	SIGN_IN_RECORD_BACKFILL_SETTING_ID,
} from "./sign-in-record-retention.js";

const USERS = ["sir-active", "sir-blocked"];
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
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
			.where(eq(tables.systemSetting.id, SIGN_IN_RECORD_BACKFILL_SETTING_ID));
	});

	test("backfills existing sessions once", async () => {
		await insertUsers();
		await db.insert(tables.session).values({
			id: "sir-session",
			token: "sir-session-token",
			userId: "sir-active",
			ipAddress: "192.0.2.10",
			userAgent: "test agent",
			createdAt: new Date("2026-12-01T00:00:00Z"),
			updatedAt: new Date("2026-12-10T00:00:00Z"),
		});

		expect(await backfillSignInRecordsFromSessions()).toBeGreaterThan(0);
		const [record] = await db.query.signInRecord.findMany({
			where: { userId: { eq: "sir-active" } },
		});
		expect(record).toMatchObject({
			ipAddress: "192.0.2.10",
			userAgent: "test agent",
			firstSeenAt: new Date("2026-12-01T00:00:00Z"),
			lastSeenAt: new Date("2026-12-10T00:00:00Z"),
		});
		// The session goes (sign-out); the record stays.
		await db.delete(tables.session).where(eq(tables.session.id, "sir-session"));
		expect(
			await db.query.signInRecord.findMany({
				where: { userId: { eq: "sir-active" } },
			}),
		).toHaveLength(1);

		// Sessions an older API replica creates are copied too.
		await db.insert(tables.session).values({
			id: "sir-late-session",
			token: "sir-late-session-token",
			userId: "sir-active",
			ipAddress: "192.0.2.11",
			userAgent: "test agent",
		});
		expect(await backfillSignInRecordsFromSessions()).toBeGreaterThan(0);
		expect(
			await db.query.signInRecord.findMany({
				where: { userId: { eq: "sir-active" } },
			}),
		).toHaveLength(2);
		// Every pass after copies the sessions updated since the previous one,
		// e.g. a sign-in whose record its API process did not write.
		const later = new Date(Date.now() + TWO_DAYS_MS);
		await db.insert(tables.session).values({
			id: "sir-unrecorded-session",
			token: "sir-unrecorded-session-token",
			userId: "sir-active",
			ipAddress: "192.0.2.12",
			userAgent: "test agent",
			createdAt: later,
			updatedAt: later,
		});
		expect(await backfillSignInRecordsFromSessions(undefined, later)).toBe(2);
		expect(
			await db.query.signInRecord.findMany({
				where: { userId: { eq: "sir-active" } },
			}),
		).toHaveLength(3);
		const afterwards = new Date(later.getTime() + HOUR_MS);
		expect(await backfillSignInRecordsFromSessions(undefined, afterwards)).toBe(
			1,
		);
	});

	test("deletes records past retention except a blocked account's", async () => {
		await insertUsers();
		const now = new Date("2026-12-20T00:00:00Z");
		const old = new Date("2024-11-01T00:00:00Z");
		await db.insert(tables.signInRecord).values([
			{ userId: "sir-active", ipAddress: "192.0.2.1", lastSeenAt: old },
			{ userId: "sir-active", ipAddress: "192.0.2.2", lastSeenAt: now },
			{ userId: "sir-blocked", ipAddress: "192.0.2.3", lastSeenAt: old },
		]);

		expect(await cleanupExpiredSignInRecords(now)).toBe(1);
		const left = await db.query.signInRecord.findMany({
			where: { userId: { in: USERS } },
		});
		expect(left.map((row) => row.ipAddress).sort()).toEqual([
			"192.0.2.2",
			"192.0.2.3",
		]);
	});
});
