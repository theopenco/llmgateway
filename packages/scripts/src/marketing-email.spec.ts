import { afterEach, expect, test } from "vitest";

import { db, inArray, tables } from "@llmgateway/db";

import { sendMarketingBatch } from "./marketing-email.js";

import type { Resend } from "resend";

const ACCOUNT = "script-sales.example";
const LEAD_EMAIL = "lead@script-lead.example";
const PROSPECT_EMAIL = "prospect@script-prospect.example";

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
			// Anyone else at a CRM account's domain.
			"cfo@script-sales.example",
			LEAD_EMAIL,
			PROSPECT_EMAIL,
			"user@script-user.example",
		].map((to) => ({ to, subject: "News", text: "Hello" })),
		0,
	);
	expect(sent).toEqual(["user@script-user.example"]);
	expect(result).toEqual({ sent: 1, failed: 0, skipped: 4 });
});
