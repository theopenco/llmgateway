import { HTTPException } from "hono/http-exception";

import {
	type CrmMailHeaders,
	GMAIL_INBOUND_REF,
	getGmailThreadHeaders,
	GmailNotFoundError,
	isOwnAddress,
	searchGmailMessages,
} from "@/lib/crm-integrations.js";
import { errorClass } from "@/lib/log-safe.js";
import { chunks } from "@/utils/chunks.js";

import {
	corporateDomain,
	loadCrmBook,
	resolveAccountIdForEmail,
} from "@llmgateway/actions/crm";
import {
	and,
	db,
	desc,
	gte,
	eq,
	inArray,
	isNotNull,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { mailboxKey } from "@llmgateway/shared/email-address";

type ProspectRow = typeof tables.growthProspect.$inferSelect;

/**
 * Outreach replies land in the shared CRM inbox (GROWTH_REPLY_TO). This finds
 * replies there from contacted prospects, by sender address or by the Gmail
 * thread a CRM send went out in, marks the prospect replied, stops its
 * sequence and logs the reply on its CRM account.
 */

// Prospects still waiting for an answer.
const AWAITING_STATUSES = ["contacted", "unresponsive"] as const;
const ADDRESSES_PER_SEARCH = 20;
// Prospects contacted longer ago than this are no longer waiting for a reply.
const REPLY_WINDOW_MS = 365 * 86_400_000;

// A company's own site only: a URL with a path (a subreddit, a GitHub org,
// a listing page) belongs to another company's domain.
export function companyHost(url: string | null): string | null {
	if (!url) {
		return null;
	}
	try {
		const parsed = new URL(url);
		if (parsed.pathname !== "/" && parsed.pathname !== "") {
			return null;
		}
		return parsed.hostname.replace(/^www\./, "").toLowerCase();
	} catch {
		return null;
	}
}

/**
 * Adds the prospect's company to the CRM as a lead, keyed by its work email
 * domain or homepage as it is now. Returns the account id, or null without
 * either. When the address changed since `prospect` was read, the company it
 * was read with is added but not linked; with `mustLink` nothing is.
 */
export async function promoteProspectToCrm(
	read: ProspectRow,
	ownerEmail: string | null,
	{ mustLink = false }: { mustLink?: boolean } = {},
): Promise<string | null> {
	return await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(tables.growthProspect)
			.where(eq(tables.growthProspect.id, read.id))
			.for("update");
		const sameContact = current?.contactEmail === read.contactEmail;
		if (!sameContact && mustLink) {
			throw new HTTPException(409, {
				message:
					"This target changed since you opened it. Reload and try again.",
			});
		}
		const prospect = current && sameContact ? current : read;
		const domain =
			corporateDomain(prospect.contactEmail) ?? companyHost(prospect.url);
		if (!domain) {
			return null;
		}
		await tx
			.insert(tables.crmAccount)
			.values({
				id: domain,
				displayName: prospect.name,
				manual: true,
				ownerEmail,
				stage: "lead",
				website: prospect.url,
			})
			.onConflictDoUpdate({
				target: tables.crmAccount.id,
				set: { manual: true },
			});
		if (prospect.contactEmail) {
			await tx
				.insert(tables.crmContact)
				.values({
					accountId: domain,
					email: prospect.contactEmail.toLowerCase(),
					name: prospect.contactName,
				})
				.onConflictDoNothing();
		}
		if (sameContact) {
			await tx
				.update(tables.growthProspect)
				.set({ crmAccountId: domain })
				.where(eq(tables.growthProspect.id, read.id));
		}
		return domain;
	});
}

interface ReplyMatch {
	prospect: ProspectRow;
	message: CrmMailHeaders;
	mailbox: string;
	by: "address" | "thread";
}

export interface ReplySyncResult {
	checked: number;
	matched: number;
	bounced: number;
	autoReplies: number;
	errors: { mailbox: string; message: string }[];
}

