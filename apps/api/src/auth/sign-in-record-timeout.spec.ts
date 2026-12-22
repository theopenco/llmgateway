import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	drainSignInRecords,
	SIGN_IN_RECORD_TIMEOUT_MS,
} from "@/lib/sign-in-record.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db } from "@llmgateway/db";

import type * as DbModule from "@llmgateway/db";

const write = vi.hoisted(() => ({ hang: false, slow: false }));

vi.mock("@llmgateway/db", async (importOriginal) => {
	const original = await importOriginal<typeof DbModule>();
	return {
		...original,
		upsertSignInRecords: async (
			...args: Parameters<typeof original.upsertSignInRecords>
		) => {
			if (write.hang) {
				// Longer than the sign-in waits.
				await new Promise((resolve) => setTimeout(resolve, 3000));
			}
			if (write.slow) {
				// A slow database: each write holds a pooled connection.
				await original.db.execute(original.sql`select pg_sleep(0.5)`);
			}
			return await original.upsertSignInRecords(...args);
		},
	};
});

describe("sign-in record write", () => {
	beforeEach(async () => {
		await createTestUser();
	});

	afterEach(async () => {
		write.hang = false;
		write.slow = false;
		await drainSignInRecords();
		await deleteAll();
	});

	it("never holds a sign-in longer than its timeout", async () => {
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
		expect(Date.now() - started).toBeLessThan(SIGN_IN_RECORD_TIMEOUT_MS + 3000);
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
		await drainSignInRecords();
		const records = await db.query.signInRecord.findMany({
			where: { userId: { eq: "test-user-id" } },
			columns: { ipAddress: true },
		});
		const recorded = records
			.map((r) => r.ipAddress)
			.filter((ip) => ip.startsWith("198.18.200."));
		expect(new Set(recorded)).toEqual(new Set(ips));
	}, 60_000);
});
