import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	type CrmCalendarEvent,
	type CrmIntegrationRow,
	createOAuthState,
	exchangeGmailCode,
	getGmailThread,
	gmailAuthorizeUrl,
	gmailConfigured,
	hasCalendarAccess,
	listCalendarMeetings,
	listGmailThreads,
	readOAuthState,
	sealCredentials,
	sendGmail,
	upsertMeetingActivity,
} from "@/lib/crm-integrations.js";
import { canUseMailbox, logCrmMail, SENT_NOT_LOGGED } from "@/lib/crm-mail.js";
import {
	draftViewFromToken,
	enforceSendGuards,
	issueDraftToken,
	type OutreachAccount,
	outreachAccountFromEntry,
	resolveOutreachAccounts,
	sendGuardFields,
	withOutreachLock,
} from "@/lib/outreach-guard.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import {
	isFreeMailDomain,
	loadAccountPeople,
	loadCrmBook,
} from "@llmgateway/actions/crm";
import {
	CRM_INTEGRATION_PROVIDERS,
	db,
	desc,
	eq,
	shortid,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { mailboxKey } from "@llmgateway/shared/email-address";

import type { ServerTypes } from "@/vars.js";

/**
 * Gmail and Google Calendar inside the enterprise CRM: admins connect a
 * mailbox once, then read and answer the threads an account's people are on,
 * send new mail and see every meeting with them (Calendly bookings included,
 * since Calendly writes them to the host's calendar), all from the account
 * page. Sent mail and held meetings land in the account's activity feed.
 */
export const adminCrmIntegrations = new OpenAPIHono<ServerTypes>();

adminCrmIntegrations.use("/*", adminMiddleware);

const adminUrl = () => process.env.ADMIN_URL ?? "http://localhost:3006";

const integrationSchema = z.object({
	id: z.string(),
	provider: z.enum(CRM_INTEGRATION_PROVIDERS),
	accountEmail: z.string(),
	displayName: z.string().nullable(),
	ownerEmail: z.string().nullable(),
	mine: z.boolean(),
	shared: z.boolean(),
	// Gmail connections made before calendar access was requested need a
	// reconnect to show up on the calls page.
	calendar: z.boolean(),
	createdAt: z.string(),
});

type IntegrationWithOwner = CrmIntegrationRow & {
	ownerEmail: string | null;
};

async function loadIntegrations(): Promise<IntegrationWithOwner[]> {
	const rows = await db
		.select({
			integration: tables.crmIntegration,
			ownerEmail: tables.user.email,
		})
		.from(tables.crmIntegration)
		.leftJoin(tables.user, eq(tables.user.id, tables.crmIntegration.userId))
		.orderBy(desc(tables.crmIntegration.createdAt));
	return rows.map((r) => ({ ...r.integration, ownerEmail: r.ownerEmail }));
}

function serializeIntegration(
	row: IntegrationWithOwner,
	userId: string,
): z.infer<typeof integrationSchema> {
	return {
		id: row.id,
		provider: row.provider,
		accountEmail: row.accountEmail,
		displayName: row.displayName,
		ownerEmail: row.ownerEmail,
		mine: row.userId === userId,
		shared: row.shared,
		calendar: row.provider === "gmail" && hasCalendarAccess(row),
		createdAt: row.createdAt.toISOString(),
	};
}

const listIntegrations = createRoute({
	method: "get",
	path: "/crm/integrations",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							integrations: z.array(integrationSchema),
							gmailAvailable: z.boolean(),
						})
						.openapi({}),
				},
			},
			description: "Connected mailboxes.",
		},
	},
});

adminCrmIntegrations.openapi(listIntegrations, async (c) => {
	const userId = c.get("user")!.id;
	const rows = await loadIntegrations();
	return c.json({
		integrations: rows.map((r) => serializeIntegration(r, userId)),
		gmailAvailable: gmailConfigured(),
	});
});

