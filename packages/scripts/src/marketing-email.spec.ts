import { afterEach, expect, test, vi } from "vitest";

import { db, inArray, tables } from "@llmgateway/db";

import { sendMarketingBatch } from "./marketing-email.js";

import type { Resend } from "resend";

const ACCOUNT = "script-sales.example";
const LEAD_EMAIL = "lead@script-lead.example";
const PROSPECT_EMAIL = "prospect@script-prospect.example";
const ORG = "script-spec-enterprise";
const TRIAL = "script-spec-trial";

afterEach(async () => {
	await db
		.delete(tables.growthProspect)
		.where(inArray(tables.growthProspect.contactEmail, [PROSPECT_EMAIL]));
	await db
		.delete(tables.enterpriseContactSubmission)
		.where(inArray(tables.enterpriseContactSubmission.email, [LEAD_EMAIL]));
	await db
		.delete(tables.crmAccount)
		.where(inArray(tables.crmAccount.id, [ACCOUNT]));
	await db
		.delete(tables.userOrganization)
		.where(inArray(tables.userOrganization.organizationId, [ORG, TRIAL]));
	await db
		.delete(tables.organization)
		.where(inArray(tables.organization.id, [ORG, TRIAL]));
	await db.delete(tables.user).where(inArray(tables.user.id, [ORG, TRIAL]));
});

test("a bulk script never emails someone sales is talking to", async () => {
	await db.insert(tables.crmAccount).values({ id: ACCOUNT, manual: true });
	await db
		.insert(tables.crmContact)
		.values({ accountId: ACCOUNT, email: "buyer@script-sales.example" });
	await db.insert(tables.enterpriseContactSubmission).values({
		name: "Lead",
		email: LEAD_EMAIL,
		country: "DE",
		size: "10",
		message: "Hi",
	});
	await db.insert(tables.growthProspect).values({
		channel: "cold_email",
		name: "Prospect",
		contactEmail: PROSPECT_EMAIL,
	});
	// Accounts the CRM derives with no CRM row: an enterprise customer and a
	// running enterprise trial, with free-mail members.
	for (const [id, member, extra] of [
		[ORG, "script.founder@gmail.com", { plan: "enterprise" as const }],
		[
			TRIAL,
			"trial.dev@outlook.com",
			{
				isTrialActive: true,
				trialEndDate: new Date(Date.now() + 86_400_000),
			},
		],
	] as const) {
		await db.insert(tables.user).values({
			id,
			name: id,
			email: member,
			emailVerified: true,
		});
		await db.insert(tables.organization).values({
			id,
			name: id,
			billingEmail: `billing@${id}.example`,
			...extra,
		});
		await db
			.insert(tables.userOrganization)
			.values({ userId: id, organizationId: id, role: "owner" });
	}
	const sent: string[] = [];
	const resend = {
		emails: {
			send: async (email: { to: string }) => {
				sent.push(email.to);
				return { data: { id: `e-${sent.length}` }, error: null };
			},
		},
	} as unknown as Resend;
	const result = await sendMarketingBatch(
		resend,
		[
			// A +tag variant of a CRM contact.
			"Buyer+promo@script-sales.example",
			// Anyone else at a CRM account's domain, or a subdomain of it.
			"cfo@script-sales.example",
			"ops@eu.script-sales.example",
			LEAD_EMAIL,
			// A colleague of an inbound lead.
			"cto@script-lead.example",
			PROSPECT_EMAIL,
			// Members and billing addresses of book-derived accounts.
			"scriptfounder+news@gmail.com",
			"trial.dev@outlook.com",
			`ap@${ORG}.example`,
			"user@script-user.example",
		].map((to) => ({ to, subject: "News", text: "Hello" })),
		0,
	);
	expect(sent).toEqual(["user@script-user.example"]);
	expect(result).toEqual({ sent: 1, failed: 0, skipped: 9 });
});

test("a bulk script names recipients by their place in the list only", async () => {
	const out = ["log", "error"].map((method) =>
		vi
			.spyOn(console, method as "log" | "error")
			.mockImplementation(() => undefined),
	);
	await db.insert(tables.growthProspect).values({
		channel: "cold_email",
		name: "Prospect",
		contactEmail: PROSPECT_EMAIL,
	});
	const resend = {
		emails: {
			send: async (email: { to: string }) =>
				email.to.startsWith("bad")
					? {
							data: null,
							error: {
								name: "validation_error",
								message: `Invalid to: ${email.to}`,
								statusCode: 422,
							},
						}
					: { data: { id: "e-1" }, error: null },
		},
	} as unknown as Resend;
	await sendMarketingBatch(
		resend,
		[PROSPECT_EMAIL, "bad@script-user.example", "user@script-user.example"].map(
			(to) => ({ to, subject: "News", text: "Hello" }),
		),
		0,
	);
	const lines = out.flatMap((spy) => spy.mock.calls.map((c) => c.join(" ")));
	vi.restoreAllMocks();
	expect(lines).toEqual([
		"Recipient 1 skipped: a sales contact",
		"Recipient 3 sent: e-1",
		"Recipient 2 failed: validation_error",
	]);
});
