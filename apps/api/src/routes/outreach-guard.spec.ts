import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { isOwnAddress, sealCredentials } from "@/lib/crm-integrations.js";
import { promoteProspectToCrm } from "@/lib/growth-replies.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import {
	db,
	eq,
	getSuppressedCategories,
	sql,
	isEmailSuppressed,
	tables,
	unsuppressEmailCategory,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type * as sharedEmail from "@llmgateway/shared/email";

// Account email (/send-email) goes through this stand-in for Resend.
const accountEmailSend = vi.hoisted(() =>
	vi.fn<
		() => Promise<{
			data: { id: string } | null;
			error: {
				name: string;
				message: string;
				statusCode: number | null;
			} | null;
		}>
	>(async () => ({ data: { id: "account-email-1" }, error: null })),
);

vi.mock("@llmgateway/shared/email", async (importOriginal) => ({
	...(await importOriginal<typeof sharedEmail>()),
	getResendClient: () => ({ emails: { send: accountEmailSend } }),
}));

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TWO_HOURS = 2 * HOUR;
const TWO_DAYS = 2 * DAY;
const SIX_DAYS = 6 * DAY;
const FOUR_DAYS = 4 * DAY;
const FIVE_DAYS = 5 * DAY;
const TEN_DAYS = 10 * DAY;
const EIGHT_DAYS = 8 * DAY;
const ADMIN = "admin@example.com";
const originalAdmins = process.env.ADMIN_FULL_ACCESS_EMAILS;
const GMAIL_PREFIX = "/gmail/v1/users/me";

interface FakeMessage {
	id: string;
	threadId: string;
	from: string;
	to: string;
	subject: string;
	date: number;
	headers?: Record<string, string>;
}

function gmailMessage(m: FakeMessage) {
	return {
		id: m.id,
		threadId: m.threadId,
		labelIds: ["INBOX"],
		snippet: m.subject,
		internalDate: String(m.date),
		payload: {
			mimeType: "text/plain",
			headers: [
				{ name: "From", value: m.from },
				{ name: "To", value: m.to },
				{ name: "Subject", value: m.subject },
				{ name: "Message-ID", value: `<${m.id}@mail.example>` },
				...Object.entries(m.headers ?? {}).map(([name, value]) => ({
					name,
					value,
				})),
			],
			body: { data: Buffer.from(m.subject).toString("base64url") },
		},
	};
}

/**
 * A Gmail mailbox holding `messages`; sends land in it too. `answerSend`
 * replaces Gmail's answer to a send, which then stores nothing.
 */
function fakeGmail(
	messages: FakeMessage[],
	options: {
		answerSend?: () => Response | Promise<Response>;
		answerToken?: () => Response;
		answerResend?: () => Response | Promise<Response>;
		onSearch?: () => Promise<void>;
		failMessages?: boolean;
		goneThreads?: string[];
	} = {},
) {
	const sent: { raw: string; threadId?: string }[] = [];
	const sendCalls: string[] = [];
	const matches = (q: string, m: FakeMessage) =>
		Object.entries({ from: m.from, to: m.to, bcc: m.headers?.Bcc }).some(
			([field, address]) =>
				address &&
				(q.includes(`${field}:${address}`) ||
					q.includes(`${field}:@${address.split("@")[1]}`)),
		);
	const resendCalls: string[] = [];
	const resendKeys: (string | null)[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url,
		);
		if (url.hostname === "api.resend.com") {
			resendCalls.push(url.pathname);
			resendKeys.push(new Headers(init?.headers).get("Idempotency-Key"));
			if (options.answerResend) {
				return await options.answerResend();
			}
			return Response.json({ id: `resend-${resendCalls.length}` });
		}
		if (url.hostname === "oauth2.googleapis.com" && options.answerToken) {
			return options.answerToken();
		}
		const path = url.pathname.replace(GMAIL_PREFIX, "");
		const q = url.searchParams.get("q") ?? "";
		if (path === "/messages/send") {
			sendCalls.push(path);
			if (options.answerSend) {
				return await options.answerSend();
			}
			const body = JSON.parse(String(init?.body)) as {
				raw: string;
				threadId?: string;
			};
			sent.push(body);
			const id = `sent-${sent.length}`;
			const threadId = body.threadId ?? `thread-${id}`;
			const raw = Buffer.from(body.raw, "base64url").toString("utf8");
			messages.push({
				id,
				threadId,
				from: "contact@llmgateway.io",
				to: /^To: (?:.*<)?([^<>\s]+@[^<>\s]+?)>?\r?$/m.exec(raw)?.[1] ?? "",
				subject: "sent",
				date: Date.now(),
			});
			return Response.json({ id, threadId });
		}
		if (path === "/threads") {
			await options.onSearch?.();
			// Newest first, one page at a time, like Gmail.
			const ids = [
				...new Set(
					messages
						.filter((m) => matches(q, m))
						.sort((a, b) => b.date - a.date)
						.map((m) => m.threadId),
				),
			];
			const max = Number(url.searchParams.get("maxResults") ?? 100);
			const offset = Number(url.searchParams.get("pageToken") ?? 0);
			const next = offset + max;
			return Response.json({
				threads: ids.slice(offset, next).map((id) => ({ id })),
				...(next < ids.length ? { nextPageToken: String(next) } : {}),
			});
		}
		if (path.startsWith("/threads/")) {
			const id = decodeURIComponent(path.slice("/threads/".length));
			if (options.goneThreads?.includes(id)) {
				return Response.json({ error: { code: 404 } }, { status: 404 });
			}
			return Response.json({
				id,
				messages: messages
					.filter((m) => m.threadId === id)
					.sort((a, b) => a.date - b.date)
					.map(gmailMessage),
			});
		}
		if (path === "/messages") {
			if (options.failMessages) {
				throw new Error("search from:vp@globex.dev failed");
			}
			// Newest first, one page at a time, like Gmail.
			const found = messages
				.filter((m) => q.includes(`from:${m.from}`))
				.sort((a, b) => b.date - a.date);
			const max = Number(url.searchParams.get("maxResults") ?? 100);
			const offset = Number(url.searchParams.get("pageToken") ?? 0);
			const next = offset + max;
			return Response.json({
				messages: found.slice(offset, next).map((m) => ({ id: m.id })),
				...(next < found.length ? { nextPageToken: String(next) } : {}),
			});
		}
		if (path.startsWith("/messages/")) {
			const id = decodeURIComponent(path.slice("/messages/".length));
			const m = messages.find((x) => x.id === id);
			if (m) {
				return Response.json(gmailMessage(m));
			}
		}
		throw new Error(`Unexpected fetch ${url.toString()}`);
	});
	return { sent, sendCalls, resendCalls, resendKeys, options };
}

const US = "contact@llmgateway.io";

const between = (
	id: string,
	from: string,
	to: string,
	age: number,
	headers?: Record<string, string>,
): FakeMessage => ({
	id,
	threadId: "t-globex",
	from,
	to,
	subject: id,
	date: Date.now() - age,
	headers,
});

const LOG_LEVELS = [
	"trace",
	"debug",
	"info",
	"warn",
	"error",
	"fatal",
] as const;
const ADDRESS = /[\w.+-]+(?:@|%40)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/i;
const logged: unknown[][] = [];

/** Everything the logger got, errors with message and cause, without frames. */
const logText = () =>
	inspect(logged, { depth: null, maxStringLength: null })
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("at "))
		.join("\n");

const rawOf = (mail: { raw: string }) =>
	Buffer.from(mail.raw, "base64url").toString("utf8");