export async function syncGrowthReplies(
	options: { prospectIds?: string[] } = {},
): Promise<ReplySyncResult> {
	const integrations = await db.query.crmIntegration.findMany({
		where: { provider: "gmail" },
	});
	if (integrations.length === 0) {
		return { checked: 0, matched: 0, bounced: 0, autoReplies: 0, errors: [] };
	}
	const prospects = await db
		.select()
		.from(tables.growthProspect)
		.where(
			and(
				isNotNull(tables.growthProspect.contactEmail),
				gte(
					tables.growthProspect.lastContactedAt,
					new Date(Date.now() - REPLY_WINDOW_MS),
				),
				inArray(tables.growthProspect.status, [...AWAITING_STATUSES]),
				options.prospectIds
					? inArray(tables.growthProspect.id, options.prospectIds)
					: undefined,
			),
		)
		.orderBy(desc(tables.growthProspect.lastContactedAt));
	if (prospects.length === 0) {
		return { checked: 0, matched: 0, bounced: 0, autoReplies: 0, errors: [] };
	}
	const byId = new Map(prospects.map((p) => [p.id, p]));
	// By mailbox: someone mailed at `jane+x@` may answer from `jane@`.
	const byMailbox = new Map<string, ProspectRow[]>();
	const addresses = new Set<string>();
	for (const p of prospects) {
		const email = p.contactEmail!.toLowerCase();
		const key = mailboxKey(email);
		byMailbox.set(key, [...(byMailbox.get(key) ?? []), p]);
		addresses.add(email).add(key);
	}
	const touches = await db
		.selectDistinct({
			prospectId: tables.growthTouch.prospectId,
			mailbox: tables.growthTouch.mailbox,
			threadId: tables.growthTouch.threadId,
			kind: tables.growthTouch.kind,
			contactEmail: tables.growthTouch.contactEmail,
		})
		.from(tables.growthTouch)
		.where(
			and(
				inArray(tables.growthTouch.prospectId, [...byId.keys()]),
				isNotNull(tables.growthTouch.threadId),
			),
		);
	const threads = new Map<
		string,
		{
			prospectId: string;
			mailbox: string;
			threadId: string;
			sentTo: string[];
		}
	>();
	for (const t of touches) {
		if (!t.mailbox || !t.threadId) {
			continue;
		}
		const mailbox = t.mailbox.toLowerCase();
		const id = `${t.prospectId}:${mailbox}:${t.threadId}`;
		const thread = threads.get(id) ?? {
			prospectId: t.prospectId,
			mailbox,
			threadId: t.threadId,
			sentTo: [],
		};
		// A reply's touch keeps whoever wrote, so only sends say whom we mailed.
		if (t.kind === "sent" && t.contactEmail) {
			thread.sentTo.push(t.contactEmail);
		}
		threads.set(id, thread);
	}
	const mailboxes = new Set(
		integrations.map((row) => row.accountEmail.toLowerCase()),
	);
	// Whether a bounce in a thread is the current contact's: the address it
	// names, else only if we are known to have mailed them there and nobody else.
	const bouncedFor = (
		bounce: CrmMailHeaders,
		thread: { prospectId: string; sentTo: string[] },
		messages: CrmMailHeaders[],
	) => {
		const contact = mailboxKey(byId.get(thread.prospectId)!.contactEmail!);
		if (bounce.failedRecipients.length > 0) {
			return bounce.failedRecipients.map(mailboxKey).includes(contact);
		}
		const seen = messages
			.filter(
				(m) =>
					m.date <= bounce.date &&
					!!m.from &&
					isOwnAddress(m.from.email, mailboxes),
			)
			.flatMap((m) => m.recipients)
			.filter((email) => !isOwnAddress(email, mailboxes));
		const mailed = [...thread.sentTo, ...seen];
		return mailed.length > 0 && mailed.every((e) => mailboxKey(e) === contact);
	};
	const matches = new Map<string, ReplyMatch>();
	const autoReplies = new Map<string, ReplyMatch>();
	const consider = (
		prospect: ProspectRow,
		message: CrmMailHeaders,
		mailbox: string,
		by: ReplyMatch["by"],
	) => {
		if (new Date(message.date) <= prospect.lastContactedAt!) {
			return;
		}
		// An out-of-office or other auto-reply is not an answer, but is noted
		// on the prospect so a misjudged one is visible. A bounce marks the
		// prospect bounced.
		if (message.automatic && !message.bounce) {
			autoReplies.set(`${prospect.id}:${message.id}`, {
				prospect,
				message,
				mailbox,
				by,
			});
			return;
		}
		const current = matches.get(prospect.id);
		// The first answer after our email is the reply.
		if (!current || message.date < current.message.date) {
			matches.set(prospect.id, { prospect, message, mailbox, by });
		}
	};
	const errors: ReplySyncResult["errors"] = [];
	for (const row of integrations) {
		try {
			const search = async (batch: string[]): Promise<void> => {
				const since = Math.min(
					...batch.flatMap((email) =>
						byMailbox
							.get(mailboxKey(email))!
							.map((p) => p.lastContactedAt!.getTime()),
					),
				);
				const q = `{${batch.map((email) => `from:${email}`).join(" ")}} after:${Math.floor(since / 1000)} -in:spam -in:trash`;
				const found = await searchGmailMessages(row, q);
				for (const message of found.messages) {
					if (message.from && isOwnAddress(message.from.email, mailboxes)) {
						continue;
					}
					for (const prospect of byMailbox.get(
						mailboxKey(message.from?.email ?? ""),
					) ?? []) {
						consider(prospect, message, row.accountEmail, "address");
					}
				}
				if (found.complete) {
					return;
				}
				if (batch.length > 1) {
					// One noisy sender must not hide the others' replies.
					for (const email of batch) {
						await search([email]);
					}
					return;
				}
				errors.push({
					mailbox: row.accountEmail,
					message: `Too much mail from ${batch[0]} to read it all; an older reply may be missing.`,
				});
			};
			for (const batch of chunks([...addresses], ADDRESSES_PER_SEARCH)) {
				await search(batch);
			}
			const own = row.accountEmail.toLowerCase();
			for (const t of threads.values()) {
				if (t.mailbox !== own) {
					continue;
				}
				let messages: CrmMailHeaders[];
				try {
					messages = await getGmailThreadHeaders(row, t.threadId);
				} catch (error) {
					if (!(error instanceof GmailNotFoundError)) {
						throw error;
					}
					// Deleted in Gmail for good: it must not hide the other threads.
					logger.warn("Growth reply sync skipped a deleted Gmail thread", {
						integrationId: row.id,
						prospectId: t.prospectId,
					});
					continue;
				}
				for (const message of messages) {
					if (
						message.from &&
						!isOwnAddress(message.from.email, mailboxes) &&
						!(message.bounce && !bouncedFor(message, t, messages))
					) {
						consider(
							byId.get(t.prospectId)!,
							message,
							row.accountEmail,
							"thread",
						);
					}
				}
			}
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Gmail request failed";
			logger.warn("Growth reply sync could not read a CRM mailbox", {
				integrationId: row.id,
				error: errorClass(error),
			});
			errors.push({ mailbox: row.accountEmail, message });
		}
	}
	let matched = 0;
	let bounced = 0;
	let autoReplied = 0;
	for (const match of autoReplies.values()) {
		if (await recordAutoReply(match)) {
			autoReplied += 1;
		}
	}
	const book = matches.size > 0 ? await loadCrmBook() : null;
	for (const match of matches.values()) {
		// Skip a match the prospect no longer fits before any CRM write;
		// recordReply checks again under the row lock.
		if (!(await stillMatches(match))) {
			continue;
		}
		if (match.message.bounce) {
			if (await recordBounce(match)) {
				bounced += 1;
			}
			continue;
		}
		// The CRM note first: it is idempotent, so a failure leaves the
		// prospect awaiting and the next sync retries both.
		try {
			await logReplyOnAccount(match, book!);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error("Growth reply could not be logged on its CRM account", {
				prospectId: match.prospect.id,
				messageId: match.message.id,
				error: errorClass(error),
			});
			errors.push({ mailbox: match.mailbox, message });
			continue;
		}
		if (await recordReply(match)) {
			matched += 1;
		}
	}
	return {
		checked: prospects.length,
		matched,
		bounced,
		autoReplies: autoReplied,
		errors,
	};
}

