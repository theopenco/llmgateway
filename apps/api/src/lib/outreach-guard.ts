import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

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
} from "@llmgateway/actions/crm";
import { redisClient } from "@llmgateway/cache";
import {
	and,
	type CrmStage,
	db,
	eq,
	inArray,
	isEmailSuppressed,
	or,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";
import { mailboxDomains, mailboxKey } from "@llmgateway/shared/email-address";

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
const DRAFT_TOKEN_TTL_MS = 14 * DAY_MS;

export const SEND_BLOCKED_PREFIX = "Send blocked:";

/** Request fields every guarded send route accepts. */
export const sendGuardFields = {
	// Issued by the server with the compose view (issueDraftToken): the
	// newest mail that view showed, signed. Without it, the draft counts as
	// based on our latest email.
	draftToken: z.string().max(200).nullish(),
	// Sends despite the guard; the reason is logged and noted on the account.
	override: z.object({ reason: z.string().trim().min(3).max(500) }).optional(),
};

export interface SendGuardOverride {
	reason: string;
}

function draftSignature(
	scope: string,
	issuedAt: number,
	seenAt: number,
): Buffer {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(`outreach-draft:${scope}:${issuedAt}:${seenAt}`)
		.digest();
}

/**
 * A signed token for a compose view, bound to what it shows (`scope`), that
 * vouches for mail up to `seenAt`: the newest message, touch or inquiry the
 * view displayed. A view that showed no mail, or could not load all of it,
 * gets no token, so the guard falls back to our last email.
 */
export function issueDraftToken(
	scope: string,
	seenAt: Date | string | null | undefined,
	now: Date = new Date(),
): string | null {
	const seen = seenAt ? new Date(seenAt).getTime() : Number.NaN;
	if (!Number.isFinite(seen)) {
		return null;
	}
	const issuedAt = now.getTime();
	const shown = Math.min(seen, issuedAt);
	const signature = draftSignature(scope, issuedAt, shown);
	return `${issuedAt}.${shown}.${signature.toString("base64url")}`;
}

/** The newest mail a draft's view showed, from a token for one of `scopes`. */
export function draftSeenAtFromToken(
	token: string | null | undefined,
	scopes: string[],
	now: Date = new Date(),
): Date | null {
	return draftViewFromToken(token, scopes, now)?.seenAt ?? null;
}

/**
 * The view a token was issued for (`scope`) and the newest mail it showed.
 * The token vouches only for the people that view covered.
 */
export function draftViewFromToken(
	token: string | null | undefined,
	scopes: string[],
	now: Date = new Date(),
): { scope: string; seenAt: Date } | null {
	if (!token) {
		return null;
	}
	const [rawIssuedAt, rawSeenAt, signature] = token.split(".");
	const issuedAt = Number(rawIssuedAt);
	const seenAt = Number(rawSeenAt);
	const given = Buffer.from(signature ?? "", "base64url");
	const valid =
		Number.isSafeInteger(issuedAt) &&
		Number.isSafeInteger(seenAt) &&
		seenAt <= issuedAt &&
		issuedAt <= now.getTime() + CLOCK_SLACK_MS &&
		now.getTime() - issuedAt <= DRAFT_TOKEN_TTL_MS;
	const scope = valid
		? scopes.find((candidate) => {
				const expected = draftSignature(candidate, issuedAt, seenAt);
				return (
					given.length === expected.length && timingSafeEqual(given, expected)
				);
			})
		: undefined;
	if (!scope) {
		throw new HTTPException(400, {
			message:
				"This draft is too old or was not opened for this recipient. Reload and redraft.",
		});
	}
	return { scope, seenAt: new Date(seenAt) };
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

export type CrmBook = Awaited<ReturnType<typeof loadCrmBook>>;

type EmailColumn =
	| typeof tables.crmContact.email
	| typeof tables.growthTouch.contactEmail
	| typeof tables.crmActivity.contactEmail
	| typeof tables.growthProspect.contactEmail;

const emailDomain = (column: EmailColumn) =>
	sql`split_part(lower(${column}), '@', 2)`;

async function accountFromId(
	id: string,
	book: CrmBook,
	now: Date,
): Promise<OutreachAccount | null> {
	const entry = book.get(id);
	if (entry) {
		return outreachAccountFromEntry(entry, await loadAccountPeople(entry), now);
	}
	const row: CrmAccountRow | undefined = await db.query.crmAccount.findFirst({
		where: { id },
	});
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
		emails: contacts.map((c) => c.email.toLowerCase()),
		domain: domainOfKey(row.id),
	};
}

/**
 * Every CRM account an address belongs to: the hinted account (a prospect's
 * promoted account), the account the address resolves to, accounts with the
 * same mailbox as a contact (`jane+x@` is `jane@`), and accounts that dropped
 * out of the active book (a lost deal, a lapsed contract).
 */
export async function resolveOutreachAccounts(
	email: string,
	hintId?: string | null,
	now: Date = new Date(),
	loadedBook?: CrmBook,
): Promise<OutreachAccount[]> {
	const address = email.trim().toLowerCase();
	const key = mailboxKey(address);
	const book = loadedBook ?? (await loadCrmBook(now));
	const ids = new Set<string>();
	if (hintId) {
		ids.add(hintId);
	}
	for (const candidate of new Set([address, key])) {
		const id = await resolveAccountIdForEmail(candidate, book);
		if (id) {
			ids.add(id);
		}
	}
	const contacts = await db
		.select({
			accountId: tables.crmContact.accountId,
			email: tables.crmContact.email,
		})
		.from(tables.crmContact)
		.where(inArray(emailDomain(tables.crmContact.email), mailboxDomains(key)));
	for (const contact of contacts) {
		if (mailboxKey(contact.email) === key) {
			ids.add(contact.accountId);
		}
	}
	const domain = corporateDomain(address);
	if (domain) {
		ids.add(domain);
	}
	const accounts: OutreachAccount[] = [];
	for (const id of ids) {
		const account = await accountFromId(id, book, now);
		if (account) {
			accounts.push({
				...account,
				emails: [...new Set([address, ...account.emails])],
			});
		}
	}
	return accounts;
}

// Gmail search takes this many addresses per query (see gmailQueryFor).
const ADDRESSES_PER_GMAIL_SEARCH = 25;
const THREADS_PER_RECIPIENT = 5;

interface MailEvent {
	at: Date;
	direction: "in" | "out";
	// Mailbox keys of the other party.
	contacts: string[];
	where: string;
}

async function loadMailEvents(
	recipients: string[],
	accounts: OutreachAccount[],
): Promise<{ events: MailEvent[]; problems: string[] }> {
	const recipientKeys = new Set(recipients.map(mailboxKey));
	const keys = new Set([
		...recipientKeys,
		...accounts.flatMap((a) => a.emails.map(mailboxKey)),
	]);
	const domains = [...new Set([...keys].flatMap(mailboxDomains))];
	const accountIds = accounts.map((a) => a.id);
	const [touches, activities, integrations] = await Promise.all([
		db
			.select({
				at: tables.growthTouch.createdAt,
				kind: tables.growthTouch.kind,
				// The address the touch went to; older touches predate it.
				sentTo: tables.growthTouch.contactEmail,
				prospectEmail: tables.growthProspect.contactEmail,
			})
			.from(tables.growthTouch)
			.innerJoin(
				tables.growthProspect,
				eq(tables.growthProspect.id, tables.growthTouch.prospectId),
			)
			.where(
				and(
					inArray(tables.growthTouch.kind, ["sent", "reply"]),
					or(
						inArray(emailDomain(tables.growthTouch.contactEmail), domains),
						inArray(emailDomain(tables.growthProspect.contactEmail), domains),
					),
				),
			),
		db
			.select({
				at: tables.crmActivity.createdAt,
				ref: tables.crmActivity.externalRef,
				email: tables.crmActivity.contactEmail,
				accountId: tables.crmActivity.accountId,
			})
			.from(tables.crmActivity)
			.where(
				and(
					eq(tables.crmActivity.kind, "email"),
					accountIds.length > 0
						? or(
								inArray(tables.crmActivity.accountId, accountIds),
								inArray(emailDomain(tables.crmActivity.contactEmail), domains),
							)
						: inArray(emailDomain(tables.crmActivity.contactEmail), domains),
				),
			),
		db.query.crmIntegration.findMany({ where: { provider: "gmail" } }),
	]);
	const events: MailEvent[] = [];
	for (const t of touches) {
		const email = t.sentTo ?? t.prospectEmail;
		const contact = email ? mailboxKey(email) : null;
		if (contact && keys.has(contact)) {
			events.push({
				at: t.at,
				direction: t.kind === "reply" ? "in" : "out",
				contacts: [contact],
				where: "Growth outreach",
			});
		}
	}
	for (const a of activities) {
		const contact = a.email ? mailboxKey(a.email) : null;
		if (
			accountIds.includes(a.accountId) ||
			(contact !== null && recipientKeys.has(contact))
		) {
			events.push({
				at: a.at,
				direction: a.ref?.startsWith(GMAIL_INBOUND_REF) ? "in" : "out",
				contacts: contact ? [contact] : [],
				where: "the CRM feed",
			});
		}
	}
	const problems: string[] = [];
	const mailboxes = new Set(
		integrations.map((row) => row.accountEmail.toLowerCase()),
	);
	const others = [...new Set(accounts.flatMap((a) => a.emails))].filter(
		(email) => !recipientKeys.has(mailboxKey(email)),
	);
	await Promise.all(
		integrations.map(async (row) => {
			try {
				const seen = new Set<string>();
				// Each recipient alone (with its mailbox key), so its latest threads
				// are never crowded out; then the rest of the accounts and domains.
				const searches: [string[], string | null, number][] = recipients.map(
					(email) => [
						[...new Set([email, mailboxKey(email)])],
						null,
						THREADS_PER_RECIPIENT,
					],
				);
				for (let i = 0; i < others.length; i += ADDRESSES_PER_GMAIL_SEARCH) {
					searches.push([
						others.slice(i, i + ADDRESSES_PER_GMAIL_SEARCH),
						null,
						GMAIL_THREADS_CHECKED,
					]);
				}
				for (const domain of new Set(accounts.map((a) => a.domain))) {
					if (domain) {
						searches.push([[], domain, GMAIL_THREADS_CHECKED]);
					}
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
					// A reply counts for its sender only; our email for everyone on
					// the thread.
					const contacts =
						outbound || !thread.lastFrom
							? thread.participants
									.map((p) => p.email)
									.filter((email) => !isOwnAddress(email, mailboxes))
							: [thread.lastFrom.email];
					events.push({
						at: new Date(thread.lastAt),
						direction: outbound ? "out" : "in",
						contacts: contacts.map(mailboxKey),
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

function who(event: MailEvent, recipientKeys: string[]): string {
	return (
		event.contacts.find((c) => recipientKeys.includes(c)) ??
		event.contacts[0] ??
		"this account"
	);
}

// "outreach" starts a conversation, "reply" answers inside an existing thread,
// "transactional" is account email from the admin dashboard.
export type SendPurpose = "outreach" | "reply" | "transactional";

export interface SendGuardInput {
	recipients: string[];
	accounts: OutreachAccount[];
	purpose: SendPurpose;
	// The newest mail the draft's view showed (see draftSeenAtFromToken).
	seenAt?: Date | null;
	// Whose mail that view showed: only the recipients' (a thread, a Growth
	// prospect, a contact-form lead; the default) or everyone at the accounts
	// (the CRM account's mail view). Other mail is judged as with no token.
	seenCovers?: "recipients" | "accounts";
	now?: Date;
}

/** Growth prospects with the same mailbox as an address, in any campaign. */
export async function growthProspectsFor(
	email: string,
): Promise<{ id: string; name: string; status: string }[]> {
	const key = mailboxKey(email);
	const rows = await db
		.select({
			id: tables.growthProspect.id,
			name: tables.growthProspect.name,
			status: tables.growthProspect.status,
			email: tables.growthProspect.contactEmail,
		})
		.from(tables.growthProspect)
		.where(
			inArray(
				emailDomain(tables.growthProspect.contactEmail),
				mailboxDomains(key),
			),
		);
	return rows.filter((r) => !!r.email && mailboxKey(r.email) === key);
}

export interface SendGuardResult {
	// Never sent, override or not: the recipient opted out.
	hard: string[];
	// Sent only with an override.
	soft: string[];
}

/** Why a send must not go out; both lists empty when it may. */
export async function sendGuardBlocks(
	input: SendGuardInput,
): Promise<SendGuardResult> {
	const now = input.now ?? new Date();
	const recipients = input.recipients.map((e) => e.trim().toLowerCase());
	const recipientKeys = recipients.map(mailboxKey);
	const { accounts } = input;
	const hard: string[] = [];
	if (input.purpose === "outreach") {
		for (const recipient of recipients) {
			if (await isEmailSuppressed(recipient, "marketing")) {
				hard.push(`${recipient} unsubscribed from marketing email.`);
			}
		}
	}
	const soft: string[] = [];
	for (const account of accounts) {
		if (account.stage === "lost") {
			soft.push(`${account.name} is marked lost in the CRM.`);
		} else if (account.stage === "customer" && input.purpose === "outreach") {
			soft.push(
				`${account.name} is already a customer; answer them in their existing thread.`,
			);
		}
	}
	const { events, problems } = await loadMailEvents(recipients, accounts);
	soft.push(...problems);
	// Without a token, the draft counts as based on our latest email.
	const lastOut = newest(events.filter((e) => e.direction === "out"))?.at;
	const involvesRecipient = (e: MailEvent) =>
		e.contacts.some((c) => recipientKeys.includes(c));
	// A token vouches only for mail its view showed.
	const basisFor = (e: MailEvent): Date | null =>
		input.seenAt && (input.seenCovers === "accounts" || involvesRecipient(e))
			? input.seenAt
			: (lastOut ?? null);
	// A reply or account email answers its recipients: our own newer email to
	// a colleague does not change what they asked. Anything they or anyone at
	// the company wrote still does.
	const relevant = (e: MailEvent) =>
		input.purpose === "outreach" ||
		e.direction === "in" ||
		involvesRecipient(e);
	const later = newest(
		events.filter((e) => {
			const basis = basisFor(e);
			return (
				relevant(e) &&
				(basis
					? e.at.getTime() > basis.getTime() + CLOCK_SLACK_MS
					: e.direction === "in")
			);
		}),
	);
	if (later) {
		const when = later.at.toISOString();
		soft.push(
			later.direction === "in"
				? `${who(later, recipientKeys)} wrote on ${when} (${later.where}), which this draft's view did not show. Read it and redraft.`
				: `${who(later, recipientKeys)} was emailed on ${when} (${later.where}), which this draft's view did not show. Read it and redraft.`,
		);
	}
	const days = recentContactDays();
	const windowMs = days * DAY_MS;
	const recent = (e: MailEvent | undefined): e is MailEvent =>
		days > 0 &&
		!!e &&
		e.direction === "out" &&
		e !== later &&
		now.getTime() - e.at.getTime() < windowMs;
	const reported = new Set<MailEvent>();
	for (const [i, key] of recipientKeys.entries()) {
		const last = newest(events.filter((e) => e.contacts.includes(key)));
		// A contact who answered our last email may get a reply right away.
		if (recent(last)) {
			reported.add(last);
			soft.push(
				`${recipients[i]} was emailed on ${last.at.toISOString()} (${last.where}); wait ${days} days between emails.`,
			);
		}
	}
	// For new outreach anyone at the company counts: two colleagues of one
	// lead are not two separate first touches. Replies and account email
	// answer someone, so only that person's own window applies.
	const lastAtAccount =
		accounts.length > 0 && input.purpose === "outreach"
			? newest(events)
			: undefined;
	if (recent(lastAtAccount) && !reported.has(lastAtAccount)) {
		soft.push(
			`${who(lastAtAccount, recipientKeys)} at ${accounts.map((a) => a.name).join(", ")} was emailed on ${lastAtAccount.at.toISOString()} (${lastAtAccount.where}); wait ${days} days between emails to one company.`,
		);
	}
	return { hard, soft };
}

/** Who is sending, and why the guard may be overridden. */
export interface SendGuardContext {
	override?: SendGuardOverride;
	actorEmail: string | null;
	channel: string;
}

/**
 * Throws a 409 naming every reason a send is blocked, across all its checks
 * (one per recipient group). An unsubscribe is never overridden; otherwise an
 * override lets the send through and is logged, and noted on each account.
 */
export async function enforceSendGuards(
	checks: SendGuardInput[],
	context: SendGuardContext,
): Promise<void> {
	const results = await Promise.all(checks.map((c) => sendGuardBlocks(c)));
	const hard = results.flatMap((r) => r.hard);
	const soft = [...new Set(results.flatMap((r) => r.soft))];
	if (hard.length > 0) {
		throw new HTTPException(409, {
			message: `${SEND_BLOCKED_PREFIX} ${[...hard, ...soft].join(" ")} An unsubscribe cannot be overridden.`,
		});
	}
	if (soft.length === 0) {
		return;
	}
	const { override, actorEmail, channel } = context;
	if (!override) {
		throw new HTTPException(409, {
			message: `${SEND_BLOCKED_PREFIX} ${soft.join(" ")} Send anyway only with an override and a reason.`,
		});
	}
	const recipients = [...new Set(checks.flatMap((c) => c.recipients))];
	const accounts = [
		...new Map(
			checks.flatMap((c) => c.accounts).map((a) => [a.id, a] as const),
		).values(),
	];
	logger.warn("Outreach send guard overridden", {
		channel,
		actorEmail,
		recipients,
		accountIds: accounts.map((a) => a.id),
		blocks: soft,
		reason: override.reason,
	});
	for (const account of accounts) {
		await db
			.insert(tables.crmAccount)
			.values({ id: account.id })
			.onConflictDoNothing();
		await db.insert(tables.crmActivity).values({
			accountId: account.id,
			kind: "note",
			subject: "Send guard overridden",
			body: `${actorEmail ?? "An admin"} overrode the send guard for an email to ${recipients.join(", ")} (${channel}).\n\nBlocked because:\n${soft.map((b) => `- ${b}`).join("\n")}\n\nReason: ${override.reason}`,
			contactEmail: recipients[0]?.toLowerCase() ?? null,
			authorEmail: actorEmail,
		});
	}
}

export async function enforceSendGuard(
	input: SendGuardInput & SendGuardContext,
): Promise<void> {
	await enforceSendGuards([input], input);
}

// Longer than a send's slowest path (token refresh, mailbox searches and the
// send, each capped at 20 s), so the lock outlives the send it guards.
const OUTREACH_LOCK_TTL_MS = 5 * 60_000;
const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;

/**
 * Runs a send with every recipient mailbox and account locked, so two sends
 * to one contact cannot both pass the guard before either is recorded. The
 * locks live in Redis, not a database transaction, so a send holds no
 * connection while it waits on Gmail. A send that finds one taken is refused
 * with a 409 rather than queued.
 */
export async function withOutreachLock<T>(
	recipients: string[],
	accountIds: string[],
	send: () => Promise<T>,
): Promise<T> {
	const keys = [
		...new Set([
			...recipients.map((r) => `outreach-contact:${mailboxKey(r)}`),
			...accountIds.map((id) => `outreach-account:${id}`),
		]),
	].sort();
	const owner = randomUUID();
	const held: string[] = [];
	try {
		for (const key of keys) {
			const taken = await redisClient.set(
				`outreach-lock:${key}`,
				owner,
				"PX",
				OUTREACH_LOCK_TTL_MS,
				"NX",
			);
			if (taken !== "OK") {
				throw new HTTPException(409, {
					message: `${SEND_BLOCKED_PREFIX} Another email to ${key.slice(key.indexOf(":") + 1)} is being sent, or was sent in the last few minutes. Check the thread before sending again; this hold clears within ${OUTREACH_LOCK_TTL_MS / 60_000} minutes.`,
				});
			}
			held.push(key);
		}
		return await send();
	} finally {
		// In parallel, so a slow Redis delays a sent email's response once.
		// A failed release must not turn a sent email into an error; the lock
		// then expires with its TTL.
		const released = await Promise.allSettled(
			held.map(
				async (key) =>
					await redisClient.eval(
						RELEASE_LOCK,
						1,
						`outreach-lock:${key}`,
						owner,
					),
			),
		);
		for (const [i, result] of released.entries()) {
			if (result.status === "rejected") {
				logger.error("Outreach lock could not be released", {
					key: held[i],
					error:
						result.reason instanceof Error
							? result.reason.message
							: String(result.reason),
				});
			}
		}
	}
}
