import { writeFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	drainSignInRecords,
	recordSignIn,
	setSignInRecordsEnabled,
	SIGN_IN_RECORD_CONCURRENCY,
	SIGN_IN_RECORD_QUEUE_MAX_PER_USER,
} from "@/lib/sign-in-record.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, sql, tables } from "@llmgateway/db";

import type * as DbModule from "@llmgateway/db";

const DRAIN_MS = 120_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const write = vi.hoisted(() => ({
	/** Holds every write until it resolves. */
	hold: null as Promise<void> | null,
	/** A slow database: each write holds a pooled connection this long. */
	slowMs: 0,
	running: 0,
	mostAtOnce: 0,
	done: 0,
}));

vi.mock("@llmgateway/db", async (importOriginal) => {
	const original = await importOriginal<typeof DbModule>();
	return {
		...original,
		upsertSignInRecords: async (
			...args: Parameters<typeof original.upsertSignInRecords>
		) => {
			write.running++;
			write.mostAtOnce = Math.max(write.mostAtOnce, write.running);
			try {
				await write.hold;
				if (write.slowMs > 0) {
					await original.db.execute(
						original.sql`select pg_sleep(${write.slowMs / 1000})`,
					);
				}
				return await original.upsertSignInRecords(...args);
			} finally {
				write.running--;
				write.done++;
			}
		},
	};
});

/** Accounts that sign in with the seeded admin's password. */
async function insertAccounts(ids: string[]): Promise<void> {
	const admin = await db.query.account.findFirst({
		where: { id: { eq: "test-account-id" } },
		columns: { password: true },
	});
	await db.insert(tables.user).values(
		ids.map((id) => ({
			id,
			name: id,
			email: `${id}@example.com`,
			emailVerified: true,
		})),
	);
	await db.insert(tables.account).values(
		ids.map((id) => ({
			id: `${id}-account`,
			providerId: "credential",
			accountId: id,
			userId: id,
			password: admin!.password,
		})),
	);
}

