import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	type CrmIntegrationRow,
	type CrmThreadMessage,
	GMAIL_INBOUND_REF,
	GMAIL_SENT_REF,
	UNCONFIRMED_SENT_REF,
	isOwnAddress,
	searchGmailMessagePage,
	searchGmailThreads,
} from "@/lib/crm-integrations.js";
import { mailedAddresses } from "@/lib/crm-mail.js";
import { escapeLikePattern } from "@/lib/like-pattern.js";
import { errorClass, withoutAddresses } from "@/lib/log-safe.js";
import { chunks } from "@/utils/chunks.js";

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
	ilike,
	inArray,
	isEmailSuppressed,
	like,
	notExists,
	notInArray,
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
// How far back the guard looks for a person's newest own message per mailbox.
const GMAIL_PAGE_SIZE = 20;
const GMAIL_PAGES_CHECKED = 5;
const DRAFT_TOKEN_TTL_MS = 14 * DAY_MS;

export const SEND_BLOCKED_PREFIX = "Send blocked:";

/** Request fields every guarded send route accepts. */
export const sendGuardFields = {
	// Issued by the server with the compose view (issueDraftToken): for each
	// person whose mail the view showed, the newest message it showed, signed.
	draftToken: z.string().max(8000).nullish(),
	// Sends despite the guard; the reason is logged and noted on the account.
	override: z.object({ reason: z.string().trim().min(3).max(500) }).optional(),
};

export interface SendGuardOverride {
	reason: string;
}

/** Per person (mailbox key), the newest message from them a view showed. */
export type DraftShown = Map<string, number>;

/**
 * What a view vouches for: each sender's newest message it displayed. Our
 * own mail, auto-replies and bounces are left out, the same messages the
 * guard skips when it looks for a person's newest message.
 */
export function shownSenders(
	messages: MailFromSomeone[],
	ownMailboxes: Set<string>,
): (readonly [string, string])[] {
	return messages.flatMap((m) =>
		fromPerson(m) && !isOwnAddress(m.from.email, ownMailboxes)
			? [[m.from.email, m.date] as const]
			: [],
	);
}

interface MailFromSomeone {
	from: { email: string } | null;
	date: string;
	automated: boolean;
}

/** A message a person wrote: not an auto-reply or bounce (see machineMail). */
function fromPerson(
	m: MailFromSomeone,
): m is MailFromSomeone & { from: { email: string } } {
	return !!m.from && !m.automated;
}

function draftSignature(payload: string): Buffer {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(`outreach-draft:${payload}`)
		.digest();
}

/**
 * A signed token for a compose view: for each person whose message the view
 * displayed (`shown`, sender and date), the newest one. It proves nothing
 * about anyone else. Null when the view showed no one's mail.
 */
export function issueDraftToken(
	shown: Iterable<readonly [string, Date | string]>,
	now: Date = new Date(),
): string | null {
	const people: Record<string, number> = {};
	for (const [email, at] of shown) {
		const key = mailboxKey(email);
		const ms = new Date(at).getTime();
		if (Number.isFinite(ms) && ms > (people[key] ?? Number.NEGATIVE_INFINITY)) {
			people[key] = ms;
		}
	}
	if (Object.keys(people).length === 0) {
		return null;
	}
	const payload = Buffer.from(
		JSON.stringify({ i: now.getTime(), p: people }),
	).toString("base64url");
	return `${payload}.${draftSignature(payload).toString("base64url")}`;
}

const draftPayloadSchema = z.object({
	i: z.number().int(),
	p: z.record(z.string(), z.number()),
});

