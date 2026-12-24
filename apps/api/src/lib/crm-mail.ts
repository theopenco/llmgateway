import {
	type CrmIntegrationRow,
	GMAIL_SENT_REF,
	type MailAddress,
} from "@/lib/crm-integrations.js";

import { db, tables } from "@llmgateway/db";

/** Shown when an email went out but its CRM feed entry could not be saved. */
export const SENT_NOT_LOGGED =
	"The email was sent, but it could not be added to the CRM feed. Do not send it again; add a note to the account instead.";

export function canUseMailbox(row: CrmIntegrationRow, userId: string): boolean {
	return row.shared || row.userId === userId;
}

/**
 * The mailbox sales email goes out from when none is picked: the shared inbox
 * outreach replies land in (GROWTH_REPLY_TO), else the oldest shared one.
 */
export async function defaultSalesMailbox(): Promise<CrmIntegrationRow | null> {
	const rows = await db.query.crmIntegration.findMany({
		where: { provider: "gmail", shared: true },
	});
	rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
	const replyTo = process.env.GROWTH_REPLY_TO?.trim().toLowerCase();
	return (
		rows.find((r) => r.accountEmail.toLowerCase() === replyTo) ??
		rows[0] ??
		null
	);
}

/** The address the contact form speaks for. */
export const CONTACT_ADDRESS = "contact@llmgateway.io";

/** The shared contact@ inbox, or null when it is not connected and shared. */
export async function contactMailbox(): Promise<CrmIntegrationRow | null> {
	const rows = await db.query.crmIntegration.findMany({
		where: { provider: "gmail", shared: true },
	});
	return (
		rows.find((r) => r.accountEmail.toLowerCase() === CONTACT_ADDRESS) ?? null
	);
}

/**
 * The addresses on the first line of an activity `logCrmMail` wrote. The row
 * itself has room for one contact only.
 */
export function mailedAddresses(firstLine: string): string[] {
	const list = firstLine.slice(firstLine.indexOf(" to ") + " to ".length);
	return list.split(/[\s,]+/).filter((word) => word.includes("@"));
}

/** Logs mail sent from a CRM mailbox on the account's activity feed. */
export async function logCrmMail(input: {
	accountId: string;
	mailbox: string;
	messageId: string;
	to: MailAddress[];
	cc?: MailAddress[];
	subject: string;
	text: string;
	reply: boolean;
	authorEmail: string | null;
}) {
	const to = input.to.map((a) => a.email).join(", ");
	const cc = (input.cc ?? []).map((a) => a.email).join(", ");
	await db
		.insert(tables.crmAccount)
		.values({ id: input.accountId })
		.onConflictDoNothing();
	const [activity] = await db
		.insert(tables.crmActivity)
		.values({
			accountId: input.accountId,
			kind: "email",
			subject: input.subject,
			body: `${input.reply ? "Replied" : "Sent"} from ${input.mailbox} to ${to}${cc && `, cc ${cc}`}\n\n${input.text}`,
			contactEmail: input.to[0]?.email ?? null,
			authorEmail: input.authorEmail,
			externalRef: `${GMAIL_SENT_REF}${input.messageId}`,
		})
		.returning();
	return activity!;
}