/** Notes a skipped auto-reply on the prospect; the status stays. */
async function recordAutoReply(match: ReplyMatch): Promise<boolean> {
	const from = match.message.from?.email ?? "unknown sender";
	const [touch] = await db
		.insert(tables.growthTouch)
		.values({
			prospectId: match.prospect.id,
			kind: "note",
			subject: `Auto-reply skipped: ${match.message.subject || "(no subject)"}`,
			body: `An automatic reply from ${from} in ${match.mailbox} was not counted as a reply. If a person wrote it, mark the target replied.`,
			createdAt: new Date(match.message.date),
			eventId: `gmail-reply:${match.prospect.id}:${match.message.id}`,
			mailbox: match.mailbox,
			threadId: match.message.threadId,
			contactEmail: match.prospect.contactEmail,
		})
		.onConflictDoNothing()
		.returning({ id: tables.growthTouch.id });
	if (touch) {
		logger.info("Growth reply sync skipped an auto-reply", {
			prospectId: match.prospect.id,
			messageId: match.message.id,
		});
	}
	return !!touch;
}

/** A delivery failure in a send's thread: the address does not work. */
async function recordBounce(match: ReplyMatch): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(tables.growthProspect)
			.where(eq(tables.growthProspect.id, match.prospect.id))
			.for("update");
		if (!fits(current, match)) {
			return false;
		}
		const [touch] = await tx
			.insert(tables.growthTouch)
			.values({
				prospectId: current.id,
				kind: "status",
				subject: `${current.status} → bounced`,
				body: `Delivery failure from ${match.message.from?.email ?? "the mail server"} in ${match.mailbox}.`,
				createdAt: new Date(match.message.date),
				eventId: `gmail-reply:${current.id}:${match.message.id}`,
				mailbox: match.mailbox,
				threadId: match.message.threadId,
				contactEmail: current.contactEmail,
			})
			.onConflictDoNothing()
			.returning({ id: tables.growthTouch.id });
		if (!touch) {
			return false;
		}
		await tx
			.update(tables.growthProspect)
			.set({ status: "bounced", nextFollowUpAt: null })
			.where(eq(tables.growthProspect.id, current.id));
		return true;
	});
}