const connectGmail = createRoute({
	method: "post",
	path: "/crm/integrations/gmail/connect",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({ shared: z.boolean().optional() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ url: z.string() }).openapi({}),
				},
			},
			description: "Google consent URL to send the browser to.",
		},
	},
});

adminCrmIntegrations.openapi(connectGmail, async (c) => {
	const state = createOAuthState({
		userId: c.get("user")!.id,
		sessionId: c.get("session")!.id,
		shared: c.req.valid("json").shared ?? false,
	});
	c.header("Cache-Control", "no-store");
	return c.json({ url: gmailAuthorizeUrl(state) });
});

const gmailCallback = createRoute({
	method: "get",
	path: "/crm/integrations/gmail/callback",
	request: {
		query: z.object({
			code: z.string().optional(),
			state: z.string().optional(),
			error: z.string().optional(),
		}),
	},
	responses: {
		302: { description: "Back to the CRM integrations page." },
	},
});

adminCrmIntegrations.openapi(gmailCallback, async (c) => {
	const { code, state, error } = c.req.valid("query");
	const target = new URL("/crm/settings", adminUrl());
	target.searchParams.set("integration", "gmail");
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	try {
		if (error || !code || !state) {
			throw new HTTPException(400, {
				message:
					error === "access_denied"
						? "Google access was declined."
						: "Google did not return an authorization code.",
			});
		}
		const { shared } = readOAuthState(state, {
			userId: c.get("user")!.id,
			sessionId: c.get("session")!.id,
		});
		const { credentials, email } = await exchangeGmailCode(code);
		const id = shortid();
		const userId = c.get("user")!.id;
		const existing = await db.query.crmIntegration.findFirst({
			where: { provider: "gmail", accountEmail: email },
		});
		if (existing) {
			await db
				.update(tables.crmIntegration)
				.set({
					userId,
					shared,
					credentials: sealCredentials(existing.id, credentials),
				})
				.where(eq(tables.crmIntegration.id, existing.id));
		} else {
			await db.insert(tables.crmIntegration).values({
				id,
				provider: "gmail",
				userId,
				accountEmail: email,
				displayName: null,
				credentials: sealCredentials(id, credentials),
				shared,
			});
		}
		target.searchParams.set("status", "connected");
		target.searchParams.set("account", email);
	} catch (err) {
		target.searchParams.set("status", "error");
		target.searchParams.set(
			"message",
			err instanceof HTTPException
				? err.message
				: "Connecting Gmail failed. Try again.",
		);
		if (!(err instanceof HTTPException)) {
			logger.error("CRM Gmail callback failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return c.redirect(target.toString(), 302);
});

const integrationIdParam = z.object({ integrationId: z.string().min(1) });

async function ownedIntegration(
	integrationId: string,
	userId: string,
): Promise<CrmIntegrationRow> {
	const row = await db.query.crmIntegration.findFirst({
		where: { id: integrationId },
	});
	if (!row) {
		throw new HTTPException(404, { message: "Integration not found" });
	}
	if (row.userId !== userId) {
		throw new HTTPException(403, {
			message: "Only the admin who connected this account can change it",
		});
	}
	return row;
}

const updateIntegration = createRoute({
	method: "patch",
	path: "/crm/integrations/{integrationId}",
	request: {
		params: integrationIdParam,
		body: {
			content: {
				"application/json": { schema: z.object({ shared: z.boolean() }) },
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ ok: z.boolean() }).openapi({}),
				},
			},
			description: "Integration updated.",
		},
	},
});

adminCrmIntegrations.openapi(updateIntegration, async (c) => {
	const { integrationId } = c.req.valid("param");
	const { shared } = c.req.valid("json");
	await ownedIntegration(integrationId, c.get("user")!.id);
	await db
		.update(tables.crmIntegration)
		.set({ shared })
		.where(eq(tables.crmIntegration.id, integrationId));
	return c.json({ ok: true });
});

