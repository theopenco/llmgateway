import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { AdminOnlyHTTPException, errorClass } from "@/lib/log-safe.js";

import { corporateDomain } from "@llmgateway/actions/crm";
import { db, eq, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";
import { mailboxKey } from "@llmgateway/shared/email-address";
import { getGatewayApiBaseUrl } from "@llmgateway/shared/gateway-url";

import { openConnector, sealConnector } from "./connectors/crypto.js";
import { growthFromAddress } from "./growth-mail.js";

export type CrmIntegrationRow = typeof tables.crmIntegration.$inferSelect;

const CREDENTIAL_OWNER = "crm";
const REQUEST_TIMEOUT_MS = 20_000;

export const GMAIL_SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/gmail.send",
];
export const CALENDAR_SCOPE =
	"https://www.googleapis.com/auth/calendar.events.readonly";
export const GOOGLE_SCOPES = [...GMAIL_SCOPES, CALENDAR_SCOPE];

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

export function googleClient() {
	return {
		clientId: process.env.CRM_GOOGLE_CLIENT_ID?.trim(),
		clientSecret: process.env.CRM_GOOGLE_CLIENT_SECRET?.trim(),
	};
}

export function gmailConfigured(): boolean {
	const { clientId, clientSecret } = googleClient();
	return Boolean(clientId && clientSecret);
}

export function gmailCallbackUrl(): string {
	return new URL(
		"/admin/crm/integrations/gmail/callback",
		process.env.API_URL ?? "http://localhost:4002",
	).toString();
}

const gmailCredentialsSchema = z.object({
	accessToken: z.string(),
	refreshToken: z.string(),
	expiresAt: z.number(),
	// Space-separated scopes Google granted; absent on connections made
	// before calendar access was requested.
	scope: z.string().optional(),
});
type GmailCredentials = z.infer<typeof gmailCredentialsSchema>;

export function sealCredentials(id: string, value: unknown): string {
	return sealConnector(value, CREDENTIAL_OWNER, id);
}

function openGmailCredentials(row: CrmIntegrationRow): GmailCredentials {
	return gmailCredentialsSchema.parse(
		openConnector(row.credentials, CREDENTIAL_OWNER, row.id),
	);
}

