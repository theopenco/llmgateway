import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser } from "@/testing.js";

import { and, db, eq, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

const COMPANY_ID = "billing-spec-company";
const OTHER_COMPANY_ID = "billing-spec-other-company";
const BILLING_PATH = `/airside/companies/${COMPANY_ID}/billing-details`;
const ACCOUNT_NUMBER = "000123456789";
const IBAN = "DE89370400440532013000";

const base = {
	legalName: "Example Carrier Inc.",
	addressLine1: "1 Example Street",
	addressLine2: "Suite 2",
	city: "Springfield",
	state: "IL",
	postalCode: "62701",
	country: "US",
	accountHolderName: "Example Carrier Inc.",
	bankName: "Example Bank",
};
const ach = {
	...base,
	paymentMethod: "ach",
	bankLocation: "us",
	accountType: "checking",
	routingNumber: "110000000",
};
const usWire = {
	...base,
	paymentMethod: "wire",
	bankLocation: "us",
	routingNumber: "110000000",
};
const internationalWire = {
	...base,
	paymentMethod: "wire",
	bankLocation: "international",
	swiftBic: "ABCDDEFFXXX",
	bankAddress: "2 Example Allee, Berlin",
	intermediaryBankName: "Example Correspondent",
	intermediarySwiftBic: "ABCDUSFF",
};

/** Resolves once another session of this database waits for a lock. */
async function waitForBlockedSession() {
	await vi.waitFor(
		async () => {
			const blocked = await db
				.select({ pid: sql<number>`pid` })
				.from(sql`pg_stat_activity`)
				.where(sql`datname = current_database() AND wait_event_type = 'Lock'`);
			expect(blocked.length).toBeGreaterThan(0);
		},
		{ timeout: 15_000, interval: 20 },
	);
}

async function createUser(name: string) {
	const id = `billing-spec-${name}`;
	const email = `${name}@billing-spec.example`;
	await db.insert(tables.user).values({ id, name, email, emailVerified: true });
	await db.insert(tables.account).values({
		id: `${id}-account`,
		providerId: "credential",
		accountId: id,
		userId: id,
		password:
			"c11ef27a7f9264be08db228ebb650888:a4d985a9c6bd98608237fd507534424950aa7fc255930d972242b81cbe78594f8568feb0d067e95ddf7be242ad3e9d013f695f4414fce68bfff091079f1dc460",
	});
	const response = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email, password: "admin@example.com1A" }),
	});
	expect(response.status).toBe(200);
	return { id, email, cookie: response.headers.get("set-cookie")! };
}

type User = Awaited<ReturnType<typeof createUser>>;

