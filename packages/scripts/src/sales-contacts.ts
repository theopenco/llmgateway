import { corporateDomain, loadCrmBook } from "@llmgateway/actions/crm";
import { db, tables } from "@llmgateway/db";
import { mailboxKey } from "@llmgateway/shared/email-address";

/**
 * Everyone sales is talking to, from the same book the CRM shows (enterprise
 * orgs and running trials with their members and billing addresses, inbound
 * leads, hand-added accounts) plus every CRM row, contact, inquiry and Growth
 * prospect. Load it once per batch.
 */
export interface SalesAudience {
	// Mailbox keys (see mailboxKey) of known people, with why they are known.
	people: Map<string, string>;
	// Company domains; subdomains count as the same company.
	domains: Map<string, string>;
}

export async function loadSalesAudience(
	now: Date = new Date(),
): Promise<SalesAudience> {
	const [book, accounts, contacts, inquiries, prospects] = await Promise.all([
		loadCrmBook(now),
		db.select({ id: tables.crmAccount.id }).from(tables.crmAccount),
		db.select({ email: tables.crmContact.email }).from(tables.crmContact),
		db
			.select({ email: tables.enterpriseContactSubmission.email })
			.from(tables.enterpriseContactSubmission),
		db
			.select({ email: tables.growthProspect.contactEmail })
			.from(tables.growthProspect),
	]);
	const people = new Map<string, string>();
	const domains = new Map<string, string>();
	const person = (email: string | null | undefined, why: string) => {
		if (email?.includes("@") && !people.has(mailboxKey(email))) {
			people.set(mailboxKey(email), why);
		}
	};
	const company = (domain: string | null | undefined, why: string) => {
		if (domain && !domains.has(domain)) {
			domains.set(domain, why);
		}
	};
	for (const entry of book.values()) {
		const why = `at ${entry.crm?.displayName ?? entry.id}, a CRM account; email them from the CRM`;
		company(entry.domain, why);
		for (const m of entry.members) {
			person(m.email, why);
		}
		for (const o of entry.orgs) {
			person(o.billingEmail, why);
			company(corporateDomain(o.billingEmail), why);
		}
		for (const l of entry.leads) {
			person(l.email, "an enterprise lead; reply from the CRM");
		}
	}
	for (const a of accounts) {
		if (!a.id.includes(":")) {
			company(a.id, `at ${a.id}, a CRM account; email them from the CRM`);
		}
	}
	for (const ct of contacts) {
		person(ct.email, "a CRM contact; email them from the CRM");
	}
	for (const i of inquiries) {
		person(i.email, "an enterprise lead; reply from the CRM");
		company(
			corporateDomain(i.email),
			"at the company of an enterprise lead; email them from the CRM",
		);
	}
	for (const p of prospects) {
		person(p.email, "a Growth prospect; email them from Growth");
	}
	return { people, domains };
}

/**
 * Why an address must not get a bulk script email: it belongs to someone
 * sales is talking to. Those emails go through the CRM or Growth, where the
 * send guard runs; a script is not a way around it. Null when it is fine.
 */
export function salesContactReason(
	email: string,
	audience: SalesAudience,
): string | null {
	const person = audience.people.get(mailboxKey(email));
	if (person) {
		return person;
	}
	for (
		let d = corporateDomain(email);
		d?.includes(".");
		d = d.slice(d.indexOf(".") + 1)
	) {
		const company = audience.domains.get(d);
		if (company) {
			return company;
		}
	}
	return null;
}
