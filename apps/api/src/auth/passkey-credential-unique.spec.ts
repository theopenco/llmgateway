import { afterEach, beforeEach, expect, test } from "vitest";

import { app } from "@/index.js";
import { registerPasskey } from "@/testing-sign-in-methods.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

let owner: string;

beforeEach(async () => {
	owner = await createTestUser();
	const account = await db.query.account.findFirst({
		where: { userId: "test-user-id" },
	});
	await db.insert(tables.user).values({
		id: "other-user-id",
		name: "Other User",
		email: "other@example.com",
		emailVerified: true,
	});
	await db.insert(tables.account).values({
		providerId: "credential",
		accountId: "other-user-id",
		userId: "other-user-id",
		password: account?.password,
	});
});

afterEach(async () => {
	await deleteAll();
});

test("a credential ID registered to one account cannot be added to another", async () => {
	expect((await registerPasskey(owner)).status).toBe(200);

	const signedIn = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			email: "other@example.com",
			password: "admin@example.com1A",
		}),
	});
	expect(signedIn.status).toBe(200);
	const other = signedIn.headers.get("set-cookie") ?? "";

	const duplicate = await registerPasskey(other);
	expect(duplicate.status).toBe(400);
	expect(
		(await db.query.passkey.findMany()).map((passkey) => passkey.userId),
	).toEqual(["test-user-id"]);
});