function externalFetch(input: string | URL, init?: RequestInit) {
	return fetch(input, {
		...init,
		signal: init?.signal
			? AbortSignal.any([init.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
			: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
}

// OAuth state: a signed, short-lived token binding the consent flow to the
// admin session that started it, so a callback can only land on that user.
const STATE_TTL_MS = 600_000;

function signState(payload: string): string {
	return createHmac("sha256", getApiKeyHashSecret())
		.update(payload)
		.digest("base64url");
}

export function createOAuthState(input: {
	userId: string;
	sessionId: string;
	shared: boolean;
}): string {
	const payload = Buffer.from(
		JSON.stringify({
			u: input.userId,
			s: input.sessionId,
			h: input.shared,
			e: Date.now() + STATE_TTL_MS,
			n: randomBytes(12).toString("base64url"),
		}),
	).toString("base64url");
	return `${payload}.${signState(payload)}`;
}

export function readOAuthState(
	state: string,
	expected: { userId: string; sessionId: string },
): { shared: boolean } {
	const [payload, signature] = state.split(".");
	if (!payload || !signature) {
		throw new HTTPException(400, { message: "Invalid authorization state" });
	}
	const expectedSignature = Buffer.from(signState(payload));
	const given = Buffer.from(signature);
	if (
		expectedSignature.length !== given.length ||
		!timingSafeEqual(expectedSignature, given)
	) {
		throw new HTTPException(400, { message: "Invalid authorization state" });
	}
	const parsed = z
		.object({
			u: z.string(),
			s: z.string(),
			h: z.boolean(),
			e: z.number(),
		})
		.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
	if (
		!parsed.success ||
		parsed.data.e < Date.now() ||
		parsed.data.u !== expected.userId ||
		parsed.data.s !== expected.sessionId
	) {
		throw new HTTPException(400, {
			message: "This authorization link expired. Start again from the CRM.",
		});
	}
	return { shared: parsed.data.h };
}

export function gmailAuthorizeUrl(state: string): string {
	const { clientId } = googleClient();
	if (!clientId) {
		throw new HTTPException(503, {
			message: "Gmail is not configured on this deployment",
		});
	}
	const url = new URL(GOOGLE_AUTHORIZE);
	url.search = new URLSearchParams({
		client_id: clientId,
		redirect_uri: gmailCallbackUrl(),
		response_type: "code",
		scope: GOOGLE_SCOPES.join(" "),
		access_type: "offline",
		prompt: "consent",
		include_granted_scopes: "true",
		state,
	}).toString();
	return url.toString();
}

const googleTokenSchema = z.object({
	access_token: z.string(),
	refresh_token: z.string().optional(),
	expires_in: z.number().optional(),
	scope: z.string().optional(),
});

function tokenExpiry(expiresIn: number | undefined): number {
	const lifetimeMs = (expiresIn ?? 3600) * 1000;
	return Date.now() + lifetimeMs;
}

async function googleToken(params: Record<string, string>) {
	const { clientId, clientSecret } = googleClient();
	if (!clientId || !clientSecret) {
		throw new HTTPException(503, {
			message: "Gmail is not configured on this deployment",
		});
	}
	const response = await externalFetch(GOOGLE_TOKEN, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			client_id: clientId,
			client_secret: clientSecret,
			...params,
		}),
	});
	if (!response.ok) {
		throw new HTTPException(
			response.status === 400 || response.status === 401 ? 409 : 502,
			{ message: "Google rejected the authorization. Reconnect the mailbox." },
		);
	}
	const parsed = googleTokenSchema.safeParse(await response.json());
	if (!parsed.success) {
		throw new HTTPException(502, {
			message: "Google returned invalid credentials",
		});
	}
	return parsed.data;
}

export async function exchangeGmailCode(code: string): Promise<{
	credentials: GmailCredentials;
	email: string;
}> {
	const token = await googleToken({
		grant_type: "authorization_code",
		code,
		redirect_uri: gmailCallbackUrl(),
	});
	const granted = new Set((token.scope ?? "").split(" ").filter(Boolean));
	if (
		token.scope !== undefined &&
		GMAIL_SCOPES.some((scope) => !granted.has(scope))
	) {
		throw new HTTPException(400, {
			message:
				"Both Gmail permissions are required. Tick every box on the consent screen.",
		});
	}
	if (!token.refresh_token) {
		throw new HTTPException(400, {
			message:
				"Google did not issue a refresh token. Remove the app at myaccount.google.com/permissions and connect again.",
		});
	}
	const credentials: GmailCredentials = {
		accessToken: token.access_token,
		refreshToken: token.refresh_token,
		expiresAt: tokenExpiry(token.expires_in),
		scope: token.scope,
	};
	const profile = await gmailRequest(credentials.accessToken, "/profile");
	const email = z
		.object({ emailAddress: z.string().email() })
		.parse(profile).emailAddress;
	return { credentials, email: email.toLowerCase() };
}

export function hasCalendarAccess(row: CrmIntegrationRow): boolean {
	try {
		const scope = openGmailCredentials(row).scope;
		return !!scope && scope.split(" ").includes(CALENDAR_SCOPE);
	} catch {
		return false;
	}
}

async function gmailAccessToken(row: CrmIntegrationRow): Promise<string> {
	const credentials = openGmailCredentials(row);
	if (credentials.expiresAt > Date.now() + 60_000) {
		return credentials.accessToken;
	}
	const token = await googleToken({
		grant_type: "refresh_token",
		refresh_token: credentials.refreshToken,
	});
	const next: GmailCredentials = {
		accessToken: token.access_token,
		refreshToken: token.refresh_token ?? credentials.refreshToken,
		expiresAt: tokenExpiry(token.expires_in),
		scope: credentials.scope,
	};
	await db
		.update(tables.crmIntegration)
		.set({ credentials: sealCredentials(row.id, next) })
		.where(eq(tables.crmIntegration.id, row.id));
	return next.accessToken;
}

/** Gmail answered with a 4xx, so it did not do what was asked. */
class GmailRefusedError extends HTTPException {}

/** Gmail no longer has the message or thread asked for. */
export class GmailNotFoundError extends GmailRefusedError {}

async function gmailRequest(
	token: string,
	path: string,
	init?: RequestInit & { query?: URLSearchParams },
): Promise<unknown> {
	const url = new URL(`${GMAIL_API}${path}`);
	if (init?.query) {
		url.search = init.query.toString();
	}
	const response = await externalFetch(url, {
		method: init?.method ?? "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/json",
			...(init?.body ? { "Content-Type": "application/json" } : {}),
		},
		body: init?.body,
	});
	if (response.status === 401 || response.status === 403) {
		throw new GmailRefusedError(409, {
			message: "Gmail access was revoked. Reconnect the mailbox.",
		});
	}
	if (!response.ok) {
		logger.warn("CRM Gmail request failed", {
			path,
			status: response.status,
		});
		const message = `Gmail request failed (${response.status})`;
		if (response.status === 404) {
			throw new GmailNotFoundError(502, { message });
		}
		throw response.status >= 400 && response.status < 500
			? new GmailRefusedError(502, { message })
			: new HTTPException(502, { message });
	}
	return await response.json();
}

// --- Gmail message parsing ----------------------------------------------

interface GmailHeader {
	name: string;
	value: string;
}

interface GmailPart {
	mimeType?: string;
	body?: { data?: string; attachmentId?: string; size?: number };
	parts?: GmailPart[];
	headers?: GmailHeader[];
	filename?: string;
}

interface GmailMessage {
	id: string;
	threadId: string;
	labelIds?: string[];
	snippet?: string;
	internalDate?: string;
	payload?: GmailPart;
}

interface GmailThread {
	id: string;
	messages?: GmailMessage[];
}

function header(message: GmailMessage, name: string): string {
	const lower = name.toLowerCase();
	return (
		message.payload?.headers?.find((h) => h.name.toLowerCase() === lower)
			?.value ?? ""
	);
}

export interface MailAddress {
	name: string | null;
	email: string;
}

