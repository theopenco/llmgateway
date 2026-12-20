import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	GMAIL_INBOUND_REF,
	isOwnAddress,
	listGmailThreads,
} from "@/lib/crm-integrations.js";
import {
	type CrmAccountPerson,
	type CrmAccountRow,
	type CrmBookEntry,
	corporateDomain,
	derivedStage,
	isFreeMailDomain,
	loadAccountPeople,
	loadCrmBook,
	resolveAccountIdForEmail,
	segmentOf,
} from "@/lib/crm.js";

import {
	and,
	type CrmStage,
	db,
	eq,
	inArray,
	or,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/**
 * Send guard: checks run before any outreach or CRM email to a known contact,
 * so a batch never mails a company that said no, a thread that moved on since
 * the draft was written, or someone a colleague emailed days ago.
 */

const DAY_MS = 86_400_000;
const DEFAULT_RECENT_CONTACT_DAYS = 3;
// Timestamps from Gmail and Postgres differ in precision.
const CLOCK_SLACK_MS = 1000;
const GMAIL_THREADS_CHECKED = 10;

export const SEND_BLOCKED_PREFIX = "Send blocked:";

/** Request fields every guarded send route accepts. */
export const sendGuardFields = {
	// When the newest message the draft was written against was sent or
	// received. Without it, the draft counts as based on our latest email.
	basedOnAt: z.string().datetime({ offset: true }).optional(),
	// Sends despite the guard; the reason is logged and noted on the account.
	override: z.object({ reason: z.string().trim().min(3).max(500) }).optional(),
};

export interface SendGuardOverride {
	reason: string;
}

/** Days after any email to a contact before the next one may go out. */
export function recentContactDays(): number {
	const raw = process.env.OUTREACH_RECENT_CONTACT_DAYS?.trim();
	const days = raw ? Number(raw) : Number.NaN;
	return Number.isInteger(days) && days >= 0
		? days
		: DEFAULT_RECENT_CONTACT_DAYS;
}

export interface OutreachAccount {
	id: string;
	name: string;
	stage: CrmStage | null;
	// Every address tied to the account, lowercased.
	emails: string[];
	// Corporate domain, which widens the mailbox search to colleagues.
	domain: string | null;
}

function domainOfKey(id: string): string | null {
	return id.includes(":") || isFreeMailDomain(id) ? null : id;
}

export function outreachAccountFromEntry(
	entry: CrmBookEntry,
	people: CrmAccountPerson[],
	now: Date = new Date(),
): OutreachAccount {
	return {
		id: entry.id,
		name: entry.crm?.displayName ?? entry.id,
		stage: entry.crm?.stage ?? derivedStage(segmentOf(entry, now)),
		emails: people.map((p) => p.email.toLowerCase()),
		domain: domainOfKey(entry.id),
	};
}

/**
 * The CRM account an address belongs to when sales already knows the company,
 * including accounts that dropped out of the active book (a lost deal, a
 * lapsed contract): sales has a history with those too.
 */
export async function resolveOutreachAccount(
	email: string,
	hintId?: string | null,
	now: Date = new Date(),
	loadedBook?: CrmBook,
): Promise<OutreachAccount | null> {
	const normalized = email.trim().toLowerCase();
	const book = loadedBook ?? (await loadCrmBook(now));
	const bookId =
		hintId && book.has(hintId)
			? hintId
			: await resolveAccountIdForEmail(normalized, book);
	if (bookId) {
		const entry = book.get(bookId)!;
		const account = outreachAccountFromEntry(
			entry,
			await loadAccountPeople(entry),
			now,
		);
		return {
			...account,
			emails: [...new Set([normalized, ...account.emails])],
		};
	}
	const contact = await db.query.crmContact.findFirst({
		where: { email: normalized },
		columns: { accountId: true },
	});
	let row: CrmAccountRow | undefined;
	for (const id of [hintId, contact?.accountId, corporateDomain(normalized)]) {
		if (id) {
			row = await db.query.crmAccount.findFirst({ where: { id } });
			if (row) {
				break;
			}
		}
	}
	if (!row) {
		return null;
	}
	const contacts = await db
		.select({ email: tables.crmContact.email })
		.from(tables.crmContact)
		.where(eq(tables.crmContact.accountId, row.id));
	return {
		id: row.id,
		name: row.displayName ?? row.id,
		stage: row.stage,
		emails: [
			...new Set([normalized, ...contacts.map((c) => c.email.toLowerCase())]),
		],
		domain: domainOfKey(row.id),
	};
}

export type CrmBook = Awaited<ReturnType<typeof loadCrmBook>>;

// Gmail search takes this many addresses per query (see gmailQueryFor).
const ADDRESSES_PER_GMAIL_SEARCH = 25;
const THREADS_PER_RECIPIENT = 5;

interface MailEvent {
	at: Date;
	direction: "in" | "out";
	// The other party's addresses.
	contacts: string[];
	where: string;
}

async function loadMailEvents(
	recipients: string[],
	account: OutreachAccount | null,
): Promise<{ events: MailEvent[]; problems: string[] }> {
	const addresses = [...new Set([...recipients, ...(account?.emails ?? [])])];
	const contactEmail = sql`lower(${tables.growthProspect.contactEmail})`;
	const activityEmail = sql`lower(${tables.crmActivity.contactEmail})`;
	const [touches, activities, integrations] = await Promise.all([
		db
			.select({
				at: tables.growthTouch.createdAt,
				kind: tables.growthTouch.kind,
				email: tables.growthProspect.contactEmail,
			})
			.from(tables.growthTouch)
			.innerJoin(
				tables.growthProspect,
				eq(tables.growthProspect.id, tables.growthTouch.prospectId),
			)
			.where(
				and(
					inArray(tables.growthTouch.kind, ["sent", "reply"]),
					inArray(contactEmail, addresses),
				),
			),
		db
			.select({
				at: tables.crmActivity.createdAt,
				ref: tables.crmActivity.externalRef,
				email: tables.crmActivity.contactEmail,
			})
			.from(tables.crmActivity)
			.where(
				and(
					eq(tables.crmActivity.kind, "email"),
					account
						? or(
								eq(tables.crmActivity.accountId, account.id),
								inArray(activityEmail, recipients),
							)
						: inArray(activityEmail, recipients),
				),
			),
		db.query.crmIntegration.findMany({ where: { provider: "gmail" } }),
	]);
	const events: MailEvent[] = [
		...touches.map((t): MailEvent => ({
			at: t.at,
			direction: t.kind === "reply" ? "in" : "out",
			contacts: t.email ? [t.email.toLowerCase()] : [],
			where: "Growth outreach",
		})),
		...activities.map((a): MailEvent => ({
			at: a.at,
			direction: a.ref?.startsWith(GMAIL_INBOUND_REF) ? "in" : "out",
			contacts: a.email ? [a.email.toLowerCase()] : [],
			where: "the CRM feed",
		})),
	];
	const problems: string[] = [];
	const mailboxes = new Set(
		integrations.map((row) => row.accountEmail.toLowerCase()),
	);
	await Promise.all(
		integrations.map(async (row) => {
			try {
				const seen = new Set<string>();
				// Each recipient alone, so their latest threads are never crowded
				// out; then the rest of the account and its domain.
				const searches: [string[], string | null, number][] = recipients.map(
					(email) => [[email], null, THREADS_PER_RECIPIENT],
				);
				const rest = addresses.filter((email) => !recipients.includes(email));
				for (let i = 0; i < rest.length; i += ADDRESSES_PER_GMAIL_SEARCH) {
					searches.push([
						rest.slice(i, i + ADDRESSES_PER_GMAIL_SEARCH),
						null,
						GMAIL_THREADS_CHECKED,
					]);
				}
				if (account?.domain) {
					searches.push([[], account.domain, GMAIL_THREADS_CHECKED]);
				}
				const found = await Promise.all(
					searches.map(([emails, domain, max]) =>
						listGmailThreads(row, emails, domain, max),
					),
				);
				for (const thread of found.flat()) {
					if (seen.has(thread.threadId)) {
						continue;
					}
					seen.add(thread.threadId);
					const outbound =
						!!thread.lastFrom && isOwnAddress(thread.lastFrom.email, mailboxes);
					events.push({
						at: new Date(thread.lastAt),
						direction: outbound ? "out" : "in",
						// A reply counts for its sender only; our email for everyone
						// on the thread.
						contacts:
							outbound || !thread.lastFrom
								? thread.participants
										.map((p) => p.email)
										.filter((email) => !isOwnAddress(email, mailboxes))
								: [thread.lastFrom.email],
						where: row.accountEmail,
					});
				}
			} catch (error) {
				// Unchecked mail could hide a reply, so it blocks the send.
				const message =
					error instanceof Error ? error.message : "Gmail request failed";
				logger.warn("Send guard could not check a CRM mailbox", {
					mailbox: row.accountEmail,
					error: message,
				});
				problems.push(
					`Could not check ${row.accountEmail} for recent mail (${message}).`,
				);
			}
		}),
	);
	return { events, problems };
}

function newest(events: MailEvent[]): MailEvent | undefined {
	return events.reduce<MailEvent | undefined>(
		(best, e) => (!best || e.at > best.at ? e : best),
		undefined,
	);
}

function who(event: MailEvent, recipients: string[]): string {
	return (
		event.contacts.find((c) => recipients.includes(c)) ??
		event.contacts[0] ??
		"this account"
	);
}

// "outreach" starts a conversation, "reply" answers inside an existing thread,
// "transactional" is account email from the admin dashboard.
export type SendPurpose = "outreach" | "reply" | "transactional";

export interface SendGuardInput {
	recipients: string[];
	account: OutreachAccount | null;
	purpose: SendPurpose;
	basedOnAt?: string;
	now?: Date;
}

/** Why a send must not go out; empty when it may. */
export async function sendGuardBlocks(
	input: SendGuardInput,
): Promise<string[]> {
	const now = input.now ?? new Date();
	const recipients = input.recipients.map((e) => e.trim().toLowerCase());
	const { account } = input;
	const blocks: string[] = [];
	if (account?.stage === "lost") {
		blocks.push(`${account.name} is marked lost in the CRM.`);
	} else if (account?.stage === "customer" && input.purpose === "outreach") {
		blocks.push(
			`${account.name} is already a customer; answer them in their existing thread.`,
		);
	}
	const { events, problems } = await loadMailEvents(recipients, account);
	blocks.push(...problems);
	const basis = input.basedOnAt
		? new Date(input.basedOnAt)
		: (newest(events.filter((e) => e.direction === "out"))?.at ?? null);
	const later = newest(
		events.filter((e) =>
			basis
				? e.at.getTime() > basis.getTime() + CLOCK_SLACK_MS
				: e.direction === "in",
		),
	);
	if (later) {
		const when = later.at.toISOString();
		blocks.push(
			later.direction === "in"
				? `${who(later, recipients)} wrote on ${when} (${later.where}), after the message this draft is based on. Read it and redraft.`
				: `${who(later, recipients)} was emailed on ${when} (${later.where}), after the message this draft is based on. Read it and redraft.`,
		);
	}
	const days = recentContactDays();
	const windowMs = days * DAY_MS;
	for (const recipient of days > 0 ? recipients : []) {
		const last = newest(events.filter((e) => e.contacts.includes(recipient)));
		// A contact who answered our last email may get a reply right away.
		if (
			last?.direction === "out" &&
			last !== later &&
			now.getTime() - last.at.getTime() < windowMs
		) {
			blocks.push(
				`${recipient} was emailed on ${last.at.toISOString()} (${last.where}); wait ${days} days between emails.`,
			);
		}
	}
	return blocks;
}

/**
 * Throws a 409 naming every reason a send is blocked. An override lets it
 * through and is logged, and noted on the CRM account when there is one.
 */
export async function enforceSendGuard(
	input: SendGuardInput & {
		override?: SendGuardOverride;
		actorEmail: string | null;
		channel: string;
	},
): Promise<void> {
	const blocks = await sendGuardBlocks(input);
	if (blocks.length === 0) {
		return;
	}
	if (!input.override) {
		throw new HTTPException(409, {
			message: `${SEND_BLOCKED_PREFIX} ${blocks.join(" ")} Send anyway only with an override and a reason.`,
		});
	}
	const { account, override, actorEmail, channel, recipients } = input;
	logger.warn("Outreach send guard overridden", {
		channel,
		actorEmail,
		recipients,
		accountId: account?.id ?? null,
		blocks,
		reason: override.reason,
	});
	if (account) {
		await db
			.insert(tables.crmAccount)
			.values({ id: account.id })
			.onConflictDoNothing();
		await db.insert(tables.crmActivity).values({
			accountId: account.id,
			kind: "note",
			subject: "Send guard overridden",
			body: `${actorEmail ?? "An admin"} overrode the send guard for an email to ${recipients.join(", ")} (${channel}).\n\nBlocked because:\n${blocks.map((b) => `- ${b}`).join("\n")}\n\nReason: ${override.reason}`,
			contactEmail: recipients[0]?.toLowerCase() ?? null,
			authorEmail: actorEmail,
		});
	}
}
