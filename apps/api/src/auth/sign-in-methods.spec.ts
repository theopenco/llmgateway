import { getOAuthState } from "better-auth/api";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createUnverifiedUser,
	returnFromCompany,
} from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";

import { db, sql, tables } from "@llmgateway/db";

import type * as BetterAuthApi from "better-auth/api";

// Hoisted above the imports: the auth config reads it at module load.
vi.hoisted(() => {
	process.env.HOSTED = "true";
});

// Only our code reads the state through this; the SSO package keeps its own.
vi.mock("better-auth/api", async (importOriginal) => {
	const original = await importOriginal<typeof BetterAuthApi>();
	return { ...original, getOAuthState: vi.fn(original.getOAuthState) };
});

const userId = "erin";
const address = "erin@company.example";
const orgId = "company-org";
const providerId = `${orgId}-sso`;

/** Changes the account's logins once the session of a sign-in is stored. */
async function whenSessionStarts(...statements: string[]) {
	await db.execute(
		sql.raw(`create or replace function change_logins() returns trigger
			language plpgsql as $$ begin ${statements.join(" ")} return new; end $$`),
	);
	await db.execute(sql`create trigger change_logins after insert on session
		for each row execute function change_logins()`);
}

const removeLogin = `delete from account
	where user_id = '${userId}' and provider_id = '${providerId}';`;
const linkAnotherLogin = `insert into account
	(id, created_at, updated_at, account_id, provider_id, user_id)
	values ('google-erin', now(), now(), 'google-erin', 'google', '${userId}');`;

async function expectSession(response: Response) {
	expect(response.headers.get("location")).toBe("/dashboard");
	expect(await db.query.session.findMany({ where: { userId } })).toHaveLength(
		1,
	);
}

async function expectNoSession(response: Response) {
	expect(await db.query.session.findMany({ where: { userId } })).toEqual([]);
	expect(
		response.headers
			.getSetCookie()
			.filter((cookie) => /session_token=[^;]/.test(cookie)),
	).toEqual([]);
}

beforeEach(async () => {
	await db.insert(tables.organization).values({
		id: orgId,
		name: "Company",
		billingEmail: "billing@example.com",
		plan: "enterprise",
		enterpriseFeatures: ["sso"],
	});
	await createUnverifiedUser(userId, address);
	await db
		.insert(tables.account)
		.values({ userId, providerId, accountId: address });
});

afterEach(async () => {
	await db.execute(sql`drop function if exists change_logins cascade`);
	await deleteAll();
});

describe.each([
	["the shared callback address", true],
	["the callback address of the connection", false],
])("an SSO sign-in on %s", (_name, sharedPath) => {
	test("starts a session with the login of its connection", async () => {
		await expectSession(
			await returnFromCompany(address, orgId, { sharedPath }),
		);
	});

	test("starts none when that login is gone", async () => {
		await whenSessionStarts(removeLogin);
		await expectNoSession(
			await returnFromCompany(address, orgId, { sharedPath }),
		);
	});

	test("starts none when that login is gone and another one is linked", async () => {
		await whenSessionStarts(removeLogin, linkAnotherLogin);
		await expectNoSession(
			await returnFromCompany(address, orgId, { sharedPath }),
		);
	});
});

describe("a sign-in state without a connection", () => {
	beforeEach(() => {
		vi.mocked(getOAuthState).mockResolvedValue({
			callbackURL: "/dashboard",
			codeVerifier: "",
			expiresAt: Date.now() + 60_000,
		});
	});

	afterEach(() => {
		vi.mocked(getOAuthState).mockReset();
	});

	test("starts no session on the shared callback address", async () => {
		await expectNoSession(
			await returnFromCompany(address, orgId, { sharedPath: true }),
		);
	});

	test("does not matter on the callback address of the connection", async () => {
		await expectSession(await returnFromCompany(address, orgId));
	});
});
