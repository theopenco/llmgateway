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

/** Logs mail sent from a CRM mailbox on the account's activity feed. */
export async function logCrmMail(input: {
	accountId: string;
	mailbox: string;
	messageId: string;
	to: MailAddress[];
	subject: string;
	text: string;
	reply: boolean;
	authorEmail: string | null;
}) {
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
			body: `${input.reply ? "Replied" : "Sent"} from ${input.mailbox} to ${input.to.map((a) => a.email).join(", ")}\n\n${input.text}`,
			contactEmail: input.to[0]?.email ?? null,
			authorEmail: input.authorEmail,
			externalRef: `${GMAIL_SENT_REF}${input.messageId}`,
		})
		.returning();
	return activity!;
}