describe("Airside billing details", () => {
	let adminCookie: string;
	let owner: User;
	let member: User;
	let outsider: User;

	const call = (
		cookie: string | undefined,
		path: string,
		method = "GET",
		body?: unknown,
	) =>
		app.request(path, {
			method,
			headers: {
				...(cookie ? { Cookie: cookie } : {}),
				"Content-Type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const storedRow = (companyId = COMPANY_ID) =>
		db.query.providerCompanyBillingDetails.findFirst({
			where: { providerCompanyId: { eq: companyId } },
		});
	const storedVersion = async (companyId = COMPANY_ID) =>
		(await storedRow(companyId))?.updatedAt.toISOString() ?? null;
	const save = async (cookie: string, body: object) =>
		await call(cookie, BILLING_PATH, "PUT", {
			expectedUpdatedAt: await storedVersion(),
			...body,
		});
	const reveal = async (cookie: string, companyId = COMPANY_ID) =>
		await call(
			cookie,
			`/admin/airside/billing-details/${companyId}/reveal`,
			"POST",
			{ updatedAt: (await storedVersion(companyId)) ?? "" },
		);

	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "");
		vi.stubEnv("ADMIN_VIEWER_EMAILS", "");
		adminCookie = await createTestUser();
		owner = await createUser("owner");
		member = await createUser("member");
		outsider = await createUser("outsider");
		await db.insert(tables.providerCompany).values([
			{ id: COMPANY_ID, name: "Billing Spec Co" },
			{ id: OTHER_COMPANY_ID, name: "Other Co" },
		]);
		await db.insert(tables.providerCompanyMember).values([
			{ providerCompanyId: COMPANY_ID, userId: owner.id, role: "owner" },
			{ providerCompanyId: COMPANY_ID, userId: member.id, role: "member" },
			{
				providerCompanyId: OTHER_COMPANY_ID,
				userId: outsider.id,
				role: "owner",
			},
		]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await db
			.delete(tables.providerCompany)
			.where(eq(tables.providerCompany.id, COMPANY_ID));
		await db
			.delete(tables.providerCompany)
			.where(eq(tables.providerCompany.id, OTHER_COMPANY_ID));
	});

	test("an owner saves ACH details; only the last 4 come back and the number is encrypted", async () => {
		const empty = await call(owner.cookie, BILLING_PATH);
		expect(await empty.json()).toEqual({ billingDetails: null });

		const saved = await save(owner.cookie, {
			...ach,
			accountNumber: "0001 2345-6789",
		});
		expect(saved.status).toBe(200);
		const savedText = await saved.text();
		expect(savedText).not.toContain(ACCOUNT_NUMBER);
		expect(JSON.parse(savedText).billingDetails).toMatchObject({
			...ach,
			accountNumberKind: "account_number",
			accountNumberLast4: "6789",
			swiftBic: null,
		});

		const read = await call(owner.cookie, BILLING_PATH);
		expect(read.headers.get("cache-control")).toBe("private, no-store");
		const readText = await read.text();
		expect(readText).not.toContain(ACCOUNT_NUMBER);
		expect(readText).not.toContain("Ciphertext");

		const row = await storedRow();
		expect(JSON.stringify(row)).not.toContain(ACCOUNT_NUMBER);
		expect(row?.accountNumberCiphertext.startsWith("llmgw:v2:")).toBe(true);
		expect(row?.updatedBy).toBe(owner.id);
	});

	test("editing without the number keeps it, also from ACH to a US wire", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const before = await storedRow();

		const edited = await save(owner.cookie, {
			...usWire,
			legalName: "Renamed Carrier Inc.",
		});
		expect(edited.status).toBe(200);
		expect((await edited.json()).billingDetails).toMatchObject({
			legalName: "Renamed Carrier Inc.",
			paymentMethod: "wire",
			accountType: null,
			accountNumberLast4: "6789",
		});
		const after = await storedRow();
		expect(after?.accountNumberCiphertext).toBe(
			before?.accountNumberCiphertext,
		);
		expect(after!.updatedAt.getTime()).toBeGreaterThan(
			before!.updatedAt.getTime(),
		);

		const revealed = await reveal(adminCookie);
		expect((await revealed.json()).accountNumber).toBe(ACCOUNT_NUMBER);
	});

	const otherRouting = { routingNumber: "120000003" };
	const otherSwift = { swiftBic: "ABCDFRPP" };
	test.each([
		["ACH", "a US wire of another bank", ach, { ...usWire, ...otherRouting }],
		["a US wire", "ACH of another bank", usWire, { ...ach, ...otherRouting }],
		["ACH", "a non-US wire", ach, internationalWire],
		["a US wire", "a non-US wire", usWire, internationalWire],
		["a non-US wire", "ACH", internationalWire, ach],
		["a non-US wire", "a US wire", internationalWire, usWire],
		["ACH", "ACH of another bank", ach, { ...ach, ...otherRouting }],
		[
			"a non-US wire",
			"a non-US wire of another bank",
			internationalWire,
			{ ...internationalWire, ...otherSwift },
		],
	])(
		"moving from %s to %s needs the new number",
		async (_from, _to, before, after) => {
			await save(owner.cookie, { ...before, accountNumber: ACCOUNT_NUMBER });
			const stored = await storedRow();
			const kept = await save(owner.cookie, after);
			expect(kept.status).toBe(400);
			expect(await storedRow()).toEqual(stored);

			const typed = await save(owner.cookie, {
				...after,
				accountNumber: "000987654321",
			});
			expect(typed.status).toBe(200);
			expect((await (await reveal(adminCookie)).json()).accountNumber).toBe(
				"000987654321",
			);
		},
	);

	test("a save waiting while ownership moves away is refused", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const stored = await storedRow();
		// Wrapped: awaiting it inside the transaction would deadlock.
		const late = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`airside-billing-details:${COMPANY_ID}`}))`,
			);
			const response = save(owner.cookie, {
				...ach,
				accountNumber: "000987654321",
			});
			await waitForBlockedSession();
			const transfer = await call(
				adminCookie,
				`/admin/airside/companies/${COMPANY_ID}/owner`,
				"PUT",
				{ email: member.email },
			);
			expect(transfer.status).toBe(200);
			return { response };
		});
		expect((await late.response).status).toBe(403);
		expect(await storedRow()).toEqual(stored);
	});

	test("a save meeting an uncommitted transfer waits for it and is refused", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const stored = await storedRow();
		const late = await db.transaction(async (tx) => {
			await tx
				.update(tables.providerCompanyMember)
				.set({ role: "member" })
				.where(
					and(
						eq(tables.providerCompanyMember.providerCompanyId, COMPANY_ID),
						eq(tables.providerCompanyMember.userId, owner.id),
					),
				);
			const response = save(owner.cookie, {
				...ach,
				legalName: "Late Edit Inc.",
			});
			await waitForBlockedSession();
			return { response };
		});
		expect((await late.response).status).toBe(403);
		expect(await storedRow()).toEqual(stored);
	});

	test("an edit that started from an older record is refused", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const opened = await storedVersion();
		await save(owner.cookie, {
			...ach,
			bankName: "Second Example Bank",
			accountNumber: "000987654321",
		});

		const stale = await save(owner.cookie, {
			...ach,
			expectedUpdatedAt: opened,
			legalName: "Renamed Carrier Inc.",
		});
		expect(stale.status).toBe(409);
		const firstTime = await save(owner.cookie, {
			...ach,
			expectedUpdatedAt: null,
			accountNumber: ACCOUNT_NUMBER,
		});
		expect(firstTime.status).toBe(409);
		expect(await storedRow()).toMatchObject({
			bankName: "Second Example Bank",
			accountNumberLast4: "4321",
		});
	});

	test("a reveal is refused when the details changed since they were loaded", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const loaded = await storedVersion();
		await save(owner.cookie, { ...usWire, accountNumber: "000987654321" });
		const response = await call(
			adminCookie,
			`/admin/airside/billing-details/${COMPANY_ID}/reveal`,
			"POST",
			{ updatedAt: loaded },
		);
		expect(response.status).toBe(409);
		expect(await response.text()).not.toContain("000987654321");
		expect(await db.select().from(tables.platformAuditLog)).toEqual([]);
	});

	test("a masked value is never stored as the number", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		for (const accountNumber of ["•••• 6789", "XXXX6789", "**** 56789"]) {
			expect((await save(owner.cookie, { ...ach, accountNumber })).status).toBe(
				400,
			);
			expect(
				(await save(owner.cookie, { ...internationalWire, accountNumber }))
					.status,
			).toBe(400);
		}
		const revealed = await reveal(adminCookie);
		expect((await revealed.json()).accountNumber).toBe(ACCOUNT_NUMBER);
	});

	test("an international wire needs its own account identifier", async () => {
		expect((await save(owner.cookie, internationalWire)).status).toBe(400);
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const missing = await save(owner.cookie, internationalWire);
		expect(missing.status).toBe(400);
		expect((await missing.json()).message).toBe(
			"Enter the account number or IBAN of this bank account.",
		);
		expect((await storedRow())?.paymentMethod).toBe("ach");

		const saved = await save(owner.cookie, {
			...internationalWire,
			iban: IBAN,
		});
		expect(saved.status).toBe(200);
		expect((await saved.json()).billingDetails).toMatchObject({
			...internationalWire,
			routingNumber: null,
			accountType: null,
			accountNumberKind: "iban",
			accountNumberLast4: "3000",
		});
	});

	test.each([
		["ACH checksum", { ...ach, routingNumber: "110000001" }],
		["ACH account type", { ...ach, accountType: null }],
		["US wire routing number", { ...usWire, routingNumber: "" }],
		["SWIFT/BIC", { ...internationalWire, swiftBic: "NOPE" }],
		["bank address", { ...internationalWire, bankAddress: "" }],
		["unknown field", { ...ach, accountNumberLast4: "1234" }],
	])("refuses a bad %s without echoing the number", async (_, input) => {
		const response = await save(owner.cookie, {
			...input,
			accountNumber: ACCOUNT_NUMBER,
		});
		expect(response.status).toBe(400);
		expect(await response.text()).not.toContain(ACCOUNT_NUMBER);
		expect(await storedRow()).toBeUndefined();
	});

	test("refuses an IBAN with wrong check digits", async () => {
		const typo = IBAN.replace("DE89", "DE88");
		const response = await save(owner.cookie, {
			...internationalWire,
			iban: typo,
		});
		expect(response.status).toBe(400);
		expect(await response.text()).not.toContain(typo);
	});

	test("members only learn whether details are on file", async () => {
		const onFile = async () => {
			const response = await call(member.cookie, "/airside/companies");
			const text = await response.text();
			expect(text).not.toContain("6789");
			return JSON.parse(text).companies[0].billingDetailsOnFile;
		};
		expect(await onFile()).toBe(false);
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		expect(await onFile()).toBe(true);

		expect((await call(member.cookie, BILLING_PATH)).status).toBe(403);
		expect((await save(member.cookie, ach)).status).toBe(403);
	});

	test("other companies and signed-out callers are refused", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		expect((await call(outsider.cookie, BILLING_PATH)).status).toBe(404);
		expect((await save(outsider.cookie, ach)).status).toBe(404);
		expect((await call(undefined, BILLING_PATH)).status).toBe(401);
		const own = await call(
			outsider.cookie,
			`/airside/companies/${OTHER_COMPANY_ID}/billing-details`,
		);
		expect(await own.json()).toEqual({ billingDetails: null });
	});

	test("a ciphertext copied to another company does not decrypt", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const { id: _id, ...row } = (await storedRow())!;
		await db
			.insert(tables.providerCompanyBillingDetails)
			.values({ ...row, providerCompanyId: OTHER_COMPANY_ID });
		vi.spyOn(logger, "error").mockImplementation(() => {});
		const response = await reveal(adminCookie, OTHER_COMPANY_ID);
		expect(response.status).toBe(500);
		expect(await response.text()).not.toContain(ACCOUNT_NUMBER);
	});

	test("an ownership transfer keeps the record and who changed it", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const transfer = await call(
			adminCookie,
			`/admin/airside/companies/${COMPANY_ID}/owner`,
			"PUT",
			{ email: member.email },
		);
		expect(transfer.status).toBe(200);
		expect((await call(owner.cookie, BILLING_PATH)).status).toBe(403);
		expect((await call(member.cookie, BILLING_PATH)).status).toBe(200);

		const list = await call(adminCookie, "/admin/airside/billing-details");
		expect((await list.json()).billingDetails[0].updatedByEmail).toBe(
			owner.email,
		);
	});

	test("admins see masked details; a reveal is recorded without the number", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const list = await call(adminCookie, "/admin/airside/billing-details");
		expect(list.status).toBe(200);
		const listText = await list.text();
		expect(listText).not.toContain(ACCOUNT_NUMBER);
		expect(JSON.parse(listText).billingDetails).toEqual([
			expect.objectContaining({
				...ach,
				company: { id: COMPANY_ID, name: "Billing Spec Co" },
				accountNumberLast4: "6789",
				updatedByEmail: owner.email,
			}),
		]);

		const revealed = await reveal(adminCookie);
		expect(revealed.headers.get("cache-control")).toBe("private, no-store");
		expect(await revealed.json()).toEqual({
			accountNumber: ACCOUNT_NUMBER,
			accountNumberKind: "account_number",
		});
		const audit = await db.select().from(tables.platformAuditLog);
		expect(audit).toEqual([
			expect.objectContaining({
				action: "airside_billing_details.reveal",
				userId: "test-user-id",
				metadata: {
					actorEmail: "admin@example.com",
					providerCompanyId: COMPANY_ID,
				},
			}),
		]);

		const missing = await reveal(adminCookie, OTHER_COMPANY_ID);
		expect(missing.status).toBe(404);
	});

	test("only full-access admins reveal; support sees nothing, viewers the masked list", async () => {
		await save(owner.cookie, { ...ach, accountNumber: ACCOUNT_NUMBER });
		const statuses = async () => [
			(await call(outsider.cookie, "/admin/airside/billing-details")).status,
			(await reveal(outsider.cookie)).status,
		];
		expect(await statuses()).toEqual([403, 403]);
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", outsider.email);
		expect(await statuses()).toEqual([403, 403]);
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "");
		vi.stubEnv("ADMIN_VIEWER_EMAILS", outsider.email);
		expect(await statuses()).toEqual([200, 403]);
		expect(await db.select().from(tables.platformAuditLog)).toEqual([]);
	});
});