/** What a draft's view showed, from its token; null without one. */
export function draftShownFromToken(
	token: string | null | undefined,
	now: Date = new Date(),
): DraftShown | null {
	if (!token) {
		return null;
	}
	const [payload = "", signature = ""] = token.split(".");
	const given = Buffer.from(signature, "base64url");
	const expected = draftSignature(payload);
	const parsed =
		given.length === expected.length && timingSafeEqual(given, expected)
			? draftPayloadSchema.safeParse(
					JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
				)
			: null;
	if (
		!parsed?.success ||
		parsed.data.i > now.getTime() + CLOCK_SLACK_MS ||
		now.getTime() - parsed.data.i > DRAFT_TOKEN_TTL_MS
	) {
		throw new HTTPException(400, {
			message:
				"This draft is too old or was not issued here. Reload and redraft.",
		});
	}
	return new Map(Object.entries(parsed.data.p));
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
	| typeof tables.enterpriseContactSubmission.email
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
 * same mailbox as a contact, member or lead (`jane+x@` is `jane@`), and
 * accounts that dropped out of the active book (a lost deal, a lapsed
 * contract).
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
	for (const entry of book.values()) {
		if (
			[...entry.members, ...entry.leads].some(
				(person) => mailboxKey(person.email) === key,
			)
		) {
			ids.add(entry.id);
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

interface ThreadSearch {
	label: string;
	emails: string[];
	domain: string | null;
	max: number;
	// Whether mail since then already decides what the search is for.
	settled: (since: number) => boolean;
}

interface MailEvent {
	at: Date;
	direction: "in" | "out";
	// Mailbox keys of the other party.
	contacts: string[];
	// No clear answer to the send: it starts the wait, but answers no one.
	unconfirmed?: boolean;
	// Whether it was with the recipients' company, not only with an outsider
	// on the same thread.
	company: boolean;
	where: string;
}

/** Mail with the recipients and their companies, from every channel. */
async function loadMailEvents(
	{ recipients, accounts, purpose }: SendGuardInput,
	cooldownStart: number,
): Promise<{ events: MailEvent[]; problems: string[] }> {
	const recipientKeys = new Set(recipients.map(mailboxKey));
	const keys = new Set([
		...recipientKeys,
		...accounts.flatMap((a) => a.emails.map(mailboxKey)),
	]);
	const companyDomains = accounts.flatMap((a) => a.domain ?? []);
	const domains = [
		...new Set([...[...keys].flatMap(mailboxDomains), ...companyDomains]),
	];
	const accountIds = accounts.map((a) => a.id);
	// Names everyone it went to, on mail we sent from a CRM mailbox.
	const mailedLine = sql<string | null>`case
		when ${tables.crmActivity.externalRef} like ${`${GMAIL_SENT_REF}%`}
			or ${tables.crmActivity.externalRef} like ${`${UNCONFIRMED_SENT_REF}%`}
		then split_part(${tables.crmActivity.body}, chr(10), 1) end`;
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
					// A dry run mailed no one. Its ledger row is written in the same
					// transaction, so both carry the same timestamp.
					notExists(
						db
							.select({ id: tables.growthSend.id })
							.from(tables.growthSend)
							.where(
								and(
									eq(tables.growthSend.mode, "dry_run"),
									eq(
										tables.growthSend.prospectId,
										tables.growthTouch.prospectId,
									),
									eq(tables.growthSend.step, tables.growthTouch.step),
									eq(tables.growthSend.createdAt, tables.growthTouch.createdAt),
								),
							),
					),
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
				mailed: mailedLine,
			})
			.from(tables.crmActivity)
			.where(
				and(
					eq(tables.crmActivity.kind, "email"),
					or(
						inArray(tables.crmActivity.accountId, accountIds),
						inArray(emailDomain(tables.crmActivity.contactEmail), domains),
						...domains.map((domain) =>
							ilike(mailedLine, `%@${escapeLikePattern(domain)}%`),
						),
					),
				),
			),
		db.query.crmIntegration.findMany({ where: { provider: "gmail" } }),
	]);
	const atCompany = (contact: string) =>
		keys.has(contact) ||
		companyDomains.some(
			(d) => contact.endsWith(`@${d}`) || contact.endsWith(`.${d}`),
		);
	const mailboxes = new Set(
		integrations.map((row) => row.accountEmail.toLowerCase()),
	);
	const companyFirst = (contacts: string[]) =>
		contacts.sort((a, b) => Number(atCompany(b)) - Number(atCompany(a)));
	const events: MailEvent[] = [];
	for (const t of touches) {
		const email = t.sentTo ?? t.prospectEmail;
		const contact = email ? mailboxKey(email) : null;
		if (contact && atCompany(contact)) {
			events.push({
				at: t.at,
				direction: t.kind === "reply" ? "in" : "out",
				contacts: [contact],
				company: true,
				where: "Growth outreach",
			});
		}
	}
	for (const a of activities) {
		const contacts = [
			...new Set(
				[a.email, ...(a.mailed ? mailedAddresses(a.mailed) : [])].flatMap(
					(email) =>
						email && !isOwnAddress(email, mailboxes) ? [mailboxKey(email)] : [],
				),
			),
		];
		if (accountIds.includes(a.accountId) || contacts.some(atCompany)) {
			events.push({
				at: a.at,
				direction: a.ref?.startsWith(GMAIL_INBOUND_REF) ? "in" : "out",
				contacts: companyFirst(contacts),
				unconfirmed: a.ref?.startsWith(UNCONFIRMED_SENT_REF),
				company: a.email === null || contacts.some(atCompany),
				where: "the CRM feed",
			});
		}
	}
	const problems: string[] = [];
	const others = [...new Set(accounts.flatMap((a) => a.emails))].filter(
		(email) => !recipientKeys.has(mailboxKey(email)),
	);
	const noteThread = (row: CrmIntegrationRow, messages: CrmThreadMessage[]) => {
		for (const message of messages) {
			// An auto-reply or bounce neither answers us nor undoes our email.
			if (!message.from || message.automated) {
				continue;
			}
			const outbound = isOwnAddress(message.from.email, mailboxes);
			// A reply counts for its sender; our email for those it went to,
			// not for everyone else on the thread.
			// The company's own people first: a refusal names the first one.
			const contacts = companyFirst(
				(outbound
					? [...message.to, ...message.cc, ...message.bcc]
							.map((a) => a.email)
							.filter((email) => !isOwnAddress(email, mailboxes))
					: [message.from.email]
				).map(mailboxKey),
			);
			events.push({
				at: new Date(message.date),
				direction: outbound ? "out" : "in",
				contacts,
				company: contacts.some(atCompany),
				where: row.accountEmail,
			});
		}
	};
	const searches: ThreadSearch[] = [
		// Each recipient alone (with its mailbox key), so its latest threads are
		// never crowded out; then the rest of the accounts and domains.
		...recipients.map((email) => ({
			label: email,
			emails: [...new Set([email, mailboxKey(email)])],
			domain: null,
			max: THREADS_PER_RECIPIENT,
			// Only the cooldown needs the recipient's latest mail.
			settled: (since: number) =>
				since < cooldownStart ||
				events.some(
					(e) =>
						e.at.getTime() >= since && e.contacts.includes(mailboxKey(email)),
				),
		})),
		...[
			...chunks(others, ADDRESSES_PER_GMAIL_SEARCH).map((emails) => ({
				emails,
				domain: null,
			})),
			...[...new Set(companyDomains)].map((domain) => ({ emails: [], domain })),
		].map((search) => ({
			...search,
			label: accounts.map((a) => a.name).join(", "),
			max: GMAIL_THREADS_CHECKED,
			settled: (since: number) =>
				!COMPANY_RULES[purpose] ||
				events.some(
					(e) => e.company && !e.unconfirmed && e.at.getTime() >= since,
				),
		})),
	];
	await Promise.all(
		integrations.map(async (row) => {
			try {
				const seen = new Set<string>();
				await Promise.all(
					searches.map(async ({ label, emails, domain, max, settled }) => {
						let pageToken: string | undefined;
						for (let page = 0; page < GMAIL_PAGES_CHECKED; page++) {
							const found = await searchGmailThreads(
								row,
								emails,
								domain,
								max,
								pageToken,
							);
							for (const { threadId, messages } of found.threads) {
								if (!seen.has(threadId)) {
									seen.add(threadId);
									noteThread(row, messages);
								}
							}
							// Threads left out are older than all of these, so they matter
							// only while these show no mail that decides the check.
							const since = Math.min(
								...found.threads.flatMap(({ messages }) => {
									const last = messages.at(-1);
									return last ? [new Date(last.date).getTime()] : [];
								}),
							);
							if (!found.nextPageToken || settled(since)) {
								return;
							}
							pageToken = found.nextPageToken;
						}
						problems.push(
							`Could not check every recent thread with ${label} in ${row.accountEmail}; look there first.`,
						);
					}),
				);
			} catch (error) {
				// Unchecked mail could hide a reply, so it blocks the send.
				const message =
					error instanceof Error ? error.message : "Gmail request failed";
				logger.warn("Send guard could not check a CRM mailbox", {
					integrationId: row.id,
					error: errorClass(error),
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

function wasEmailed(event: MailEvent): string {
	const on = event.at.toISOString();
	return event.unconfirmed
		? `may have been emailed on ${on}: that send was never confirmed`
		: `was emailed on ${on}`;
}

// "outreach" starts a conversation, "reply" answers inside an existing thread,
// "transactional" is account email from the admin dashboard.
export type SendPurpose = "outreach" | "reply" | "transactional";

// How each mail rule applies per purpose, so a product decision on either is
// a one-word change. A reply answers someone who wrote, whatever a colleague
// said.
// What a person's newest message must be older than: what the draft's view
// showed, or (account email, which has no compose view) our last email to
// them.
const NEWEST_MESSAGE_RULE: Record<SendPurpose, "shown" | "answered"> = {
	outreach: "shown",
	reply: "shown",
	transactional: "answered",
};
// Whether the whole company's mail counts, not only the recipient's.
const COMPANY_RULES: Record<SendPurpose, boolean> = {
	outreach: true,
	reply: false,
	transactional: false,
};

/** One recipient's check; a send runs one per recipient (enforceSendGuards). */
export interface SendGuardInput {
	recipients: string[];
	// Every CRM account the recipients belong to.
	accounts: OutreachAccount[];
	purpose: SendPurpose;
	// What the draft's view showed (draftShownFromToken).
	shown?: DraftShown | null;
	now?: Date;
}

interface InboundMessage {
	at: Date;
	where: string;
}

/**
 * The newest message each recipient sent us, under any address variant we
 * know for their mailbox: Gmail in every connected mailbox (auto-replies and
 * bounces aside), the CRM feed, Growth replies and contact-form inquiries.
 */
async function newestInbound(
	recipients: string[],
): Promise<{ newest: Map<string, InboundMessage>; problems: string[] }> {
	const keys = new Set(recipients.map(mailboxKey));
	const domains = [...new Set([...keys].flatMap(mailboxDomains))];
	const [contacts, prospects, activities, replies, inquiries, integrations] =
		await Promise.all([
			db
				.select({ email: tables.crmContact.email })
				.from(tables.crmContact)
				.where(inArray(emailDomain(tables.crmContact.email), domains)),
			db
				.select({ email: tables.growthProspect.contactEmail })
				.from(tables.growthProspect)
				.where(
					inArray(emailDomain(tables.growthProspect.contactEmail), domains),
				),
			db
				.select({
					email: tables.crmActivity.contactEmail,
					at: tables.crmActivity.createdAt,
				})
				.from(tables.crmActivity)
				.where(
					and(
						eq(tables.crmActivity.kind, "email"),
						like(tables.crmActivity.externalRef, `${GMAIL_INBOUND_REF}%`),
						inArray(emailDomain(tables.crmActivity.contactEmail), domains),
					),
				),
			db
				.select({
					sentTo: tables.growthTouch.contactEmail,
					prospectEmail: tables.growthProspect.contactEmail,
					at: tables.growthTouch.createdAt,
				})
				.from(tables.growthTouch)
				.innerJoin(
					tables.growthProspect,
					eq(tables.growthProspect.id, tables.growthTouch.prospectId),
				)
				.where(
					and(
						eq(tables.growthTouch.kind, "reply"),
						or(
							inArray(emailDomain(tables.growthTouch.contactEmail), domains),
							inArray(emailDomain(tables.growthProspect.contactEmail), domains),
						),
					),
				),
			db
				.select({
					email: tables.enterpriseContactSubmission.email,
					at: tables.enterpriseContactSubmission.createdAt,
				})
				.from(tables.enterpriseContactSubmission)
				.where(
					and(
						inArray(
							emailDomain(tables.enterpriseContactSubmission.email),
							domains,
						),
						// As in the CRM book: spam and unproven addresses are not theirs.
						notInArray(tables.enterpriseContactSubmission.spamFilterStatus, [
							"rejected",
							"unconfirmed",
						]),
					),
				),
			db.query.crmIntegration.findMany({ where: { provider: "gmail" } }),
		]);
	const newest = new Map<string, InboundMessage>();
	const note = (email: string | null, at: Date, where: string) => {
		const key = email ? mailboxKey(email) : null;
		if (key && keys.has(key) && at > (newest.get(key)?.at ?? new Date(0))) {
			newest.set(key, { at, where });
		}
	};
	for (const a of activities) {
		note(a.email, a.at, "the CRM feed");
	}
	for (const r of replies) {
		note(r.sentTo ?? r.prospectEmail, r.at, "Growth outreach");
	}
	for (const i of inquiries) {
		note(i.email, i.at, "the contact form");
	}
	// Every address we have seen for each mailbox, so a +tag or Gmail-dot
	// variant is searched too.
	const variants = new Map<string, Set<string>>();
	for (const email of [
		...recipients,
		...keys,
		...contacts.map((c) => c.email),
		...prospects.map((p) => p.email),
		...activities.map((a) => a.email),
		...inquiries.map((i) => i.email),
	]) {
		const key = email ? mailboxKey(email) : null;
		if (email && key && keys.has(key)) {
			variants.set(
				key,
				(variants.get(key) ?? new Set()).add(email.trim().toLowerCase()),
			);
		}
	}
	const problems: string[] = [];
	await Promise.all(
		integrations.flatMap((row) =>
			[...variants].map(async ([key, addresses]) => {
				try {
					const q = `{${[...addresses].map((v) => `from:${v}`).join(" ")}} -in:spam -in:trash`;
					// Newest first; auto-replies and bounces don't count, so keep
					// paging until a person's own message turns up.
					let pageToken: string | undefined;
					for (let page = 0; page < GMAIL_PAGES_CHECKED; page++) {
						const result = await searchGmailMessagePage(
							row,
							q,
							GMAIL_PAGE_SIZE,
							pageToken,
						);
						const person = result.messages.find((m) => fromPerson(m));
						if (person?.from) {
							note(person.from.email, new Date(person.date), row.accountEmail);
							return;
						}
						if (!result.nextPageToken) {
							return;
						}
						pageToken = result.nextPageToken;
					}
					problems.push(
						`${key}'s newest message in ${row.accountEmail} is past their latest ${GMAIL_PAGES_CHECKED * GMAIL_PAGE_SIZE} automatic ones; open it by hand.`,
					);
				} catch (error) {
					// Unchecked mail could hide a reply, so it blocks the send.
					const message =
						error instanceof Error ? error.message : "Gmail request failed";
					logger.warn("Send guard could not check a CRM mailbox", {
						integrationId: row.id,
						error: errorClass(error),
					});
					problems.push(
						`Could not check ${row.accountEmail} for recent mail (${message}).`,
					);
				}
			}),
		),
	);
	return { newest, problems };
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
	const { accounts, purpose } = input;
	const hard: string[] = [];
	if (purpose === "outreach") {
		for (const recipient of recipients) {
			if (await isEmailSuppressed(recipient, "marketing")) {
				hard.push(`${recipient} unsubscribed from marketing email.`);
			}
		}
	}
	const days = recentContactDays();
	const windowMs = days * DAY_MS;
	const soft: string[] = [];
	for (const account of accounts) {
		if (account.stage === "lost") {
			soft.push(`${account.name} is marked lost in the CRM.`);
		} else if (account.stage === "customer" && purpose === "outreach") {
			soft.push(
				`${account.name} is already a customer; answer them in their existing thread.`,
			);
		}
	}
	const [{ events, problems }, inbound] = await Promise.all([
		loadMailEvents({ ...input, recipients }, now.getTime() - windowMs),
		newestInbound(recipients),
	]);
	soft.push(...new Set([...problems, ...inbound.problems]));
	// Default deny: a draft may answer a person only if its view showed their
	// newest message, wherever it arrived; account email only once we wrote
	// to them after it.
	for (const [i, key] of recipientKeys.entries()) {
		const latest = inbound.newest.get(key);
		const seen =
			NEWEST_MESSAGE_RULE[purpose] === "shown"
				? input.shown?.get(key)
				: newest(
						events.filter(
							(e) =>
								e.direction === "out" &&
								!e.unconfirmed &&
								e.contacts.includes(key),
						),
					)?.at.getTime();
		if (
			latest &&
			(seen === undefined || seen < latest.at.getTime() - CLOCK_SLACK_MS)
		) {
			soft.push(
				`${recipients[i]} wrote on ${latest.at.toISOString()} (${latest.where}), which this draft's view did not show. Open their latest mail and redraft.`,
			);
		}
	}
	// Our email answers whoever it went to and, sent to the company, everyone
	// who wrote before it; one to an outsider on the thread does not.
	const answered = (inbound: MailEvent) =>
		events.some(
			(e) =>
				e.direction === "out" &&
				!e.unconfirmed &&
				(e.company || e.contacts.some((c) => inbound.contacts.includes(c))) &&
				e.at.getTime() + CLOCK_SLACK_MS >= inbound.at.getTime(),
		);
	// New outreach waits until anyone who wrote since then has been answered.
	const unanswered = COMPANY_RULES[purpose]
		? newest(
				events.filter(
					(e) =>
						e.direction === "in" &&
						// A reply answers its recipients' own messages; only a
						// colleague's would still be unanswered.
						(purpose === "outreach" ||
							!e.contacts.some((c) => recipientKeys.includes(c))) &&
						!answered(e),
				),
			)
		: undefined;
	if (unanswered) {
		soft.push(
			`${who(unanswered, recipientKeys)} wrote on ${unanswered.at.toISOString()} (${unanswered.where}) after our last email; answer them first.`,
		);
	}
	const recent = (e: MailEvent | undefined): e is MailEvent =>
		days > 0 &&
		!!e &&
		e.direction === "out" &&
		now.getTime() - e.at.getTime() < windowMs;
	const reported = new Set<MailEvent>();
	for (const [i, key] of recipientKeys.entries()) {
		const last = newest(events.filter((e) => e.contacts.includes(key)));
		// A contact who answered our last email may get a reply right away.
		if (recent(last)) {
			reported.add(last);
			soft.push(
				`${recipients[i]} ${wasEmailed(last)} (${last.where}); wait ${days} days between emails.`,
			);
		}
	}
	// For new outreach anyone at the company counts: two colleagues of one
	// lead are not two separate first touches. Replies and account email
	// answer someone, so only that person's own window applies.
	const lastAtAccount =
		accounts.length > 0 && COMPANY_RULES[purpose]
			? newest(events.filter((e) => e.company))
			: undefined;
	if (recent(lastAtAccount) && !reported.has(lastAtAccount)) {
		soft.push(
			`${who(lastAtAccount, recipientKeys)} at ${accounts.map((a) => a.name).join(", ")} ${wasEmailed(lastAtAccount)} (${lastAtAccount.where}); wait ${days} days between emails to one company.`,
		);
	}
	return { hard, soft };
}

/** Who is sending, and why the guard may be overridden. */
export interface SendGuardContext {
	override?: SendGuardOverride;
	actorEmail: string | null;
	channel: string;
	/** Where an override is noted when the recipients are at no CRM account. */
	noteOn?: { accountId?: string; prospectId?: string };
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
	const { override, actorEmail, channel, noteOn } = context;
	if (!override) {
		throw new HTTPException(409, {
			message: `${SEND_BLOCKED_PREFIX} ${soft.join(" ")} Send anyway only with an override and a reason.`,
		});
	}
	const recipients = [...new Set(checks.flatMap((c) => c.recipients))];
	const accountIds = [
		...new Set(checks.flatMap((c) => c.accounts).map((a) => a.id)),
	];
	if (accountIds.length === 0 && noteOn?.accountId) {
		accountIds.push(noteOn.accountId);
	}
	// Who, why and to whom stay on the notes below, never in the server log.
	logger.warn("Outreach send guard overridden", {
		channel: withoutAddresses(channel),
		recipientCount: recipients.length,
		accountIds: accountIds.map(withoutAddresses),
	});
	const note = {
		kind: "note" as const,
		subject: "Send guard overridden",
		body: `${actorEmail ?? "An admin"} overrode the send guard for an email to ${recipients.join(", ")} (${channel}).\n\nBlocked because:\n${soft.map((b) => `- ${b}`).join("\n")}\n\nReason: ${override.reason}`,
		contactEmail: recipients[0]?.toLowerCase() ?? null,
		authorEmail: actorEmail,
	};
	for (const accountId of accountIds) {
		await db
			.insert(tables.crmAccount)
			.values({ id: accountId })
			.onConflictDoNothing();
		await db.insert(tables.crmActivity).values({ ...note, accountId });
	}
	if (accountIds.length === 0 && noteOn?.prospectId) {
		await db
			.insert(tables.growthTouch)
			.values({ ...note, prospectId: noteOn.prospectId });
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
const REDIS_TIMEOUT_MS = 2000;
const RENEW_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) end return 0`;
const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;

/** Redis waits for a lost connection to return; a send must not. */
async function redisInTime<T>(command: Promise<T>): Promise<T> {
	return await Promise.race([
		command,
		sleep(REDIS_TIMEOUT_MS, undefined, { ref: false }).then(() => {
			throw new Error("Redis did not answer in time");
		}),
	]);
}

/**
 * Runs a send with every recipient mailbox and account locked, so two sends
 * to one contact cannot both pass the guard before either is recorded. The
 * locks live in Redis, not a database transaction, so a send holds no
 * connection while it waits on Gmail. A send that finds one taken is refused
 * with a 409 rather than queued. `send` calls `renew` once the guard has
 * passed: it refuses when the checks outlasted a lock, since another send may
 * have gone out meanwhile, and otherwise restarts the clock for the delivery.
 */
export async function withOutreachLock<T>(
	recipients: string[],
	accountIds: string[],
	send: (renew: () => Promise<void>) => Promise<T>,
): Promise<T> {
	const keys = [
		...new Set([
			...recipients.map((r) => `outreach-contact:${mailboxKey(r)}`),
			...accountIds.map((id) => `outreach-account:${id}`),
		]),
	].sort();
	const owner = randomUUID();
	const held: string[] = [];
	const renew = async () => {
		const renewed = await Promise.all(
			held.map(
				async (key) =>
					await redisInTime(
						redisClient.eval(
							RENEW_LOCK,
							1,
							`outreach-lock:${key}`,
							owner,
							OUTREACH_LOCK_TTL_MS,
						),
					),
			),
		);
		if (renewed.some((answer) => answer !== 1)) {
			throw new HTTPException(409, {
				message: `${SEND_BLOCKED_PREFIX} The checks took too long, so nothing was sent. Try again.`,
			});
		}
	};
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
		return await send(renew);
	} finally {
		// In parallel and with a deadline, so a slow or silent Redis delays a sent
		// email's response once and briefly. A failed release must not turn a sent
		// email into an error; the lock then expires with its TTL.
		const released = await Promise.allSettled(
			held.map(
				async (key) =>
					await redisInTime(
						redisClient.eval(RELEASE_LOCK, 1, `outreach-lock:${key}`, owner),
					),
			),
		);
		for (const [i, result] of released.entries()) {
			if (result.status === "rejected") {
				logger.error("Outreach lock could not be released", {
					// The rest of the key is an address or an account id.
					lock: held[i]?.split(":")[0],
					error: errorClass(result.reason),
				});
			}
		}
	}
}
