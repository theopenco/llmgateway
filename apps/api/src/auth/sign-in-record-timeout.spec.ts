import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	MAX_PENDING_SIGN_IN_RECORDS,
	recordSignIn,
	SIGN_IN_RECORD_TIMEOUT_MS,
} from "@/lib/sign-in-record.js";
import { createTestUser, deleteAll } from "@/testing.js";

import type * as DbModule from "@llmgateway/db";

const write = vi.hoisted(() => ({ hang: false }));

vi.mock("@llmgateway/db", async (importOriginal) => {
	const original = await importOriginal<typeof DbModule>();
	return {
		...original,
		upsertSignInRecords: (
			...args: Parameters<typeof original.upsertSignInRecords>
		) =>
			write.hang
				? new Promise<never>(() => {})
				: original.upsertSignInRecords(...args),
	};
});

describe("sign-in record write", () => {
	beforeEach(async () => {
		await createTestUser();
	});

	afterEach(async () => {
		write.hang = false;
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

	it("skips the write once too many are in flight", async () => {
		write.hang = true;
		const input = { userId: "x", ipAddress: "203.0.113.78", userAgent: null };
		const waiting = Array.from({ length: MAX_PENDING_SIGN_IN_RECORDS }, () =>
			recordSignIn(input),
		);
		const started = Date.now();
		await recordSignIn(input);
		expect(Date.now() - started).toBeLessThan(SIGN_IN_RECORD_TIMEOUT_MS / 2);
		await Promise.all(waiting);
	}, 15_000);
});