describe("sign-in record write", () => {
	beforeEach(async () => {
		write.mostAtOnce = 0;
		write.done = 0;
		await createTestUser();
		await setSignInRecordsEnabled(true);
	});

	afterEach(async () => {
		write.hold = null;
		write.slowMs = 0;
		await drainSignInRecords(DRAIN_MS);
		await db.delete(tables.systemSetting);
		await deleteAll();
	});

	it("never holds up a sign-in", async () => {
		let release = () => {};
		write.hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const res = await app.request("/auth/sign-in/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Forwarded-For": "203.0.113.77",
				},
				body: JSON.stringify({
					email: "admin@example.com",
					password: "admin@example.com1A",
				}),
			});
			// Answered although its write cannot finish.
			expect(res.status).toBe(200);
			expect(write.done).toBe(0);
		} finally {
			release();
		}
	}, 30_000);

	it("skips a refreshed session from before the switch", async () => {
		const refresh = (ipAddress: string, sessionCreatedAt: Date) =>
			recordSignIn({
				userId: "test-user-id",
				ipAddress,
				userAgent: "test agent",
				sessionCreatedAt,
			});
		refresh("198.51.100.1", new Date(Date.now() - 60_000));
		refresh("198.51.100.2", new Date());
		await drainSignInRecords(DRAIN_MS);
		const records = await db.query.signInRecord.findMany({
			where: { userId: { eq: "test-user-id" } },
			columns: { ipAddress: true },
		});
		expect(records).toEqual([{ ipAddress: "198.51.100.2" }]);
	});

	it("bounds one account's share of the queue and still records the others", async () => {
		await insertAccounts(["other-user"]);
		let release = () => {};
		write.hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const signIn = (userId: string, ipAddress: string) =>
			recordSignIn({
				userId,
				ipAddress,
				userAgent: "test agent",
				sessionCreatedAt: new Date(),
			});
		for (let i = 1; i <= SIGN_IN_RECORD_QUEUE_MAX_PER_USER * 2; i++) {
			signIn("test-user-id", `198.18.${Math.floor(i / 250)}.${i % 250}`);
		}
		signIn("other-user", "198.51.100.9");
		release();
		await drainSignInRecords(DRAIN_MS);
		const records = await db.query.signInRecord.findMany({
			columns: { userId: true },
		});
		const count = (id: string) =>
			records.filter((row) => row.userId === id).length;
		expect(count("test-user-id")).toBe(
			SIGN_IN_RECORD_QUEUE_MAX_PER_USER + SIGN_IN_RECORD_CONCURRENCY,
		);
		expect(count("other-user")).toBe(1);
		// The share is free again once the queue drained.
		signIn("test-user-id", "198.51.100.10");
		await drainSignInRecords(DRAIN_MS);
		expect(
			await db.query.signInRecord.findMany({
				where: { ipAddress: { eq: "198.51.100.10" } },
			}),
		).toHaveLength(1);
	}, 60_000);

	it("records every address of a burst on a slow database", async () => {
		write.slowMs = 500;
		const ips = Array.from({ length: 80 }, (_, i) => `198.18.200.${i + 1}`);
		const responses = await Promise.all(
			ips.map(
				async (ip) =>
					await app.request("/auth/sign-in/email", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Forwarded-For": ip,
						},
						body: JSON.stringify({
							email: "admin@example.com",
							password: "admin@example.com1A",
						}),
					}),
			),
		);
		expect(responses.map((res) => res.status)).toEqual(ips.map(() => 200));
		await drainSignInRecords(DRAIN_MS);
		const records = await db.query.signInRecord.findMany({
			where: { userId: { eq: "test-user-id" } },
			columns: { ipAddress: true },
		});
		const recorded = records
			.map((r) => r.ipAddress)
			.filter((ip) => ip.startsWith("198.18.200."));
		expect(new Set(recorded)).toEqual(new Set(ips));
	}, 60_000);

	// 15 sign-ins a second while each record write takes 1 s. CI runs 10 s;
	// SIGN_IN_LOAD_SECONDS=30 is the full review shape.
	it("answers a surge of sign-ins without waiting for writes on a slow database", async () => {
		write.slowMs = 1000;
		const seconds = Number(process.env.SIGN_IN_LOAD_SECONDS ?? 10);
		const perSecond = 15;
		// Enough accounts that none reaches its share of the queue.
		const accounts = Array.from(
			{
				length: Math.ceil(
					(2 * seconds * perSecond) / SIGN_IN_RECORD_QUEUE_MAX_PER_USER,
				),
			},
			(_, i) => `surge-${i}`,
		);
		await insertAccounts(accounts);
		const probes: number[] = [];
		let surging = true;
		const probe = (async () => {
			while (surging) {
				const started = performance.now();
				await db.execute(sql`select 1`);
				probes.push(performance.now() - started);
				await sleep(50);
			}
		})();
		const requests: Promise<{ ip: string; status: number; ms: number }>[] = [];
		for (let i = 0; i < seconds * perSecond; i++) {
			const ip = `198.18.${100 + Math.floor(i / 250)}.${(i % 250) + 1}`;
			const started = performance.now();
			const signIn = async () => {
				const res = await app.request("/auth/sign-in/email", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Forwarded-For": ip,
					},
					body: JSON.stringify({
						email: `${accounts[i % accounts.length]}@example.com`,
						password: "admin@example.com1A",
					}),
				});
				return { ip, status: res.status, ms: performance.now() - started };
			};
			requests.push(signIn());
			await sleep(1000 / perSecond);
		}
		const results = await Promise.all(requests);
		const writtenWhenAnswered = write.done;
		surging = false;
		await probe;
		// The database recovers; the queue drains.
		write.slowMs = 0;
		await drainSignInRecords(DRAIN_MS);
		const records = await db.query.signInRecord.findMany({
			where: { userId: { in: accounts } },
			columns: { ipAddress: true },
		});
		const recorded = new Set(records.map((r) => r.ipAddress));
		const percentile = (values: number[], p: number) =>
			[...values].sort((a, b) => a - b)[
				Math.min(values.length - 1, Math.floor(values.length * p))
			] ?? 0;
		const summary = {
			signIns: results.length,
			writtenWhenAnswered,
			failed: results.filter((r) => r.status !== 200).length,
			signInMedianMs: Math.round(
				percentile(
					results.map((r) => r.ms),
					0.5,
				),
			),
			signInMaxMs: Math.round(
				percentile(
					results.map((r) => r.ms),
					1,
				),
			),
			otherQueryP95Ms: Math.round(percentile(probes, 0.95)),
			notRecorded: results.filter((r) => !recorded.has(r.ip)).length,
		};
		if (process.env.SIGN_IN_LOAD_REPORT) {
			writeFileSync(
				process.env.SIGN_IN_LOAD_REPORT,
				JSON.stringify(summary, null, 2),
			);
		}
		expect(summary).toMatchObject({ failed: 0, notRecorded: 0 });
		// Not wall-clock limits, which fail on a busy machine: the sign-ins were
		// all answered with most writes still waiting, and the writes never held
		// more than their two connections.
		expect(summary.writtenWhenAnswered).toBeLessThan(summary.signIns);
		expect(write.mostAtOnce).toBeLessThanOrEqual(SIGN_IN_RECORD_CONCURRENCY);
	}, 600_000);
});
