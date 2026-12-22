import { writeFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	drainSignInRecords,
	setSignInRecordsEnabled,
} from "@/lib/sign-in-record.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, sql, tables } from "@llmgateway/db";

import type * as DbModule from "@llmgateway/db";

const DRAIN_MS = 120_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const write = vi.hoisted(() => ({ hang: false, slow: false, slowMs: 0 }));

vi.mock("@llmgateway/db", async (importOriginal) => {
	const original = await importOriginal<typeof DbModule>();
	return {
		...original,
		upsertSignInRecords: async (
			...args: Parameters<typeof original.upsertSignInRecords>
		) => {
			if (write.hang) {
				await new Promise((resolve) => setTimeout(resolve, 5000));
			}
			if (write.slow) {
				// A slow database: each write holds a pooled connection.
				await original.db.execute(original.sql`select pg_sleep(0.5)`);
			}
			if (write.slowMs > 0) {
				await original.db.execute(
					original.sql`select pg_sleep(${write.slowMs / 1000})`,
				);
			}
			return await original.upsertSignInRecords(...args);
		},
	};
});

describe("sign-in record write", () => {
	beforeEach(async () => {
		await createTestUser();
		await setSignInRecordsEnabled(true);
	});

	afterEach(async () => {
		write.hang = false;
		write.slow = false;
		write.slowMs = 0;
		await drainSignInRecords(DRAIN_MS);
		await db.delete(tables.systemSetting);
		await deleteAll();
	});

	it("never holds up a sign-in", async () => {
		write.hang = true;
		const started = Date.now();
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
		expect(res.status).toBe(200);
		expect(Date.now() - started).toBeLessThan(4000);
	}, 15_000);

	it("records every address of a burst on a slow database", async () => {
		write.slow = true;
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
	it("keeps sign-ins and other queries fast under a surge on a slow database", async () => {
		write.slowMs = 1000;
		const seconds = Number(process.env.SIGN_IN_LOAD_SECONDS ?? 10);
		const perSecond = 15;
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
						email: "admin@example.com",
						password: "admin@example.com1A",
					}),
				});
				return { ip, status: res.status, ms: performance.now() - started };
			};
			requests.push(signIn());
			await sleep(1000 / perSecond);
		}
		const results = await Promise.all(requests);
		surging = false;
		await probe;
		// The database recovers; the queue drains.
		write.slowMs = 0;
		await drainSignInRecords(DRAIN_MS);
		const records = await db.query.signInRecord.findMany({
			where: { userId: { eq: "test-user-id" } },
			columns: { ipAddress: true },
		});
		const recorded = new Set(records.map((r) => r.ipAddress));
		const percentile = (values: number[], p: number) =>
			[...values].sort((a, b) => a - b)[
				Math.min(values.length - 1, Math.floor(values.length * p))
			] ?? 0;
		const summary = {
			signIns: results.length,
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
		expect(summary.signInMaxMs).toBeLessThan(3000);
		expect(summary.otherQueryP95Ms).toBeLessThan(500);
	}, 600_000);
});