const deleteIntegration = createRoute({
	method: "delete",
	path: "/crm/integrations/{integrationId}",
	request: { params: integrationIdParam },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ ok: z.boolean() }).openapi({}),
				},
			},
			description: "Integration disconnected.",
		},
	},
});

adminCrmIntegrations.openapi(deleteIntegration, async (c) => {
	const { integrationId } = c.req.valid("param");
	await ownedIntegration(integrationId, c.get("user")!.id);
	await db
		.delete(tables.crmIntegration)
		.where(eq(tables.crmIntegration.id, integrationId));
	return c.json({ ok: true });
});

// --- Account mail -----------------------------------------------------------

const accountIdParam = z.object({ id: z.string().min(1) });

const addressSchema = z.object({
	name: z.string().nullable(),
	email: z.string(),
});

const threadSummarySchema = z.object({
	integrationId: z.string(),
	mailbox: z.string(),
	threadId: z.string(),
	subject: z.string(),
	snippet: z.string(),
	lastAt: z.string(),
	lastFrom: addressSchema.nullable(),
	participants: z.array(addressSchema),
	messageCount: z.number(),
	unread: z.boolean(),
});

const mailboxSchema = z.object({
	id: z.string(),
	email: z.string(),
	canSend: z.boolean(),
});

async function accountContext(id: string) {
	const book = await loadCrmBook();
	const entry = book.get(id);
	if (!entry) {
		throw new HTTPException(404, { message: "Account not found" });
	}
	const people = await loadAccountPeople(entry);
	return {
		entry,
		people,
		emails: people.map((p) => p.email),
		// Only a corporate domain widens the search; "gmail.com" would match
		// every thread in the mailbox.
		domain:
			entry.domain && !isFreeMailDomain(entry.domain) ? entry.domain : null,
	};
}

const listAccountMail = createRoute({
	method: "get",
	path: "/crm/accounts/{id}/mail",
	request: { params: accountIdParam },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							threads: z.array(threadSummarySchema),
							mailboxes: z.array(mailboxSchema),
							// Vouches for the newest thread shown; pass it back on
							// send. Null when no thread loaded or a mailbox failed.
							draftToken: z.string().nullable(),
							errors: z.array(
								z.object({ mailbox: z.string(), message: z.string() }),
							),
						})
						.openapi({}),
				},
			},
			description:
				"Gmail threads with the account's people across every connected mailbox.",
		},
	},
});

adminCrmIntegrations.openapi(listAccountMail, async (c) => {
	const { id } = c.req.valid("param");
	const userId = c.get("user")!.id;
	const [{ emails, domain }, integrations] = await Promise.all([
		accountContext(id),
		db.query.crmIntegration.findMany({ where: { provider: "gmail" } }),
	]);
	const errors: { mailbox: string; message: string }[] = [];
	const results = await Promise.all(
		integrations.map(async (row) => {
			try {
				return await listGmailThreads(row, emails, domain);
			} catch (error) {
				errors.push({
					mailbox: row.accountEmail,
					message:
						error instanceof HTTPException
							? error.message
							: "Gmail request failed",
				});
				return [];
			}
		}),
	);
	const threads = results
		.flat()
		.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
	return c.json({
		threads,
		// Mail a failed mailbox holds was never shown, so nothing is vouched for.
		draftToken:
			errors.length > 0
				? null
				: issueDraftToken(`crm:${id}`, threads[0]?.lastAt),
		mailboxes: integrations.map((row) => ({
			id: row.id,
			email: row.accountEmail,
			canSend: canUseMailbox(row, userId),
		})),
		errors,
	});
});

const messageSchema = z.object({
	id: z.string(),
	messageId: z.string(),
	from: addressSchema.nullable(),
	to: z.array(addressSchema),
	cc: z.array(addressSchema),
	subject: z.string(),
	date: z.string(),
	snippet: z.string(),
	text: z.string(),
	unread: z.boolean(),
	attachments: z.array(z.string()),
});

