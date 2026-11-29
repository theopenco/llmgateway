import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	computeKpis,
	dayKey,
	emptySeries,
	shiftDays,
	startOfUtcWeek,
	weeklyRows,
} from "@/lib/growth-metrics.js";
import { GROWTH_PLAYBOOKS } from "@/lib/growth-playbooks.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

import { nextFollowUp } from "./admin-growth.js";

const DAY = 86_400_000;
const originalAdmins = process.env.ADMIN_FULL_ACCESS_EMAILS;
const originalSupport = process.env.ADMIN_SUPPORT_EMAILS;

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

async function json<T>(res: Response): Promise<T> {
	expect(res.status).toBe(200);
	return (await res.json()) as T;
}

interface Prospect {
	id: string;
	status: string;
	sequenceStep: number;
	nextFollowUpAt: string | null;
	repliedAt: string | null;
	crmAccountId: string | null;
}

describe("growth metrics", () => {
	it("measures the weekly baseline from the 28 days before baselineEnd", () => {
		const now = new Date("2026-11-20T12:00:00Z");
		const series = emptySeries();
		// 2 signups a day during the baseline, 30 a day in the last week.
		for (let day = 1; day <= 40; day++) {
			const date = shiftDays(now, -day);
			series.signups.set(dayKey(date), day <= 6 ? 30 : 2);
		}
		series.signups.set(dayKey(now), 30);
		const [signups] = computeKpis(
			series,
			{
				baselineEnd: shiftDays(now, -8).toISOString(),
				multiplier: 10,
				deadline: null,
			},
			now,
		);
		expect(signups).toMatchObject({
			metric: "signups",
			last7d: 210,
			baselineWeekly: 14,
			targetWeekly: 140,
			progressPct: 150,
		});
	});

	it("buckets days into Monday-based weeks", () => {
		const now = new Date("2026-11-19T08:00:00Z");
		const series = emptySeries();
		series.revenue.set("2026-11-16", 10.5);
		series.revenue.set("2026-11-15", 4);
		const rows = weeklyRows(series, now, 2);
		expect(rows.map((row) => [row.weekStart, row.revenue])).toEqual([
			["2026-11-09", 4],
			["2026-11-16", 10.5],
		]);
		expect(dayKey(startOfUtcWeek(now))).toBe("2026-11-16");
	});

	it("schedules follow-ups from the campaign sequence", () => {
		const from = new Date("2026-11-01T00:00:00Z");
		const sequence = [
			{ delayDays: 0, subject: "a", body: "a" },
			{ delayDays: 3, subject: "b", body: "b" },
		];
		expect(nextFollowUp(sequence, 1, from)?.toISOString()).toBe(
			"2026-11-04T00:00:00.000Z",
		);
		expect(nextFollowUp(sequence, 2, from)).toBeNull();
		expect(nextFollowUp([], 1, from)?.toISOString()).toBe(
			"2026-11-05T00:00:00.000Z",
		);
	});
});

