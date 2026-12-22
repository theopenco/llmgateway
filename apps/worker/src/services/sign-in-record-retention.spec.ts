import { afterEach, describe, expect, test } from "vitest";

import {
	db,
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