const getThread = createRoute({
	method: "get",
	path: "/crm/integrations/{integrationId}/threads/{threadId}",
	request: {
		params: integrationIdParam.extend({ threadId: z.string().min(1) }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							mailbox: z.string(),
							messages: z.array(messageSchema),
							// Vouches for the thread's newest message; pass it back
							// on reply.
							draftToken: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description: "Every message in a thread.",
		},
	},
});

adminCrmIntegrations.openapi(getThread, async (c) => {
	const { integrationId, threadId } = c.req.valid("param");
	const row = await db.query.crmIntegration.findFirst({
		where: { id: integrationId, provider: "gmail" },
	});
	if (!row) {
		throw new HTTPException(404, { message: "Mailbox not found" });
	}
	const messages = await getGmailThread(row, threadId);
	return c.json({
		mailbox: row.accountEmail,
		messages,
		draftToken: issueDraftToken(
			`crm-thread:${integrationId}:${threadId}`,
			messages.reduce<string | null>(
				(latest, m) => (!latest || m.date > latest ? m.date : latest),
				null,
			),
		),
	});
});

const activitySchema = z.object({
	id: z.string(),
	kind: z.string(),
	subject: z.string(),
	createdAt: z.string(),
});

const sendMail = createRoute({
	method: "post",
	path: "/crm/accounts/{id}/mail",
	request: {
		params: accountIdParam,
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							integrationId: z.string().min(1),
							to: z.array(z.string().email()).min(1).max(20),
							cc: z.array(z.string().email()).max(20).optional(),
							subject: z.string().min(1).max(500),
							text: z.string().min(1).max(50_000),
							threadId: z.string().max(64).optional(),
							inReplyTo: z
								.string()
								.max(2000)
								.regex(/^[^\r\n]*$/)
								.optional(),
							references: z
								.string()
								.max(8000)
								.regex(/^[^\r\n]*$/)
								.optional(),
							...sendGuardFields,
						})
						// No Bcc or other unknown recipient field slips past the guard.
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							threadId: z.string(),
							messageId: z.string(),
							// Null when the email went out but the CRM feed write
							// failed; `warning` then says so.
							activity: activitySchema.nullable(),
							warning: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description: "Mail sent and logged on the account.",
		},
	},
});

