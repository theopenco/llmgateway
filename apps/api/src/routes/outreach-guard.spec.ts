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
			return Response.json({ id: "resend-1" });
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

	async function prospect(email: string, name: string, url?: string) {
		const loaded = await call(
			cookie,
			"/growth/playbooks/enterprise-cold-email/load",
			{ method: "POST" },
		);
		const { campaignId } = (await loaded.json()) as { campaignId: string };
		const res = await call(cookie, "/growth/prospects", {
			method: "POST",
			body: {
				campaignId,
				channel: "cold_email",
				name,
				contactEmail: email,
				url,
			},
		});
		expect(res.status).toBe(200);
		return (await res.json()) as { id: string; campaignId: string };
	}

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

	it("blocks a batch email to a lead who said no after the draft was written", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "hooli.example",
			name: "Hooli",
			stage: "lead",
			contact: "cto@hooli.example",
		});
		// Our first email, then their "no" the day before the batch ran.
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
		const { message } = (await blocked.json()) as { message: string };
		expect(message).toMatch(/^Send blocked:/);
		expect(message).toContain("cto@hooli.example wrote on");
		expect(mail.sent).toHaveLength(0);
		expect(mail.resendCalls).toHaveLength(0);

		// Marked lost after the reply: still blocked, with both reasons.
		await db
			.update(tables.crmAccount)
			.set({ stage: "lost" })
			.where(eq(tables.crmAccount.id, "hooli.example"));
		const lost = await growthSend(target.id, {
			basedOnAt: new Date().toISOString(),
		});
		expect(lost.status).toBe(409);
		expect(((await lost.json()) as { message: string }).message).toContain(
			"Hooli is marked lost in the CRM.",
		);
		expect(mail.sent).toHaveLength(0);
	});

	it("sends despite the guard only with an override, which is noted on the account", async () => {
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

	it("emails existing CRM leads from the shared Gmail inbox, never Growth Resend", async () => {
		vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
		vi.stubEnv("GROWTH_FROM_EMAIL", "LLM Gateway <hello@usellmgateway.com>");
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
			mode: "gmail",
			messageId: "gmail:sent-1",
		});
		expect(mail.resendCalls).toHaveLength(0);
		const raw = Buffer.from(mail.sent[0]!.raw, "base64url").toString("utf8");
		expect(raw).toContain("From: contact@llmgateway.io");
		expect(raw).toContain("To: vp@globex.dev");

		const touch = await db.query.growthTouch.findFirst({
			where: { prospectId: target.id, kind: "sent" },
		});
		expect(touch).toMatchObject({
			messageId: "gmail:sent-1",
			mailbox: "contact@llmgateway.io",
			threadId: "thread-sent-1",
		});
		const ledger = await db.query.growthSend.findFirst({
			where: { prospectId: target.id },
		});
		expect(ledger).toMatchObject({ mode: "gmail", messageId: "gmail:sent-1" });
		const activity = await db.query.crmActivity.findFirst({
			where: { accountId: "globex.dev", kind: "email" },
		});
		expect(activity?.externalRef).toBe("gmail:sent-1");

		// A cold prospect outside the CRM still goes through Resend.
		const cold = await prospect("cto@initech.dev", "Initech");
		const coldRes = await growthSend(cold.id);
		expect(coldRes.status).toBe(200);
		expect(((await coldRes.json()) as { mode: string }).mode).toBe("live");
		expect(mail.resendCalls).toEqual(["/emails"]);
		expect(mail.sent).toHaveLength(1);
	});

	it("blocks a second email within the configured window", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "vandelay.example",
			name: "Vandelay",
			stage: "lead",
			contact: "head@vandelay.example",
		});
		await db.insert(tables.crmActivity).values({
			accountId: "vandelay.example",
			kind: "email",
			subject: "Intro",
			contactEmail: "head@vandelay.example",
			externalRef: "gmail:intro",
			createdAt: new Date(Date.now() - TWO_DAYS),
		});
		const mail = fakeGmail([]);
		const compose = async () =>
			await call(cookie, "/crm/accounts/vandelay.example/mail", {
				method: "POST",
				body: {
					integrationId: "gmail-contact",
					to: ["head@vandelay.example"],
					subject: "Following up",
					text: "Hi again",
				},
			});
		const blocked = await compose();
		expect(blocked.status).toBe(409);
		expect(((await blocked.json()) as { message: string }).message).toContain(
			"wait 3 days between emails",
		);
		expect(mail.sent).toHaveLength(0);

		vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "1");
		expect((await compose()).status).toBe(200);
		expect(mail.sent).toHaveLength(1);
	});

	it("lets a CRM reply through once it is based on the newest message", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "umbrella.example",
			name: "Umbrella",
			stage: "customer",
			contact: "cto@umbrella.example",
		});
		const latest = Date.now() - HOUR;
		const mail = fakeGmail([
			{
				id: "q1",
				threadId: "t-umbrella",
				from: "cto@umbrella.example",
				to: "contact@llmgateway.io",
				subject: "Pricing question",
				date: Date.now() - TWO_HOURS,
			},
			{
				id: "q2",
				threadId: "t-umbrella",
				from: "cto@umbrella.example",
				to: "contact@llmgateway.io",
				subject: "One more thing",
				date: latest,
			},
		]);
		const reply = async (basedOnAt: string) =>
			await call(cookie, "/crm/accounts/umbrella.example/mail", {
				method: "POST",
				body: {
					integrationId: "gmail-contact",
					to: ["cto@umbrella.example"],
					subject: "Re: Pricing question",
					text: "Answering both.",
					threadId: "t-umbrella",
					basedOnAt,
				},
			});
		// Drafted after the first question only.
		const stale = await reply(new Date(Date.now() - TWO_HOURS).toISOString());
		expect(stale.status).toBe(409);
		expect(((await stale.json()) as { message: string }).message).toContain(
			"after the message this draft is based on",
		);
		expect((await reply(new Date(latest).toISOString())).status).toBe(200);
		expect(mail.sent).toHaveLength(1);

		// A new thread to a customer is outreach and needs an override.
		const fresh = await call(cookie, "/crm/accounts/umbrella.example/mail", {
			method: "POST",
			body: {
				integrationId: "gmail-contact",
				to: ["cto@umbrella.example"],
				subject: "New offer",
				text: "Hi",
				basedOnAt: new Date().toISOString(),
			},
		});
		expect(fresh.status).toBe(409);
		expect(((await fresh.json()) as { message: string }).message).toContain(
			"Umbrella is already a customer",
		);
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
		const replyAt = Date.now() - HOUR;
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
				date: replyAt,
			},
		]);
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
					basedOnAt: new Date(replyAt).toISOString(),
				},
			});
		// b answered and may get a reply; a was emailed an hour before that.
		const cooled = await send(["a@vandelay.example"]);
		expect(cooled.status).toBe(409);
		expect(((await cooled.json()) as { message: string }).message).toContain(
			"a@vandelay.example was emailed on",
		);
		const lost = await send(["ops@soylent.example"]);
		expect(lost.status).toBe(409);
		expect(((await lost.json()) as { message: string }).message).toContain(
			"Soylent is marked lost in the CRM.",
		);
		expect((await send([])).status).toBe(200);
	});

	it("keeps sales email to CRM contacts off the transactional sender", async () => {
		await seedAccount({
			id: "soylent.example",
			name: "Soylent",
			stage: "lost",
			contact: "ops@soylent.example",
		});
		const send = async (body: Record<string, unknown>) =>
			await call(cookie, "/send-email", {
				method: "POST",
				body: {
					to: "ops@soylent.example",
					subject: "Checking in",
					body: "Hi",
					...body,
				},
			});
		const marketing = await send({
			category: "marketing",
			override: { reason: "Batch" },
		});
		expect(marketing.status).toBe(409);
		expect(((await marketing.json()) as { message: string }).message).toContain(
			"never transactional email",
		);
		const transactional = await send({ category: "transactional" });
		expect(transactional.status).toBe(409);
		expect(
			((await transactional.json()) as { message: string }).message,
		).toContain("Soylent is marked lost in the CRM.");
		// With an override the guard lets it through (Resend is not
		// configured in tests, so nothing is sent).
		const overridden = await send({
			category: "transactional",
			override: { reason: "Invoice correction they asked for." },
		});
		expect(overridden.status).toBe(200);
		const note = await db.query.crmActivity.findFirst({
			where: { accountId: "soylent.example", kind: "note" },
		});
		expect(note?.body).toContain("Invoice correction they asked for.");
	});

	it("marks prospects replied from the shared inbox, by address and by thread", async () => {
		await seedSharedInbox();
		await seedAccount({
			id: "globex.dev",
			name: "Globex",
			stage: "lead",
			contact: "vp@globex.dev",
		});
		const messages: FakeMessage[] = [];
		const mail = fakeGmail(messages);
		const cold = await prospect("cto@acme.io", "Acme", "https://acme.io");
		await db
			.update(tables.growthProspect)
			.set({
				status: "contacted",
				sequenceStep: 1,
				lastContactedAt: new Date(Date.now() - TWO_DAYS),
				nextFollowUpAt: new Date(Date.now() + DAY),
			})
			.where(eq(tables.growthProspect.id, cold.id));
		messages.push({
			id: "acme-reply",
			threadId: "t-acme",
			from: "cto@acme.io",
			to: "contact@llmgateway.io",
			subject: "Re: Routing every model",
			date: Date.now() - DAY,
		});
		// A Gmail send to a CRM lead, answered by a colleague in its thread.
		const lead = await prospect("vp@globex.dev", "Globex");
		expect((await growthSend(lead.id)).status).toBe(200);
		messages.push({
			id: "globex-reply",
			threadId: "thread-sent-1",
			from: "bob@globex.dev",
			to: "contact@llmgateway.io",
			subject: "Re: Routing every model",
			date: Date.now() + 60_000,
		});

		const res = await call(cookie, "/growth/replies/sync", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ matched: 2, errors: [] });
		for (const id of [cold.id, lead.id]) {
			const row = await db.query.growthProspect.findFirst({ where: { id } });
			expect(row).toMatchObject({ status: "replied", nextFollowUpAt: null });
			expect(row?.repliedAt).not.toBeNull();
		}
		// The cold prospect who answered is now a CRM lead with the reply logged.
		const acme = await db.query.crmActivity.findFirst({
			where: { accountId: "acme.io", externalRef: "gmail-in:acme-reply" },
		});
		expect(acme?.contactEmail).toBe("cto@acme.io");
		const globex = await db.query.crmActivity.findFirst({
			where: { externalRef: "gmail-in:globex-reply" },
		});
		expect(globex?.accountId).toBe("globex.dev");

		// Running again changes nothing, and the next step is refused.
		const again = await call(cookie, "/growth/replies/sync", {
			method: "POST",
		});
		expect(await again.json()).toMatchObject({ matched: 0 });
		const next = await growthSend(cold.id, { step: 2 });
		expect(next.status).toBe(409);
		expect(mail.sent).toHaveLength(1);
	});
});
