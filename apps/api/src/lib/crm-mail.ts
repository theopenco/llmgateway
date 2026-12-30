import { randomUUID } from "node:crypto";

import {
	type CrmIntegrationRow,
	GMAIL_SENT_REF,
	GmailSendUnconfirmedError,
	type MailAddress,
	type OutgoingMail,
	sendGmail,
	UNCONFIRMED_SENT_REF,
} from "@/lib/crm-integrations.js";
import { bareAddress } from "@/lib/growth-mail.js";
import { errorClass, withoutAddresses } from "@/lib/log-safe.js";

import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/** Shown when an email went out but its CRM feed entry could not be saved. */
export const SENT_NOT_LOGGED =
	"The email was sent, but it could not be added to the CRM feed. Do not send it again; add a note to the account instead.";

/** How many of its accounts got the note of an unclear send. */
type Noted = "all" | "some" | "none";

/** Added to an unclear send's message when a note of it could not be saved. */
export function notRecorded(
	where: string,
	noted: Exclude<Noted, "all"> = "none",
): string {
	const what =
		noted === "some"
			? "It was recorded for some of the accounts only"
			: "Nothing could be recorded about it";
	return ` ${what}, so do not send it again before you have checked ${where}.`;
}

export function canUseMailbox(row: CrmIntegrationRow, userId: string): boolean {
	return row.shared || row.userId === userId;
}

/** The address the contact form speaks for. */
export const CONTACT_ADDRESS = "contact@llmgateway.io";

/** The inbox outreach replies land in; sales email goes out from it. */
export function salesAddress(): string {
	return (
		bareAddress(process.env.GROWTH_REPLY_TO ?? "").toLowerCase() ||
		CONTACT_ADDRESS
	);
}

/**
 * The inbox of an address, or null when it is not connected and shared; never
 * another mailbox, which could be a colleague's.
 */
export async function sharedMailbox(
	address: string,
): Promise<CrmIntegrationRow | null> {
	const rows = await db.query.crmIntegration.findMany({
		where: { provider: "gmail", shared: true },
	});
	return rows.find((r) => r.accountEmail.toLowerCase() === address) ?? null;
}

/**
 * Notes an email that may have gone out on its accounts, so the send guard
 * counts it. "none" also when there is no account to note it on. Unless "all",
 * the caller adds `notRecorded` to its message.
 */
export async function noteUnconfirmedMail(input: {
	accountIds: string[];
	from: string;
	recipients: string[];
	subject: string;
	text: string;
	authorEmail: string | null;
}): Promise<Noted> {
	let saved = 0;
	for (const accountId of input.accountIds) {
		try {
			await db
				.insert(tables.crmAccount)
				.values({ id: accountId })
				.onConflictDoNothing();
			await db.insert(tables.crmActivity).values({
				accountId,
				kind: "email",
				subject: `Send not confirmed: ${input.subject}`,
				// The guard reads the addresses from the first line.
				body: `May have gone out from ${input.from} to ${input.recipients.join(", ")}\n\n${input.text}`,
				contactEmail: input.recipients[0]?.toLowerCase() ?? null,
				authorEmail: input.authorEmail,
				externalRef: `${UNCONFIRMED_SENT_REF}${randomUUID()}`,
			});
			saved++;
		} catch (error) {
			logger.error("Unconfirmed email could not be noted", {
				accountIds: [withoutAddresses(accountId)],
				error: errorClass(error),
			});
		}
	}
	if (saved === 0) {
		return "none";
	}
	return saved === input.accountIds.length ? "all" : "some";
}

/** Sends from a CRM mailbox and notes a send Gmail did not confirm. */
export async function sendCrmMail(
	mailbox: CrmIntegrationRow,
	mail: OutgoingMail,
	context: { accountId: string; authorEmail: string | null },
): Promise<{ id: string; threadId: string }> {
	try {
		return await sendGmail(mailbox, mail);
	} catch (error) {
		if (error instanceof GmailSendUnconfirmedError) {
			const noted = await noteUnconfirmedMail({
				accountIds: [context.accountId],
				from: mailbox.accountEmail,
				recipients: [...mail.to, ...mail.cc].map((a) => a.email),
				subject: mail.subject,
				text: mail.text,
				authorEmail: context.authorEmail,
			});
			if (noted !== "all") {
				throw new GmailSendUnconfirmedError(
					mailbox.accountEmail,
					notRecorded(`the Sent folder of ${mailbox.accountEmail}`, noted),
				);
			}
		}
		throw error;
	}
}

/**
 * The addresses on the first line of an activity `logCrmMail` or
 * `noteUnconfirmedMail` wrote. The row itself has room for one contact only.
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