adminCrmIntegrations.openapi(sendMail, async (c) => {
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const user = c.get("user")!;
	const [{ entry, people }, row] = await Promise.all([
		accountContext(id),
		db.query.crmIntegration.findFirst({
			where: { id: body.integrationId, provider: "gmail" },
		}),
	]);
	if (!row) {
		throw new HTTPException(404, { message: "Mailbox not found" });
	}
	if (!canUseMailbox(row, user.id)) {
		throw new HTTPException(403, {
			message: `${row.accountEmail} is a private mailbox. Ask its owner to share it or connect your own.`,
		});
	}
	const named = (email: string) => ({
		email: email.toLowerCase(),
		name: people.find((p) => p.email === email.toLowerCase())?.name ?? null,
	});
	const to = body.to.map(named);
	const cc = (body.cc ?? []).map(named);
	const recipients = [...to, ...cc].map((a) => a.email);
	const account = outreachAccountFromEntry(entry, people);
	const known = new Set(people.map((p) => mailboxKey(p.email)));
	const ofAccount = (email: string) =>
		known.has(mailboxKey(email)) ||
		(!!account.domain && email.toLowerCase().endsWith(`@${account.domain}`));
	// A reply must be in a thread with this account's people, or any thread id
	// would turn new outreach into a "reply".
	const thread = body.threadId ? await getGmailThread(row, body.threadId) : [];
	if (
		body.threadId &&
		!thread.some((m) =>
			[m.from, ...m.to, ...m.cc].some((a) => !!a && ofAccount(a.email)),
		)
	) {
		throw new HTTPException(409, {
			message: `This thread is not with ${account.name}. Reply from the account the thread belongs to, or start a new email.`,
		});
	}
	const view = draftViewFromToken(body.draftToken, [
		`crm:${entry.id}`,
		...(body.threadId ? [`crm-thread:${row.id}:${body.threadId}`] : []),
	]);
	// The token vouches only for people its view showed: the thread's
	// participants, or the account's people and domain.
	const participants = new Set(
		thread
			.flatMap((m) => [m.from, ...m.to, ...m.cc])
			.flatMap((a) => (a ? [mailboxKey(a.email)] : [])),
	);
	const shown = (email: string) =>
		!!view &&
		(view.scope.startsWith("crm-thread:")
			? participants.has(mailboxKey(email))
			: ofAccount(email));
	// Every account a recipient belongs to is checked. A recipient the view
	// showed is checked against the token with this account; anyone else is
	// checked on their own, as a new conversation and without the token.
	const book = await loadCrmBook();
	const covered: string[] = [];
	const coveredAccounts: OutreachAccount[] = [account];
	const purpose = body.threadId ? ("reply" as const) : ("outreach" as const);
	const uncovered: {
		email: string;
		accounts: OutreachAccount[];
		purpose: "reply" | "outreach";
	}[] = [];
	for (const email of recipients) {
		const others = (
			await resolveOutreachAccounts(email, null, new Date(), book)
		).filter((a) => a.id !== entry.id);
		if (shown(email)) {
			covered.push(email);
			coveredAccounts.push(
				...others.filter((a) => !coveredAccounts.some((b) => b.id === a.id)),
			);
		} else {
			// Someone at this account, or already on the thread, is still in this
			// conversation; anyone else is a new one.
			const inConversation =
				ofAccount(email) || participants.has(mailboxKey(email));
			uncovered.push({
				email,
				accounts: [...(ofAccount(email) ? [account] : []), ...others],
				purpose: inConversation ? purpose : "outreach",
			});
		}
	}
	const { sent, activity } = await withOutreachLock(
		recipients,
		[
			...coveredAccounts.map((a) => a.id),
			...uncovered.flatMap((o) => o.accounts.map((a) => a.id)),
		],
		async () => {
			// Every group's reasons together, so a 409 lists them all and an
			// unsubscribe anywhere stops the send before any override note.
			await enforceSendGuards(
				[
					{
						purpose,
						seenAt: view?.seenAt ?? null,
						// The account's mail view shows everyone at this account,
						// not at the other accounts a recipient belongs to.
						seenCovers:
							view?.scope.startsWith("crm:") && coveredAccounts.length === 1
								? ("accounts" as const)
								: ("recipients" as const),
						recipients: covered,
						accounts: coveredAccounts,
					},
					...uncovered.map((other) => ({
						purpose: other.purpose,
						seenAt: null,
						recipients: [other.email],
						accounts: other.accounts,
					})),
				],
				{
					override: body.override,
					actorEmail: user.email,
					channel: `CRM mail from ${row.accountEmail}`,
				},
			);
			const sent = await sendGmail(row, {
				from: { email: row.accountEmail, name: row.displayName },
				to,
				cc,
				subject: body.subject,
				text: body.text,
				threadId: body.threadId,
				inReplyTo: body.inReplyTo,
				references: body.references,
			});
			const activity = await logCrmMail({
				accountId: entry.id,
				mailbox: row.accountEmail,
				messageId: sent.id,
				to,
				subject: body.subject,
				text: body.text,
				reply: !!body.threadId,
				authorEmail: user.email,
			}).catch((error: unknown) => {
				// The email is out; failing the request would invite a resend.
				logger.error("CRM mail sent but not logged on its account", {
					accountId: entry.id,
					messageId: sent.id,
					error: error instanceof Error ? error.message : String(error),
				});
				return null;
			});
			return { sent, activity };
		},
	);
	return c.json({
		threadId: sent.threadId,
		messageId: sent.id,
		activity: activity
			? {
					id: activity.id,
					kind: activity.kind,
					subject: activity.subject,
					createdAt: activity.createdAt.toISOString(),
				}
			: null,
		warning: activity ? null : SENT_NOT_LOGGED,
	});
});

