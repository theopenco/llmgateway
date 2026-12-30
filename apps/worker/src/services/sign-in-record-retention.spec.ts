import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	db,
	eq,
	inArray,
	SIGN_IN_RECORD_RETENTION_MONTHS,
	SIGN_IN_RECORDS_SETTING_ID,
	sql,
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

		async function blockedAt(createdAt: Date, unblockedAt?: Date) {
			await db.insert(tables.organizationBlock).values({
				createdAt,
				unblockedAt,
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
				.delete(tables.childSafetyReviewCase)
				.where(eq(tables.childSafetyReviewCase.organizationId, ORG_ID));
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
			await blockedAt(
				new Date("2024-11-02T00:00:00Z"),
				new Date("2025-03-01T00:00:00Z"),
			);
			await blockedAt(new Date("2025-06-01T00:00:00Z"));
			expect(await cleanupExpiredSignInRecords(now)).toBe(1);
			expect(await left()).toContain("192.0.2.3");
		});

		// An unblock adds a member it cannot restore to the list of the block that
		// still holds them, also from there to a third one.
		test.each([
			["expired", "2024-12-19T00:00:00Z", ["192.0.2.2", "192.0.2.4"]],
			[
				"not expired",
				"2024-12-21T00:00:00Z",
				["192.0.2.2", "192.0.2.3", "192.0.2.4"],
			],
		])(
			"counts from the first block of a member passed to later ones: %s",
			async (_name, first, kept) => {
				await blockedAt(new Date(first), new Date("2025-08-01T00:00:00Z"));
				await blockedAt(
					new Date("2025-06-01T00:00:00Z"),
					new Date("2025-09-01T00:00:00Z"),
				);
				await blockedAt(new Date("2025-07-01T00:00:00Z"));
				await cleanupExpiredSignInRecords(now);
				expect(await left()).toEqual(kept);
			},
		);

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

		describe("holds", () => {
			beforeEach(async () => {
				await db.insert(tables.userOrganization).values({
					userId: "sir-active",
					organizationId: ORG_ID,
					role: "developer",
				});
			});

			const KEPT = ["192.0.2.1", "192.0.2.2", "192.0.2.4"];
			const NOT_KEPT = ["192.0.2.2", "192.0.2.4"];

			async function holdUntil(legalHoldUntil: Date) {
				await db
					.update(tables.organization)
					.set({ legalHoldUntil })
					.where(eq(tables.organization.id, ORG_ID));
			}

			async function insertCase(
				values: Partial<typeof tables.childSafetyReviewCase.$inferInsert>,
			) {
				await db.insert(tables.childSafetyReviewCase).values({
					organizationId: ORG_ID,
					hitCount: 1,
					firstSeenAt: now,
					lastSeenAt: now,
					topRequestId: "req-1",
					...values,
				});
			}

			test("keeps the records of a member of an organization on legal hold", async () => {
				await holdUntil(new Date("2026-12-21T00:00:00Z"));
				// The other account is not a member, so its old record goes.
				expect(await cleanupExpiredSignInRecords(now)).toBe(1);
				expect(await left()).toEqual(KEPT);
			});

			test.each([
				["with", new Date("2024-12-19T00:00:00Z")],
				["without", null],
			])(
				"keeps those of a member deactivated %s a stored date",
				async (_name, date) => {
					await db.insert(tables.userOrganization).values({
						userId: "sir-blocked",
						organizationId: ORG_ID,
						role: "owner",
					});
					if (date) {
						await blockedAt(date);
					}
					await holdUntil(new Date("2026-12-21T00:00:00Z"));
					expect(await cleanupExpiredSignInRecords(now)).toBe(0);
					expect(await left()).toHaveLength(4);
				},
			);

			test("deletes them once the legal hold has expired", async () => {
				await holdUntil(new Date("2026-12-19T00:00:00Z"));
				expect(await cleanupExpiredSignInRecords(now)).toBe(2);
				expect(await left()).toEqual(NOT_KEPT);
			});

			test("a legal hold placed while the cleanup runs keeps an aged-out record", async () => {
				const placed = db.transaction(async (tx) => {
					await tx
						.update(tables.organization)
						.set({ legalHoldUntil: new Date("2027-12-20T00:00:00Z") })
						.where(eq(tables.organization.id, ORG_ID));
					const cleanup = cleanupExpiredSignInRecords(now);
					// Commit only once the cleanup waits for the organization.
					await vi.waitFor(
						async () => {
							const waiting = await db.execute<{ count: number }>(
								sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike 'select%from "organization"%for share%'`,
							);
							expect(waiting.rows[0]?.count).toBe(1);
						},
						{ timeout: 10_000, interval: 20 },
					);
					return { cleanup };
				});
				const { cleanup } = await placed;
				expect(await cleanup).toBe(1);
				expect(await left()).toEqual(KEPT);
				expect(await cleanupExpiredSignInRecords(now)).toBe(0);
			});

			test.each([
				["a confirmed case", { status: "suspended" as const }],
				["an automatic suspension", { suspendedAt: now }],
			])(
				"keeps them while %s holds the organization",
				async (_name, values) => {
					await insertCase(values);
					expect(await cleanupExpiredSignInRecords(now)).toBe(1);
					expect(await left()).toEqual(KEPT);
				},
			);

			test("deletes them once the child-safety case is closed", async () => {
				await insertCase({ status: "restored", suspendedAt: now });
				expect(await cleanupExpiredSignInRecords(now)).toBe(2);
				expect(await left()).toEqual(NOT_KEPT);
			});
		});
	});
});

test.each([
	"apps/ui/src/content/legal/privacy.md",
	"apps/code/src/app/legal/privacy/page.tsx",
])("%s states the retention period and the legal exception", (path) => {
	const text = readFileSync(
		fileURLToPath(new URL(`../../../../${path}`, import.meta.url)),
		"utf8",
	)
		.replaceAll("**", "")
		.replace(/\s+/g, " ");
	const start = text.indexOf("(the IP addresses and browser details used to");
	const sentence = text.slice(start).split(/\.|<\/li>/)[0];
	expect(sentence).toContain(
		`kept for up to ${SIGN_IN_RECORD_RETENTION_MONTHS} months after they were last used or, if your account is deactivated, after the deactivation, whichever is later`,
	);
	expect(sentence).toContain("unless the law requires us to keep them longer");
});
