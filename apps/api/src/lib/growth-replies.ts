import {
	type CrmMailHeaders,
	GMAIL_INBOUND_REF,
	getGmailThreadHeaders,
	isOwnAddress,
	searchGmailMessages,
} from "@/lib/crm-integrations.js";
import {
	corporateDomain,
	loadCrmBook,
	resolveAccountIdForEmail,
} from "@/lib/crm.js";

import { and, db, desc, eq, inArray, isNotNull, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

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
const MAX_PROSPECTS = 500;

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
 * domain or homepage. Returns the account id, or null without either.
 */
export async function promoteProspectToCrm(
	prospect: ProspectRow,
	ownerEmail: string | null,
): Promise<string | null> {
	const domain =
		corporateDomain(prospect.contactEmail) ?? companyHost(prospect.url);
	if (!domain) {
		return null;
	}
	await db.transaction(async (tx) => {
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
		await tx
			.update(tables.growthProspect)
			.set({ crmAccountId: domain })
			.where(eq(tables.growthProspect.id, prospect.id));
	});
	return domain;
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
	errors: { mailbox: string; message: string }[];
}

function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

export async function syncGrowthReplies(
	options: { prospectIds?: string[] } = {},
): Promise<ReplySyncResult> {
	const integrations = await db.query.crmIntegration.findMany({
		where: { provider: "gmail" },
	});
	if (integrations.length === 0) {
		return { checked: 0, matched: 0, errors: [] };
	}
	const prospects = await db
		.select()
		.from(tables.growthProspect)
		.where(
			and(
				isNotNull(tables.growthProspect.contactEmail),
				isNotNull(tables.growthProspect.lastContactedAt),
				inArray(tables.growthProspect.status, [...AWAITING_STATUSES]),
				options.prospectIds
					? inArray(tables.growthProspect.id, options.prospectIds)
					: undefined,
			),
		)
		.orderBy(desc(tables.growthProspect.lastContactedAt))
		.limit(MAX_PROSPECTS);
	if (prospects.length === 0) {
		return { checked: 0, matched: 0, errors: [] };
	}
	const byId = new Map(prospects.map((p) => [p.id, p]));
	const byEmail = new Map<string, ProspectRow[]>();
	for (const p of prospects) {
		const email = p.contactEmail!.toLowerCase();
		byEmail.set(email, [...(byEmail.get(email) ?? []), p]);
	}
	const threads = await db
		.selectDistinct({
			prospectId: tables.growthTouch.prospectId,
			mailbox: tables.growthTouch.mailbox,
			threadId: tables.growthTouch.threadId,
		})
		.from(tables.growthTouch)
		.where(
			and(
				inArray(tables.growthTouch.prospectId, [...byId.keys()]),
				isNotNull(tables.growthTouch.threadId),
			),
		);
	const mailboxes = new Set(
		integrations.map((row) => row.accountEmail.toLowerCase()),
	);
	const matches = new Map<string, ReplyMatch>();
	const consider = (
		prospect: ProspectRow,
		message: CrmMailHeaders,
		mailbox: string,
		by: ReplyMatch["by"],
	) => {
		if (new Date(message.date) <= prospect.lastContactedAt!) {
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
			for (const batch of chunks([...byEmail.keys()], ADDRESSES_PER_SEARCH)) {
				const since = Math.min(
					...batch.flatMap((email) =>
						byEmail.get(email)!.map((p) => p.lastContactedAt!.getTime()),
					),
				);
				const q = `{${batch.map((email) => `from:${email}`).join(" ")}} after:${Math.floor(since / 1000)} -in:spam -in:trash`;
				for (const message of await searchGmailMessages(row, q)) {
					for (const prospect of byEmail.get(message.from?.email ?? "") ?? []) {
						consider(prospect, message, row.accountEmail, "address");
					}
				}
			}
			const own = row.accountEmail.toLowerCase();
			for (const t of threads) {
				if (t.mailbox?.toLowerCase() !== own || !t.threadId) {
					continue;
				}
				for (const message of await getGmailThreadHeaders(row, t.threadId)) {
					if (message.from && !isOwnAddress(message.from.email, mailboxes)) {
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
				mailbox: row.accountEmail,
				error: message,
			});
			errors.push({ mailbox: row.accountEmail, message });
		}
	}
	let matched = 0;
	const book = matches.size > 0 ? await loadCrmBook() : null;
	for (const match of matches.values()) {
		if (!(await recordReply(match))) {
			continue;
		}
		matched += 1;
		try {
			await logReplyOnAccount(match, book!);
		} catch (error) {
			// The reply is recorded on the prospect; only the CRM note is missing.
			const message = error instanceof Error ? error.message : String(error);
			logger.error("Growth reply recorded but not logged on its CRM account", {
				prospectId: match.prospect.id,
				messageId: match.message.id,
				error: message,
			});
			errors.push({ mailbox: match.mailbox, message });
		}
	}
	return { checked: prospects.length, matched, errors };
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
		if (
			!current ||
			!(AWAITING_STATUSES as readonly string[]).includes(current.status)
		) {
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
				eventId: `gmail-reply:${match.message.id}`,
				mailbox: match.mailbox,
				threadId: match.message.threadId,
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