// --- Account meetings -------------------------------------------------------

const MEETING_LOOKBACK_MS = 365 * 86_400_000;
const MEETING_HORIZON_MS = 90 * 86_400_000;

const meetingSchema = z.object({
	integrationId: z.string(),
	calendar: z.string(),
	eventId: z.string(),
	uid: z.string(),
	name: z.string(),
	startAt: z.string(),
	endAt: z.string(),
	location: z.string().nullable(),
	joinUrl: z.string().nullable(),
	htmlLink: z.string().nullable(),
	// The account's people on the invite.
	contactEmails: z.array(z.string()),
});

const listAccountMeetings = createRoute({
	method: "get",
	path: "/crm/accounts/{id}/meetings",
	request: { params: accountIdParam },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							meetings: z.array(meetingSchema),
							calendars: z.array(
								z.object({ id: z.string(), email: z.string() }),
							),
							errors: z.array(
								z.object({ calendar: z.string(), message: z.string() }),
							),
						})
						.openapi({}),
				},
			},
			description:
				"Calendar events with the account's people across every connected Google calendar, from a year back to 90 days ahead.",
		},
	},
});

adminCrmIntegrations.openapi(listAccountMeetings, async (c) => {
	const { id } = c.req.valid("param");
	const [{ entry, people, emails }, rows] = await Promise.all([
		accountContext(id),
		db.query.crmIntegration.findMany({
			where: { provider: "gmail" },
			orderBy: { createdAt: "asc" },
		}),
	]);
	const calendars = rows.filter(hasCalendarAccess);
	const now = Date.now();
	const range = {
		from: new Date(now - MEETING_LOOKBACK_MS),
		to: new Date(now + MEETING_HORIZON_MS),
	};
	const errors: { calendar: string; message: string }[] = [];
	const lists = await Promise.all(
		calendars.map(async (row) => {
			try {
				return await listCalendarMeetings(row, emails, range);
			} catch (error) {
				errors.push({
					calendar: row.accountEmail,
					message:
						error instanceof HTTPException
							? error.message
							: "Calendar request failed",
				});
				return [];
			}
		}),
	);
	const known = new Set(emails.map((email) => email.toLowerCase()));
	const seen = new Set<string>();
	const events: CrmCalendarEvent[] = lists.flat().filter((event) => {
		if (seen.has(event.uid)) {
			return false;
		}
		seen.add(event.uid);
		return true;
	});
	events.sort((a, b) => b.startAt.localeCompare(a.startAt));
	const meetings = events.map((event) => ({
		integrationId: event.integrationId,
		calendar: event.calendar,
		eventId: event.eventId,
		uid: event.uid,
		name: event.summary,
		startAt: event.startAt,
		endAt: event.endAt,
		location: event.location,
		joinUrl: event.joinUrl,
		htmlLink: event.htmlLink,
		contactEmails: event.attendees
			.map((a) => a.email)
			.filter((email) => known.has(email)),
	}));
	// Only held meetings go into the feed: an upcoming one can still be
	// canceled, which would leave a stale entry behind.
	const held = events.filter((event) => new Date(event.endAt).getTime() < now);
	if (held.length) {
		await db
			.insert(tables.crmAccount)
			.values({ id: entry.id })
			.onConflictDoNothing();
		for (const event of held) {
			const contact = event.attendees.find((a) => known.has(a.email))!;
			await upsertMeetingActivity(entry.id, event, {
				email: contact.email,
				name: people.find((p) => p.email === contact.email)?.name,
			});
		}
	}
	return c.json({
		meetings,
		calendars: calendars.map((row) => ({
			id: row.id,
			email: row.accountEmail,
		})),
		errors,
	});
});