describe("admin growth routes", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		if (originalAdmins === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdmins;
		}
		if (originalSupport === undefined) {
			delete process.env.ADMIN_SUPPORT_EMAILS;
		} else {
			process.env.ADMIN_SUPPORT_EMAILS = originalSupport;
		}
		await deleteAll();
	});

	it("loads a playbook once, however often it is clicked", async () => {
		const playbook = GROWTH_PLAYBOOKS.find((p) => p.key === "ai-newsletters")!;
		const first = await json<{ campaignId: string; added: number }>(
			await call(cookie, "/growth/playbooks/ai-newsletters/load", {
				method: "POST",
			}),
		);
		const second = await json<{ campaignId: string; added: number }>(
			await call(cookie, "/growth/playbooks/ai-newsletters/load", {
				method: "POST",
			}),
		);
		expect(first.added).toBe(playbook.targets.length);
		expect(second).toEqual({ campaignId: first.campaignId, added: 0 });
		const { campaigns, playbooks } = await json<{
			campaigns: {
				id: string;
				sequence: unknown[];
				stats: { prospects: number };
			}[];
			playbooks: { key: string; loadedCampaignId: string | null }[];
		}>(await call(cookie, "/growth/campaigns"));
		expect(campaigns).toHaveLength(1);
		expect(campaigns[0]!.stats.prospects).toBe(playbook.targets.length);
		expect(campaigns[0]!.sequence).toHaveLength(playbook.sequence.length);
		expect(
			playbooks.find((p) => p.key === "ai-newsletters")?.loadedCampaignId,
		).toBe(first.campaignId);
	});

	it("walks a prospect through a sequence, a reply and a win", async () => {
		const { campaignId } = await json<{ campaignId: string }>(
			await call(cookie, "/growth/playbooks/enterprise-cold-email/load", {
				method: "POST",
			}),
		);
		const created = await json<Prospect>(
			await call(cookie, "/growth/prospects", {
				method: "POST",
				body: {
					campaignId,
					channel: "cold_email",
					name: "Acme",
					contactEmail: "CTO@Acme.io",
					url: "https://www.acme.io",
				},
			}),
		);
		const sent = await json<Prospect>(
			await call(cookie, `/growth/prospects/${created.id}/touches`, {
				method: "POST",
				body: { kind: "sent", subject: "model provider sprawl" },
			}),
		);
		expect(sent.status).toBe("contacted");
		expect(sent.sequenceStep).toBe(1);
		// Step 2 of the enterprise sequence waits 3 days.
		const wait = new Date(sent.nextFollowUpAt!).getTime() - Date.now();
		expect(Math.round(wait / DAY)).toBe(3);

		const due = await json<{ dueNow: number; prospects: Prospect[] }>(
			await call(cookie, "/growth/prospects?due=true"),
		);
		expect(due.prospects).toHaveLength(0);

		const replied = await json<Prospect>(
			await call(cookie, `/growth/prospects/${created.id}/touches`, {
				method: "POST",
				body: { kind: "reply" },
			}),
		);
		expect(replied.status).toBe("replied");
		expect(replied.nextFollowUpAt).toBeNull();
		expect(replied.repliedAt).not.toBeNull();

		await json(
			await call(cookie, `/growth/prospects/${created.id}`, {
				method: "PATCH",
				body: { status: "won", cost: 0 },
			}),
		);
		const detail = await json<{
			prospect: Prospect & { wonAt: string | null };
			touches: { kind: string }[];
		}>(await call(cookie, `/growth/prospects/${created.id}`));
		expect(detail.prospect.wonAt).not.toBeNull();
		expect(detail.touches.map((t) => t.kind)).toEqual([
			"status",
			"reply",
			"sent",
		]);

		const promoted = await json<{ crmAccountId: string }>(
			await call(cookie, `/growth/prospects/${created.id}/promote`, {
				method: "POST",
			}),
		);
		expect(promoted.crmAccountId).toBe("acme.io");
		const account = await db.query.crmAccount.findFirst({
			where: { id: { eq: "acme.io" } },
		});
		expect(account).toMatchObject({
			manual: true,
			stage: "lead",
			displayName: "Acme",
		});
		const contact = await db.query.crmContact.findFirst({
			where: { accountId: { eq: "acme.io" } },
		});
		expect(contact?.email).toBe("cto@acme.io");
	});

	it("never promotes a shared host such as a subreddit into the CRM", async () => {
		const created = await json<Prospect>(
			await call(cookie, "/growth/prospects", {
				method: "POST",
				body: {
					channel: "community",
					name: "r/LocalLLaMA",
					url: "https://www.reddit.com/r/LocalLLaMA/",
				},
			}),
		);
		const res = await call(cookie, `/growth/prospects/${created.id}/promote`, {
			method: "POST",
		});
		expect(res.status).toBe(400);
		expect(
			await db.query.crmAccount.findFirst({
				where: { id: { eq: "reddit.com" } },
			}),
		).toBeUndefined();
	});

	it("re-opens a quiet prospect on a new send but keeps lost ones closed", async () => {
		const create = async (name: string) =>
			await json<Prospect>(
				await call(cookie, "/growth/prospects", {
					method: "POST",
					body: { channel: "newsletter", name },
				}),
			);
		const quiet = await create("Quiet");
		const lost = await create("Lost");
		for (const [row, status] of [
			[quiet, "unresponsive"],
			[lost, "lost"],
		] as const) {
			await json(
				await call(cookie, `/growth/prospects/${row.id}`, {
					method: "PATCH",
					body: { status },
				}),
			);
		}
		const reopened = await json<Prospect>(
			await call(cookie, `/growth/prospects/${quiet.id}/touches`, {
				method: "POST",
				body: { kind: "sent" },
			}),
		);
		expect(reopened.status).toBe("contacted");
		expect(reopened.nextFollowUpAt).not.toBeNull();
		const closed = await json<Prospect>(
			await call(cookie, `/growth/prospects/${lost.id}/touches`, {
				method: "POST",
				body: { kind: "sent" },
			}),
		);
		expect(closed.status).toBe("lost");
		expect(closed.nextFollowUpAt).toBeNull();
	});

	describe("sending through Resend", () => {
		async function prospect(email = "cto@acme.io") {
			const { campaignId } = await json<{ campaignId: string }>(
				await call(cookie, "/growth/playbooks/enterprise-cold-email/load", {
					method: "POST",
				}),
			);
			return await json<Prospect>(
				await call(cookie, "/growth/prospects", {
					method: "POST",
					body: {
						campaignId,
						channel: "cold_email",
						name: "Acme",
						contactName: "Ada Lovelace",
						contactEmail: email,
					},
				}),
			);
		}
		const send = async (id: string, subject = "model provider sprawl") =>
			await call(cookie, `/growth/prospects/${id}/send`, {
				method: "POST",
				body: { subject, body: "Hi Ada,\n\nShort note.\n\nIsmail" },
			});

		afterEach(() => {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		});

		it("records a dry-run send and advances the sequence without mailing", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "");
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);
			const created = await prospect();
			const result = await json<{
				mode: string;
				messageId: string | null;
				prospect: Prospect;
			}>(await send(created.id));
			expect(result.mode).toBe("dry_run");
			expect(result.messageId).toBeNull();
			expect(result.prospect).toMatchObject({
				status: "contacted",
				sequenceStep: 1,
			});
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("sends through Resend with an unsubscribe link and stops at the daily cap", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
			vi.stubEnv("GROWTH_FROM_EMAIL", "Ismail <ismail@hello.llmgateway.dev>");
			vi.stubEnv("GROWTH_DAILY_SEND_LIMIT", "1");
			const requests: {
				url: string;
				headers: Headers;
				body: Record<string, unknown>;
			}[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init: RequestInit) => {
					requests.push({
						url,
						headers: new Headers(init.headers),
						body: JSON.parse(String(init.body)),
					});
					return new Response(JSON.stringify({ id: "email_123" }), {
						headers: { "Content-Type": "application/json" },
					});
				}),
			);
			const created = await prospect();
			const result = await json<{ mode: string; messageId: string }>(
				await send(created.id),
			);
			expect(result).toMatchObject({ mode: "live", messageId: "email_123" });
			expect(requests).toHaveLength(1);
			const [request] = requests;
			expect(request!.url).toBe("https://api.resend.com/emails");
			expect(request!.headers.get("Idempotency-Key")).toBe(
				`growth-${created.id}-step-1`,
			);
			expect(request!.body).toMatchObject({
				from: "Ismail <ismail@hello.llmgateway.dev>",
				to: ["cto@acme.io"],
				reply_to: "admin@example.com",
				subject: "model provider sprawl",
			});
			expect(String(request!.body.text)).toMatch(
				/unsubscribe here: http\S+token=/,
			);
			expect(
				(request!.body.headers as Record<string, string>)["List-Unsubscribe"],
			).toContain("/public/unsubscribe?token=");

			const detail = await json<{
				touches: { kind: string; messageId: string | null }[];
			}>(await call(cookie, `/growth/prospects/${created.id}`));
			expect(detail.touches[0]).toMatchObject({
				kind: "sent",
				messageId: "email_123",
			});

			const mail = await json<{ sentToday: number; dailyLimit: number }>(
				await call(cookie, "/growth/mail"),
			);
			expect(mail).toMatchObject({ sentToday: 1, dailyLimit: 1 });
			const other = await prospect("vp@globex.dev");
			expect((await send(other.id)).status).toBe(429);
			expect(requests).toHaveLength(1);
		});

		it("keeps the step when Resend rejects the email or sending is misconfigured", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
			vi.stubEnv("GROWTH_FROM_EMAIL", "Ismail <ismail@hello.llmgateway.dev>");
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(
							JSON.stringify({
								name: "validation_error",
								message: "Domain not verified",
							}),
							{ status: 422, headers: { "Content-Type": "application/json" } },
						),
				),
			);
			const created = await prospect();
			const rejected = await send(created.id);
			expect(rejected.status).toBe(502);
			expect(((await rejected.json()) as { message: string }).message).toMatch(
				/Domain not verified/,
			);
			vi.stubEnv("GROWTH_FROM_EMAIL", "Ismail <ismail@mail.llmgateway.io>");
			expect((await send(created.id)).status).toBe(503);
			const detail = await json<{ prospect: Prospect; touches: unknown[] }>(
				await call(cookie, `/growth/prospects/${created.id}`),
			);
			expect(detail.prospect).toMatchObject({ status: "new", sequenceStep: 0 });
			expect(detail.touches).toHaveLength(0);
		});

		it("refuses reserved test addresses and multi-line subjects", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "");
			const reserved = await prospect("someone@acme.example");
			expect((await send(reserved.id)).status).toBe(400);
			const created = await prospect("cfo@acme.io");
			expect((await send(created.id, "hello\r\nBcc: x@evil.dev")).status).toBe(
				400,
			);
		});

		it("refuses unfilled variables, unsubscribed addresses and closed targets", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "");
			const created = await prospect();
			const unfilled = await send(created.id, "hi {{firstName}}");
			expect(unfilled.status).toBe(400);

			await db.insert(tables.emailUnsubscribe).values({
				email: "cto@acme.io",
				category: "marketing",
				source: "one_click",
			});
			expect((await send(created.id)).status).toBe(409);
			const after = await json<{ prospect: Prospect }>(
				await call(cookie, `/growth/prospects/${created.id}`),
			);
			expect(after.prospect.status).toBe("unsubscribed");
			expect((await send(created.id)).status).toBe(409);
		});
	});

	it("skips duplicate contacts on import", async () => {
		const body = {
			campaignId: null,
			channel: "cold_email",
			rows: [
				{ name: "A", contactEmail: "a@a.dev" },
				{ name: "A again", contactEmail: "A@a.dev" },
				{ name: "B" },
			],
		};
		expect(
			await json(
				await call(cookie, "/growth/prospects/import", {
					method: "POST",
					body,
				}),
			),
		).toEqual({ added: 2, skipped: 1 });
		expect(
			await json(
				await call(cookie, "/growth/prospects/import", {
					method: "POST",
					body,
				}),
			),
		).toEqual({ added: 1, skipped: 2 });
	});

	it("reports signups and first payments against the goal", async () => {
		const now = new Date();
		await db.insert(tables.organization).values([
			{ id: "g-paid", name: "Paid", billingEmail: "a@paid.dev" },
			{
				id: "g-free",
				name: "Free",
				billingEmail: "a@free.dev",
				kind: "devpass",
			},
		]);
		await db.insert(tables.transaction).values([
			{
				organizationId: "g-paid",
				type: "credit_topup",
				amount: "50",
				status: "completed",
				createdAt: shiftDays(now, -2),
			},
			{
				organizationId: "g-paid",
				type: "credit_topup",
				amount: "20",
				status: "completed",
				createdAt: shiftDays(now, -1),
			},
			{
				organizationId: "g-free",
				type: "credit_topup",
				amount: "99",
				status: "failed",
				createdAt: shiftDays(now, -1),
			},
		]);
		const goal = await json<{ multiplier: number }>(
			await call(cookie, "/growth/goal", {
				method: "PUT",
				body: { multiplier: 10, deadline: "2027-06-30" },
			}),
		);
		expect(goal.multiplier).toBe(10);

		const overview = await json<{
			goalSaved: boolean;
			metrics: { metric: string; last7d: number }[];
			signupMix: { kind: string; count: number }[];
		}>(await call(cookie, "/growth/overview?weeks=4"));
		const metric = (name: string) =>
			overview.metrics.find((m) => m.metric === name)?.last7d;
		expect(overview.goalSaved).toBe(true);
		expect(metric("signups")).toBe(1);
		expect(metric("payingOrgs")).toBe(1);
		expect(metric("revenue")).toBe(70);
		// Signing the test admin in also creates its default organization.
		expect(overview.signupMix).toEqual(
			expect.arrayContaining([
				{ kind: "default", count: 2 },
				{ kind: "devpass", count: 1 },
			]),
		);
	});

	it("hides the revenue overview from support but not the outreach tools", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "";
		process.env.ADMIN_SUPPORT_EMAILS = "admin@example.com";
		expect((await call(cookie, "/growth/overview")).status).toBe(403);
		expect((await call(cookie, "/growth/prospects")).status).toBe(200);
		expect(
			(
				await call(cookie, "/growth/prospects", {
					method: "POST",
					body: { channel: "newsletter", name: "X" },
				})
			).status,
		).toBe(403);
		const rows = await db
			.select()
			.from(tables.growthProspect)
			.where(eq(tables.growthProspect.name, "X"));
		expect(rows).toHaveLength(0);
	});
});
