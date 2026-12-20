import { db, inArray, sql, tables } from "@llmgateway/db";
import { mailboxDomains, mailboxKey } from "@llmgateway/shared/email-address";

type EmailColumn =
	| typeof tables.crmContact.email
	| typeof tables.growthProspect.contactEmail
	| typeof tables.enterpriseContactSubmission.email;

const domainOf = (column: EmailColumn) =>
	sql`split_part(lower(${column}), '@', 2)`;

/**
 * Why an address must not get a bulk script email: it belongs to someone
 * sales is talking to (a CRM contact or account, an inbound lead, a Growth
 * prospect). Those emails go through the CRM or Growth, where the send guard
 * runs; a script is not a way around it. Null when the address is fine.
 */
export async function salesContactReason(
	email: string,
): Promise<string | null> {
	const key = mailboxKey(email);
	const domains = mailboxDomains(key);
	const [contacts, prospects, leads, accounts] = await Promise.all([
		db
			.select({ email: tables.crmContact.email })
			.from(tables.crmContact)
			.where(inArray(domainOf(tables.crmContact.email), domains)),
		db
			.select({ email: tables.growthProspect.contactEmail })
			.from(tables.growthProspect)
			.where(inArray(domainOf(tables.growthProspect.contactEmail), domains)),
		db
			.select({ email: tables.enterpriseContactSubmission.email })
			.from(tables.enterpriseContactSubmission)
			.where(
				inArray(domainOf(tables.enterpriseContactSubmission.email), domains),
			),
		db
			.select({ id: tables.crmAccount.id })
			.from(tables.crmAccount)
			.where(inArray(tables.crmAccount.id, domains)),
	]);
	const same = (rows: { email: string | null }[]) =>
		rows.some((r) => !!r.email && mailboxKey(r.email) === key);
	if (same(contacts)) {
		return "a CRM contact; email them from the CRM";
	}
	if (same(leads)) {
		return "an enterprise lead; reply from the CRM";
	}
	if (same(prospects)) {
		return "a Growth prospect; email them from Growth";
	}
	if (accounts.length > 0) {
		return `at ${accounts[0]!.id}, a CRM account; email them from the CRM`;
	}
	return null;
}