async function call(
	cookie: string,
	path: string,
	init: { method?: string; body?: unknown } = {},
): Promise<Response> {
	return await app.request(`/admin${path}`, {
		method: init.method ?? "GET",
		headers: { "Content-Type": "application/json", Cookie: cookie },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
}

async function messageOf(res: Response): Promise<string> {
	return ((await res.json()) as { message: string }).message;
}

async function seedSharedInbox() {
	const admin = await db.query.user.findFirst({
		where: { email: "admin@example.com" },
	});
	await db.insert(tables.crmIntegration).values({
		id: "gmail-contact",
		provider: "gmail",
		userId: admin!.id,
		accountEmail: "contact@llmgateway.io",
		credentials: sealCredentials("gmail-contact", {
			accessToken: "access-fixture",
			refreshToken: "refresh-fixture",
			expiresAt: Date.now() + HOUR,
		}),
		shared: true,
	});
}

async function seedAccount(input: {
	id: string;
	name: string;
	stage: "lead" | "lost" | "customer";
	contact: string;
}) {
	await db.insert(tables.crmAccount).values({
		id: input.id,
		displayName: input.name,
		stage: input.stage,
		manual: true,
	});
	await db
		.insert(tables.crmContact)
		.values({ accountId: input.id, email: input.contact });
}

function goLive(limit?: string) {
	vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
	vi.stubEnv("GROWTH_FROM_EMAIL", "LLM Gateway <hello@usellmgateway.com>");
	if (limit) {
		vi.stubEnv("GROWTH_DAILY_SEND_LIMIT", limit);
	}
}

/** Runs `run` while matching inserts fail with an error that quotes the row. */
async function whileInsertsFail<T>(
	table: string,
	run: () => Promise<T>,
	when = "true",
): Promise<T> {
	await db.execute(
		sql.raw(`CREATE FUNCTION fail_insert() RETURNS trigger AS $$
			BEGIN RAISE EXCEPTION 'refused %', NEW; END $$ LANGUAGE plpgsql`),
	);
	await db.execute(
		sql.raw(`CREATE TRIGGER fail_insert BEFORE INSERT ON ${table}
			FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION fail_insert()`),
	);
	try {
		return await run();
	} finally {
		await db.execute(sql`DROP FUNCTION fail_insert() CASCADE`);
	}
}

// What an admin reads after an unclear send, word for word.
const GMAIL_UNCLEAR =
	"Gmail did not confirm this email, so it may have gone out. Check the Sent folder of contact@llmgateway.io before sending it again.";
const RESEND_UNCLEAR =
	"Resend did not confirm this email, so it may have gone out. Check the Resend logs before sending it again.";
const NOT_RECORDED = "Nothing could be recorded";
const notRecorded = (where: string) =>
	` ${NOT_RECORDED} about it, so do not send it again before you have checked ${where}.`;
const GMAIL_NOT_RECORDED = notRecorded(
	"the Sent folder of contact@llmgateway.io",
);
const RESEND_NOT_RECORDED = notRecorded("the Resend logs");
const RESEND_PARTLY_RECORDED =
	" It was recorded for some of the accounts only, so do not send it again before you have checked the Resend logs.";

describe("outreach send guard", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		vi.stubEnv("GROWTH_RESEND_API_KEY", "");
		cookie = await createTestUser();
		logged.length = 0;
		for (const level of LOG_LEVELS) {
			vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				// The development request logger, which production never runs.
				if ((args[1] as { kind?: string } | undefined)?.kind !== "request") {
					logged.push(args);
				}
			});
		}
	});

	afterEach(async () => {
		const logs = logText();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		if (originalAdmins === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdmins;
		}
		await deleteAll();
		// Whatever a test does, no address may reach the server logs.
		expect(logs).not.toMatch(ADDRESS);
	});

	async function prospect(
		email: string | null,
		name: string,
		url?: string,
		campaignId?: string,
	) {
		let campaign = campaignId;
		if (!campaign) {
			const loaded = await call(
				cookie,
				"/growth/playbooks/enterprise-cold-email/load",
				{ method: "POST" },
			);
			campaign = ((await loaded.json()) as { campaignId: string }).campaignId;
		}
		const res = await call(cookie, "/growth/prospects", {
			method: "POST",
			body: {
				campaignId: campaign,
				channel: "cold_email",
				name,
				contactEmail: email,
				url,
			},
		});
		expect(res.status).toBe(200);
		return (await res.json()) as { id: string; campaignId: string };
	}

	const panel = async (id: string) =>
		(await (await call(cookie, `/growth/prospects/${id}`)).json()) as {
			draftToken: string;
			sendsFrom: string;
		};

	const growthSend = async (id: string, extra: Record<string, unknown> = {}) =>
		await call(cookie, `/growth/prospects/${id}/send`, {
			method: "POST",
			body: {
				subject: "Routing every model through one key",
				body: "Hi,\n\nShort note.\n\nLuca",
				step: 1,
				...extra,
			},
		});

	const threadView = async (threadId: string) =>
		(await (
			await call(cookie, `/crm/integrations/gmail-contact/threads/${threadId}`)
		).json()) as { draftToken: string };

	const crmMail = async (account: string, body: Record<string, unknown>) =>
		await call(cookie, `/crm/accounts/${account}/mail`, {
			method: "POST",
			body: {
				integrationId: "gmail-contact",
				subject: "Following up",
				text: "Hi",
				...body,
			},
		});

	it("blocks a batch email to a lead who said no after the draft was written", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "hooli.example",
			name: "Hooli",
			stage: "lead",
			contact: "cto@hooli.example",
		});
		await db.insert(tables.crmActivity).values({
			accountId: "hooli.example",
			kind: "email",
			subject: "LLM Gateway",
			contactEmail: "cto@hooli.example",
			externalRef: "gmail:first",
			createdAt: new Date(Date.now() - SIX_DAYS),
		});
		const mail = fakeGmail([
			{
				id: "first",
				threadId: "t-hooli",
				from: "contact@llmgateway.io",
				to: "cto@hooli.example",
				subject: "LLM Gateway",
				date: Date.now() - SIX_DAYS,
			},
			{
				id: "no-thanks",
				threadId: "t-hooli",
				from: "cto@hooli.example",
				to: "contact@llmgateway.io",
				subject: "Re: LLM Gateway",
				date: Date.now() - DAY,
			},
		]);
		const target = await prospect("cto@hooli.example", "Hooli");

		const blocked = await growthSend(target.id);
		expect(blocked.status).toBe(409);
		const message = await messageOf(blocked);
		expect(message).toMatch(/^Send blocked:/);
		expect(message).toContain("cto@hooli.example wrote on");
		expect(mail.sent).toHaveLength(0);
		expect(mail.resendCalls).toHaveLength(0);

		// Marked lost after the reply: a freshly opened panel still refuses.
		await db
			.update(tables.crmAccount)
			.set({ stage: "lost" })
			.where(eq(tables.crmAccount.id, "hooli.example"));
		const lost = await growthSend(target.id, {
			draftToken: (await panel(target.id)).draftToken,
		});
		expect(lost.status).toBe(409);
		expect(await messageOf(lost)).toContain("Hooli is marked lost in the CRM.");
		expect(mail.sent).toHaveLength(0);
	});

	it("sends despite the guard only with an override, which is noted on the account", async () => {
		goLive();
		await seedSharedInbox();
		await seedAccount({
			id: "hooli.dev",
			name: "Hooli",
			stage: "lost",
			contact: "cto@hooli.dev",
		});
		const mail = fakeGmail([]);
		const target = await prospect("cto@hooli.dev", "Hooli");
		const res = await growthSend(target.id, {
			override: { reason: "They asked us to check back in December." },
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as { mode: string }).mode).toBe("gmail");
		expect(mail.sent).toHaveLength(1);
		const note = await db.query.crmActivity.findFirst({
			where: { accountId: "hooli.dev", kind: "note" },
		});
		expect(note?.subject).toBe("Send guard overridden");
		expect(note?.body).toContain("Hooli is marked lost in the CRM.");
		expect(note?.body).toContain("They asked us to check back in December.");
		expect(note?.authorEmail).toBe("admin@example.com");
	});

	it("emails existing CRM leads from the shared inbox with an opt-out, never Growth Resend", async () => {
		goLive();
		await seedSharedInbox();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		const mail = fakeGmail([]);
		const target = await prospect("vp@globex.dev", "Globex");
		expect((await panel(target.id)).sendsFrom).toBe("crm");
		const res = await growthSend(target.id);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			mode: "gmail",
			messageId: "gmail:sent-1",
		});
		expect(mail.resendCalls).toHaveLength(0);
		const raw = rawOf(mail.sent[0]!);
		expect(raw).toContain("From: contact@llmgateway.io");
		expect(raw).toContain("To: vp@globex.dev");
		// Sequence mail keeps its unsubscribe link, header and postal address.
		expect(raw).toMatch(/^List-Unsubscribe: <http\S+token=/m);
		expect(raw).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
		const body = Buffer.from(
			raw.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""),
			"base64",
		).toString("utf8");
		expect(body).toMatch(/unsubscribe here: http\S+token=/);

		const touch = await db.query.growthTouch.findFirst({
			where: { prospectId: target.id, kind: "sent" },
		});
		expect(touch).toMatchObject({
			messageId: "gmail:sent-1",
			mailbox: "contact@llmgateway.io",
			threadId: "thread-sent-1",
		});
		const activity = await db.query.crmActivity.findFirst({
			where: { accountId: "globex.dev", kind: "email" },
		});
		expect(activity?.externalRef).toBe("gmail:sent-1");

		// A cold prospect outside the CRM still goes through Resend.
		const cold = await prospect("cto@initech.dev", "Initech");
		expect((await panel(cold.id)).sendsFrom).toBe("resend");
		const coldRes = await growthSend(cold.id);
		expect(coldRes.status).toBe(200);
		expect(((await coldRes.json()) as { mode: string }).mode).toBe("live");
		expect(mail.resendCalls).toEqual(["/emails"]);
		expect(mail.sent).toHaveLength(1);
	});

	it("sends nothing through Gmail in dry-run mode", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		const mail = fakeGmail([]);
		const target = await prospect("vp@globex.dev", "Globex");
		const res = await growthSend(target.id);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			mode: "dry_run",
			messageId: null,
		});
		expect(mail.sent).toHaveLength(0);
		expect(mail.resendCalls).toHaveLength(0);
	});

	it("counts Gmail sends against the daily cap", async () => {
		goLive("1");
		await seedSharedInbox();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		const mail = fakeGmail([]);
		const lead = await prospect("vp@globex.dev", "Globex");
		expect((await growthSend(lead.id)).status).toBe(200);
		const usage = (await (await call(cookie, "/growth/mail")).json()) as {
			sentToday: number;
		};
		expect(usage.sentToday).toBe(1);
		const cold = await prospect("cto@initech.dev", "Initech");
		expect((await growthSend(cold.id)).status).toBe(429);
		expect(mail.resendCalls).toHaveLength(0);
		expect(mail.sent).toHaveLength(1);
	});

	it("never mails an unsubscribed contact from the CRM, even with an override", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		await db
			.insert(tables.emailUnsubscribe)
			.values({ email: "vp@globex.dev", category: "marketing" });
		const mail = fakeGmail([]);
		const res = await call(cookie, "/crm/accounts/globex.dev/mail", {
			method: "POST",
			body: {
				integrationId: "gmail-contact",
				to: ["vp@globex.dev"],
				subject: "Checking in",
				text: "Hi",
				override: { reason: "They asked for it" },
			},
		});
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain(
			"vp@globex.dev unsubscribed from marketing email.",
		);
		expect(mail.sent).toHaveLength(0);
	});

	it("blocks a second email within the window, by mailbox and by company", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "vandelay.example",
			name: "Vandelay",
			stage: "lead",
			contact: "head@vandelay.example",
		});
		await db
			.insert(tables.crmContact)
			.values({ accountId: "vandelay.example", email: "ops@vandelay.example" });
		await db.insert(tables.crmActivity).values({
			accountId: "vandelay.example",
			kind: "email",
			subject: "Intro",
			contactEmail: "head@vandelay.example",
			externalRef: "gmail:intro",
			createdAt: new Date(Date.now() - TWO_DAYS),
		});
		const mail = fakeGmail([]);
		const compose = async (to: string) =>
			await call(cookie, "/crm/accounts/vandelay.example/mail", {
				method: "POST",
				body: {
					integrationId: "gmail-contact",
					to: [to],
					subject: "Following up",
					text: "Hi again",
				},
			});
		// The same mailbox behind a +tag and other case.
		const tagged = await compose("Head+news@Vandelay.example");
		expect(tagged.status).toBe(409);
		expect(await messageOf(tagged)).toContain("wait 3 days between emails");
		// A colleague at the same company.
		const colleague = await compose("ops@vandelay.example");
		expect(colleague.status).toBe(409);
		expect(await messageOf(colleague)).toContain(
			"wait 3 days between emails to one company",
		);
		expect(mail.sent).toHaveLength(0);

		vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "1");
		expect((await compose("head@vandelay.example")).status).toBe(200);
		expect(mail.sent).toHaveLength(1);
	});

	it("blocks a Growth send to an address variant of a recently emailed contact", async () => {
		goLive();
		await seedSharedInbox();
		const messages: FakeMessage[] = [];
		fakeGmail(messages);
		const first = await prospect("jane.doe@gmail.com", "Jane");
		expect((await growthSend(first.id)).status).toBe(200);
		const loaded = await call(cookie, "/growth/playbooks/ai-newsletters/load", {
			method: "POST",
		});
		const other = (await loaded.json()) as { campaignId: string };
		const variant = await prospect(
			"JaneDoe+promo@googlemail.com",
			"Jane again",
			undefined,
			other.campaignId,
		);
		const res = await growthSend(variant.id);
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("was emailed on");
	});

	it("lets two concurrent sends to one contact through only once", async () => {
		fakeGmail([]);
		const first = await prospect("cto@initech.dev", "Initech");
		const loaded = await call(cookie, "/growth/playbooks/ai-newsletters/load", {
			method: "POST",
		});
		const other = (await loaded.json()) as { campaignId: string };
		const second = await prospect(
			"cto@initech.dev",
			"Initech again",
			undefined,
			other.campaignId,
		);
		const statuses = (
			await Promise.all([growthSend(first.id), growthSend(second.id)])
		).map((res) => res.status);
		expect(statuses.sort()).toEqual([200, 409]);
		const sends = await db.query.growthTouch.findMany({
			where: { kind: "sent" },
		});
		expect(sends).toHaveLength(1);
	});

	it("checks the account an address belongs to, not only the prospect's own", async () => {
		await seedAccount({
			id: "soylent.example",
			name: "Soylent",
			stage: "lost",
			contact: "ops@soylent.example",
		});
		await db.insert(tables.crmAccount).values({
			id: "promoted.example",
			displayName: "Promoted",
			stage: "lead",
			manual: true,
		});
		fakeGmail([]);
		const target = await prospect("ops@soylent.example", "Soylent ops");
		await db
			.update(tables.growthProspect)
			.set({ crmAccountId: "promoted.example" })
			.where(eq(tables.growthProspect.id, target.id));
		const res = await growthSend(target.id);
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain(
			"Soylent is marked lost in the CRM.",
		);
	});

	it("takes the draft's time from the server and refuses a forged one", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "umbrella.example",
			name: "Umbrella",
			stage: "customer",
			contact: "cto@umbrella.example",
		});
		const messages: FakeMessage[] = [
			{
				id: "q1",
				threadId: "t-umbrella",
				from: "cto@umbrella.example",
				to: "contact@llmgateway.io",
				subject: "Pricing question",
				date: Date.now() - TWO_HOURS,
			},
		];
		const mail = fakeGmail(messages);
		const reply = async (draftToken: string) =>
			await call(cookie, "/crm/accounts/umbrella.example/mail", {
				method: "POST",
				body: {
					integrationId: "gmail-contact",
					to: ["cto@umbrella.example"],
					subject: "Re: Pricing question",
					text: "Answering both.",
					threadId: "t-umbrella",
					draftToken,
				},
			});
		const opened = (await threadView("t-umbrella")).draftToken;
		// A second question arrives while the reply is being written.
		messages.push({
			id: "q2",
			threadId: "t-umbrella",
			from: "cto@umbrella.example",
			to: "contact@llmgateway.io",
			subject: "One more thing",
			date: Date.now() + 5000,
		});
		const stale = await reply(opened);
		expect(stale.status).toBe(409);
		expect(await messageOf(stale)).toContain("cto@umbrella.example wrote on");
		// A client cannot claim it saw later mail.
		const [payload, signature] = opened.split(".");
		const claims = JSON.parse(
			Buffer.from(payload!, "base64url").toString("utf8"),
		) as { i: number; p: Record<string, number> };
		claims.p["cto@umbrella.example"] = Date.now() + DAY;
		const forged = `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${signature}`;
		expect((await reply(forged)).status).toBe(400);
		// Nor reuse a token from another thread's view.
		messages.push({
			id: "x1",
			threadId: "t-unrelated",
			from: "someone@elsewhere.example",
			to: "contact@llmgateway.io",
			subject: "Unrelated",
			date: Date.now() - DAY,
		});
		// A token from another thread's view proves nothing about this contact.
		const elsewhere = (await threadView("t-unrelated")).draftToken;
		expect((await reply(elsewhere)).status).toBe(409);
		expect(mail.sent).toHaveLength(0);

		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10_000 });
		try {
			expect(
				(await reply((await threadView("t-umbrella")).draftToken)).status,
			).toBe(200);
		} finally {
			vi.useRealTimers();
		}
		expect(mail.sent).toHaveLength(1);
	});

	it("refuses a reply in a thread that is not with the account", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "umbrella.example",
			name: "Umbrella",
			stage: "customer",
			contact: "cto@umbrella.example",
		});
		const mail = fakeGmail([
			{
				id: "x1",
				threadId: "t-other",
				from: "someone@elsewhere.example",
				to: "contact@llmgateway.io",
				subject: "Unrelated",
				date: Date.now() - DAY,
			},
		]);
		const res = await call(cookie, "/crm/accounts/umbrella.example/mail", {
			method: "POST",
			body: {
				integrationId: "gmail-contact",
				to: ["cto@umbrella.example"],
				subject: "New offer",
				text: "Hi",
				threadId: "t-other",
			},
		});
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("This thread is not with Umbrella");
		expect(mail.sent).toHaveLength(0);
	});

	it("checks every recipient's cooldown and account, Cc included", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "vandelay.example",
			name: "Vandelay",
			stage: "lead",
			contact: "a@vandelay.example",
		});
		await db
			.insert(tables.crmContact)
			.values({ accountId: "vandelay.example", email: "b@vandelay.example" });
		await seedAccount({
			id: "soylent.example",
			name: "Soylent",
			stage: "lost",
			contact: "ops@soylent.example",
		});
		fakeGmail([
			{
				id: "to-a",
				threadId: "t-a",
				from: "contact@llmgateway.io",
				to: "a@vandelay.example",
				subject: "Intro",
				date: Date.now() - TWO_HOURS,
			},
			{
				id: "from-b",
				threadId: "t-b",
				from: "b@vandelay.example",
				to: "contact@llmgateway.io",
				subject: "Question",
				date: Date.now() - HOUR,
			},
		]);
		const draftToken = (await threadView("t-b")).draftToken;
		const send = async (cc: string[]) =>
			await call(cookie, "/crm/accounts/vandelay.example/mail", {
				method: "POST",
				body: {
					integrationId: "gmail-contact",
					to: ["b@vandelay.example"],
					cc,
					subject: "Re: Question",
					text: "Answer",
					threadId: "t-b",
					draftToken,
				},
			});
		// b answered and may get a reply; a was emailed an hour before that.
		const cooled = await send(["a@vandelay.example"]);
		expect(cooled.status).toBe(409);
		expect(await messageOf(cooled)).toContain(
			"a@vandelay.example was emailed on",
		);
		const lost = await send(["ops@soylent.example"]);
		expect(lost.status).toBe(409);
		expect(await messageOf(lost)).toContain(
			"Soylent is marked lost in the CRM.",
		);
		expect((await send([])).status).toBe(200);
	});

	it("replies to contact form leads from the shared inbox, guarded", async () => {
		await seedSharedInbox();
		const [lead] = await db
			.insert(tables.enterpriseContactSubmission)
			.values({
				name: "Ada",
				email: "ada@lead.example",
				country: "DE",
				size: "50-200",
				message: "Pricing?",
			})
			.returning();
		const mail = fakeGmail([]);
		const detail = (await (
			await call(cookie, `/contact-submissions/${lead!.id}`)
		).json()) as { draftToken: string };
		const reply = async () =>
			await call(cookie, `/contact-submissions/${lead!.id}/reply`, {
				method: "POST",
				body: {
					subject: "Re: Pricing",
					body: "Here you go.",
					draftToken: detail.draftToken,
				},
			});
		const res = await reply();
		expect(res.status).toBe(200);
		expect(mail.sent).toHaveLength(1);
		expect(mail.resendCalls).toHaveLength(0);
		expect(rawOf(mail.sent[0]!)).toContain("From: contact@llmgateway.io");
		const activity = await db.query.crmActivity.findFirst({
			where: { accountId: "lead.example", kind: "email" },
		});
		expect(activity?.externalRef).toBe("gmail:sent-1");

		// Marked lost: the reply form refuses.
		await db
			.insert(tables.crmAccount)
			.values({ id: "lead.example", stage: "lost", displayName: "Lead Co" })
			.onConflictDoUpdate({
				target: tables.crmAccount.id,
				set: { stage: "lost", displayName: "Lead Co" },
			});
		vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
		const lostReply = await reply();
		expect(lostReply.status).toBe(409);
		expect(await messageOf(lostReply)).toContain("Lead Co is marked lost");
		expect(mail.sent).toHaveLength(1);
	});

	it("keeps sales email to leads and prospects off the account-email sender", async () => {
		await seedAccount({
			id: "soylent.example",
			name: "Soylent",
			stage: "lead",
			contact: "ops@soylent.example",
		});
		await seedAccount({
			id: "umbrella.example",
			name: "Umbrella",
			stage: "customer",
			contact: "billing@umbrella.example",
		});
		fakeGmail([]);
		await prospect("founder@growthonly.example", "Growth only");
		const send = async (to: string, body: Record<string, unknown>) =>
			await call(cookie, "/send-email", {
				method: "POST",
				body: { to, subject: "Checking in", body: "Hi", ...body },
			});
		for (const category of ["transactional", "marketing"]) {
			const lead = await send("ops@soylent.example", { category });
			expect(lead.status).toBe(409);
			expect(await messageOf(lead)).toContain("is a sales contact");
			const prospectRes = await send("founder@growthonly.example", {
				category,
				override: { reason: "Batch" },
			});
			expect(prospectRes.status).toBe(409);
			expect(await messageOf(prospectRes)).toContain("in Growth");
		}
		// A customer's account email passes the guard (Resend is not
		// configured in tests, so nothing is sent).
		const customer = await send("billing@umbrella.example", {
			category: "transactional",
		});
		expect(customer.status).toBe(200);
		const marketing = await send("billing@umbrella.example", {
			category: "marketing",
		});
		expect(marketing.status).toBe(409);
	});

	it("marks replies, skips auto-replies and records bounces from the shared inbox", async () => {
		goLive();
		await seedSharedInbox();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		const messages: FakeMessage[] = [];
		const mail = fakeGmail(messages);
		const lastContactedAt = new Date(Date.now() - TWO_DAYS);
		const awaiting = async (email: string, name: string, url?: string) => {
			const row = await prospect(email, name, url);
			await db
				.update(tables.growthProspect)
				.set({
					status: "contacted",
					sequenceStep: 1,
					lastContactedAt,
					nextFollowUpAt: new Date(Date.now() + DAY),
				})
				.where(eq(tables.growthProspect.id, row.id));
			return row;
		};
		const replied = await awaiting("cto@acme.io", "Acme", "https://acme.io");
		const away = await awaiting("ceo@initrode.example", "Initrode");
		messages.push(
			{
				id: "acme-reply",
				threadId: "t-acme",
				from: "cto@acme.io",
				to: "contact@llmgateway.io",
				subject: "Re: Routing every model",
				date: Date.now() - DAY,
			},
			{
				id: "initrode-ooo",
				threadId: "t-initrode",
				from: "ceo@initrode.example",
				to: "contact@llmgateway.io",
				subject: "Out of office: back Monday",
				date: Date.now() - DAY,
				headers: { "Auto-Submitted": "auto-replied" },
			},
		);
		// A Gmail send to a CRM lead, then a colleague's answer and a bounce.
		const lead = await prospect("vp@globex.dev", "Globex");
		expect((await growthSend(lead.id)).status).toBe(200);
		const bounced = await prospect("nobody@globex.dev", "Globex typo");
		await db
			.update(tables.growthProspect)
			.set({ status: "contacted", sequenceStep: 1, lastContactedAt })
			.where(eq(tables.growthProspect.id, bounced.id));
		await db.insert(tables.growthTouch).values({
			prospectId: bounced.id,
			kind: "sent",
			step: 1,
			mailbox: "contact@llmgateway.io",
			threadId: "t-bounce",
			contactEmail: "nobody@globex.dev",
			createdAt: lastContactedAt,
		});
		messages.push(
			{
				id: "globex-reply",
				threadId: "thread-sent-1",
				from: "bob@globex.dev",
				to: "contact@llmgateway.io",
				subject: "Re: Routing every model",
				date: Date.now() + 60_000,
			},
			{
				id: "bounce",
				threadId: "t-bounce",
				from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
				to: "contact@llmgateway.io",
				subject: "Delivery Status Notification (Failure)",
				date: Date.now() - DAY,
			},
		);

		const res = await call(cookie, "/growth/replies/sync", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			matched: 2,
			bounced: 1,
			autoReplies: 1,
			errors: [],
		});
		// The skipped auto-reply is noted on its prospect.
		const note = await db.query.growthTouch.findFirst({
			where: { prospectId: away.id, kind: "note" },
		});
		expect(note?.subject).toBe(
			"Auto-reply skipped: Out of office: back Monday",
		);
		for (const id of [replied.id, lead.id]) {
			const row = await db.query.growthProspect.findFirst({ where: { id } });
			expect(row).toMatchObject({ status: "replied", nextFollowUpAt: null });
		}
		expect(
			await db.query.growthProspect.findFirst({ where: { id: away.id } }),
		).toMatchObject({ status: "contacted" });
		expect(
			await db.query.growthProspect.findFirst({ where: { id: bounced.id } }),
		).toMatchObject({ status: "bounced", nextFollowUpAt: null });
		expect(
			await db.query.crmAccount.findFirst({
				where: { id: "initrode.example" },
			}),
		).toBeUndefined();
		const acme = await db.query.crmActivity.findFirst({
			where: { accountId: "acme.io", externalRef: "gmail-in:acme-reply" },
		});
		expect(acme?.contactEmail).toBe("cto@acme.io");
		// A colleague's reply is recorded under the colleague, so the panel's
		// token vouches for them, not for the prospect.
		const { draftToken } = await panel(lead.id);
		const [payload] = draftToken.split(".");
		const claims = JSON.parse(
			Buffer.from(payload!, "base64url").toString("utf8"),
		) as { p: Record<string, number> };
		expect(Object.keys(claims.p)).toEqual(["bob@globex.dev"]);

		// Running again changes nothing, and the next step is refused.
		const again = await call(cookie, "/growth/replies/sync", {
			method: "POST",
		});
		expect(await again.json()).toMatchObject({
			matched: 0,
			bounced: 0,
			autoReplies: 0,
		});
		const next = await growthSend(replied.id, { step: 2 });
		expect(next.status).toBe(409);
		expect(mail.sent).toHaveLength(1);
	});

	it("still syncs the other threads when one was deleted in Gmail", async () => {
		await seedSharedInbox();
		const targets = [
			await prospect("cto@initech.dev", "Initech"),
			await prospect("vp@globex.dev", "Globex"),
			await prospect("ceo@hooli.dev", "Hooli"),
		];
		const lastContactedAt = new Date(Date.now() - SIX_DAYS);
		const [initech, globex, hooli] = targets;
		for (const [target, name, email] of [
			[initech!, "initech", "cto@initech.dev"],
			[globex!, "globex", "vp@globex.dev"],
			[hooli!, "hooli", "ceo@hooli.dev"],
		] as const) {
			await db
				.update(tables.growthProspect)
				.set({ status: "contacted", sequenceStep: 1, lastContactedAt })
				.where(eq(tables.growthProspect.id, target.id));
			await db.insert(tables.growthTouch).values({
				prospectId: target.id,
				kind: "sent",
				mailbox: "contact@llmgateway.io",
				threadId: `t-${name}`,
				contactEmail: email,
				createdAt: lastContactedAt,
			});
		}
		// Colleagues answered, so only the threads show it.
		const answers = ["initech", "globex", "hooli"].map((name) => ({
			id: `${name}-reply`,
			threadId: `t-${name}`,
			from: `bob@${name}.dev`,
			to: "contact@llmgateway.io",
			subject: "Re: Routing every model",
			date: Date.now() - DAY,
		}));
		const statusOf = async (id: string) =>
			(await db.query.growthProspect.findFirst({ where: { id } }))?.status;
		fakeGmail(answers, { goneThreads: ["t-initech"] });
		const res = await call(cookie, "/growth/replies/sync", { method: "POST" });
		expect(await res.json()).toMatchObject({ matched: 2, errors: [] });
		expect(await statusOf(initech!.id)).toBe("contacted");
		expect(await statusOf(globex!.id)).toBe("replied");
		expect(await statusOf(hooli!.id)).toBe("replied");
	});

	it("lets the Growth panel answer a reply recorded before the address was kept", async () => {
		fakeGmail([]);
		const target = await prospect("cto@initech.dev", "Initech");
		await db
			.update(tables.growthProspect)
			.set({
				status: "replied",
				sequenceStep: 1,
				lastContactedAt: new Date(Date.now() - FIVE_DAYS),
			})
			.where(eq(tables.growthProspect.id, target.id));
		// Rows from before growth_touch.contact_email existed.
		await db.insert(tables.growthTouch).values([
			{
				prospectId: target.id,
				kind: "reply",
				createdAt: new Date(Date.now() - EIGHT_DAYS),
			},
			{
				prospectId: target.id,
				kind: "sent",
				step: 1,
				createdAt: new Date(Date.now() - FIVE_DAYS),
			},
		]);
		const { draftToken } = await panel(target.id);
		const res = await growthSend(target.id, { step: 2, draftToken });
		expect(res.status).toBe(200);
	});

	it("refuses a Growth send to a lead who said no in Gmail before the panel opened", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "hooli.example",
			name: "Hooli",
			stage: "lead",
			contact: "cto@hooli.example",
		});
		const mail = fakeGmail([
			{
				id: "first",
				threadId: "t-hooli",
				from: "contact@llmgateway.io",
				to: "cto@hooli.example",
				subject: "LLM Gateway",
				date: Date.now() - SIX_DAYS,
			},
			{
				id: "no-thanks",
				threadId: "t-hooli",
				from: "cto@hooli.example",
				to: "contact@llmgateway.io",
				subject: "Re: LLM Gateway",
				date: Date.now() - DAY,
			},
		]);
		const target = await prospect("cto@hooli.example", "Hooli");
		const { draftToken } = await panel(target.id);
		const res = await growthSend(target.id, { draftToken });
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("cto@hooli.example wrote on");
		expect(mail.sent).toHaveLength(0);
		// The panel shows no email to or from Hooli, so it vouches for none.
		expect(draftToken).toBeNull();
	});

	it("refuses a contact-form reply when a newer Gmail thread with the lead exists", async () => {
		await seedSharedInbox();
		const [lead] = await db
			.insert(tables.enterpriseContactSubmission)
			.values({
				name: "Ada",
				email: "ada@lead.example",
				country: "DE",
				size: "50-200",
				message: "Pricing?",
				createdAt: new Date(Date.now() - TEN_DAYS),
			})
			.returning();
		const mail = fakeGmail([
			{
				id: "ours",
				threadId: "t-ada",
				from: "contact@llmgateway.io",
				to: "ada@lead.example",
				subject: "Re: Pricing",
				date: Date.now() - FIVE_DAYS,
			},
			{
				id: "hers",
				threadId: "t-ada",
				from: "ada@lead.example",
				to: "contact@llmgateway.io",
				subject: "Re: Pricing",
				date: Date.now() - FOUR_DAYS,
			},
		]);
		const detail = (await (
			await call(cookie, `/contact-submissions/${lead!.id}`)
		).json()) as { draftToken: string | null };
		const res = await call(cookie, `/contact-submissions/${lead!.id}/reply`, {
			method: "POST",
			body: {
				subject: "Re: Pricing",
				body: "Here you go.",
				draftToken: detail.draftToken,
			},
		});
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("ada@lead.example wrote on");
		expect(mail.sent).toHaveLength(0);
	});

	it("issues no draft token when a mailbox could not be read", async () => {
		await seedSharedInbox();
		const admin = await db.query.user.findFirst({
			where: { email: "admin@example.com" },
		});
		await db.insert(tables.crmIntegration).values({
			id: "gmail-broken",
			provider: "gmail",
			userId: admin!.id,
			accountEmail: "sales@llmgateway.io",
			credentials: sealCredentials("gmail-broken", {
				accessToken: "broken-fixture",
				refreshToken: "refresh-fixture",
				expiresAt: Date.now() + HOUR,
			}),
			shared: true,
		});
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		fakeGmail([
			{
				id: "g1",
				threadId: "t-globex",
				from: "vp@globex.dev",
				to: "contact@llmgateway.io",
				subject: "Hello",
				date: Date.now() - DAY,
			},
		]);
		const spy = vi.mocked(globalThis.fetch);
		const working = spy.getMockImplementation()!;
		spy.mockImplementation(async (input, init) => {
			const auth = new Headers(init?.headers).get("authorization") ?? "";
			return auth.includes("broken-fixture")
				? Response.json(
						{ error: { message: "backend error" } },
						{ status: 500 },
					)
				: await working(input, init);
		});
		const view = async () =>
			(await (await call(cookie, "/crm/accounts/globex.dev/mail")).json()) as {
				draftToken: string | null;
				errors: unknown[];
				threads: unknown[];
			};
		const failed = await view();
		expect(failed.errors).toHaveLength(1);
		expect(failed.threads).toHaveLength(1);
		expect(failed.draftToken).toBeNull();

		await db
			.delete(tables.crmIntegration)
			.where(eq(tables.crmIntegration.id, "gmail-broken"));
		expect((await view()).draftToken).toEqual(expect.any(String));
	});

	it("checks every account a known recipient belongs to", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "umbrella.example",
			name: "Umbrella",
			stage: "lead",
			contact: "jane.doe@gmail.com",
		});
		await seedAccount({
			id: "soylent.example",
			name: "Soylent",
			stage: "lost",
			contact: "jane.doe@gmail.com",
		});
		const mail = fakeGmail([]);
		const res = await crmMail("umbrella.example", {
			to: ["jane.doe@gmail.com"],
		});
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain(
			"Soylent is marked lost in the CRM.",
		);
		expect(mail.sent).toHaveLength(0);
	});

	it("applies the per-company window to new outreach only", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "vandelay.example",
			name: "Vandelay",
			stage: "lead",
			contact: "a@vandelay.example",
		});
		await db
			.insert(tables.crmContact)
			.values({ accountId: "vandelay.example", email: "b@vandelay.example" });
		const mail = fakeGmail([
			{
				id: "from-b",
				threadId: "t-b",
				from: "b@vandelay.example",
				to: "contact@llmgateway.io",
				subject: "Question",
				date: Date.now() - TWO_DAYS,
			},
			{
				id: "to-a",
				threadId: "t-a",
				from: "contact@llmgateway.io",
				to: "a@vandelay.example",
				subject: "Intro",
				date: Date.now() - DAY,
			},
		]);
		// A new email to b, a day after a colleague was emailed, waits.
		const outreach = await crmMail("vandelay.example", {
			to: ["b@vandelay.example"],
		});
		expect(outreach.status).toBe(409);
		expect(await messageOf(outreach)).toContain(
			"wait 3 days between emails to one company",
		);
		// Answering b in b's own thread does not.
		const reply = await crmMail("vandelay.example", {
			to: ["b@vandelay.example"],
			subject: "Re: Question",
			threadId: "t-b",
			draftToken: (await threadView("t-b")).draftToken,
		});
		expect(reply.status).toBe(200);
		expect(mail.sent).toHaveLength(1);
	});

	describe("what the server logs", () => {
		const REASON = "They called and want the numbers today";
		const SUBJECT = "Pricing for the Globex rollout";
		const said = (message: string) =>
			logged.filter(([text]) => text === message).map(([, detail]) => detail);

		const seedGlobex = async () => {
			await seedSharedInbox();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "vp@globex.dev",
			});
		};

		const seedInquiry = async (email: string) => {
			const [row] = await db
				.insert(tables.enterpriseContactSubmission)
				.values({
					name: "Ada",
					email,
					country: "DE",
					size: "50-200",
					message: "Pricing?",
				})
				.returning();
			return row!.id;
		};

		const replyTo = async (id: string) => {
			const { draftToken } = (await (
				await call(cookie, `/contact-submissions/${id}`)
			).json()) as { draftToken: string };
			return await call(cookie, `/contact-submissions/${id}/reply`, {
				method: "POST",
				body: { subject: SUBJECT, body: "Here you go.", draftToken },
			});
		};

		afterEach(() => {
			const logs = logText();
			expect(logs).not.toContain(REASON);
			expect(logs).not.toContain(SUBJECT);
			expect(logs).not.toContain("Failed query");
			expect(logs).not.toContain("refused (");
		});

		it("logs only ids and a count for an override, and notes the rest on the account", async () => {
			await seedGlobex();
			fakeGmail([
				between("theirs", "vp@globex.dev", US, HOUR),
				between("ours", US, "vp@globex.dev", 2 * HOUR),
			]);
			const res = await crmMail("globex.dev", {
				to: ["vp@globex.dev"],
				subject: SUBJECT,
				override: { reason: REASON },
			});
			expect(res.status).toBe(200);
			expect(said("Outreach send guard overridden")).toEqual([
				{
					channel: "CRM mail from [address]",
					recipientCount: 1,
					accountIds: ["globex.dev"],
				},
			]);
			const note = await db.query.crmActivity.findFirst({
				where: { accountId: "globex.dev", kind: "note" },
			});
			expect(note?.body).toContain(REASON);
			expect(note?.body).toContain("vp@globex.dev");
		});

		it("notes an override for a cold prospect on the prospect", async () => {
			await seedSharedInbox();
			fakeGmail([between("theirs", "cto@initech.dev", US, HOUR)]);
			const target = await prospect("cto@initech.dev", "Initech");
			const res = await growthSend(target.id, {
				subject: SUBJECT,
				override: { reason: REASON },
			});
			expect(res.status).toBe(200);
			const note = await db.query.growthTouch.findFirst({
				where: { prospectId: target.id, subject: "Send guard overridden" },
			});
			expect(note).toMatchObject({ kind: "note", authorEmail: ADMIN });
			expect(note?.body).toContain(REASON);
			expect(said("Outreach send guard overridden")).toHaveLength(1);
		});

		it("logs an auto-reply once, by id", async () => {
			await seedSharedInbox();
			const target = await prospect("cto@initech.dev", "Initech");
			await db
				.update(tables.growthProspect)
				.set({
					status: "contacted",
					lastContactedAt: new Date(Date.now() - TWO_DAYS),
				})
				.where(eq(tables.growthProspect.id, target.id));
			fakeGmail([
				{
					...between("away", "cto@initech.dev", US, HOUR, {
						"Auto-Submitted": "auto-replied",
					}),
					subject: SUBJECT,
				},
			]);
			for (const autoReplies of [1, 0]) {
				const res = await call(cookie, "/growth/replies/sync", {
					method: "POST",
				});
				expect(await res.json()).toMatchObject({ autoReplies, errors: [] });
			}
			expect(said("Growth reply sync skipped an auto-reply")).toEqual([
				{ prospectId: target.id, messageId: "away" },
			]);
		});

		it("logs the class of the error when an unclear send could not be noted", async () => {
			goLive();
			await seedSharedInbox();
			fakeGmail([], {
				answerResend: () => new Response("down", { status: 500 }),
			});
			const target = await prospect("cto@initech.dev", "Initech");
			const res = await whileInsertsFail(
				"growth_touch",
				async () => await growthSend(target.id, { subject: SUBJECT }),
				"NEW.kind = 'note'",
			);
			expect(res.status).toBe(502);
			expect(said("Unconfirmed outreach send could not be noted")).toEqual([
				{ prospectId: target.id, error: "DrizzleQueryError" },
			]);
		});

		it("keeps what Resend answered out of the logs but shows it to the admin", async () => {
			goLive();
			await seedSharedInbox();
			fakeGmail([], {
				answerResend: () =>
					Response.json(
						{
							name: "validation_error",
							statusCode: 422,
							message: "Invalid `to`: cto@initech.dev",
						},
						{ status: 422 },
					),
			});
			const target = await prospect("cto@initech.dev", "Initech");
			const res = await growthSend(target.id, { subject: SUBJECT });
			expect(res.status).toBe(502);
			expect(await messageOf(res)).toContain("Invalid `to`: cto@initech.dev");
			expect(said("HTTPException")).toHaveLength(1);
		});

		it("logs no email text when a send could not be recorded", async () => {
			goLive();
			await seedSharedInbox();
			fakeGmail([]);
			const target = await prospect("cto@initech.dev", "Initech");
			const res = await whileInsertsFail(
				"growth_touch",
				async () => await growthSend(target.id, { subject: SUBJECT }),
				"NEW.kind = 'sent'",
			);
			expect(res.status).toBe(500);
			expect(said("Outreach email sent but not recorded")).toEqual([
				{
					prospectId: target.id,
					messageId: "resend-1",
					error: "DrizzleQueryError",
				},
			]);
			expect(said("Unhandled error")).toHaveLength(1);
		});

		it.each(["CRM", "Growth", "account", "contact form"])(
			"logs ids only when the CRM feed misses a %s email",
			async (route) => {
				await seedSharedInbox();
				goLive();
				await seedAccount({
					id: "globex.dev",
					name: "Globex",
					stage: route === "account" ? "customer" : "lead",
					contact: "vp@globex.dev",
				});
				fakeGmail([]);
				// The id of a lead without a company domain holds its address.
				const inquiry = await seedInquiry("ada.founder@gmail.com");
				const target =
					route === "Growth" ? await prospect("vp@globex.dev", "Globex") : null;
				const send = async () =>
					route === "CRM"
						? await crmMail("globex.dev", {
								to: ["vp@globex.dev"],
								subject: SUBJECT,
							})
						: route === "Growth"
							? await growthSend(target!.id, { subject: SUBJECT })
							: route === "account"
								? await call(cookie, "/send-email", {
										method: "POST",
										body: {
											to: "vp@globex.dev",
											subject: SUBJECT,
											body: "Attached.",
											category: "transactional",
										},
									})
								: await replyTo(inquiry);
				const res = await whileInsertsFail(
					"crm_activity",
					send,
					"NEW.kind = 'email'",
				);
				expect(res.status).toBe(200);
				const details = logged.flatMap(([, detail]) =>
					detail && typeof detail === "object" && "messageId" in detail
						? [detail]
						: [],
				);
				expect(details).toHaveLength(1);
				expect(details[0]).toMatchObject({ error: "DrizzleQueryError" });
			},
		);

		it("logs a mailbox it cannot read by id", async () => {
			await seedGlobex();
			const target = await prospect("vp@globex.dev", "Globex");
			await db
				.update(tables.growthProspect)
				.set({
					status: "contacted",
					lastContactedAt: new Date(Date.now() - TWO_DAYS),
				})
				.where(eq(tables.growthProspect.id, target.id));
			fakeGmail([], {
				onSearch: async () => {
					throw new Error("vp@globex.dev: mailbox search failed");
				},
				failMessages: true,
			});
			await call(cookie, "/growth/replies/sync", { method: "POST" });
			await call(cookie, `/crm/accounts/globex.dev/threads`);
			const res = await crmMail("globex.dev", { to: ["vp@globex.dev"] });
			expect(res.status).toBe(409);
			for (const message of [
				"Growth reply sync could not read a CRM mailbox",
				"Send guard could not check a CRM mailbox",
			]) {
				expect(said(message)).toContainEqual({
					integrationId: "gmail-contact",
					error: "Error",
				});
			}
		});
	});

	it("refuses a contact-form reply unless contact@ is connected and shared", async () => {
		await seedSharedInbox();
		const admin = await db.query.user.findFirst({ where: { email: ADMIN } });
		await db.insert(tables.crmIntegration).values({
			id: "gmail-colleague",
			provider: "gmail",
			userId: admin!.id,
			accountEmail: "colleague@llmgateway.io",
			credentials: sealCredentials("gmail-colleague", {
				accessToken: "access-fixture",
				refreshToken: "refresh-fixture",
				expiresAt: Date.now() + HOUR,
			}),
			shared: true,
		});
		const [lead] = await db
			.insert(tables.enterpriseContactSubmission)
			.values({
				name: "Ada",
				email: "ada@lead.example",
				country: "DE",
				size: "50-200",
				message: "Pricing?",
			})
			.returning();
		const mail = fakeGmail([]);
		const reply = async () =>
			await call(cookie, `/contact-submissions/${lead!.id}/reply`, {
				method: "POST",
				body: { subject: "Re: Pricing", body: "Here you go." },
			});
		const contact = eq(tables.crmIntegration.id, "gmail-contact");
		// Connected, but private to one admin.
		await db
			.update(tables.crmIntegration)
			.set({ shared: false })
			.where(contact);
		const unshared = await reply();
		expect(unshared.status).toBe(409);
		expect(await messageOf(unshared)).toContain("contact@llmgateway.io");
		// Not connected at all.
		await db.delete(tables.crmIntegration).where(contact);
		expect((await reply()).status).toBe(409);
		expect(mail.sendCalls).toHaveLength(0);
		expect(mail.resendCalls).toHaveLength(0);
	});

	describe("a send whose lock ran out while it checked the history", () => {
		const KEYS = [
			"outreach-lock:outreach-contact:vp@globex.dev",
			"outreach-lock:outreach-account:globex.dev",
		];
		const answerInquiry = async () => {
			const [inquiry] = await db
				.insert(tables.enterpriseContactSubmission)
				.values({
					name: "Vee",
					email: "vp@globex.dev",
					country: "DE",
					size: "50-200",
					message: "Pricing?",
				})
				.returning();
			const path = `/contact-submissions/${inquiry!.id}`;
			const { draftToken } = (await (await call(cookie, path)).json()) as {
				draftToken: string;
			};
			return await call(cookie, `${path}/reply`, {
				method: "POST",
				body: { subject: "Re: Pricing", body: "Here you go.", draftToken },
			});
		};
		afterEach(async () => {
			await redisClient.del(...KEYS);
		});

		it.each(["Growth", "CRM", "account", "contact form"])(
			"does not go out over the %s route",
			async (route) => {
				await seedSharedInbox();
				goLive();
				await seedAccount({
					id: "globex.dev",
					name: "Globex",
					stage: route === "account" ? "customer" : "lead",
					contact: "vp@globex.dev",
				});
				accountEmailSend.mockClear();
				// Another send takes the contact over once the lock has expired.
				const mail = fakeGmail([], {
					onSearch: async () => {
						for (const key of KEYS) {
							await redisClient.set(key, "other-send", "PX", 60_000);
						}
					},
				});
				const res =
					route === "Growth"
						? await growthSend((await prospect("vp@globex.dev", "Globex")).id)
						: route === "CRM"
							? await crmMail("globex.dev", { to: ["vp@globex.dev"] })
							: route === "contact form"
								? await answerInquiry()
								: await call(cookie, "/send-email", {
										method: "POST",
										body: {
											to: "vp@globex.dev",
											subject: "Your invoice",
											body: "Attached.",
											category: "transactional",
										},
									});
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain("nothing was sent");
				expect(mail.sendCalls).toHaveLength(0);
				expect(accountEmailSend).not.toHaveBeenCalled();
				expect(await redisClient.get(KEYS[0]!)).toBe("other-send");
			},
		);
	});

	describe("a target that changed while the history was checked", () => {
		const changes: [string, (id: string) => Promise<Response | null>][] = [
			[
				"has another address",
				async (id) =>
					await call(cookie, `/growth/prospects/${id}`, {
						method: "PATCH",
						body: { contactEmail: "cfo@globex.dev" },
					}),
			],
			[
				"was closed",
				async (id) =>
					await call(cookie, `/growth/prospects/${id}`, {
						method: "PATCH",
						body: { status: "lost" },
					}),
			],
			[
				"was marked as sent elsewhere",
				async (id) =>
					await call(cookie, `/growth/prospects/${id}/touches`, {
						method: "POST",
						body: { kind: "sent" },
					}),
			],
			[
				"moved to another campaign",
				async (id) => {
					await db
						.update(tables.growthProspect)
						.set({ campaignId: null })
						.where(eq(tables.growthProspect.id, id));
					return null;
				},
			],
		];

		it.each(
			changes.flatMap(([name, change]) =>
				["Gmail", "Resend"].map((route) => ({ name, change, route })),
			),
		)("is not emailed over $route when it $name", async ({ change, route }) => {
			await seedSharedInbox();
			goLive();
			if (route === "Gmail") {
				await seedAccount({
					id: "globex.dev",
					name: "Globex",
					stage: "lead",
					contact: "vp@globex.dev",
				});
			}
			const target = await prospect("vp@globex.dev", "Globex");
			let changed: Promise<Response | null> | undefined;
			const mail = fakeGmail([], {
				onSearch: async () => {
					changed ??= change(target.id);
					await changed;
				},
			});
			const res = await growthSend(target.id);
			expect(res.status).toBe(409);
			expect(changed).toBeDefined();
			expect((await changed)?.ok ?? true).toBe(true);
			expect(mail.sendCalls).toHaveLength(0);
			expect(mail.resendCalls).toHaveLength(0);
			expect(
				await db.query.growthSend.findMany({
					where: { prospectId: target.id, idempotencyKey: { isNotNull: true } },
				}),
			).toHaveLength(0);
		});
	});

	it("never falls back to a colleague's mailbox for Growth outreach", async () => {
		vi.stubEnv("GROWTH_REPLY_TO", "Sales <sales@llmgateway.io>");
		await seedSharedInbox();
		goLive();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		const setAddress = async (accountEmail: string) =>
			await db
				.update(tables.crmIntegration)
				.set({ accountEmail })
				.where(eq(tables.crmIntegration.id, "gmail-contact"));
		await setAddress("colleague@llmgateway.io");
		const target = await prospect("vp@globex.dev", "Globex");
		const mail = fakeGmail([]);
		const res = await growthSend(target.id);
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("Share sales@llmgateway.io");
		expect(mail.sendCalls).toHaveLength(0);

		await setAddress("sales@llmgateway.io");
		expect((await growthSend(target.id)).status).toBe(200);
		expect(mail.sent).toHaveLength(1);
	});

	it("refuses a send that finds the contact locked by another send, with a 409", async () => {
		fakeGmail([]);
		const target = await prospect("cto@initech.dev", "Initech");
		// Another send holds the contact's lock.
		const key = "outreach-lock:outreach-contact:cto@initech.dev";
		await redisClient.set(key, "other-send", "PX", 60_000);
		try {
			const res = await growthSend(target.id);
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain(
				"Another email to cto@initech.dev is being sent, or was sent in the last few minutes.",
			);
			// The other send's lock is left alone.
			expect(await redisClient.get(key)).toBe("other-send");
		} finally {
			await redisClient.del(key);
		}
		// Once it is released, the send goes through, even if releasing its
		// own lock afterwards fails.
		const release = vi
			.spyOn(redisClient, "eval")
			.mockResolvedValueOnce(1) // the renewal before the send
			.mockRejectedValue(new Error("redis down"));
		expect((await growthSend(target.id)).status).toBe(200);
		release.mockRestore();
		expect(logged).toContainEqual([
			"Outreach lock could not be released",
			{ lock: "outreach-contact", error: "Error" },
		]);
		// The send was recorded, and the unreleased lock expires on its own.
		const touch = await db.query.growthTouch.findFirst({
			where: { prospectId: target.id, kind: "sent" },
		});
		expect(touch?.contactEmail).toBe("cto@initech.dev");
		const ttl = await redisClient.pttl(key);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(5 * 60_000);
		await redisClient.del(key);
	});

	it("answers a send that went out even when Redis never answers the release", async () => {
		fakeGmail([]);
		const target = await prospect("cto@initech.dev", "Initech");
		const release = vi
			.spyOn(redisClient, "eval")
			.mockResolvedValueOnce(1) // the renewal before the send
			.mockReturnValue(new Promise(() => undefined));
		expect((await growthSend(target.id)).status).toBe(200);
		release.mockRestore();
		await redisClient.del("outreach-lock:outreach-contact:cto@initech.dev");
	});

	it("treats an unsubscribe as covering +tag variants of the address", async () => {
		fakeGmail([]);
		await db
			.insert(tables.emailUnsubscribe)
			.values({ email: "jane@initech.dev", category: "marketing" });
		const target = await prospect("Jane+promo@initech.dev", "Initech");
		const res = await growthSend(target.id);
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("unsubscribed");
	});

	it("counts a reply sent through a group address as a reply", async () => {
		await seedSharedInbox();
		const messages: FakeMessage[] = [];
		fakeGmail(messages);
		const target = await prospect("sales@acme.io", "Acme", "https://acme.io");
		await db
			.update(tables.growthProspect)
			.set({
				status: "contacted",
				sequenceStep: 1,
				lastContactedAt: new Date(Date.now() - TWO_DAYS),
			})
			.where(eq(tables.growthProspect.id, target.id));
		messages.push({
			id: "group-reply",
			threadId: "t-acme",
			from: "sales@acme.io",
			to: "contact@llmgateway.io",
			subject: "Re: Routing every model",
			date: Date.now() - DAY,
			headers: { Precedence: "list", "List-Id": "<sales.acme.io>" },
		});
		const res = await call(cookie, "/growth/replies/sync", { method: "POST" });
		expect(await res.json()).toMatchObject({ matched: 1, autoReplies: 0 });
		expect(
			await db.query.growthProspect.findFirst({ where: { id: target.id } }),
		).toMatchObject({ status: "replied" });
	});
	it("lists every recipient group's blocks, and an unsubscribe stops an override", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "soylent.example",
			name: "Soylent",
			stage: "lost",
			contact: "ops@soylent.example",
		});
		await seedAccount({
			id: "initech.dev",
			name: "Initech",
			stage: "lead",
			contact: "ceo@initech.dev",
		});
		await db
			.insert(tables.emailUnsubscribe)
			.values({ email: "cfo@initech.dev", category: "marketing" });
		const mail = fakeGmail([
			{
				id: "s1",
				threadId: "t-soylent",
				from: "ops@soylent.example",
				to: "contact@llmgateway.io",
				subject: "Question",
				date: Date.now() - SIX_DAYS,
			},
		]);
		// A reply to the lost account, copying someone at another account who
		// unsubscribed.
		const res = await crmMail("soylent.example", {
			to: ["ops@soylent.example"],
			cc: ["cfo@initech.dev"],
			subject: "Re: Question",
			threadId: "t-soylent",
			draftToken: (await threadView("t-soylent")).draftToken,
			override: { reason: "Checked with the team" },
		});
		expect(res.status).toBe(409);
		const message = await messageOf(res);
		expect(message).toContain(
			"cfo@initech.dev unsubscribed from marketing email.",
		);
		expect(message).toContain("Soylent is marked lost in the CRM.");
		expect(message).toContain("An unsubscribe cannot be overridden.");
		expect(
			await db.query.crmActivity.findFirst({
				where: { accountId: "soylent.example", kind: "note" },
			}),
		).toBeUndefined();
		expect(mail.sent).toHaveLength(0);
	});

	it("rechecks the target after the reply sync, so a found bounce stops an override", async () => {
		goLive();
		await seedSharedInbox();
		const messages: FakeMessage[] = [];
		const mail = fakeGmail(messages);
		const target = await prospect("nobody@initech.dev", "Initech");
		const lastContactedAt = new Date(Date.now() - TWO_DAYS);
		await db
			.update(tables.growthProspect)
			.set({ status: "contacted", sequenceStep: 1, lastContactedAt })
			.where(eq(tables.growthProspect.id, target.id));
		await db.insert(tables.growthTouch).values({
			prospectId: target.id,
			kind: "sent",
			step: 1,
			mailbox: "contact@llmgateway.io",
			threadId: "t-bounce",
			contactEmail: "nobody@initech.dev",
			createdAt: lastContactedAt,
		});
		messages.push({
			id: "bounce",
			threadId: "t-bounce",
			from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
			to: "contact@llmgateway.io",
			subject: "Delivery Status Notification (Failure)",
			date: Date.now() - DAY,
		});
		const res = await growthSend(target.id, {
			step: 2,
			override: { reason: "Following up anyway" },
		});
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("This target is bounced");
		expect(mail.sent).toHaveLength(0);
		expect(mail.resendCalls).toHaveLength(0);
	});

	it("keeps a send's cooldown on the address it went to after the prospect is edited", async () => {
		goLive();
		await seedSharedInbox();
		fakeGmail([]);
		const first = await prospect("cto@initech.dev", "Initech");
		expect((await growthSend(first.id)).status).toBe(200);
		const edited = await call(cookie, `/growth/prospects/${first.id}`, {
			method: "PATCH",
			body: { contactEmail: "cfo@initrode.example" },
		});
		expect(edited.status).toBe(200);
		const loaded = await call(cookie, "/growth/playbooks/ai-newsletters/load", {
			method: "POST",
		});
		const other = (await loaded.json()) as { campaignId: string };
		const again = await prospect(
			"cto@initech.dev",
			"Initech again",
			undefined,
			other.campaignId,
		);
		const res = await growthSend(again.id);
		expect(res.status).toBe(409);
		expect(await messageOf(res)).toContain("cto@initech.dev was emailed on");
	});

	it("matches suppression reads and resubscribes by mailbox", async () => {
		await db
			.insert(tables.emailUnsubscribe)
			.values({ email: "jane.doe+news@gmail.com", category: "marketing" });
		expect(await getSuppressedCategories("JaneDoe@googlemail.com")).toEqual([
			"marketing",
		]);
		await unsuppressEmailCategory("janedoe@gmail.com", "marketing");
		expect(
			await isEmailSuppressed("jane.doe+news@gmail.com", "marketing"),
		).toBe(false);
	});

	it("recognizes aliases of a connected mailbox as our own", () => {
		const mailboxes = new Set(["fred.bloggs@gmail.com"]);
		expect(isOwnAddress("FredBloggs+crm@googlemail.com", mailboxes)).toBe(true);
		expect(isOwnAddress("fred.other@gmail.com", mailboxes)).toBe(false);
	});
	describe("a draft token vouches only for the people its view showed", () => {
		async function seedTwoCompanies() {
			await seedSharedInbox();
			await seedAccount({
				id: "initech.dev",
				name: "Initech",
				stage: "lead",
				contact: "ceo@initech.dev",
			});
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "x@globex.dev",
			});
			return fakeGmail([
				{
					id: "initech-1",
					threadId: "t-initech",
					from: "ceo@initech.dev",
					to: "contact@llmgateway.io",
					subject: "Pricing",
					date: Date.now() - TWO_HOURS,
				},
				{
					id: "globex-out",
					threadId: "t-globex",
					from: "contact@llmgateway.io",
					to: "x@globex.dev",
					subject: "LLM Gateway",
					date: Date.now() - SIX_DAYS,
				},
				{
					id: "globex-no",
					threadId: "t-globex",
					from: "x@globex.dev",
					to: "contact@llmgateway.io",
					subject: "Re: LLM Gateway",
					date: Date.now() - DAY,
				},
			]);
		}

		it("refuses a new email that copies another company's lead who said no", async () => {
			const mail = await seedTwoCompanies();
			const { draftToken } = (await (
				await call(cookie, "/crm/accounts/initech.dev/mail")
			).json()) as { draftToken: string };
			const res = await crmMail("initech.dev", {
				to: ["ceo@initech.dev"],
				cc: ["x@globex.dev"],
				draftToken,
			});
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("x@globex.dev wrote on");
			expect(mail.sent).toHaveLength(0);
		});

		it("refuses a thread reply that copies another company's lead who said no", async () => {
			const mail = await seedTwoCompanies();
			const res = await crmMail("initech.dev", {
				to: ["ceo@initech.dev"],
				cc: ["x@globex.dev"],
				subject: "Re: Pricing",
				threadId: "t-initech",
				draftToken: (await threadView("t-initech")).draftToken,
			});
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("x@globex.dev wrote on");
			expect(mail.sent).toHaveLength(0);
		});

		it("accepts no Bcc, so no recipient can skip the guard", async () => {
			const mail = await seedTwoCompanies();
			const res = await crmMail("initech.dev", {
				to: ["ceo@initech.dev"],
				bcc: ["x@globex.dev"],
				subject: "Re: Pricing",
				threadId: "t-initech",
				draftToken: (await threadView("t-initech")).draftToken,
			});
			expect(res.status).toBe(400);
			expect(mail.sent).toHaveLength(0);
		});
	});

	describe("an email that went out but could not be recorded", () => {
		beforeEach(async () => {
			await db.execute(sql`
				CREATE OR REPLACE FUNCTION fail_crm_email() RETURNS trigger AS $$
				BEGIN
					IF NEW.kind = 'email' THEN
						RAISE EXCEPTION 'crm_activity write failed';
					END IF;
					RETURN NEW;
				END;
				$$ LANGUAGE plpgsql`);
			await db.execute(
				sql`CREATE TRIGGER fail_crm_email BEFORE INSERT ON crm_activity FOR EACH ROW EXECUTE FUNCTION fail_crm_email()`,
			);
		});

		afterEach(async () => {
			await db.execute(
				sql`DROP TRIGGER IF EXISTS fail_crm_email ON crm_activity`,
			);
			await db.execute(sql`DROP FUNCTION IF EXISTS fail_crm_email()`);
		});

		it("tells the admin Growth outreach was sent and the step moved on", async () => {
			goLive();
			await seedSharedInbox();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "vp@globex.dev",
			});
			const target = await prospect("vp@globex.dev", "Globex");
			const mail = fakeGmail([]);
			const res = await growthSend(target.id);
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				mode: "gmail",
				warning: expect.stringContaining("The email was sent"),
				prospect: { sequenceStep: 1 },
			});
			expect(mail.sent).toHaveLength(1);
		});

		it("tells the admin CRM mail was sent, and a retry sends nothing", async () => {
			await seedSharedInbox();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "vp@globex.dev",
			});
			const mail = fakeGmail([]);
			const send = async () =>
				await crmMail("globex.dev", { to: ["vp@globex.dev"] });
			const res = await send();
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				messageId: "sent-1",
				activity: null,
				warning: expect.stringContaining("The email was sent"),
			});
			expect(mail.sent).toHaveLength(1);
			expect((await send()).status).toBe(409);
			expect(mail.sent).toHaveLength(1);
		});

		it("tells the admin a contact-form reply was sent, and a retry sends nothing", async () => {
			await seedSharedInbox();
			const [lead] = await db
				.insert(tables.enterpriseContactSubmission)
				.values({
					name: "Ada",
					email: "ada@lead.example",
					country: "DE",
					size: "50-200",
					message: "Pricing?",
				})
				.returning();
			const mail = fakeGmail([]);
			const detail = (await (
				await call(cookie, `/contact-submissions/${lead!.id}`)
			).json()) as { draftToken: string };
			const reply = async () =>
				await call(cookie, `/contact-submissions/${lead!.id}/reply`, {
					method: "POST",
					body: {
						subject: "Re: Pricing",
						body: "Here you go.",
						draftToken: detail.draftToken,
					},
				});
			const res = await reply();
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				success: true,
				warning: expect.stringContaining("The email was sent"),
			});
			expect(mail.sent).toHaveLength(1);
			expect((await reply()).status).toBe(409);
			expect(mail.sent).toHaveLength(1);
		});
	});

	describe("a Gmail send without a clear answer", () => {
		const unclear: { name: string; answer: () => Response }[] = [
			{
				name: "a 500",
				answer: () => Response.json({ error: { code: 500 } }, { status: 500 }),
			},
			{
				name: "a timeout",
				answer: () => {
					throw new DOMException("The operation timed out", "TimeoutError");
				},
			},
			{
				name: "a success that is not JSON",
				answer: () => new Response("<html></html>", { status: 200 }),
			},
			{ name: "a success without an id", answer: () => Response.json({}) },
		];
		const refused = [400, 401, 403, 429];

		async function seedLead() {
			goLive();
			await seedSharedInbox();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "vp@globex.dev",
			});
			return await prospect("vp@globex.dev", "Globex");
		}

		const ledger = async (prospectId: string) =>
			await db.query.growthSend.findMany({ where: { prospectId } });

		/** The attempt a 428 asks the admin to check. */
		const openAttempt = async (id: string, step = 1) => {
			const res = await growthSend(id, { step });
			expect(res.status).toBe(428);
			const { attemptId } = (await res.json()) as { attemptId: string };
			expect(attemptId).toEqual(expect.any(String));
			return attemptId;
		};

		const confirmSent = async (
			id: string,
			attemptId: string,
			sentTo?: string,
		) =>
			await call(cookie, `/growth/prospects/${id}/touches`, {
				method: "POST",
				body: { kind: "sent", confirmsAttempt: attemptId, sentTo },
			});

		it.each(unclear)(
			"keeps the Growth step taken after $name",
			async ({ answer }) => {
				const target = await seedLead();
				const mail = fakeGmail([], { answerSend: answer });
				const first = await growthSend(target.id);
				expect(first.status).toBe(502);
				const told = (await first.json()) as {
					message: string;
					attemptId: string;
				};
				expect(told.message).toContain(
					"may have gone out. Check the Sent folder of contact@llmgateway.io",
				);
				expect(await ledger(target.id)).toMatchObject([
					{ id: told.attemptId, mode: "gmail", step: 1, messageId: null },
				]);

				const second = await growthSend(target.id);
				expect(second.status).toBe(428);
				expect(await messageOf(second)).toContain(
					"An earlier send at this step was not confirmed",
				);
				expect(mail.sendCalls).toHaveLength(1);
				expect(await ledger(target.id)).toHaveLength(1);
			},
		);

		it.each(refused)(
			"frees the Growth step after Gmail refuses it with a %i",
			async (status) => {
				const target = await seedLead();
				const mail = fakeGmail([], {
					answerSend: () => Response.json({ error: {} }, { status }),
				});
				const first = await growthSend(target.id);
				expect([409, 502]).toContain(first.status);
				expect(await messageOf(first)).not.toContain("may have gone out");
				expect(await ledger(target.id)).toHaveLength(0);

				mail.options.answerSend = undefined;
				expect((await growthSend(target.id)).status).toBe(200);
				expect(mail.sendCalls).toHaveLength(2);
				expect(mail.sent).toHaveLength(1);
			},
		);

		it.each([
			{
				name: "is rejected",
				answer: () =>
					Response.json({ error: "invalid_grant" }, { status: 400 }),
			},
			{
				name: "times out",
				answer: () => {
					throw new DOMException("The operation timed out", "TimeoutError");
				},
			},
		])(
			"frees the Growth step when the token refresh $name, before any send",
			async ({ answer }) => {
				vi.stubEnv("CRM_GOOGLE_CLIENT_ID", "client-fixture");
				vi.stubEnv("CRM_GOOGLE_CLIENT_SECRET", "secret-fixture");
				const target = await seedLead();
				await db
					.update(tables.crmIntegration)
					.set({
						credentials: sealCredentials("gmail-contact", {
							accessToken: "access-fixture",
							refreshToken: "refresh-fixture",
							expiresAt: Date.now() - HOUR,
						}),
					})
					.where(eq(tables.crmIntegration.id, "gmail-contact"));
				const mail = fakeGmail([], { answerToken: answer });
				// The guard cannot read the mailbox either, hence the override.
				const override = { reason: "Checked the mailbox by hand." };
				const first = await growthSend(target.id, { override });
				expect(first.status).toBeGreaterThanOrEqual(400);
				expect(mail.sendCalls).toHaveLength(0);
				expect(await ledger(target.id)).toHaveLength(0);

				mail.options.answerToken = () =>
					Response.json({ access_token: "access-fixture", expires_in: 3600 });
				expect((await growthSend(target.id)).status).toBe(200);
				expect(mail.sent).toHaveLength(1);
			},
		);

		it("leaves the step free when the email could not be put together", async () => {
			const target = await seedLead();
			const mail = fakeGmail([]);
			// The unsubscribe link cannot be built.
			vi.stubEnv("API_URL", "not a url");
			expect((await growthSend(target.id)).status).toBe(500);
			expect(await ledger(target.id)).toHaveLength(0);
			vi.stubEnv("API_URL", "http://localhost:4002");
			expect((await growthSend(target.id)).status).toBe(200);
			expect(mail.sendCalls).toHaveLength(1);
		});

		describe("what the Growth admin reads", () => {
			const outage = () =>
				Response.json(
					{
						name: "internal_server_error",
						message: "Outage.",
						statusCode: 500,
					},
					{ status: 500 },
				);
			const RESEND_STEP =
				"Resend did not confirm the email, so it may have gone out: Outage. If it went out, confirm that. Send again to retry; this step still goes out only once.";
			const CONFIRM_HERE =
				' If it went out, press "It went out" on this message: later the address is no longer known.';

			it("over Gmail: today's text once noted, more when the note fails", async () => {
				const target = await seedLead();
				const mail = fakeGmail([], { answerSend: unclear[0]!.answer });
				const res = await whileInsertsFail(
					"growth_touch",
					async () => await growthSend(target.id),
					"NEW.kind = 'note'",
				);
				expect(res.status).toBe(502);
				const told = (await res.json()) as {
					message: string;
					attemptId: string;
				};
				expect(told.message).toBe(
					`${GMAIL_UNCLEAR}${GMAIL_NOT_RECORDED} A second click at this step sends nothing.${CONFIRM_HERE} If not, "Send anyway".`,
				);
				// The lock stays: a second click sends nothing and names the attempt.
				expect(await openAttempt(target.id)).toBe(told.attemptId);
				expect(mail.sendCalls).toHaveLength(1);
				expect((await confirmSent(target.id, told.attemptId)).status).toBe(409);
				expect(
					(await confirmSent(target.id, told.attemptId, "vp@globex.dev"))
						.status,
				).toBe(200);

				vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
				expect(await messageOf(await growthSend(target.id, { step: 2 }))).toBe(
					GMAIL_UNCLEAR,
				);
			});

			it("over Resend: today's text once noted, more when the note fails", async () => {
				goLive();
				await seedSharedInbox();
				const target = await prospect("cto@initech.dev", "Initech");
				const mail = fakeGmail([], { answerResend: outage });
				const res = await whileInsertsFail(
					"growth_touch",
					async () => await growthSend(target.id),
					"NEW.kind = 'note'",
				);
				expect(res.status).toBe(502);
				expect(await messageOf(res)).toBe(
					`${RESEND_STEP}${RESEND_NOT_RECORDED}${CONFIRM_HERE}`,
				);
				const [held, ...more] = await ledger(target.id);
				expect(more).toHaveLength(0);

				// A second click retries the same attempt, under the same Resend key.
				const again = await growthSend(target.id);
				expect(again.status).toBe(502);
				// Nobody edited the target, so the retry can save the lost note.
				expect(await messageOf(again)).toBe(RESEND_STEP);
				expect(await ledger(target.id)).toMatchObject([{ id: held!.id }]);
				expect(new Set(mail.resendKeys).size).toBe(1);
				expect((await confirmSent(target.id, held!.id)).status).toBe(200);
				expect(
					await db.query.growthTouch.findMany({
						where: { prospectId: target.id, kind: "sent" },
					}),
				).toMatchObject([{ contactEmail: "cto@initech.dev" }]);
			});

			it("over Resend: a retry goes by the note of the first attempt", async () => {
				goLive();
				await seedSharedInbox();
				const target = await prospect("cto@initech.dev", "Initech");
				fakeGmail([], { answerResend: outage });
				expect(await messageOf(await growthSend(target.id))).toBe(RESEND_STEP);
				const retry = await whileInsertsFail(
					"growth_touch",
					async () => await growthSend(target.id),
					"NEW.kind = 'note'",
				);
				expect(retry.status).toBe(502);
				expect(await messageOf(retry)).toBe(RESEND_STEP);
			});

			it("says nothing about records when the send was refused for certain", async () => {
				const lead = await seedLead();
				const cold = await prospect("cto@initech.dev", "Initech");
				fakeGmail([], {
					answerSend: () => Response.json({ error: {} }, { status: 400 }),
					answerResend: () =>
						Response.json(
							{ name: "validation_error", message: "No.", statusCode: 422 },
							{ status: 422 },
						),
				});
				for (const { id } of [lead, cold]) {
					const res = await growthSend(id);
					expect(res.ok).toBe(false);
					const message = await messageOf(res);
					expect(message).not.toContain("may have gone out");
					expect(message).not.toContain(NOT_RECORDED);
					expect(await ledger(id)).toHaveLength(0);
				}
			});
		});

		it("never points at another mailbox than the one the attempt used", async () => {
			const target = await seedLead();
			const mail = fakeGmail([], { answerSend: unclear[0]!.answer });
			expect((await growthSend(target.id)).status).toBe(502);
			// Sends now default to another shared mailbox.
			vi.stubEnv("GROWTH_REPLY_TO", "sales@llmgateway.io");
			await db
				.update(tables.crmIntegration)
				.set({ accountEmail: "sales@llmgateway.io" })
				.where(eq(tables.crmIntegration.id, "gmail-contact"));

			const second = await growthSend(target.id);
			expect(second.status).toBe(428);
			const message = await messageOf(second);
			expect(message).toContain(
				"Sent folder of the CRM mailbox it was sent from",
			);
			expect(message).not.toContain("sales@llmgateway.io");
			expect(mail.sendCalls).toHaveLength(1);
		});

		it("does not send the step through Resend once the lead left the CRM", async () => {
			const target = await seedLead();
			const mail = fakeGmail([], { answerSend: unclear[0]!.answer });
			expect((await growthSend(target.id)).status).toBe(502);
			await db
				.delete(tables.crmAccount)
				.where(eq(tables.crmAccount.id, "globex.dev"));
			expect((await panel(target.id)).sendsFrom).toBe("resend");

			const second = await growthSend(target.id);
			expect(second.status).toBe(428);
			expect(await messageOf(second)).toContain("Sent folder");
			expect(mail.resendCalls).toHaveLength(0);
			const attemptId = await openAttempt(target.id);

			// Checked by hand, once the attempt cannot be in flight any more.
			vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
			try {
				const forced = await growthSend(target.id, {
					replacesAttempt: attemptId,
				});
				expect(forced.status).toBe(200);
			} finally {
				vi.useRealTimers();
			}
			expect(mail.resendCalls).toHaveLength(1);
			expect(await ledger(target.id)).toMatchObject([{ mode: "live" }]);
		});

		it.each(unclear)(
			"tells the admin CRM mail may have gone out after $name",
			async ({ answer }) => {
				await seedSharedInbox();
				await seedAccount({
					id: "globex.dev",
					name: "Globex",
					stage: "lead",
					contact: "vp@globex.dev",
				});
				const mail = fakeGmail([], { answerSend: answer });
				const res = await crmMail("globex.dev", { to: ["vp@globex.dev"] });
				expect(res.status).toBe(502);
				expect(await messageOf(res)).toContain(
					"may have gone out. Check the Sent folder of contact@llmgateway.io",
				);
				expect(mail.sendCalls).toHaveLength(1);
			},
		);

		describe("answered about an attempt that is no longer the open one", () => {
			const stepOf = async (id: string) =>
				(await db.query.growthProspect.findFirst({ where: { id } }))!
					.sequenceStep;

			/** Two admins saw step 1 unconfirmed; one settled it and moved on. */
			const secondStepOpen = async () => {
				vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
				const target = await seedLead();
				const mail = fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const first = await openAttempt(target.id);
				expect((await confirmSent(target.id, first)).status).toBe(200);
				expect((await growthSend(target.id, { step: 2 })).status).toBe(502);
				expect(mail.sendCalls).toHaveLength(2);
				return { target, mail, first };
			};

			it("does not confirm the next step", async () => {
				const { target, first } = await secondStepOpen();
				expect((await confirmSent(target.id, first)).status).toBe(409);
				expect(await stepOf(target.id)).toBe(1);

				const second = await openAttempt(target.id, 2);
				expect(second).not.toBe(first);
				expect((await confirmSent(target.id, second)).status).toBe(200);
				expect(await stepOf(target.id)).toBe(2);
			});

			it("does not send the next step a second time", async () => {
				const { target, mail, first } = await secondStepOpen();
				vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
				try {
					const stale = await growthSend(target.id, {
						step: 2,
						replacesAttempt: first,
					});
					expect(stale.status).toBe(428);
				} finally {
					vi.useRealTimers();
				}
				expect(mail.sendCalls).toHaveLength(2);
			});

			it("does not confirm an attempt of another target", async () => {
				const { target } = await secondStepOpen();
				const attemptId = await openAttempt(target.id, 2);
				const other = await prospect("cto@initech.dev", "Initech");
				expect((await confirmSent(other.id, attemptId)).status).toBe(409);
				expect(await stepOf(other.id)).toBe(0);
			});
		});

		describe("marked as sent once the address was replaced", () => {
			const markSent = async (
				id: string,
				confirmsAttempt?: string,
				sentTo?: string,
			) => {
				const res = await call(cookie, `/growth/prospects/${id}/touches`, {
					method: "POST",
					body: { kind: "sent", confirmsAttempt, sentTo },
				});
				expect(res.status).toBe(200);
				const touch = await db.query.growthTouch.findFirst({
					where: { prospectId: id, kind: "sent" },
				});
				return touch?.contactEmail;
			};
			const replaceContact = async (id: string) =>
				await db
					.update(tables.growthProspect)
					.set({ contactEmail: "cfo@globex.dev" })
					.where(eq(tables.growthProspect.id, id));

			it("credits a Gmail send to the address it went to", async () => {
				const target = await seedLead();
				fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const attemptId = await openAttempt(target.id);
				await replaceContact(target.id);
				expect(await markSent(target.id, attemptId)).toBe("vp@globex.dev");
			});

			it("credits a Resend send to the address it went to", async () => {
				goLive();
				await seedSharedInbox();
				const target = await prospect("vp@globex.dev", "Globex");
				fakeGmail([], { answerResend: unclear[1]!.answer });
				const first = await growthSend(target.id);
				expect(first.status).toBe(502);
				// Confirmable at once, not only after Resend's window.
				const { attemptId } = (await first.json()) as { attemptId: string };
				await replaceContact(target.id);
				expect(await markSent(target.id, attemptId)).toBe("vp@globex.dev");
			});

			it("credits the current address for an email written by hand", async () => {
				const target = await seedLead();
				fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				await replaceContact(target.id);
				expect(await markSent(target.id)).toBe("cfo@globex.dev");
			});

			it("settles the attempt, so a waiting resend cannot send the step again", async () => {
				const target = await seedLead();
				const mail = fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const attemptId = await openAttempt(target.id);
				await db
					.update(tables.growthSend)
					.set({ createdAt: new Date(Date.now() - HOUR) })
					.where(eq(tables.growthSend.id, attemptId));
				// A colleague confirms while "Send anyway" searches the mailbox.
				let confirmed: Promise<Response> | undefined;
				mail.options.onSearch = async () => {
					confirmed ??= Promise.resolve(confirmSent(target.id, attemptId));
					await confirmed;
				};
				const res = await growthSend(target.id, {
					replacesAttempt: attemptId,
					override: { reason: "Checked the Sent folder." },
				});
				expect((await confirmed)?.status).toBe(200);
				expect(res.status).toBe(409);
				expect(mail.sendCalls).toHaveLength(1);
				// One send in the totals, and no longer open.
				expect(await ledger(target.id)).toMatchObject([
					{ id: attemptId, messageId: `confirmed:${attemptId}` },
				]);
			});

			it("credits nobody when the address was not kept", async () => {
				const target = await seedLead();
				fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const attemptId = await openAttempt(target.id);
				await db
					.delete(tables.growthTouch)
					.where(eq(tables.growthTouch.prospectId, target.id));
				await replaceContact(target.id);
				const res = await confirmSent(target.id, attemptId);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain("was not kept");
				expect(await markSent(target.id)).toBe("cfo@globex.dev");
			});

			it.each([
				{ route: "Gmail", seed: async () => await seedLead() },
				{
					route: "Resend",
					seed: async () => {
						goLive();
						await seedSharedInbox();
						return await prospect("vp@globex.dev", "Globex");
					},
				},
			])(
				"credits the address a $route send names when its note was lost",
				async ({ seed }) => {
					const target = await seed();
					fakeGmail([], {
						answerSend: unclear[0]!.answer,
						answerResend: unclear[1]!.answer,
					});
					const res = await whileInsertsFail(
						"growth_touch",
						async () => await growthSend(target.id),
						"NEW.kind = 'note'",
					);
					expect(res.status).toBe(502);
					const { attemptId, sentTo } = (await res.json()) as {
						attemptId: string;
						sentTo: string;
					};
					expect(sentTo).toBe("vp@globex.dev");
					await replaceContact(target.id);
					expect(await markSent(target.id, attemptId, sentTo)).toBe(
						"vp@globex.dev",
					);
					// Settled, with no second row for the same email.
					expect(await ledger(target.id)).toMatchObject([
						{ id: attemptId, messageId: `confirmed:${attemptId}` },
					]);
				},
			);

			it("refuses that confirmation once the target moved campaign", async () => {
				const target = await seedLead();
				fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const attemptId = await openAttempt(target.id);
				await db
					.update(tables.growthProspect)
					.set({ campaignId: null })
					.where(eq(tables.growthProspect.id, target.id));
				const res = await confirmSent(target.id, attemptId, "vp@globex.dev");
				expect(res.status).toBe(409);
			});

			it("names no address when a retry cannot know where the first went", async () => {
				goLive();
				await seedSharedInbox();
				const target = await prospect("vp@globex.dev", "Globex");
				const mail = fakeGmail([], { answerResend: unclear[1]!.answer });
				const first = await whileInsertsFail(
					"growth_touch",
					async () => await growthSend(target.id),
					"NEW.kind = 'note'",
				);
				expect(first.status).toBe(502);
				await replaceContact(target.id);
				// Same key, another recipient: Resend refuses to replay it.
				mail.options.answerResend = () =>
					Response.json(
						{
							name: "invalid_idempotent_request",
							message: "Key reused.",
							statusCode: 409,
						},
						{ status: 409 },
					);
				// Notes can be saved again, but not with this recipient.
				const retry = await growthSend(target.id);
				expect(retry.status).toBe(502);
				const told = (await retry.json()) as {
					message: string;
					attemptId: string;
					sentTo?: string;
				};
				expect(told.sentTo).toBeUndefined();
				expect(told.message).toContain("Nothing could be recorded about it");
				expect(told.message).toContain("the address it went to is not known");
				expect(told.message).not.toContain("on this message");
				const res = await confirmSent(target.id, told.attemptId);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain("was not kept");
			});

			it("refuses a confirmation whose address is not one", async () => {
				const target = await seedLead();
				fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const attemptId = await openAttempt(target.id);
				const res = await confirmSent(target.id, attemptId, "globex");
				expect(res.status).toBe(400);
				expect(await ledger(target.id)).toMatchObject([{ messageId: null }]);
			});

			it("trusts a saved note over the address in the request", async () => {
				const target = await seedLead();
				fakeGmail([], { answerSend: unclear[0]!.answer });
				expect((await growthSend(target.id)).status).toBe(502);
				const attemptId = await openAttempt(target.id);
				expect(await markSent(target.id, attemptId, "cfo@globex.dev")).toBe(
					"vp@globex.dev",
				);
			});

			describe("by hand", () => {
				interface Seen {
					contactEmail: string | null;
					step: number;
					campaignId: string | null;
				}
				const markByHand = async (id: string, seen?: Seen) =>
					await call(cookie, `/growth/prospects/${id}/touches`, {
						method: "POST",
						body: { kind: "sent", seen },
					});
				/** What a page opened now shows. */
				const shown = async (id: string): Promise<Seen> => {
					const row = await db.query.growthProspect.findFirst({
						where: { id },
					});
					return {
						contactEmail: row!.contactEmail,
						step: row!.sequenceStep + 1,
						campaignId: row!.campaignId,
					};
				};
				const sentTouches = async (id: string) =>
					await db.query.growthTouch.findMany({
						where: { prospectId: id, kind: "sent" },
					});

				const emailsSent = async () => {
					const overview = (await (
						await call(cookie, "/growth/overview")
					).json()) as { metrics: { metric: string; last7d: number }[] };
					return overview.metrics.find((m) => m.metric === "outreachSent")
						?.last7d;
				};
				const CONTACT_CHANGED =
					"The contact of this target changed after you opened it, so nothing was logged. Mark it again only if the email went to the address shown now.";
				const MOVED =
					"This target moved to another step or campaign after you opened it, so nothing was logged. Mark it again only if the email belongs to the step shown now.";

				it.each([
					{
						was: "another address",
						seen: { contactEmail: "vp@globex.dev" },
						message: CONTACT_CHANGED,
					},
					{
						was: "no address",
						seen: { contactEmail: null },
						message: CONTACT_CHANGED,
					},
					{ was: "an earlier step", seen: { step: 0 }, message: MOVED },
					{
						was: "another campaign",
						seen: { campaignId: null },
						message: MOVED,
					},
				])(
					"refuses when the page still showed $was, and logs nothing",
					async ({ seen, message }) => {
						const target = await seedLead();
						fakeGmail([], { answerSend: unclear[0]!.answer });
						expect((await growthSend(target.id)).status).toBe(502);
						await replaceContact(target.id);
						const before = await ledger(target.id);
						const res = await markByHand(target.id, {
							...(await shown(target.id)),
							...seen,
						});
						expect(res.status).toBe(409);
						expect(await messageOf(res)).toBe(message);
						expect(await sentTouches(target.id)).toHaveLength(0);
						expect(await ledger(target.id)).toEqual(before);
						expect(
							await db.query.growthProspect.findFirst({
								where: { id: target.id },
							}),
						).toMatchObject({ sequenceStep: 0, status: "new" });
					},
				);

				it.each([
					{ page: "is up to date", older: false },
					{ page: "is older and sends nothing it showed", older: true },
				])("logs it as before when the page $page", async ({ older }) => {
					const target = await seedLead();
					const seen = older ? undefined : await shown(target.id);
					expect((await markByHand(target.id, seen)).status).toBe(200);
					expect(await sentTouches(target.id)).toMatchObject([
						{ step: 1, contactEmail: "vp@globex.dev" },
					]);
					expect(await ledger(target.id)).toMatchObject([
						{ mode: "manual", step: 1, messageId: null },
					]);
				});

				it("logs a target without an address", async () => {
					const target = await prospect(null, "Globex");
					expect(
						(await markByHand(target.id, await shown(target.id))).status,
					).toBe(200);
					expect(await sentTouches(target.id)).toMatchObject([
						{ contactEmail: null },
					]);
				});

				it("settles the open attempt of that step only, crediting the contact alone", async () => {
					const target = await seedLead();
					fakeGmail([], { answerSend: unclear[0]!.answer });
					expect((await growthSend(target.id)).status).toBe(502);
					const attemptId = await openAttempt(target.id);
					const other = await prospect("cto@initech.dev", "Initech");
					const key = (id: string, step: number) => ({
						prospectId: id,
						mode: "gmail" as const,
						step,
						idempotencyKey: `growth-${id}-${target.campaignId}-step-${step}`,
					});
					await db.insert(tables.growthSend).values([
						{ id: "next-step", ...key(target.id, 2) },
						{ id: "other-target", ...key(other.id, 1) },
					]);
					await replaceContact(target.id);
					expect(
						(await markByHand(target.id, await shown(target.id))).status,
					).toBe(200);
					const rows = await ledger(target.id);
					expect(rows).toHaveLength(3);
					expect(rows).toEqual(
						expect.arrayContaining([
							// No key: nothing finds it as an open attempt any more.
							expect.objectContaining({
								id: attemptId,
								idempotencyKey: null,
								messageId: null,
							}),
							expect.objectContaining({
								id: "next-step",
								idempotencyKey: key(target.id, 2).idempotencyKey,
							}),
							expect.objectContaining({ mode: "manual", step: 1 }),
						]),
					);
					expect(await ledger(other.id)).toMatchObject([
						{ idempotencyKey: key(other.id, 1).idempotencyKey },
					]);
					expect((await confirmSent(target.id, attemptId)).status).toBe(409);
					expect(await sentTouches(target.id)).toMatchObject([
						{ contactEmail: "cfo@globex.dev" },
					]);
					// One email in the totals, not the attempt and the mark.
					expect(await emailsSent()).toBe(1);
				});

				it.each(["Resend", "Gmail"])(
					"counts the step once when %s accepts the email after the mark",
					async (via) => {
						goLive();
						let target: Awaited<ReturnType<typeof prospect>>;
						if (via === "Gmail") {
							target = await seedLead();
						} else {
							await seedSharedInbox();
							target = await prospect("vp@globex.dev", "Globex");
						}
						let marked: Response | undefined;
						const accept = async () => {
							marked = await markByHand(target.id, await shown(target.id));
							return Response.json({ id: "accepted-1", threadId: "thread-1" });
						};
						const mail = fakeGmail([], {
							answerSend: accept,
							answerResend: accept,
						});
						expect((await growthSend(target.id)).status).toBe(409);
						expect(marked?.status).toBe(200);
						expect(mail.sendCalls.length + mail.resendCalls.length).toBe(1);
						expect(await emailsSent()).toBe(1);
						expect(await ledger(target.id)).toHaveLength(2);
						expect(await sentTouches(target.id)).toHaveLength(1);
					},
				);

				it("leaves the attempt open for an older page, as before", async () => {
					const target = await seedLead();
					fakeGmail([], { answerSend: unclear[0]!.answer });
					expect((await growthSend(target.id)).status).toBe(502);
					const attemptId = await openAttempt(target.id);
					expect((await markByHand(target.id)).status).toBe(200);
					expect(
						await db.query.growthSend.findFirst({ where: { id: attemptId } }),
					).toMatchObject({
						idempotencyKey: `growth-${target.id}-${target.campaignId}-step-1`,
						messageId: null,
					});
				});

				it("keeps no attempt that Resend refused after the mark", async () => {
					goLive();
					await seedSharedInbox();
					const target = await prospect("vp@globex.dev", "Globex");
					let marked: Response | undefined;
					fakeGmail([], {
						answerResend: async () => {
							marked = await markByHand(target.id, await shown(target.id));
							return Response.json(
								{ name: "validation_error", message: "No.", statusCode: 422 },
								{ status: 422 },
							);
						},
					});
					expect((await growthSend(target.id)).ok).toBe(false);
					expect(marked?.status).toBe(200);
					expect(await ledger(target.id)).toMatchObject([{ mode: "manual" }]);
				});
			});

			it("has nothing to confirm when no send was left open", async () => {
				const target = await seedLead();
				const res = await confirmSent(target.id, "never-was");
				expect(res.status).toBe(409);
			});

			it("credits the current address when no send was left open", async () => {
				const target = await seedLead();
				fakeGmail([], {
					answerSend: () => Response.json({ error: {} }, { status: 400 }),
				});
				expect((await growthSend(target.id)).ok).toBe(false);
				await replaceContact(target.id);
				expect(await markSent(target.id)).toBe("cfo@globex.dev");
			});
		});

		it.each(unclear)(
			"tells the admin a contact-form reply may have gone out after $name",
			async ({ answer }) => {
				await seedSharedInbox();
				const [lead] = await db
					.insert(tables.enterpriseContactSubmission)
					.values({
						name: "Ada",
						email: "ada@lead.example",
						country: "DE",
						size: "50-200",
						message: "Pricing?",
					})
					.returning();
				const mail = fakeGmail([], { answerSend: answer });
				const detail = (await (
					await call(cookie, `/contact-submissions/${lead!.id}`)
				).json()) as { draftToken: string };
				const res = await call(
					cookie,
					`/contact-submissions/${lead!.id}/reply`,
					{
						method: "POST",
						body: {
							subject: "Re: Pricing",
							body: "Here you go.",
							draftToken: detail.draftToken,
						},
					},
				);
				expect(res.status).toBe(502);
				expect(await messageOf(res)).toContain(
					"may have gone out. Check the Sent folder of contact@llmgateway.io",
				);
				expect(mail.sendCalls).toHaveLength(1);
			},
		);
	});

	describe("an unclear send outside Growth", () => {
		const SUBJECT = "Re: Pricing";
		const VP = "vp@globex.dev";
		const ROUTES = ["CRM", "contact form", "account"] as const;
		type Route = (typeof ROUTES)[number];
		type Outcome = "unclear" | "refused";

		const answerWith = (outcome: Outcome) => {
			const status = outcome === "unclear" ? 503 : 422;
			accountEmailSend.mockReset();
			accountEmailSend.mockResolvedValue({
				data: null,
				error: {
					name:
						outcome === "unclear" ? "application_error" : "validation_error",
					message: `Resend says ${status}`,
					statusCode: status,
				},
			});
			return () => Response.json({ error: {} }, { status });
		};
		afterEach(() => {
			accountEmailSend.mockReset();
			accountEmailSend.mockResolvedValue({
				data: { id: "account-email-1" },
				error: null,
			});
		});

		const setup = async (route: Route, outcome: Outcome) => {
			await seedSharedInbox();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: route === "account" ? "customer" : "lead",
				contact: VP,
			});
			const mail = fakeGmail([], { answerSend: answerWith(outcome) });
			let path = "";
			if (route === "contact form") {
				const [inquiry] = await db
					.insert(tables.enterpriseContactSubmission)
					.values({
						name: "Vee",
						email: VP,
						country: "DE",
						size: "50-200",
						message: "Pricing?",
					})
					.returning();
				path = `/contact-submissions/${inquiry!.id}`;
			}
			const send = async () => {
				if (route === "CRM") {
					return await crmMail("globex.dev", {
						to: ["cfo@globex.dev"],
						cc: [VP],
						subject: SUBJECT,
					});
				}
				if (route === "account") {
					return await call(cookie, "/send-email", {
						method: "POST",
						body: {
							to: VP,
							subject: SUBJECT,
							body: "Here you go.",
							category: "transactional",
						},
					});
				}
				const { draftToken } = (await (await call(cookie, path)).json()) as {
					draftToken: string;
				};
				return await call(cookie, `${path}/reply`, {
					method: "POST",
					body: { subject: SUBJECT, body: "Here you go.", draftToken },
				});
			};
			return {
				send,
				calls: () =>
					route === "account"
						? accountEmailSend.mock.calls.length
						: mail.sendCalls.length,
			};
		};

		const emails = async () =>
			await db.query.crmActivity.findMany({ where: { kind: "email" } });

		it.each(ROUTES)(
			"is noted and holds back a second click over the %s route",
			async (route) => {
				const { send, calls } = await setup(route, "unclear");
				const first = await send();
				expect(first.status).toBe(route === "account" ? 200 : 502);
				const told = (await first.json()) as Record<string, unknown>;
				expect(told.message).toBe(
					route === "account" ? RESEND_UNCLEAR : GMAIL_UNCLEAR,
				);
				expect(told.success).not.toBe(true);
				const [note, ...more] = await emails();
				expect(more).toHaveLength(0);
				expect(note).toMatchObject({
					accountId: "globex.dev",
					subject: `Send not confirmed: ${SUBJECT}`,
					authorEmail: ADMIN,
				});
				expect(note!.body?.split("\n")[0]).toContain(VP);

				const second = await send();
				expect(second.status).toBe(409);
				expect(await messageOf(second)).toContain(
					`${VP} may have been emailed on`,
				);
				expect(calls()).toBe(1);
			},
		);

		it.each(ROUTES)(
			"leaves nothing behind when it was clearly refused over the %s route",
			async (route) => {
				const { send, calls } = await setup(route, "refused");
				for (const attempt of [1, 2]) {
					const message = await messageOf(await send());
					expect(message).not.toContain("may have gone out");
					expect(message).not.toContain(NOT_RECORDED);
					expect(await emails()).toHaveLength(0);
					expect(calls()).toBe(attempt);
				}
			},
		);

		it.each(ROUTES)(
			"says that nothing was recorded when the note fails over the %s route",
			async (route) => {
				const { send } = await setup(route, "unclear");
				const res = await whileInsertsFail("crm_activity", send);
				expect(res.status).toBe(route === "account" ? 200 : 502);
				expect(await messageOf(res)).toBe(
					route === "account"
						? RESEND_UNCLEAR + RESEND_NOT_RECORDED
						: GMAIL_UNCLEAR + GMAIL_NOT_RECORDED,
				);
				expect(logText()).not.toContain(SUBJECT);
				expect(logged).toContainEqual([
					"Unconfirmed email could not be noted",
					{ accountIds: ["globex.dev"], error: "DrizzleQueryError" },
				]);
			},
		);

		it("says so when only one of two accounts got the note", async () => {
			const { send } = await setup("account", "unclear");
			await seedAccount({
				id: "initech.dev",
				name: "Initech",
				stage: "customer",
				contact: VP,
			});
			for (const failing of ["globex.dev", "initech.dev"]) {
				const res = await whileInsertsFail(
					"crm_activity",
					send,
					`NEW.account_id = '${failing}'`,
				);
				expect(await messageOf(res)).toBe(
					RESEND_UNCLEAR + RESEND_PARTLY_RECORDED,
				);
				expect(await emails()).toHaveLength(1);
				await db.delete(tables.crmActivity);
			}
			// Neither account, then both: the same words as for a single one.
			expect(
				await messageOf(await whileInsertsFail("crm_activity", send)),
			).toBe(RESEND_UNCLEAR + RESEND_NOT_RECORDED);
			expect(await messageOf(await send())).toBe(RESEND_UNCLEAR);
			expect(await emails()).toHaveLength(2);
		});

		it("counts as not recorded when the recipient is at no CRM account", async () => {
			await setup("account", "unclear");
			const res = await call(cookie, "/send-email", {
				method: "POST",
				body: {
					to: "someone@initech.dev",
					subject: SUBJECT,
					body: "Here you go.",
					category: "transactional",
				},
			});
			expect(await messageOf(res)).toBe(RESEND_UNCLEAR + RESEND_NOT_RECORDED);
			expect(await emails()).toHaveLength(0);
		});

		it("does not count as an answer to the customer", async () => {
			vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
			const { send, calls } = await setup("account", "unclear");
			await db.insert(tables.crmActivity).values({
				accountId: "globex.dev",
				kind: "email",
				subject: "Question",
				contactEmail: VP,
				externalRef: "gmail-in:question",
				createdAt: new Date(Date.now() - HOUR),
			});
			const override = await call(cookie, "/send-email", {
				method: "POST",
				body: {
					to: VP,
					subject: SUBJECT,
					body: "Here you go.",
					category: "transactional",
					override: { reason: "Answering their question here." },
				},
			});
			expect(await messageOf(override)).toContain("may have gone out");
			const second = await send();
			expect(second.status).toBe(409);
			expect(await messageOf(second)).toContain(`${VP} wrote on`);
			expect(calls()).toBe(1);
		});

		it("is called unclear when Resend cannot be reached", async () => {
			const { send } = await setup("account", "unclear");
			accountEmailSend.mockRejectedValue(new Error(`${VP}: socket hang up`));
			const res = await send();
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				success: false,
				message: expect.stringContaining("may have gone out"),
			});
			expect(await emails()).toHaveLength(1);
		});
	});

	describe("Growth without a connected mailbox", () => {
		const NO_MAILBOX =
			"Growth emails need a connected Gmail mailbox: without one, recent mail with this contact cannot be checked. Connect a mailbox in the CRM settings first.";
		// A cold prospect goes through Resend, a CRM lead through Gmail.
		const TARGETS = [
			{ route: "Resend", email: "cto@initech.dev" },
			{ route: "Gmail", email: "vp@globex.dev" },
		];
		const override = { reason: "They asked for it on the phone." };

		const targetOf = async (email: string, sequenceStep = 0) => {
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "vp@globex.dev",
			});
			const target = await prospect(email, "Target");
			if (sequenceStep > 0) {
				await db
					.update(tables.growthProspect)
					.set({ sequenceStep, status: "contacted" })
					.where(eq(tables.growthProspect.id, target.id));
			}
			return target;
		};
		const leftBehind = async () => ({
			sends: await db.query.growthSend.findMany(),
			touches: await db.query.growthTouch.findMany(),
			activities: await db.query.crmActivity.findMany(),
		});
		const NOTHING = { sends: [], touches: [], activities: [] };
		const mailSetup = async () =>
			(await (await call(cookie, "/growth/mail")).json()) as {
				mailboxProblem: string | null;
			};

		it.each(
			TARGETS.flatMap((target) => [
				{ ...target, step: 1 },
				{ ...target, step: 2 },
			]),
		)(
			"refuses step $step over $route, override or not",
			async ({ email, step }) => {
				goLive();
				const target = await targetOf(email, step - 1);
				const mail = fakeGmail([]);
				for (const extra of [{}, { override }]) {
					const res = await growthSend(target.id, { step, ...extra });
					expect(res.status).toBe(409);
					// Not the guard's prefix, which offers an override.
					expect(await messageOf(res)).toBe(NO_MAILBOX);
				}
				expect(await leftBehind()).toEqual(NOTHING);
				expect(mail.sendCalls).toHaveLength(0);
				expect(mail.resendCalls).toHaveLength(0);
				expect((await mailSetup()).mailboxProblem).toBe(NO_MAILBOX);

				// The step stayed free: it goes out once a mailbox is connected.
				await seedSharedInbox();
				expect((await mailSetup()).mailboxProblem).toBeNull();
				expect((await growthSend(target.id, { step })).status).toBe(200);
				expect(mail.sendCalls.length + mail.resendCalls.length).toBe(1);
			},
		);

		it("accepts a colleague's private mailbox for a cold prospect", async () => {
			goLive();
			const target = await targetOf("cto@initech.dev");
			await seedSharedInbox();
			await db.update(tables.crmIntegration).set({ shared: false });
			const mail = fakeGmail([]);
			expect((await growthSend(target.id)).status).toBe(200);
			expect(mail.resendCalls).toHaveLength(1);
		});

		it("refuses when the last mailbox is disconnected during the checks", async () => {
			goLive();
			const target = await targetOf("cto@initech.dev");
			await seedSharedInbox();
			const mail = fakeGmail([], {
				onSearch: async () => {
					await db.delete(tables.crmIntegration);
				},
			});
			const res = await growthSend(target.id);
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toBe(NO_MAILBOX);
			expect(await leftBehind()).toEqual(NOTHING);
			expect(mail.resendCalls).toHaveLength(0);
		});

		it.each(TARGETS)(
			"sends nothing over $route when the mailboxes cannot be read",
			async ({ email }) => {
				goLive();
				const target = await targetOf(email);
				await seedSharedInbox();
				const mail = fakeGmail([]);
				await db.execute(
					sql`ALTER TABLE crm_integration RENAME TO crm_integration_gone`,
				);
				try {
					expect((await growthSend(target.id, { override })).status).toBe(500);
				} finally {
					await db.execute(
						sql`ALTER TABLE crm_integration_gone RENAME TO crm_integration`,
					);
				}
				expect(await leftBehind()).toEqual(NOTHING);
				expect(mail.sendCalls).toHaveLength(0);
				expect(mail.resendCalls).toHaveLength(0);
			},
		);

		it.each(TARGETS)(
			"still records a dry run to a $route target",
			async ({ email }) => {
				const target = await targetOf(email);
				const mail = fakeGmail([]);
				expect((await mailSetup()).mailboxProblem ?? null).toBeNull();
				const res = await growthSend(target.id);
				expect(res.status).toBe(200);
				expect(await res.json()).toMatchObject({ mode: "dry_run" });
				expect(mail.sendCalls).toHaveLength(0);
				expect(mail.resendCalls).toHaveLength(0);
			},
		);

		it("still sends account email to a customer", async () => {
			goLive();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "customer",
				contact: "vp@globex.dev",
			});
			fakeGmail([]);
			accountEmailSend.mockClear();
			const res = await call(cookie, "/send-email", {
				method: "POST",
				body: {
					to: "vp@globex.dev",
					subject: "Your invoice",
					body: "Attached.",
					category: "transactional",
				},
			});
			expect(await res.json()).toMatchObject({ success: true, warning: null });
			expect(accountEmailSend).toHaveBeenCalledTimes(1);
		});
	});

	describe("mail from the outreach domain (GROWTH_FROM_EMAIL)", () => {
		const OUTREACH = "hello@hello.llmgateway.dev";

		beforeEach(async () => {
			goLive();
			vi.stubEnv("GROWTH_FROM_EMAIL", `LLM Gateway <${OUTREACH}>`);
			await seedSharedInbox();
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: "vp@globex.dev",
			});
		});

		// Sent from the shared inbox under its outreach alias.
		const ours = (threadId: string): FakeMessage => ({
			id: "ours",
			threadId,
			from: OUTREACH,
			to: "vp@globex.dev",
			subject: "One more thing",
			date: Date.now() - DAY,
		});

		it("is not a lead's reply", async () => {
			const target = await prospect("vp@globex.dev", "Globex");
			const lastContactedAt = new Date(Date.now() - TWO_DAYS);
			await db
				.update(tables.growthProspect)
				.set({ status: "contacted", sequenceStep: 1, lastContactedAt })
				.where(eq(tables.growthProspect.id, target.id));
			await db.insert(tables.growthTouch).values({
				prospectId: target.id,
				kind: "sent",
				step: 1,
				mailbox: "contact@llmgateway.io",
				threadId: "t-globex",
				createdAt: lastContactedAt,
			});
			fakeGmail([ours("t-globex")]);
			const res = await call(cookie, "/growth/replies/sync", {
				method: "POST",
			});
			expect(await res.json()).toMatchObject({ checked: 1, matched: 0 });
			expect(
				await db.query.growthProspect.findFirst({ where: { id: target.id } }),
			).toMatchObject({ status: "contacted" });
		});

		it("starts the lead's waiting period", async () => {
			const mail = fakeGmail([ours("t-globex")]);
			const target = await prospect("vp@globex.dev", "Globex");
			const res = await growthSend(target.id);
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("vp@globex.dev was emailed on");
			expect(mail.sent).toHaveLength(0);
		});

		it("claims a sender's own domain only, never a free mail provider", () => {
			const none = new Set<string>();
			expect(isOwnAddress("anyone@hello.llmgateway.dev", none)).toBe(true);
			expect(isOwnAddress("anyone@llmgateway.dev", none)).toBe(false);
			vi.stubEnv("GROWTH_FROM_EMAIL", "outreach@gmail.com");
			expect(isOwnAddress("lead@gmail.com", none)).toBe(false);
			vi.stubEnv("GROWTH_FROM_EMAIL", "");
			expect(isOwnAddress("lead@globex.dev", none)).toBe(false);
		});
	});

	describe("a draft may answer someone only if its view showed their newest message", () => {
		interface Row {
			name: string;
			to: string[];
			cc?: string[];
			// The thread being replied in, and whose view issued the token: that
			// thread's (the default) or the account's mail view.
			thread: string;
			view?: "account";
			// Messages that exist when the view loads, besides the base thread.
			before?: FakeMessage[];
			// Messages that arrive after the view loaded.
			after?: FakeMessage[];
			// Who the refusal names; omitted when the send must pass.
			refused?: string;
			// The refusal's wording, when not "<who> wrote on".
			refusedWith?: string;
		}

		const inbound = (
			id: string,
			threadId: string,
			from: string,
			date: number,
		): FakeMessage => ({
			id,
			threadId,
			from,
			to: "contact@llmgateway.io",
			subject: `Message ${id}`,
			date,
		});

		// One a minute from a day ago, all newer than anything else in a row.
		const autoReplies = (from: string, count: number): FakeMessage[] => {
			const since = Date.now() - DAY;
			return Array.from({ length: count }, (_, i) => {
				const offset = i * 60_000;
				return {
					...inbound(`ooo-${i}`, `t-ooo-${i}`, from, since + offset),
					subject: "Automatic reply",
					headers: { "Auto-Submitted": "auto-replied" },
				};
			});
		};

		const rows: Row[] = [
			{
				name: "same thread, its newest message shown",
				to: ["ann@acme.example"],
				thread: "t1",
			},
			{
				name: "same thread, a newer message after the view loaded",
				to: ["ann@acme.example"],
				thread: "t1",
				after: [inbound("t1-new", "t1", "ann@acme.example", Date.now() + 1000)],
				refused: "ann@acme.example",
			},
			{
				name: "another thread of the account, newer than anything the view showed",
				to: ["ann@acme.example"],
				thread: "t1",
				before: [
					inbound("t2-stop", "t2", "ann@acme.example", Date.now() - DAY),
				],
				refused: "ann@acme.example",
			},
			{
				// The thread's newest message is our own reply, two hours old; the
				// recipient's "please stop" a day ago is in another thread.
				name: "reviewer's probe: \"please stop\" in another thread, older than the thread's newest message",
				to: ["ann@acme.example"],
				thread: "t1",
				before: [
					inbound("t2-stop", "t2", "ann@acme.example", Date.now() - DAY),
					{
						id: "t1-ours",
						threadId: "t1",
						from: "contact@llmgateway.io",
						to: "ann@acme.example",
						subject: "Re: Intro",
						date: Date.now() - TWO_HOURS,
					},
				],
				refused: "ann@acme.example",
			},
			{
				name: "another thread of the account, older than the one shown",
				to: ["ann@acme.example"],
				thread: "t1",
				before: [
					inbound("t2-old", "t2", "ann@acme.example", Date.now() - EIGHT_DAYS),
				],
			},
			{
				name: "Cc in another account who wrote to us",
				to: ["ann@acme.example"],
				cc: ["carl@globex.example"],
				thread: "t1",
				before: [
					inbound("t3", "t3", "carl@globex.example", Date.now() - TWO_DAYS),
				],
				refused: "carl@globex.example",
			},
			{
				name: "Cc in another account who never wrote",
				to: ["ann@acme.example"],
				cc: ["carl@globex.example"],
				thread: "t1",
			},
			{
				name: "Cc unknown to the CRM who wrote to us",
				to: ["ann@acme.example"],
				cc: ["eve@unknown.example"],
				thread: "t1",
				before: [
					inbound("t4", "t4", "eve@unknown.example", Date.now() - TWO_DAYS),
				],
				refused: "eve@unknown.example",
			},
			{
				name: "Cc unknown to the CRM who never wrote",
				to: ["ann@acme.example"],
				cc: ["eve@unknown.example"],
				thread: "t1",
			},
			{
				name: "+tag and other case, newest shown",
				to: ["Ann+news@ACME.example"],
				thread: "t1",
			},
			{
				name: "+tag and other case, newer mail elsewhere",
				to: ["Ann+news@ACME.example"],
				thread: "t1",
				before: [inbound("t2-new", "t2", "ann@acme.example", Date.now() - DAY)],
				refused: "ann+news@acme.example",
			},
			{
				name: "in two accounts, replied to in the thread that shows them",
				to: ["dana@gmail.com"],
				thread: "t5",
				before: [inbound("t5", "t5", "dana@gmail.com", Date.now() - TWO_DAYS)],
			},
			{
				name: "in two accounts, not shown by this thread",
				to: ["ann@acme.example"],
				cc: ["dana@gmail.com"],
				thread: "t1",
				before: [inbound("t5", "t5", "dana@gmail.com", Date.now() - TWO_DAYS)],
				refused: "dana@gmail.com",
			},
			{
				// "Please stop" in one thread, which we answered; then our email in
				// another and an out-of-office a minute later.
				name: "reviewer's auto-reply probe, thread-view token",
				to: ["bob@acme.example"],
				thread: "t7",
				before: [
					{
						...inbound(
							"t2-stop",
							"t2",
							"bob@acme.example",
							Date.now() - FIVE_DAYS - HOUR,
						),
						subject: "Please stop emailing me",
					},
					{
						id: "t2-ours",
						threadId: "t2",
						from: "contact@llmgateway.io",
						to: "bob@acme.example",
						subject: "Re: Please stop emailing me",
						date: Date.now() - FIVE_DAYS,
					},
					{
						id: "t7-ours",
						threadId: "t7",
						from: "contact@llmgateway.io",
						to: "bob@acme.example",
						subject: "Pricing",
						date: Date.now() - TWO_HOURS,
					},
					{
						...inbound(
							"t7-ooo",
							"t7",
							"bob@acme.example",
							Date.now() - TWO_HOURS + 60_000,
						),
						subject: "Automatic reply: Pricing",
						headers: { "Auto-Submitted": "auto-replied" },
					},
				],
				refused: "bob@acme.example",
			},
			{
				name: "reviewer's auto-reply probe, account-view token",
				view: "account",
				to: ["bob@acme.example"],
				thread: "t7",
				before: [
					{
						...inbound(
							"t2-stop",
							"t2",
							"bob@acme.example",
							Date.now() - FIVE_DAYS - HOUR,
						),
						subject: "Please stop emailing me",
					},
					{
						id: "t2-ours",
						threadId: "t2",
						from: "contact@llmgateway.io",
						to: "bob@acme.example",
						subject: "Re: Please stop emailing me",
						date: Date.now() - FIVE_DAYS,
					},
					{
						id: "t7-ours",
						threadId: "t7",
						from: "contact@llmgateway.io",
						to: "bob@acme.example",
						subject: "Pricing",
						date: Date.now() - TWO_HOURS,
					},
					{
						...inbound(
							"t7-ooo",
							"t7",
							"bob@acme.example",
							Date.now() - TWO_HOURS + 60_000,
						),
						subject: "Automatic reply: Pricing",
						headers: { "Auto-Submitted": "auto-replied" },
					},
				],
				refused: "bob@acme.example",
			},
			{
				name: "an auto-reply after the message shown does not block",
				to: ["ann@acme.example"],
				thread: "t1",
				before: [
					{
						...inbound("t8-ooo", "t8", "ann@acme.example", Date.now() - HOUR),
						subject: "Automatic reply",
						headers: { "Auto-Submitted": "auto-replied" },
					},
				],
			},
			{
				name: "a real message behind more auto-replies than one page",
				to: ["ann@acme.example"],
				cc: ["bob@acme.example"],
				thread: "t1",
				before: [
					inbound("t2-stop", "t2", "bob@acme.example", Date.now() - TWO_DAYS),
					...autoReplies("bob@acme.example", 25),
				],
				refused: "bob@acme.example",
			},
			{
				name: "a real message behind more auto-replies than the guard reads",
				to: ["ann@acme.example"],
				cc: ["bob@acme.example"],
				thread: "t1",
				before: [
					inbound("t2-stop", "t2", "bob@acme.example", Date.now() - TWO_DAYS),
					...autoReplies("bob@acme.example", 101),
				],
				refused: "bob@acme.example",
				refusedWith:
					"bob@acme.example's newest message in contact@llmgateway.io is past their latest 100 automatic ones",
			},
			{
				name: 'a person\'s message marked "Auto-Submitted: no" with a comment',
				to: ["ann@acme.example"],
				cc: ["bob@acme.example"],
				thread: "t1",
				before: [
					{
						...inbound("t2-no", "t2", "bob@acme.example", Date.now() - DAY),
						subject: "Please stop emailing me",
						headers: { "Auto-Submitted": "No (sent by a person)" },
					},
				],
				refused: "bob@acme.example",
			},
			{
				name: 'a real message whose subject starts "Out of office"',
				to: ["ann@acme.example"],
				cc: ["bob@acme.example"],
				thread: "t1",
				before: [
					{
						...inbound("t2-real", "t2", "bob@acme.example", Date.now() - DAY),
						subject: "Out of office from Monday - and please stop emailing me",
					},
				],
				refused: "bob@acme.example",
			},
			{
				name: "colleague on the account who wrote elsewhere, as Cc",
				to: ["ann@acme.example"],
				cc: ["bob@acme.example"],
				thread: "t1",
				before: [inbound("t6", "t6", "bob@acme.example", Date.now() - DAY)],
				refused: "bob@acme.example",
			},
		];

		it("lets a reply answer a person's own inquiry after a colleague said stop, but not new outreach", async () => {
			await seedSharedInbox();
			await seedAccount({
				id: "lead.example",
				name: "Lead Co",
				stage: "lead",
				contact: "cto@lead.example",
			});
			const [lead] = await db
				.insert(tables.enterpriseContactSubmission)
				.values({
					name: "Ada",
					email: "ada@lead.example",
					country: "DE",
					size: "50-200",
					message: "Pricing?",
					createdAt: new Date(Date.now() - FIVE_DAYS),
				})
				.returning();
			const mail = fakeGmail([
				{
					id: "to-cto",
					threadId: "t-cto",
					from: "contact@llmgateway.io",
					to: "cto@lead.example",
					subject: "LLM Gateway",
					date: Date.now() - TEN_DAYS,
				},
				{
					...inbound(
						"cto-stop",
						"t-cto",
						"cto@lead.example",
						Date.now() - EIGHT_DAYS,
					),
					subject: "No thanks, please stop",
				},
			]);
			// New outreach to Ada waits: the CTO's "stop" is unanswered.
			const outreach = await crmMail("lead.example", {
				to: ["ada@lead.example"],
			});
			expect(outreach.status).toBe(409);
			expect(await messageOf(outreach)).toContain("cto@lead.example wrote on");
			expect(mail.sent).toHaveLength(0);
			// A reply to her own inquiry goes out.
			const detail = (await (
				await call(cookie, `/contact-submissions/${lead!.id}`)
			).json()) as { draftToken: string };
			const reply = await call(
				cookie,
				`/contact-submissions/${lead!.id}/reply`,
				{
					method: "POST",
					body: {
						subject: "Re: Pricing",
						body: "Here you go.",
						draftToken: detail.draftToken,
					},
				},
			);
			expect(reply.status).toBe(200);
			expect(mail.sent).toHaveLength(1);
		});

		it.each(rows)("$name", async (row) => {
			vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
			await seedSharedInbox();
			await seedAccount({
				id: "acme.example",
				name: "Acme",
				stage: "lead",
				contact: "ann@acme.example",
			});
			await seedAccount({
				id: "globex.example",
				name: "Globex",
				stage: "lead",
				contact: "carl@globex.example",
			});
			await db.insert(tables.crmContact).values([
				{ accountId: "acme.example", email: "bob@acme.example" },
				{ accountId: "acme.example", email: "dana@gmail.com" },
				{ accountId: "globex.example", email: "dana@gmail.com" },
			]);
			const messages: FakeMessage[] = [
				{
					id: "t1-out",
					threadId: "t1",
					from: "contact@llmgateway.io",
					to: "ann@acme.example",
					subject: "Intro",
					date: Date.now() - SIX_DAYS,
				},
				inbound("t1-in", "t1", "ann@acme.example", Date.now() - FIVE_DAYS),
				...(row.before ?? []),
			];
			const mail = fakeGmail(messages);
			const { draftToken } =
				row.view === "account"
					? ((await (
							await call(cookie, "/crm/accounts/acme.example/mail")
						).json()) as { draftToken: string })
					: await threadView(row.thread);
			messages.push(...(row.after ?? []));
			const res = await crmMail("acme.example", {
				to: row.to,
				cc: row.cc,
				subject: "Re: Intro",
				threadId: row.thread,
				draftToken,
			});
			if (row.refused) {
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					row.refusedWith ?? `${row.refused} wrote on`,
				);
				expect(mail.sent).toHaveLength(0);
			} else {
				expect(res.status).toBe(200);
				expect(mail.sent).toHaveLength(1);
			}
		});
	});
	describe("what the mail history proves", () => {
		const ooo = { "Auto-Submitted": "auto-replied" };
		const THEM = "vp@globex.dev";
		const sync = async () =>
			(await (
				await call(cookie, "/growth/replies/sync", { method: "POST" })
			).json()) as Record<string, unknown>;
		const statusOf = async (id: string) =>
			(await db.query.growthProspect.findFirst({ where: { id } }))?.status;
		const contacted = async (email: string, sentTo: string | null) => {
			const lastContactedAt = new Date(Date.now() - TWO_DAYS);
			const target = await prospect(email, "Globex");
			await db
				.update(tables.growthProspect)
				.set({ status: "contacted", sequenceStep: 1, lastContactedAt })
				.where(eq(tables.growthProspect.id, target.id));
			await db.insert(tables.growthTouch).values({
				prospectId: target.id,
				kind: "sent",
				step: 1,
				mailbox: US,
				threadId: "t-globex",
				contactEmail: sentTo,
				createdAt: lastContactedAt,
			});
			return target;
		};

		beforeEach(async () => {
			goLive();
			await seedSharedInbox();
		});

		it("keeps the waiting period on a reply after their auto-reply", async () => {
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: THEM,
			});
			const mail = fakeGmail([
				between("question", THEM, US, FIVE_DAYS),
				between("answer", US, THEM, DAY),
				between("away", THEM, US, HOUR, ooo),
			]);
			const { draftToken } = await threadView("t-globex");
			const res = await crmMail("globex.dev", {
				threadId: "t-globex",
				to: [THEM],
				subject: "Re: question",
				draftToken,
			});
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain(`${THEM} was emailed on`);
			expect(mail.sent).toHaveLength(0);
		});

		it("does not ask to answer an auto-reply before new outreach", async () => {
			await seedAccount({
				id: "globex.dev",
				name: "Globex",
				stage: "lead",
				contact: THEM,
			});
			const mail = fakeGmail([
				between("first", US, THEM, FIVE_DAYS),
				between("away", THEM, US, FOUR_DAYS, ooo),
			]);
			const target = await prospect(THEM, "Globex");
			expect((await growthSend(target.id)).status).toBe(200);
			expect(mail.sent).toHaveLength(1);
		});

		it.each([
			{ status: "rejected" as const, allowed: true },
			{ status: "unconfirmed" as const, allowed: true },
			{ status: "delivered" as const, allowed: false },
		])(
			"lets a $status inquiry hold up outreach only once it is real",
			async ({ status, allowed }) => {
				await db.insert(tables.enterpriseContactSubmission).values({
					name: "Someone",
					email: THEM,
					country: "DE",
					size: "50-200",
					message: "Hello",
					spamFilterStatus: status,
				});
				fakeGmail([]);
				const target = await prospect(THEM, "Globex");
				expect((await growthSend(target.id)).status).toBe(allowed ? 200 : 409);
			},
		);

		it("does not count a dry-run step as an email", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "");
			const mail = fakeGmail([]);
			const first = await prospect(THEM, "Globex");
			const dry = await growthSend(first.id);
			expect(await dry.json()).toMatchObject({ mode: "dry_run" });
			goLive();
			const loaded = await call(
				cookie,
				"/growth/playbooks/ai-newsletters/load",
				{ method: "POST" },
			);
			const other = (await loaded.json()) as { campaignId: string };
			const again = await prospect(
				THEM,
				"Globex again",
				undefined,
				other.campaignId,
			);
			expect((await growthSend(again.id)).status).toBe(200);
			expect(mail.resendCalls).toHaveLength(1);
		});

		it("refuses account email to a lead stored under an address variant", async () => {
			accountEmailSend.mockClear();
			await db.insert(tables.enterpriseContactSubmission).values({
				name: "Jane",
				email: "jane.doe+form@gmail.com",
				country: "DE",
				size: "50-200",
				message: "Pricing?",
				spamFilterStatus: "delivered",
			});
			fakeGmail([]);
			const res = await call(cookie, "/send-email", {
				method: "POST",
				body: {
					to: "janedoe@gmail.com",
					subject: "Hi",
					body: "Hi",
					category: "transactional",
				},
			});
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("is a sales contact");
			expect(accountEmailSend).not.toHaveBeenCalled();
		});

		const elsewhere = (m: FakeMessage): FakeMessage => ({
			...m,
			threadId: `t-${m.id}`,
		});

		const bounce = () =>
			between("bounce", "mailer-daemon@googlemail.com", US, DAY);

		it("leaves a replaced contact's late bounce off the new contact", async () => {
			const target = await contacted("cfo@globex.dev", THEM);
			fakeGmail([bounce()]);
			expect(await sync()).toMatchObject({ bounced: 0, errors: [] });
			expect(await statusOf(target.id)).toBe("contacted");
		});

		it.each([
			{ name: "to the same mailbox", sentTo: "VP+x@globex.dev", mail: [] },
			{
				name: "from before the address was kept",
				sentTo: null,
				mail: [between("first", US, THEM, TWO_DAYS)],
			},
		])("still records the bounce of a send $name", async ({ sentTo, mail }) => {
			const target = await contacted(THEM, sentTo);
			fakeGmail([...mail, bounce()]);
			expect(await sync()).toMatchObject({ bounced: 1 });
			expect(await statusOf(target.id)).toBe("bounced");
		});

		it.each([
			{ failed: "cfo@globex.dev", status: "contacted" },
			{ failed: THEM, status: "bounced" },
		])(
			"takes the failed address from the bounce: $failed leaves the contact $status",
			async ({ failed, status }) => {
				const target = await contacted(THEM, THEM);
				fakeGmail([
					{ ...bounce(), headers: { "X-Failed-Recipients": failed } },
				]);
				await sync();
				expect(await statusOf(target.id)).toBe(status);
			},
		);

		it.each([
			{ copied: "before", age: TWO_DAYS - HOUR, status: "contacted" },
			{ copied: "only after", age: HOUR, status: "bounced" },
		])(
			"leaves the contact $status on a bounce that names nobody when a colleague was copied $copied it",
			async ({ age, status }) => {
				const target = await contacted(THEM, THEM);
				fakeGmail([
					between("first", US, THEM, TWO_DAYS),
					between("copied", US, THEM, age, { Cc: "cfo@globex.dev" }),
					bounce(),
				]);
				expect(await sync()).toMatchObject({ errors: [] });
				expect(await statusOf(target.id)).toBe(status);
			},
		);

		it("ignores a bounce that names nobody in a thread we are not known to have mailed", async () => {
			const target = await contacted(THEM, THEM);
			// The thread is known only from an auto-reply noted earlier.
			await db
				.update(tables.growthTouch)
				.set({ kind: "note" })
				.where(eq(tables.growthTouch.prospectId, target.id));
			fakeGmail([bounce()]);
			expect(await sync()).toMatchObject({ bounced: 0, errors: [] });
			expect(await statusOf(target.id)).toBe("contacted");
		});

		it("never takes our own mail for a reply", async () => {
			const target = await contacted(US, US);
			fakeGmail([elsewhere(between("ours", US, THEM, DAY))]);
			expect(await sync()).toMatchObject({ checked: 1, matched: 0 });
			expect(await statusOf(target.id)).toBe("contacted");
		});

		describe("before new outreach to a company", () => {
			const COLLEAGUE = "cfo@globex.dev";
			const OUTSIDER = "advisor@partner.dev";
			const outreach = async (messages: FakeMessage[]) => {
				await seedAccount({
					id: "globex.dev",
					name: "Globex",
					stage: "lead",
					contact: THEM,
				});
				fakeGmail(messages);
				const target = await prospect(THEM, "Globex");
				return await growthSend(target.id);
			};
			// `count` threads holding nothing but an automatic message from them.
			const automatic = (count: number) =>
				Array.from({ length: count }, (_, i) =>
					elsewhere(between(`auto-${i}`, THEM, US, HOUR + i, ooo)),
				);

			it("does not take our email to an outsider for an answer to the company", async () => {
				const res = await outreach([
					between("first", US, THEM, TEN_DAYS),
					between("question", COLLEAGUE, US, SIX_DAYS),
					between("aside", US, OUTSIDER, FIVE_DAYS),
				]);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(`${COLLEAGUE} wrote on`);
			});

			it("takes our email to an outsider for an answer to that outsider", async () => {
				const res = await outreach([
					between("first", US, THEM, TEN_DAYS),
					between("question", OUTSIDER, US, SIX_DAYS),
					between("answer", US, OUTSIDER, FIVE_DAYS),
				]);
				expect(res.status).toBe(200);
			});

			it("keeps the company's cooldown when an outsider was emailed later", async () => {
				const res = await outreach([
					between("first", US, COLLEAGUE, DAY),
					between("aside", US, OUTSIDER, HOUR),
				]);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					`${COLLEAGUE} at Globex was emailed on`,
				);
			});

			it("finds our last email behind newer threads that say nothing", async () => {
				const res = await outreach([
					between("first", US, THEM, DAY),
					...automatic(12),
				]);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(`${THEM} was emailed on`);
			});

			it("asks for a look when too many threads say nothing", async () => {
				const res = await outreach(automatic(60));
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					`Could not check every recent thread with ${THEM} in ${US}`,
				);
			});

			it("does not hold up outreach to someone we often write with", async () => {
				const res = await outreach(
					Array.from({ length: 60 }, (_, i) =>
						elsewhere(between(`mail-${i}`, US, THEM, FIVE_DAYS + i)),
					),
				);
				expect(res.status).toBe(200);
			});
		});

		describe("which mail was with the company", () => {
			const setUp = async (messages: FakeMessage[]) => {
				await seedAccount({
					id: "globex.dev",
					name: "Globex",
					stage: "lead",
					contact: THEM,
				});
				fakeGmail(messages);
				return await prospect(THEM, "Globex");
			};
			const feedEntry = async (contactEmail: string, age: number) =>
				await db.insert(tables.crmActivity).values({
					accountId: "globex.dev",
					kind: "email",
					subject: "Hello",
					contactEmail,
					createdAt: new Date(Date.now() - age),
				});

			it("does not take a CRM email to an outsider for an answer to the company", async () => {
				const target = await setUp([
					between("first", US, THEM, TEN_DAYS),
					between("question", "cfo@globex.dev", US, SIX_DAYS),
				]);
				await feedEntry("advisor@partner.dev", FIVE_DAYS);
				const res = await growthSend(target.id);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain("cfo@globex.dev wrote on");
			});

			it("takes a CRM email to a colleague for an answer to the company", async () => {
				const target = await setUp([
					between("first", US, THEM, TEN_DAYS),
					between("question", "cfo@globex.dev", US, SIX_DAYS),
				]);
				await feedEntry("cto@globex.dev", FIVE_DAYS);
				expect((await growthSend(target.id)).status).toBe(200);
			});

			it("counts an email that only copied the company in Bcc", async () => {
				const target = await setUp([
					between("first", US, THEM, TEN_DAYS),
					between("aside", US, "advisor@partner.dev", HOUR, {
						Bcc: "cfo@globex.dev",
					}),
				]);
				const res = await growthSend(target.id);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					"cfo@globex.dev at Globex was emailed on",
				);
			});

			it("finds a thread that has the company only in Bcc", async () => {
				const target = await setUp([
					between("aside", US, "advisor@partner.dev", HOUR, {
						Bcc: "cfo@globex.dev",
					}),
				]);
				expect((await growthSend(target.id)).status).toBe(409);
			});

			it("keeps someone in Cc on another company's CRM email", async () => {
				await setUp([]);
				await seedAccount({
					id: "initech.dev",
					name: "Initech",
					stage: "lead",
					contact: "cto@initech.dev",
				});
				const mailed = await crmMail("globex.dev", {
					to: [THEM],
					cc: ["cto@initech.dev"],
				});
				expect(mailed.status).toBe(200);
				fakeGmail([]);
				const other = await prospect("cto@initech.dev", "Initech");
				const res = await growthSend(other.id);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					"cto@initech.dev was emailed on",
				);
			});

			it("counts a colleague in Cc on another company's CRM email", async () => {
				await setUp([]);
				await seedAccount({
					id: "initech.dev",
					name: "Initech",
					stage: "lead",
					contact: "cto@initech.dev",
				});
				const mailed = await crmMail("globex.dev", {
					to: [THEM],
					cc: ["ops@initech.dev"],
				});
				expect(mailed.status).toBe(200);
				fakeGmail([]);
				const other = await prospect("cto@initech.dev", "Initech");
				const res = await growthSend(other.id);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					"ops@initech.dev at Initech was emailed on",
				);
			});

			it("counts a Growth email to a colleague the account does not list", async () => {
				const target = await setUp([]);
				const colleague = await prospect("ops@globex.dev", "Globex ops");
				await db.insert(tables.growthTouch).values({
					prospectId: colleague.id,
					kind: "sent",
					contactEmail: "ops@globex.dev",
				});
				const res = await growthSend(target.id);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					"ops@globex.dev at Globex was emailed on",
				);
			});

			it("keeps everyone a CRM email went to once Gmail no longer shows it", async () => {
				const target = await setUp([]);
				const mailed = await crmMail("globex.dev", {
					to: ["advisor@partner.dev"],
					cc: ["cfo@globex.dev"],
				});
				expect(mailed.status).toBe(200);
				fakeGmail([]);
				const res = await growthSend(target.id);
				expect(res.status).toBe(409);
				expect(await messageOf(res)).toContain(
					"cfo@globex.dev at Globex was emailed on",
				);
			});
		});

		it("promotes to the homepage the prospect has now", async () => {
			const { id } = await prospect(
				"ada.founder@gmail.com",
				"Ada",
				"https://globex.dev",
			);
			const read = await db.query.growthProspect.findFirst({ where: { id } });
			await db
				.update(tables.growthProspect)
				.set({ url: "https://initech.dev" })
				.where(eq(tables.growthProspect.id, id));
			expect(await promoteProspectToCrm(read!, null)).toBe("initech.dev");
			const current = await db.query.growthProspect.findFirst({
				where: { id },
			});
			expect(current?.crmAccountId).toBe("initech.dev");
			expect(
				await db.query.crmAccount.findFirst({ where: { id: "globex.dev" } }),
			).toBeUndefined();
		});

		it("refuses to promote a prospect whose address changes meanwhile", async () => {
			const target = await prospect(THEM, "Globex");
			let promoted: Promise<Response> | undefined;
			await db.transaction(async (tx) => {
				await tx
					.update(tables.growthProspect)
					.set({ contactEmail: "cto@initech.dev" })
					.where(eq(tables.growthProspect.id, target.id));
				promoted = call(cookie, `/growth/prospects/${target.id}/promote`, {
					method: "POST",
				});
				// It has read the old address and waits for this edit's row lock.
				await vi.waitFor(
					async () => {
						const [waiting] = await db
							.select({
								blocked: sql<boolean>`exists (
									select 1 from pg_stat_activity
									where datname = current_database()
										and wait_event_type = 'Lock'
										and query ilike '%"growth_prospect"%')`,
							})
							.from(tables.growthCampaign)
							.limit(1);
						expect(waiting?.blocked).toBe(true);
					},
					{ timeout: 5000 },
				);
			});
			const res = await promoted!;
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("changed");
			// Nothing is left behind for the old company.
			expect(
				await db.query.crmAccount.findFirst({ where: { id: "globex.dev" } }),
			).toBeUndefined();
		});

		it("refuses a reserved test address on the Gmail route too", async () => {
			await seedAccount({
				id: "umbrella.example",
				name: "Umbrella",
				stage: "lead",
				contact: "ceo@umbrella.example",
			});
			const mail = fakeGmail([]);
			const target = await prospect("ceo@umbrella.example", "Umbrella");
			const res = await growthSend(target.id);
			expect(res.status).toBe(400);
			expect(await messageOf(res)).toContain("reserved test address");
			expect(mail.sent).toHaveLength(0);
		});

		it("does not link a prospect edited meanwhile to the old contact's company", async () => {
			const { id } = await contacted(THEM, THEM);
			// As the sync read it, before the edit.
			const answered = await db.query.growthProspect.findFirst({
				where: { id },
			});
			await db
				.update(tables.growthProspect)
				.set({ contactEmail: "cto@initech.dev" })
				.where(eq(tables.growthProspect.id, id));
			expect(await promoteProspectToCrm(answered!, null)).toBe("globex.dev");
			const current = await db.query.growthProspect.findFirst({
				where: { id },
			});
			expect(current?.crmAccountId).toBeNull();
			// Whoever answered is still a lead.
			const contact = await db.query.crmContact.findFirst({
				where: { accountId: "globex.dev" },
			});
			expect(contact?.email).toBe(THEM);
		});

		it("still stops the sequence when a replaced contact answers", async () => {
			const target = await contacted("cfo@globex.dev", THEM);
			fakeGmail([between("late-answer", THEM, US, DAY)]);
			expect(await sync()).toMatchObject({ matched: 1 });
			expect(await statusOf(target.id)).toBe("replied");
		});

		it("finds a reply behind a page of auto-replies", async () => {
			const target = await contacted(THEM, THEM);
			fakeGmail([
				elsewhere(between("real-answer", THEM, US, DAY)),
				...Array.from({ length: 100 }, (_, i) =>
					elsewhere(between(`away-${i}`, THEM, US, HOUR + i, ooo)),
				),
			]);
			expect(await sync()).toMatchObject({ matched: 1, errors: [] });
			expect(await statusOf(target.id)).toBe("replied");
		});

		it("finds a reply that another contact's flood of auto-replies hides", async () => {
			const noisy = await contacted("bot@noisy.example", "bot@noisy.example");
			const target = await contacted(THEM, THEM);
			fakeGmail([
				elsewhere(between("real-answer", THEM, US, DAY)),
				...Array.from({ length: 1001 }, (_, i) =>
					elsewhere(
						between(`flood-${i}`, "bot@noisy.example", US, HOUR + i, ooo),
					),
				),
			]);
			// The flood itself is past the limit, which the sync reports.
			expect(await sync()).toMatchObject({
				matched: 1,
				errors: [{ message: expect.stringContaining("bot@noisy.example") }],
			});
			expect(await statusOf(target.id)).toBe("replied");
			expect(await statusOf(noisy.id)).toBe("contacted");
		});

		it("matches a reply from the mailbox behind a +tag address", async () => {
			const target = await contacted("vp+intro@globex.dev", null);
			fakeGmail([elsewhere(between("real-answer", THEM, US, DAY))]);
			expect(await sync()).toMatchObject({ matched: 1 });
			expect(await statusOf(target.id)).toBe("replied");
		});
	});

	describe("account email to someone who wrote since our last email", () => {
		const seedCustomer = async (messages: FakeMessage[]) => {
			accountEmailSend.mockClear();
			await seedSharedInbox();
			await seedAccount({
				id: "umbrella.example",
				name: "Umbrella",
				stage: "customer",
				contact: "billing@umbrella.example",
			});
			return fakeGmail(messages);
		};
		const accountEmail = async (override?: string) =>
			await call(cookie, "/send-email", {
				method: "POST",
				body: {
					to: "billing@umbrella.example",
					subject: "Your invoice",
					body: "Attached.",
					category: "transactional",
					...(override ? { override: { reason: override } } : {}),
				},
			});
		const ours = (id: string, date: number): FakeMessage => ({
			id,
			threadId: "t-billing",
			from: "contact@llmgateway.io",
			to: "billing@umbrella.example",
			subject: "Your account",
			date,
		});
		const theirs = (
			id: string,
			date: number,
			subject: string,
		): FakeMessage => ({
			id,
			threadId: "t-billing",
			from: "billing@umbrella.example",
			to: "contact@llmgateway.io",
			subject,
			date,
		});

		it("is refused, and goes out only with an override that is recorded", async () => {
			await seedCustomer([
				ours("b1", Date.now() - TEN_DAYS),
				theirs("b2", Date.now() - DAY, "Please stop emailing me"),
			]);
			const refused = await accountEmail();
			expect(refused.status).toBe(409);
			expect(await messageOf(refused)).toContain(
				"billing@umbrella.example wrote on",
			);
			expect(accountEmailSend).not.toHaveBeenCalled();

			const sent = await accountEmail("Invoice is legally required");
			expect(sent.status).toBe(200);
			expect(await sent.json()).toMatchObject({ success: true });
			expect(accountEmailSend).toHaveBeenCalledTimes(1);
			const note = await db.query.crmActivity.findFirst({
				where: { accountId: "umbrella.example", kind: "note" },
			});
			expect(note?.subject).toBe("Send guard overridden");
			expect(note?.body).toContain("Invoice is legally required");
			const logged = await db.query.crmActivity.findFirst({
				where: { accountId: "umbrella.example", kind: "email" },
			});
			expect(logged?.subject).toBe("Your invoice");
		});

		it("passes when we wrote to them after their last message", async () => {
			await seedCustomer([
				theirs("b1", Date.now() - FIVE_DAYS, "Question"),
				ours("b2", Date.now() - FOUR_DAYS),
			]);
			expect((await accountEmail()).status).toBe(200);
			expect(accountEmailSend).toHaveBeenCalledTimes(1);
		});

		it("does not take an answer to a colleague in the thread for an answer to them", async () => {
			await seedCustomer([
				theirs("b1", Date.now() - SIX_DAYS, "Question"),
				{ ...ours("b2", Date.now() - FIVE_DAYS), to: "ceo@umbrella.example" },
			]);
			const res = await accountEmail();
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain(
				"billing@umbrella.example wrote on",
			);
			expect(accountEmailSend).not.toHaveBeenCalled();
		});

		it("keeps the cooldown when a later email in the thread went to a colleague", async () => {
			await seedCustomer([
				ours("b1", Date.now() - DAY),
				{ ...ours("b2", Date.now() - HOUR), to: "ceo@umbrella.example" },
			]);
			const res = await accountEmail();
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("wait 3 days between emails");
		});

		it("refuses a lost account and an unsubscribed customer's marketing first, override or not", async () => {
			await seedCustomer([
				theirs("b1", Date.now() - DAY, "Please stop emailing me"),
			]);
			await seedAccount({
				id: "soylent.example",
				name: "Soylent",
				stage: "lost",
				contact: "ops@soylent.example",
			});
			await db
				.insert(tables.emailUnsubscribe)
				.values({ email: "billing@umbrella.example", category: "marketing" });
			const send = async (to: string, category: string) =>
				await call(cookie, "/send-email", {
					method: "POST",
					body: {
						to,
						subject: "News",
						body: "Hello",
						category,
						override: { reason: "Sending anyway" },
					},
				});
			const lost = await send("ops@soylent.example", "transactional");
			expect(lost.status).toBe(409);
			expect(await messageOf(lost)).toContain(
				"ops@soylent.example is a sales contact (Soylent in the CRM)",
			);
			const unsubscribed = await send("billing@umbrella.example", "marketing");
			expect(unsubscribed.status).toBe(409);
			expect(await messageOf(unsubscribed)).toContain("is a sales contact");
			expect(accountEmailSend).not.toHaveBeenCalled();
			expect(
				await db.query.crmActivity.findFirst({ where: { kind: "note" } }),
			).toBeUndefined();
		});

		it("still waits out the cooldown first", async () => {
			await seedCustomer([
				theirs("b1", Date.now() - FIVE_DAYS, "Question"),
				ours("b2", Date.now() - DAY),
			]);
			const res = await accountEmail();
			expect(res.status).toBe(409);
			expect(await messageOf(res)).toContain("wait 3 days between emails");
			expect(accountEmailSend).not.toHaveBeenCalled();
		});
	});
});