function fits(
	current: ProspectRow | undefined,
	match: ReplyMatch,
): current is ProspectRow {
	return (
		!!current &&
		(AWAITING_STATUSES as readonly string[]).includes(current.status) &&
		current.contactEmail?.toLowerCase() ===
			match.prospect.contactEmail?.toLowerCase() &&
		!!current.lastContactedAt &&
		new Date(match.message.date) > current.lastContactedAt
	);
}

async function stillMatches(match: ReplyMatch): Promise<boolean> {
	const current = await db.query.growthProspect.findFirst({
		where: { id: match.prospect.id },
	});
	return fits(current, match);
}

async function recordReply(match: ReplyMatch): Promise<boolean> {
	const at = new Date(match.message.date);
	const from = match.message.from?.email ?? "unknown sender";
	return await db.transaction(async (tx) => {
		// The locked row: a status set meanwhile (won, unsubscribed) stays.
		const [current] = await tx
			.select()
			.from(tables.growthProspect)
			.where(eq(tables.growthProspect.id, match.prospect.id))
			.for("update");
		// Still awaiting, still the same contact, and the reply still came
		// after our last email: an edit during the Gmail requests wins.
		if (!fits(current, match)) {
			return false;
		}
		const [touch] = await tx
			.insert(tables.growthTouch)
			.values({
				prospectId: current.id,
				kind: "reply",
				subject: match.message.subject || null,
				body: `Reply from ${from} in ${match.mailbox}, matched by ${match.by}.`,
				createdAt: at,
				eventId: `gmail-reply:${current.id}:${match.message.id}`,
				mailbox: match.mailbox,
				threadId: match.message.threadId,
				// Whoever wrote it: a colleague answering in the thread is not the
				// prospect, and a view listing this reply vouches only for them.
				contactEmail: match.message.from?.email ?? current.contactEmail,
			})
			.onConflictDoNothing()
			.returning({ id: tables.growthTouch.id });
		if (!touch) {
			return false;
		}
		await tx
			.update(tables.growthProspect)
			.set({
				status: "replied",
				repliedAt: current.repliedAt ?? at,
				nextFollowUpAt: null,
			})
			.where(eq(tables.growthProspect.id, current.id));
		return true;
	});
}

async function logReplyOnAccount(
	match: ReplyMatch,
	book: Awaited<ReturnType<typeof loadCrmBook>>,
): Promise<void> {
	const { prospect, message } = match;
	const known = prospect.crmAccountId
		? await db.query.crmAccount.findFirst({
				where: { id: prospect.crmAccountId },
				columns: { id: true },
			})
		: undefined;
	// A cold prospect who answers becomes a CRM lead.
	const accountId =
		known?.id ??
		(await resolveAccountIdForEmail(prospect.contactEmail!, book)) ??
		(await promoteProspectToCrm(prospect, prospect.ownerEmail));
	if (!accountId) {
		return;
	}
	await db
		.insert(tables.crmAccount)
		.values({ id: accountId })
		.onConflictDoNothing();
	await db
		.insert(tables.crmActivity)
		.values({
			accountId,
			kind: "email",
			subject: message.subject || `Reply from ${prospect.name}`,
			body: `Reply from ${message.from?.email ?? "unknown sender"} to growth outreach (${prospect.name}), received in ${match.mailbox}.`,
			contactEmail: message.from?.email ?? prospect.contactEmail,
			createdAt: new Date(message.date),
			externalRef: `${GMAIL_INBOUND_REF}${message.id}`,
		})
		.onConflictDoNothing();
}