export function parseAddresses(value: string): MailAddress[] {
	const out: MailAddress[] = [];
	for (const raw of value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
		const part = raw.trim();
		if (!part) {
			continue;
		}
		const match = /^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/.exec(part);
		if (match) {
			out.push({
				name: match[1]?.trim() || null,
				email: match[2]!.trim().toLowerCase(),
			});
		} else if (part.includes("@")) {
			out.push({ name: null, email: part.toLowerCase() });
		}
	}
	return out;
}

const NAMED_ENTITIES: Record<string, string> = {
	nbsp: " ",
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

// One pass, so an entity produced by decoding is never decoded again.
function decodeEntities(text: string): string {
	return text.replace(
		/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
		(match, entity: string) => {
			if (entity[0] === "#") {
				const code =
					entity[1]?.toLowerCase() === "x"
						? Number.parseInt(entity.slice(2), 16)
						: Number.parseInt(entity.slice(1), 10);
				return Number.isFinite(code) && code > 0 && code <= 0x10ffff
					? String.fromCodePoint(code)
					: match;
			}
			return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
		},
	);
}

const SKIPPED_ELEMENTS = ["script", "style"];

// Linear scan rather than regex replacement: every "<" opens a tag that runs
// to the next ">", and script/style bodies are dropped up to their close tag,
// so no tag fragment can survive a single pass.
function stripTags(html: string): string {
	let out = "";
	let i = 0;
	while (i < html.length) {
		if (html[i] !== "<") {
			out += html[i];
			i += 1;
			continue;
		}
		const lower = html.slice(i + 1, i + 8).toLowerCase();
		const skipped = SKIPPED_ELEMENTS.find((name) => lower.startsWith(name));
		if (skipped) {
			const close = html.toLowerCase().indexOf(`</${skipped}`, i);
			if (close === -1) {
				break;
			}
			i = close;
		}
		const end = html.indexOf(">", i);
		if (end === -1) {
			break;
		}
		i = end + 1;
	}
	return out;
}

export function htmlToText(html: string): string {
	return decodeEntities(
		stripTags(
			html
				.replace(/<br\s*\/?>/gi, "\n")
				.replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n"),
		),
	)
		.replace(/\r/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function partText(part: GmailPart | undefined, depth = 0): string | null {
	if (!part || depth > 10) {
		return null;
	}
	const data = part.body?.data;
	if (part.mimeType === "text/plain" && data) {
		return Buffer.from(data, "base64url")
			.toString("utf8")
			.replace(/\r\n/g, "\n");
	}
	if (part.mimeType === "text/html" && data) {
		return htmlToText(Buffer.from(data, "base64url").toString("utf8"));
	}
	if (!part.parts?.length) {
		return null;
	}
	if (part.mimeType === "multipart/alternative") {
		const plain = part.parts.find((p) => p.mimeType === "text/plain");
		return partText(plain ?? part.parts.at(-1), depth + 1);
	}
	const texts = part.parts
		.map((p) => partText(p, depth + 1))
		.filter((t): t is string => !!t);
	return texts.length ? texts.join("\n\n") : null;
}

function attachments(part: GmailPart | undefined, depth = 0): string[] {
	if (!part || depth > 10) {
		return [];
	}
	const own = part.filename && part.body?.attachmentId ? [part.filename] : [];
	return own.concat(
		...(part.parts ?? []).map((p) => attachments(p, depth + 1)),
	);
}

export interface CrmMailMessage {
	id: string;
	messageId: string;
	from: MailAddress | null;
	to: MailAddress[];
	cc: MailAddress[];
	subject: string;
	date: string;
	snippet: string;
	text: string;
	unread: boolean;
	attachments: string[];
	// An auto-reply or bounce (see machineMail): not a person writing.
	automated: boolean;
}

function serializeMessage(message: GmailMessage): CrmMailMessage {
	const machine = machineMail(message);
	return {
		id: message.id,
		messageId: header(message, "Message-ID"),
		from: parseAddresses(header(message, "From"))[0] ?? null,
		to: parseAddresses(header(message, "To")),
		cc: parseAddresses(header(message, "Cc")),
		subject: header(message, "Subject"),
		date: new Date(Number(message.internalDate ?? 0)).toISOString(),
		snippet: decodeEntities(message.snippet ?? ""),
		text: partText(message.payload) ?? "",
		unread: message.labelIds?.includes("UNREAD") ?? false,
		attachments: attachments(message.payload),
		automated: machine.automatic || machine.bounce,
	};
}

export interface CrmMailThreadSummary {
	integrationId: string;
	mailbox: string;
	threadId: string;
	subject: string;
	snippet: string;
	lastAt: string;
	lastFrom: MailAddress | null;
	// The last message is an auto-reply or bounce.
	lastAutomated: boolean;
	participants: MailAddress[];
	messageCount: number;
	unread: boolean;
}

const METADATA_HEADERS = [
	"Subject",
	"From",
	"To",
	"Cc",
	"Bcc",
	"Date",
	"Message-ID",
	"Auto-Submitted",
	"X-Autoreply",
	"X-Autorespond",
	"Precedence",
	"Content-Type",
	"Return-Path",
	"X-Failed-Recipients",
];

/**
 * Gmail search for everything exchanged with an account: every known address
 * plus, for companies with a corporate domain, anyone else at that domain, so
 * a colleague who was never added as a contact still shows up.
 */
export function gmailQueryFor(
	emails: string[],
	domain?: string | null,
): string {
	const addresses = emails.slice(0, 25);
	const scopes = domain ? [...addresses, `@${domain}`] : addresses;
	const terms = scopes.flatMap((e) => [
		`from:${e}`,
		`to:${e}`,
		`cc:${e}`,
		`bcc:${e}`,
	]);
	return `{${terms.join(" ")}} -in:spam -in:trash`;
}

export interface CrmThreadMessage extends CrmMailMessage {
	bcc: MailAddress[];
}

/**
 * One page of the threads with an account, latest first, each with its
 * messages, oldest first.
 */
export async function searchGmailThreads(
	row: CrmIntegrationRow,
	emails: string[],
	domain?: string | null,
	max = 20,
	pageToken?: string,
): Promise<{
	threads: { threadId: string; messages: CrmThreadMessage[] }[];
	nextPageToken: string | null;
}> {
	if (!emails.length && !domain) {
		return { threads: [], nextPageToken: null };
	}
	const mailboxDomain = row.accountEmail.split("@")[1];
	const searchDomain = domain && domain !== mailboxDomain ? domain : null;
	const token = await gmailAccessToken(row);
	const list = z
		.object({
			threads: z.array(z.object({ id: z.string() })).optional(),
			nextPageToken: z.string().optional(),
		})
		.parse(
			await gmailRequest(token, "/threads", {
				query: new URLSearchParams({
					q: gmailQueryFor(emails, searchDomain),
					maxResults: String(max),
					...(pageToken ? { pageToken } : {}),
				}),
			}),
		);
	const threads = await Promise.all(
		(list.threads ?? []).map(async (t) => {
			const query = new URLSearchParams({ format: "metadata" });
			for (const name of METADATA_HEADERS) {
				query.append("metadataHeaders", name);
			}
			return (await gmailRequest(token, `/threads/${t.id}`, {
				query,
			})) as GmailThread;
		}),
	);
	return {
		threads: threads.map((thread) => ({
			threadId: thread.id,
			messages: (thread.messages ?? []).map((message) => ({
				...serializeMessage(message),
				bcc: parseAddresses(header(message, "Bcc")),
			})),
		})),
		nextPageToken: list.nextPageToken ?? null,
	};
}

export async function listGmailThreads(
	row: CrmIntegrationRow,
	emails: string[],
	domain?: string | null,
): Promise<CrmMailThreadSummary[]> {
	const { threads } = await searchGmailThreads(row, emails, domain);
	return threads.flatMap(({ threadId, messages }) => {
		const last = messages.at(-1);
		if (!last) {
			return [];
		}
		const participants = new Map<string, MailAddress>();
		for (const m of messages) {
			for (const a of [m.from, ...m.to, ...m.cc]) {
				if (a && a.email !== row.accountEmail) {
					participants.set(a.email, participants.get(a.email) ?? a);
				}
			}
		}
		return [
			{
				integrationId: row.id,
				mailbox: row.accountEmail,
				threadId,
				subject: messages.find((m) => m.subject)?.subject ?? "(no subject)",
				snippet: last.snippet,
				lastAt: last.date,
				lastFrom: last.from,
				lastAutomated: last.automated,
				participants: [...participants.values()],
				messageCount: messages.length,
				unread: messages.some((m) => m.unread),
			},
		];
	});
}

export async function getGmailThread(
	row: CrmIntegrationRow,
	threadId: string,
): Promise<CrmMailMessage[]> {
	const token = await gmailAccessToken(row);
	const thread = (await gmailRequest(
		token,
		`/threads/${encodeURIComponent(threadId)}`,
		{ query: new URLSearchParams({ format: "full" }) },
	)) as GmailThread;
	return (thread.messages ?? []).map(serializeMessage);
}

export interface CrmMailHeaders {
	id: string;
	threadId: string;
	from: MailAddress | null;
	// Everyone it was sent to: To, Cc and, on our own mail, Bcc.
	recipients: string[];
	subject: string;
	date: string;
	// A delivery failure report (mailer-daemon, postmaster, DSN).
	bounce: boolean;
	// The addresses a bounce names as failed; empty when it names none.
	failedRecipients: string[];
	// Sent by a machine on the person's behalf: out-of-office, auto-reply.
	automatic: boolean;
	// Either of the two: not a person writing.
	automated: boolean;
}

const BOUNCE_SENDERS = /^(mailer-daemon|postmaster|mail-daemon)@/i;

/**
 * Whether a machine sent a message: the one test for auto-replies and
 * bounces everywhere (reply matching, draft tokens, the send guard). It reads
 * headers only; a subject like "Out of office" proves nothing, and anything
 * unsure counts as a person writing.
 */
function machineMail(message: GmailMessage): {
	automatic: boolean;
	bounce: boolean;
} {
	const from = parseAddresses(header(message, "From"))[0] ?? null;
	// The keyword only: RFC 3834 allows a comment after it ("no (manual)").
	const autoSubmitted =
		header(message, "Auto-Submitted")
			.trim()
			.toLowerCase()
			.split(/[\s(;]/)[0] ?? "";
	// "list", "bulk" and "junk" also mark mail sent through a group address
	// (sales@, team@), which a person may well reply from; only auto_reply
	// says a machine answered.
	const precedence = header(message, "Precedence").trim().toLowerCase();
	return {
		bounce:
			(!!from && BOUNCE_SENDERS.test(from.email)) ||
			/report-type="?delivery-status/i.test(header(message, "Content-Type")),
		automatic:
			(autoSubmitted !== "" && autoSubmitted !== "no") ||
			header(message, "X-Autoreply") !== "" ||
			header(message, "X-Autorespond") !== "" ||
			precedence === "auto_reply" ||
			// A null return path marks auto-responses and delivery reports.
			header(message, "Return-Path").trim() === "<>",
	};
}

function mailHeaders(message: GmailMessage): CrmMailHeaders {
	const machine = machineMail(message);
	return {
		id: message.id,
		threadId: message.threadId,
		from: parseAddresses(header(message, "From"))[0] ?? null,
		recipients: ["To", "Cc", "Bcc"].flatMap((name) =>
			parseAddresses(header(message, name)).map((a) => a.email),
		),
		subject: header(message, "Subject"),
		date: new Date(Number(message.internalDate ?? 0)).toISOString(),
		...machine,
		failedRecipients: parseAddresses(
			header(message, "X-Failed-Recipients"),
		).map((a) => a.email),
		automated: machine.automatic || machine.bounce,
	};
}

function metadataQuery(): URLSearchParams {
	const query = new URLSearchParams({ format: "metadata" });
	for (const name of METADATA_HEADERS) {
		query.append("metadataHeaders", name);
	}
	return query;
}

const SEARCH_PAGE_SIZE = 100;
const SEARCH_PAGES = 10;

/**
 * Headers of the messages a Gmail search matches, newest first. `complete` is
 * false when older matches were left unread past the page limit.
 */
export async function searchGmailMessages(
	row: CrmIntegrationRow,
	q: string,
): Promise<{ messages: CrmMailHeaders[]; complete: boolean }> {
	const messages: CrmMailHeaders[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < SEARCH_PAGES; page++) {
		const result = await searchGmailMessagePage(
			row,
			q,
			SEARCH_PAGE_SIZE,
			pageToken,
		);
		messages.push(...result.messages);
		if (!result.nextPageToken) {
			return { messages, complete: true };
		}
		pageToken = result.nextPageToken;
	}
	return { messages, complete: false };
}

/** One page of a Gmail search, newest first, and the next page's token. */
export async function searchGmailMessagePage(
	row: CrmIntegrationRow,
	q: string,
	max: number,
	pageToken?: string,
): Promise<{ messages: CrmMailHeaders[]; nextPageToken: string | null }> {
	const token = await gmailAccessToken(row);
	const query = new URLSearchParams({ q, maxResults: String(max) });
	if (pageToken) {
		query.set("pageToken", pageToken);
	}
	const list = z
		.object({
			messages: z.array(z.object({ id: z.string() })).optional(),
			nextPageToken: z.string().optional(),
		})
		.parse(await gmailRequest(token, "/messages", { query }));
	const messages = await Promise.all(
		(list.messages ?? []).map(
			async (m) =>
				(await gmailRequest(token, `/messages/${encodeURIComponent(m.id)}`, {
					query: metadataQuery(),
				})) as GmailMessage,
		),
	);
	return {
		messages: messages.map(mailHeaders),
		nextPageToken: list.nextPageToken ?? null,
	};
}

/** Headers of every message in a thread. */
export async function getGmailThreadHeaders(
	row: CrmIntegrationRow,
	threadId: string,
): Promise<CrmMailHeaders[]> {
	const token = await gmailAccessToken(row);
	const thread = (await gmailRequest(
		token,
		`/threads/${encodeURIComponent(threadId)}`,
		{ query: metadataQuery() },
	)) as GmailThread;
	return (thread.messages ?? []).map(mailHeaders);
}

// Mail from these domains is ours, whichever mailbox sent it, and so is mail
// from the outreach domain (GROWTH_FROM_EMAIL).
const OWN_MAIL_DOMAINS = ["llmgateway.io", "usellmgateway.com"];

function ownMailDomains(): string[] {
	// corporateDomain: a free mail provider's domain is never ours alone.
	const outreach = corporateDomain(growthFromAddress());
	return outreach ? [...OWN_MAIL_DOMAINS, outreach] : OWN_MAIL_DOMAINS;
}

/**
 * Whether an address is one of our mailboxes (or another address for the
 * same mailbox, see mailboxKey) or on one of our domains.
 */
export function isOwnAddress(email: string, mailboxes: Set<string>): boolean {
	const lower = email.trim().toLowerCase();
	const key = mailboxKey(lower);
	if ([...mailboxes].some((m) => mailboxKey(m) === key)) {
		return true;
	}
	const domain = lower.split("@")[1] ?? "";
	return ownMailDomains().some(
		(own) => domain === own || domain.endsWith(`.${own}`),
	);
}

// externalRef prefixes of CRM email activities: mail we sent through Gmail,
// mail received there, and transactional mail sent through Resend.
export const GMAIL_SENT_REF = "gmail:";
export const GMAIL_INBOUND_REF = "gmail-in:";
export const RESEND_SENT_REF = "resend:";
// A send that got no clear answer: it may have gone out.
export const UNCONFIRMED_SENT_REF = "unconfirmed:";

function encodeHeaderValue(value: string): string {
	return /^[\x20-\x7e]*$/.test(value)
		? value
		: `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

const singleLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

function formatAddress(a: MailAddress): string {
	return a.name
		? `${encodeHeaderValue(`"${a.name.replace(/"/g, "")}"`)} <${a.email}>`
		: a.email;
}

export interface OutgoingMail {
	from: MailAddress;
	to: MailAddress[];
	cc: MailAddress[];
	subject: string;
	text: string;
	threadId?: string;
	inReplyTo?: string;
	references?: string;
	// Extra headers, such as List-Unsubscribe on outreach.
	headers?: Record<string, string>;
}

export function buildRawMessage(mail: OutgoingMail): string {
	const lines = [
		`From: ${formatAddress(mail.from)}`,
		`To: ${mail.to.map(formatAddress).join(", ")}`,
		...(mail.cc.length ? [`Cc: ${mail.cc.map(formatAddress).join(", ")}`] : []),
		`Subject: ${encodeHeaderValue(mail.subject)}`,
		...(mail.inReplyTo ? [`In-Reply-To: ${singleLine(mail.inReplyTo)}`] : []),
		...(mail.references ? [`References: ${singleLine(mail.references)}`] : []),
		...Object.entries(mail.headers ?? {}).map(
			([name, value]) => `${singleLine(name)}: ${singleLine(value)}`,
		),
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		Buffer.from(mail.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64"),
	];
	return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

/** Gmail got the email but gave no clear answer, so it may have gone out. */
export class GmailSendUnconfirmedError extends AdminOnlyHTTPException {
	public constructor(mailbox: string, addition = "") {
		super(502, {
			message: `Gmail did not confirm this email, so it may have gone out. Check the Sent folder of ${mailbox} before sending it again.${addition}`,
		});
	}
}

/**
 * Throws GmailSendUnconfirmedError when the email may have gone out: a server
 * error, a timeout or an unreadable answer. After any other error it did not.
 */
export async function sendGmail(
	row: CrmIntegrationRow,
	mail: OutgoingMail,
): Promise<{ id: string; threadId: string }> {
	const token = await gmailAccessToken(row);
	const body = JSON.stringify({
		raw: buildRawMessage(mail),
		...(mail.threadId ? { threadId: mail.threadId } : {}),
	});
	try {
		return z
			.object({ id: z.string(), threadId: z.string() })
			.parse(
				await gmailRequest(token, "/messages/send", { method: "POST", body }),
			);
	} catch (error) {
		if (error instanceof GmailRefusedError) {
			throw error;
		}
		logger.warn("Gmail did not confirm a send", {
			integrationId: row.id,
			error: errorClass(error),
		});
		throw new GmailSendUnconfirmedError(row.accountEmail);
	}
}

// --- Google Calendar --------------------------------------------------------

const calendarEventSchema = z.object({
	id: z.string(),
	iCalUID: z.string().optional(),
	status: z.string().optional(),
	summary: z.string().optional(),
	description: z.string().optional(),
	location: z.string().optional(),
	htmlLink: z.string().optional(),
	hangoutLink: z.string().optional(),
	start: z.object({
		dateTime: z.string().optional(),
		date: z.string().optional(),
	}),
	end: z.object({
		dateTime: z.string().optional(),
		date: z.string().optional(),
	}),
	organizer: z
		.object({
			email: z.string().optional(),
			displayName: z.string().optional(),
		})
		.optional(),
	attendees: z
		.array(
			z.object({
				email: z.string().optional(),
				displayName: z.string().optional(),
				responseStatus: z.string().optional(),
				organizer: z.boolean().optional(),
				self: z.boolean().optional(),
				resource: z.boolean().optional(),
			}),
		)
		.optional(),
	conferenceData: z
		.object({
			entryPoints: z
				.array(
					z.object({
						entryPointType: z.string().optional(),
						uri: z.string().optional(),
					}),
				)
				.optional(),
		})
		.optional(),
});

export interface CrmCalendarAttendee {
	email: string;
	name: string | null;
	responseStatus: string;
	organizer: boolean;
	self: boolean;
}

export interface CrmCalendarEvent {
	integrationId: string;
	calendar: string;
	eventId: string;
	// iCalUID plus start: the same meeting on several calendars shares it,
	// while each occurrence of a recurring meeting keeps its own.
	uid: string;
	summary: string;
	description: string | null;
	startAt: string;
	endAt: string;
	allDay: boolean;
	joinUrl: string | null;
	location: string | null;
	htmlLink: string | null;
	organizerEmail: string | null;
	attendees: CrmCalendarAttendee[];
}

function serializeCalendarEvent(
	row: CrmIntegrationRow,
	event: z.infer<typeof calendarEventSchema>,
): CrmCalendarEvent {
	const allDay = !event.start.dateTime;
	const toIso = (value: string | undefined) =>
		value ? new Date(value).toISOString() : new Date(0).toISOString();
	const startAt = toIso(event.start.dateTime ?? event.start.date);
	const video = event.conferenceData?.entryPoints?.find(
		(e) => e.entryPointType === "video" && e.uri,
	)?.uri;
	return {
		integrationId: row.id,
		calendar: row.accountEmail,
		eventId: event.id,
		uid: `${event.iCalUID ?? event.id}|${startAt}`,
		summary: event.summary?.trim() || "(no title)",
		description: event.description ? htmlToText(event.description) : null,
		startAt,
		endAt: toIso(event.end.dateTime ?? event.end.date),
		allDay,
		joinUrl: event.hangoutLink ?? video ?? null,
		location: event.location ?? null,
		htmlLink: event.htmlLink ?? null,
		organizerEmail: event.organizer?.email?.toLowerCase() ?? null,
		attendees: (event.attendees ?? [])
			.filter((a) => a.email && !a.resource)
			.map((a) => ({
				email: a.email!.toLowerCase(),
				name: a.displayName?.trim() || null,
				responseStatus: a.responseStatus ?? "needsAction",
				organizer: a.organizer ?? false,
				self: a.self ?? false,
			})),
	};
}

async function calendarRequest(
	token: string,
	path: string,
	query?: URLSearchParams,
): Promise<unknown> {
	const url = new URL(`${CALENDAR_API}${path}`);
	if (query) {
		url.search = query.toString();
	}
	const response = await externalFetch(url, {
		headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
	});
	if (response.status === 401 || response.status === 403) {
		throw new HTTPException(409, {
			message:
				"Calendar access is missing. Reconnect the mailbox to grant calendar access.",
		});
	}
	if (response.status === 404) {
		throw new HTTPException(404, { message: "Calendar event not found" });
	}
	if (!response.ok) {
		logger.warn("CRM Calendar request failed", {
			path,
			status: response.status,
		});
		throw new HTTPException(502, {
			message: `Calendar request failed (${response.status})`,
		});
	}
	return await response.json();
}

const CALENDAR_PAGE_SIZE = 250;
const CALENDAR_MAX_PAGES = 4;

export async function listCalendarEvents(
	row: CrmIntegrationRow,
	range: { from: Date; to: Date },
	options: { q?: string } = {},
): Promise<CrmCalendarEvent[]> {
	return await listCalendarEventsWithToken(
		row,
		await gmailAccessToken(row),
		range,
		options,
	);
}

async function listCalendarEventsWithToken(
	row: CrmIntegrationRow,
	token: string,
	range: { from: Date; to: Date },
	options: { q?: string },
): Promise<CrmCalendarEvent[]> {
	const items: z.infer<typeof calendarEventSchema>[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < CALENDAR_MAX_PAGES; page++) {
		const query = new URLSearchParams({
			timeMin: range.from.toISOString(),
			timeMax: range.to.toISOString(),
			singleEvents: "true",
			orderBy: "startTime",
			maxResults: String(CALENDAR_PAGE_SIZE),
		});
		if (options.q) {
			query.set("q", options.q);
		}
		if (pageToken) {
			query.set("pageToken", pageToken);
		}
		const parsed = z
			.object({
				items: z.array(calendarEventSchema).optional(),
				nextPageToken: z.string().optional(),
			})
			.parse(await calendarRequest(token, "/calendars/primary/events", query));
		items.push(...(parsed.items ?? []));
		pageToken = parsed.nextPageToken;
		if (!pageToken) {
			break;
		}
	}
	return items
		.filter((e) => e.status !== "cancelled")
		.map((e) => serializeCalendarEvent(row, e));
}

export async function getCalendarEvent(
	row: CrmIntegrationRow,
	eventId: string,
): Promise<CrmCalendarEvent> {
	const token = await gmailAccessToken(row);
	const event = calendarEventSchema.parse(
		await calendarRequest(
			token,
			`/calendars/primary/events/${encodeURIComponent(eventId)}`,
		),
	);
	return serializeCalendarEvent(row, event);
}

// --- AI research ------------------------------------------------------------

export function researchConfigured(): boolean {
	return Boolean(researchApiKey());
}

function researchApiKey(): string | undefined {
	return (
		process.env.CRM_RESEARCH_GATEWAY_API_KEY?.trim() ||
		process.env.SUPPORT_CHAT_API_KEY?.trim()
	);
}

export function researchModel(): string {
	return process.env.CRM_RESEARCH_MODEL?.trim() || "openai/gpt-5.2";
}

export interface ResearchResult {
	text: string;
	model: string;
	sources: string[];
}

/**
 * Runs a web-search-grounded brief through the gateway. The prompt asks for
 * plain text so the admin UI can show it verbatim; citations come back as
 * URL annotations and are listed separately.
 */
export async function runWebResearch(input: {
	system: string;
	prompt: string;
}): Promise<ResearchResult> {
	const apiKey = researchApiKey();
	if (!apiKey) {
		throw new HTTPException(503, {
			message:
				"AI research is not configured: set CRM_RESEARCH_GATEWAY_API_KEY on the API.",
		});
	}
	const model = researchModel();
	const response = await fetch(`${getGatewayApiBaseUrl()}/chat/completions`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
			"x-source": "admin-crm-research",
		},
		body: JSON.stringify({
			model,
			messages: [
				{ role: "system", content: input.system },
				{ role: "user", content: input.prompt },
			],
			tools: [{ type: "web_search" }],
			max_tokens: 1800,
		}),
		signal: AbortSignal.timeout(120_000),
	});
	if (!response.ok) {
		logger.warn("CRM research request failed", { status: response.status });
		throw new HTTPException(502, {
			message: `Research model request failed (${response.status})`,
		});
	}
	const parsed = z
		.object({
			model: z.string().optional(),
			choices: z.array(
				z.object({
					message: z.object({
						content: z.string().nullable(),
						annotations: z
							.array(
								z.object({
									type: z.string().optional(),
									url_citation: z
										.object({ url: z.string(), title: z.string().optional() })
										.optional(),
								}),
							)
							.optional(),
					}),
				}),
			),
		})
		.safeParse(await response.json());
	if (!parsed.success || !parsed.data.choices[0]?.message.content) {
		throw new HTTPException(502, {
			message: "Research model returned no answer",
		});
	}
	const message = parsed.data.choices[0].message;
	const content = message.content!;
	const inlineUrls = [
		...content.matchAll(/\]\(((?:https?:)?\/\/[^)\s]+)\)/g),
	].map((m) => m[1]!);
	const sources = [
		...new Set([
			...(message.annotations ?? [])
				.map((a) => a.url_citation?.url)
				.filter((u): u is string => !!u),
			...inlineUrls,
		]),
	];
	return {
		text: stripInlineCitations(content),
		model: parsed.data.model ?? model,
		sources,
	};
}

/**
 * Models still wrap citations as markdown links; the admin UI shows plain
 * text and lists sources separately, so drop the parenthesised link and keep
 * any link label.
 */
export function stripInlineCitations(text: string): string {
	return text
		.replace(/\s*\(\s*\[([^\]]*)\]\((?:https?:)?\/\/[^)]+\)\s*\)/g, " ($1)")
		.replace(/\[([^\]]+)\]\((?:https?:)?\/\/[^)]+\)/g, "$1")
		.replace(/[ \t]+\n/g, "\n")
		.trim();
}

// --- Meetings -----------------------------------------------------------

/**
 * Calendar events with any of the given people, across the connected
 * calendar. Calendly and other schedulers write bookings into the host's
 * Google calendar, so this covers them too.
 */
export async function listCalendarMeetings(
	row: CrmIntegrationRow,
	emails: string[],
	range: { from: Date; to: Date },
): Promise<CrmCalendarEvent[]> {
	const wanted = new Set(emails.map((e) => e.toLowerCase()));
	if (wanted.size === 0) {
		return [];
	}
	const token = await gmailAccessToken(row);
	const lists = await Promise.all(
		[...wanted]
			.slice(0, 15)
			.map((email) =>
				listCalendarEventsWithToken(row, token, range, { q: email }),
			),
	);
	const seen = new Set<string>();
	return lists.flat().filter((event) => {
		if (seen.has(event.uid)) {
			return false;
		}
		seen.add(event.uid);
		return event.attendees.some((a) => wanted.has(a.email));
	});
}

export function meetingActivity(
	event: CrmCalendarEvent,
	contact: { email: string; name?: string | null },
) {
	const when = new Date(event.startAt);
	const minutes = Math.round(
		(new Date(event.endAt).getTime() - when.getTime()) / 60_000,
	);
	const who = contact.name
		? `${contact.name} <${contact.email}>`
		: contact.email;
	return {
		subject: event.summary,
		body: [
			`Met with ${who}`,
			`${when.toISOString().replace("T", " ").slice(0, 16)} UTC · ${minutes} min · on ${event.calendar}`,
		].join("\n"),
		externalRef: `gcal:${event.uid}`,
	};
}

const sqlExternalRefNotNull = sql`external_ref IS NOT NULL`;

/**
 * Mirrors a held meeting into the account's activity feed, keyed on the
 * event's uid so re-syncs and the same event on several calendars update one
 * row.
 */
export async function upsertMeetingActivity(
	accountId: string,
	event: CrmCalendarEvent,
	contact: { email: string; name?: string | null },
): Promise<void> {
	const fields = meetingActivity(event, contact);
	await db
		.insert(tables.crmActivity)
		.values({
			accountId,
			kind: "meeting",
			subject: fields.subject,
			body: fields.body,
			contactEmail: contact.email,
			authorEmail: null,
			createdAt: new Date(event.startAt),
			externalRef: fields.externalRef,
		})
		.onConflictDoUpdate({
			target: tables.crmActivity.externalRef,
			targetWhere: sqlExternalRefNotNull,
			set: {
				subject: fields.subject,
				body: fields.body,
				createdAt: new Date(event.startAt),
			},
		});
}
