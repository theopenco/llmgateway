import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { sealCredentials } from "@/lib/crm-integrations.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TWO_HOURS = 2 * HOUR;
const TWO_DAYS = 2 * DAY;
const SIX_DAYS = 6 * DAY;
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

/** A Gmail mailbox holding `messages`; sends land in it too. */
function fakeGmail(messages: FakeMessage[]) {
	const sent: { raw: string; threadId?: string }[] = [];
	const matches = (q: string, m: FakeMessage) =>
		[m.from, m.to].some(
			(address) =>
				q.includes(`:${address}`) || q.includes(`@${address.split("@")[1]}`),
		);
	const resendCalls: string[] = [];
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
			return Response.json({ id: `resend-${resendCalls.length}` });
		}
		const path = url.pathname.replace(GMAIL_PREFIX, "");
		const q = url.searchParams.get("q") ?? "";
		if (path === "/messages/send") {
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
			const ids = [
				...new Set(
					messages.filter((m) => matches(q, m)).map((m) => m.threadId),
				),
			];
			return Response.json({ threads: ids.map((id) => ({ id })) });
		}
		if (path.startsWith("/threads/")) {
			const id = decodeURIComponent(path.slice("/threads/".length));
			return Response.json({
				id,
				messages: messages
					.filter((m) => m.threadId === id)
					.sort((a, b) => a.date - b.date)
					.map(gmailMessage),
			});
		}
		if (path === "/messages") {
			return Response.json({
				messages: messages
					.filter((m) => q.includes(`from:${m.from}`))
					.map((m) => ({ id: m.id })),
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
	return { sent, resendCalls };
}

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

describe("outreach send guard", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		vi.stubEnv("GROWTH_RESEND_API_KEY", "");
		cookie = await createTestUser();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		if (originalAdmins === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdmins;
		}
		await deleteAll();
	});

	async function prospect(
		email: string,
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
			id: "hooli.example",
			name: "Hooli",
			stage: "lost",
			contact: "cto@hooli.example",
		});
		const mail = fakeGmail([]);
		const target = await prospect("cto@hooli.example", "Hooli");
		const res = await growthSend(target.id, {
			override: { reason: "They asked us to check back in December." },
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as { mode: string }).mode).toBe("gmail");
		expect(mail.sent).toHaveLength(1);
		const note = await db.query.crmActivity.findFirst({
			where: { accountId: "hooli.example", kind: "note" },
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
		expect(await messageOf(stale)).toContain("after this draft was started");
		// A client cannot claim a later draft time.
		const [issuedAt, signature] = opened.split(".");
		const forged = `${Number(issuedAt) + DAY}.${signature}`;
		expect((await reply(forged)).status).toBe(400);
		// Nor reuse a token from another thread's view.
		const elsewhere = (await threadView("t-unrelated")).draftToken;
		expect((await reply(elsewhere)).status).toBe(400);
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
			errors: [],
		});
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

		// Running again changes nothing, and the next step is refused.
		const again = await call(cookie, "/growth/replies/sync", {
			method: "POST",
		});
		expect(await again.json()).toMatchObject({ matched: 0, bounced: 0 });
		const next = await growthSend(replied.id, { step: 2 });
		expect(next.status).toBe(409);
		expect(mail.sent).toHaveLength(1);
	});
});
