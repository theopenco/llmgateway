import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	computeKpis,
	dayKey,
	emptySeries,
	shiftDays,
	startOfUtcDay,
	startOfUtcWeek,
	weeklyRows,
} from "@/lib/growth-metrics.js";
import { GROWTH_PLAYBOOKS } from "@/lib/growth-playbooks.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

import { nextFollowUp } from "./admin-growth.js";

import type * as crmIntegrations from "@/lib/crm-integrations.js";

// The connected mailbox is empty; these tests are about Resend.
vi.mock("@/lib/crm-integrations.js", async (importOriginal) => ({
	...(await importOriginal<typeof crmIntegrations>()),
	searchGmailThreads: async () => ({ threads: [], nextPageToken: undefined }),
	searchGmailMessagePage: async () => ({
		messages: [],
		nextPageToken: undefined,
	}),
}));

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
	campaignId: string | null;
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
		const send = async (
			id: string,
			subject = "model provider sprawl",
			step = 1,
		) =>
			await call(cookie, `/growth/prospects/${id}/send`, {
				method: "POST",
				body: { subject, body: "Hi Ada,\n\nShort note.\n\nIsmail", step },
			});

		beforeEach(async () => {
			const admin = await db.query.user.findFirst({
				where: { email: "admin@example.com" },
			});
			await db.insert(tables.crmIntegration).values({
				provider: "gmail",
				userId: admin!.id,
				accountEmail: "contact@llmgateway.io",
				credentials: "unused",
				shared: true,
			});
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
				`growth-${created.id}-${created.campaignId}-step-1`,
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
			// A definite rejection frees the slot it reserved.
			expect(
				await json<{ sentToday: number }>(await call(cookie, "/growth/mail")),
			).toMatchObject({ sentToday: 0 });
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

		const jsonHeaders = { "Content-Type": "application/json" };
		const live = (limit = "50") => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
			vi.stubEnv("GROWTH_FROM_EMAIL", "Ismail <ismail@hello.llmgateway.dev>");
			vi.stubEnv("GROWTH_DAILY_SEND_LIMIT", limit);
		};
		const outreachSent = async () => {
			const overview = await json<{
				metrics: { metric: string; last7d: number }[];
			}>(await call(cookie, "/growth/overview?weeks=4"));
			return overview.metrics.find((m) => m.metric === "outreachSent")?.last7d;
		};

		it("lets only one of two concurrent sends take the last slot", async () => {
			live("1");
			let calls = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					calls++;
					await new Promise((resolve) => setTimeout(resolve, 50));
					return new Response(JSON.stringify({ id: `email_${calls}` }), {
						headers: jsonHeaders,
					});
				}),
			);
			const first = await prospect();
			const second = await prospect("vp@globex.dev");
			const statuses = (
				await Promise.all([send(first.id), send(second.id)])
			).map((res) => res.status);
			expect(statuses.sort()).toEqual([200, 429]);
			expect(calls).toBe(1);
		});

		it("holds the slot after an unclear failure and retries the same step once", async () => {
			live("1");
			const responses = [
				new Response(
					JSON.stringify({
						name: "internal_server_error",
						message: "upstream",
					}),
					{ status: 500, headers: jsonHeaders },
				),
				new Response(JSON.stringify({ id: "email_retry" }), {
					headers: jsonHeaders,
				}),
			];
			const keys: (string | null)[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (_url: string, init: RequestInit) => {
					keys.push(new Headers(init.headers).get("Idempotency-Key"));
					return responses.shift()!;
				}),
			);
			const created = await prospect();
			const failed = await send(created.id);
			expect(failed.status).toBe(502);
			expect(((await failed.json()) as { message: string }).message).toMatch(
				/Send again to retry/,
			);
			expect(
				await json<{ sentToday: number }>(await call(cookie, "/growth/mail")),
			).toMatchObject({ sentToday: 1 });
			// The panel keeps the retry open although the cap is reached.
			expect(
				await json<{ pendingSend: boolean }>(
					await call(cookie, `/growth/prospects/${created.id}`),
				),
			).toMatchObject({ pendingSend: true });

			const retried = await json<{ messageId: string; prospect: Prospect }>(
				await send(created.id),
			);
			expect(retried).toMatchObject({
				messageId: "email_retry",
				prospect: { sequenceStep: 1 },
			});
			expect(keys).toEqual([
				`growth-${created.id}-${created.campaignId}-step-1`,
				`growth-${created.id}-${created.campaignId}-step-1`,
			]);
			expect(await db.select().from(tables.growthSend)).toEqual([
				expect.objectContaining({
					mode: "live",
					prospectId: created.id,
					messageId: "email_retry",
				}),
			]);
		});

		it("records an email accepted while the target replied or unsubscribed", async () => {
			live();
			const replied = await prospect();
			const unsubscribed = await prospect("vp@globex.dev");
			let during: () => Promise<unknown> = async () => undefined;
			let calls = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					calls++;
					await during();
					return new Response(JSON.stringify({ id: `email_mid_${calls}` }), {
						headers: jsonHeaders,
					});
				}),
			);

			during = async () =>
				await call(cookie, `/growth/prospects/${replied.id}/touches`, {
					method: "POST",
					body: { kind: "reply" },
				});
			const afterReply = await json<{ prospect: Prospect }>(
				await send(replied.id),
			);
			expect(afterReply.prospect).toMatchObject({
				status: "replied",
				sequenceStep: 1,
				nextFollowUpAt: null,
			});

			during = async () =>
				await db
					.update(tables.growthProspect)
					.set({ status: "unsubscribed", nextFollowUpAt: null })
					.where(eq(tables.growthProspect.id, unsubscribed.id));
			const afterUnsubscribe = await json<{ prospect: Prospect }>(
				await send(unsubscribed.id),
			);
			expect(afterUnsubscribe.prospect).toMatchObject({
				status: "unsubscribed",
				sequenceStep: 1,
				nextFollowUpAt: null,
			});
			const detail = await json<{
				touches: { kind: string; messageId: string | null }[];
			}>(await call(cookie, `/growth/prospects/${unsubscribed.id}`));
			expect(detail.touches).toContainEqual(
				expect.objectContaining({ kind: "sent", messageId: "email_mid_2" }),
			);
			expect(await outreachSent()).toBe(2);
		});

		it("keeps the daily cap and the send total after a prospect is deleted", async () => {
			live("1");
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(JSON.stringify({ id: "email_gone" }), {
							headers: jsonHeaders,
						}),
				),
			);
			const deleted = await prospect();
			expect((await send(deleted.id)).status).toBe(200);
			await json(
				await call(cookie, `/growth/prospects/${deleted.id}`, {
					method: "DELETE",
				}),
			);
			expect(
				await json<{ sentToday: number }>(await call(cookie, "/growth/mail")),
			).toMatchObject({ sentToday: 1 });
			const other = await prospect("vp@globex.dev");
			expect((await send(other.id)).status).toBe(429);
			expect(await outreachSent()).toBe(1);
		});

		it("sends one email when the same step is sent twice at once", async () => {
			live();
			const keys: (string | null)[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (_url: string, init: RequestInit) => {
					keys.push(new Headers(init.headers).get("Idempotency-Key"));
					await new Promise((resolve) => setTimeout(resolve, 30));
					// Resend answers a repeated key with the original email.
					return new Response(JSON.stringify({ id: "email_once" }), {
						headers: jsonHeaders,
					});
				}),
			);
			const created = await prospect();
			const statuses = (
				await Promise.all([send(created.id), send(created.id)])
			).map((res) => res.status);
			expect(statuses.sort()).toEqual([200, 409]);
			expect(new Set(keys)).toEqual(
				new Set([`growth-${created.id}-${created.campaignId}-step-1`]),
			);
			const detail = await json<{ prospect: Prospect; touches: unknown[] }>(
				await call(cookie, `/growth/prospects/${created.id}`),
			);
			expect(detail.prospect.sequenceStep).toBe(1);
			expect(detail.touches).toHaveLength(1);
			expect(await db.select().from(tables.growthSend)).toHaveLength(1);
		});

		it("refuses a step that already went out or a stale panel", async () => {
			live();
			const fetchMock = vi.fn(
				async () =>
					new Response(JSON.stringify({ id: "email_first" }), {
						headers: jsonHeaders,
					}),
			);
			vi.stubGlobal("fetch", fetchMock);
			const created = await prospect();
			expect((await send(created.id)).status).toBe(200);
			// A panel opened before that send still shows step 1.
			expect((await send(created.id)).status).toBe(409);
			// Step 1 is on the ledger even if the prospect's step is set back
			// (the send guard's wait between emails is off to reach that check).
			vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
			await db
				.update(tables.growthProspect)
				.set({ sequenceStep: 0 })
				.where(eq(tables.growthProspect.id, created.id));
			const again = await send(created.id);
			expect(again.status).toBe(409);
			expect(((await again.json()) as { message: string }).message).toBe(
				"This step was already sent.",
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("asks before retrying an unresolved attempt older than a day", async () => {
			live();
			const fetchMock = vi.fn(
				async () =>
					new Response(JSON.stringify({ id: "email_forced" }), {
						headers: jsonHeaders,
					}),
			);
			vi.stubGlobal("fetch", fetchMock);
			const created = await prospect();
			const old = shiftDays(new Date(), -2);
			await db.insert(tables.growthSend).values({
				prospectId: created.id,
				mode: "live",
				step: 1,
				idempotencyKey: `growth-${created.id}-${created.campaignId}-step-1`,
				createdAt: old,
				attemptedAt: old,
			});
			const refused = await send(created.id);
			expect(refused.status).toBe(428);
			const { attemptId } = (await refused.json()) as { attemptId: string };
			expect(fetchMock).not.toHaveBeenCalled();
			const forced = await call(
				cookie,
				`/growth/prospects/${created.id}/send`,
				{
					method: "POST",
					body: {
						subject: "hello",
						body: "Hi Ada",
						step: 1,
						replacesAttempt: attemptId,
					},
				},
			);
			expect(forced.status).toBe(200);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(await db.select().from(tables.growthSend)).toEqual([
				expect.objectContaining({ messageId: "email_forced" }),
			]);
		});

		it("counts a retry from yesterday against today's cap", async () => {
			const today = startOfUtcDay(new Date());
			vi.useFakeTimers({ toFake: ["Date"] });
			const tenHours = 10 * 3_600_000;
			vi.setSystemTime(new Date(today.getTime() + tenHours));
			try {
				live("1");
				const fetchMock = vi.fn();
				vi.stubGlobal("fetch", fetchMock);
				const created = await prospect();
				const fourHours = 4 * 3_600_000;
				const yesterday = new Date(today.getTime() - fourHours);
				await db.insert(tables.growthSend).values([
					{
						prospectId: created.id,
						mode: "live",
						step: 1,
						idempotencyKey: `growth-${created.id}-${created.campaignId}-step-1`,
						createdAt: yesterday,
						attemptedAt: yesterday,
					},
					{
						mode: "live",
						messageId: "email_today",
						createdAt: today,
						attemptedAt: today,
					},
				]);
				expect((await send(created.id)).status).toBe(429);
				expect(fetchMock).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not advance a sequence the target left during the send", async () => {
			live();
			const created = await prospect();
			const [other] = await db
				.insert(tables.growthCampaign)
				.values({ name: "Other", channel: "cold_email" })
				.returning();
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					await call(cookie, `/growth/prospects/${created.id}`, {
						method: "PATCH",
						body: { campaignId: other!.id },
					});
					return new Response(JSON.stringify({ id: "email_moved" }), {
						headers: jsonHeaders,
					});
				}),
			);
			const res = await send(created.id);
			expect(res.status).toBe(409);
			expect(((await res.json()) as { message: string }).message).toMatch(
				/moved to another campaign/,
			);
			const detail = await json<{
				prospect: Prospect;
				touches: { kind: string; messageId: string | null }[];
			}>(await call(cookie, `/growth/prospects/${created.id}`));
			expect(detail.prospect.sequenceStep).toBe(0);
			expect(detail.touches).toContainEqual(
				expect.objectContaining({ kind: "sent", messageId: "email_moved" }),
			);
			expect(await outreachSent()).toBe(1);
			// The new campaign's first step is its own email, not a duplicate
			// (the send guard's wait between emails is off for this check).
			vi.stubEnv("OUTREACH_RECENT_CONTACT_DAYS", "0");
			const keys: (string | null)[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (_url: string, init: RequestInit) => {
					keys.push(new Headers(init.headers).get("Idempotency-Key"));
					return new Response(JSON.stringify({ id: "email_new_campaign" }), {
						headers: jsonHeaders,
					});
				}),
			);
			expect((await send(created.id)).status).toBe(200);
			expect(keys).toEqual([`growth-${created.id}-${other!.id}-step-1`]);
		});

		it("leaves dry runs out of Emails sent but counts manual sends", async () => {
			vi.stubEnv("GROWTH_RESEND_API_KEY", "");
			const created = await prospect();
			expect((await send(created.id)).status).toBe(200);
			expect(await outreachSent()).toBe(0);
			await json(
				await call(cookie, `/growth/prospects/${created.id}/touches`, {
					method: "POST",
					body: { kind: "sent", subject: "by hand" },
				}),
			);
			expect(await outreachSent()).toBe(1);
		});
	});

	it("pages through every prospect", async () => {
		await db.insert(tables.growthProspect).values(
			Array.from({ length: 205 }, (_, index) => ({
				channel: "directory" as const,
				name: `Directory ${index}`,
			})),
		);
		interface Page {
			prospects: { id: string }[];
			total: number;
			nextCursor: string | null;
		}
		const first = await json<Page>(await call(cookie, "/growth/prospects"));
		expect(first.total).toBe(205);
		expect(first.prospects).toHaveLength(200);
		// The first target drops to the end of the list before page two loads.
		await db
			.update(tables.growthProspect)
			.set({ createdAt: new Date("2020-01-01T00:00:00Z") })
			.where(eq(tables.growthProspect.id, first.prospects[0]!.id));
		const second = await json<Page>(
			await call(
				cookie,
				`/growth/prospects?cursor=${encodeURIComponent(first.nextCursor!)}`,
			),
		);
		expect(second.nextCursor).toBeNull();
		// Nothing was skipped; the moved target shows up again, at the end.
		expect(second.prospects).toHaveLength(6);
		const ids = new Set(
			[...first.prospects, ...second.prospects].map((row) => row.id),
		);
		expect(ids.size).toBe(205);
		for (const bad of ["nope", "false|not-a-date|-1.5|x"]) {
			const cursor = Buffer.from(bad).toString("base64url");
			expect(
				(await call(cookie, `/growth/prospects?cursor=${cursor}`)).status,
				bad,
			).toBe(400);
		}
	});

	it("skips duplicate emails per campaign, also across concurrent imports", async () => {
		const { campaignId } = await json<{ campaignId: string }>(
			await call(cookie, "/growth/playbooks/enterprise-cold-email/load", {
				method: "POST",
			}),
		);
		const importRows = async (campaign: string | null) =>
			await json<{ added: number; skipped: number }>(
				await call(cookie, "/growth/prospects/import", {
					method: "POST",
					body: {
						campaignId: campaign,
						channel: "cold_email",
						rows: [{ name: "Acme", contactEmail: "cto@acme.io" }],
					},
				}),
			);
		const concurrent = await Promise.all([
			importRows(campaignId),
			importRows(campaignId),
		]);
		expect(concurrent.map((result) => result.added).sort()).toEqual([0, 1]);
		// Unassigned targets are their own scope.
		expect(await importRows(null)).toEqual({ added: 1, skipped: 0 });
		expect(await importRows(null)).toEqual({ added: 0, skipped: 1 });
		const duplicate = await call(cookie, "/growth/prospects", {
			method: "POST",
			body: {
				campaignId,
				channel: "cold_email",
				name: "Acme again",
				contactEmail: "CTO@acme.io",
			},
		});
		expect(duplicate.status).toBe(409);
	});

	it("refuses to give a target the email of another in its campaign", async () => {
		const { campaignId } = await json<{ campaignId: string }>(
			await call(cookie, "/growth/playbooks/enterprise-cold-email/load", {
				method: "POST",
			}),
		);
		const create = async (contactEmail: string) =>
			await json<Prospect>(
				await call(cookie, "/growth/prospects", {
					method: "POST",
					body: {
						campaignId,
						channel: "cold_email",
						name: "Acme",
						contactEmail,
					},
				}),
			);
		await create("cto@acme.io");
		const other = await create("vp@acme.io");
		const res = await call(cookie, `/growth/prospects/${other.id}`, {
			method: "PATCH",
			body: { contactEmail: "cto@acme.io" },
		});
		expect(res.status).toBe(409);
	});

	it("keeps closed targets out of the follow-up queue", async () => {
		const created = await json<Prospect>(
			await call(cookie, "/growth/prospects", {
				method: "POST",
				body: { channel: "newsletter", name: "TLDR" },
			}),
		);
		const patch = async (body: unknown) =>
			await call(cookie, `/growth/prospects/${created.id}`, {
				method: "PATCH",
				body,
			});
		const date = shiftDays(new Date(), 3).toISOString();
		expect((await patch({ status: "lost" })).status).toBe(200);
		expect((await patch({ nextFollowUpAt: date })).status).toBe(400);
		const reopened = await json<Prospect>(
			await patch({ status: "contacted", nextFollowUpAt: date }),
		);
		expect(reopened).toMatchObject({
			status: "contacted",
			nextFollowUpAt: date,
		});
	});

	it("never reopens an unsubscribed target when a touch is logged", async () => {
		const created = await json<Prospect>(
			await call(cookie, "/growth/prospects", {
				method: "POST",
				body: { channel: "cold_email", name: "Acme" },
			}),
		);
		// As the webhook leaves it, after the sheet loaded the prospect.
		await db
			.update(tables.growthProspect)
			.set({ status: "unsubscribed" })
			.where(eq(tables.growthProspect.id, created.id));
		for (const kind of ["sent", "reply"]) {
			const row = await json<Prospect>(
				await call(cookie, `/growth/prospects/${created.id}/touches`, {
					method: "POST",
					body: { kind },
				}),
			);
			expect(row, kind).toMatchObject({
				status: "unsubscribed",
				nextFollowUpAt: null,
			});
		}
	});

	it("keeps a saved target fixed when past days change", async () => {
		const baseline = async () => {
			const overview = await json<{
				metrics: { metric: string; baselineWeekly: number }[];
			}>(await call(cookie, "/growth/overview?weeks=4"));
			return overview.metrics.find((m) => m.metric === "outreachSent")
				?.baselineWeekly;
		};
		const putGoal = async (body: Record<string, unknown>) =>
			await json(
				await call(cookie, "/growth/goal", {
					method: "PUT",
					body: { multiplier: 10, deadline: null, ...body },
				}),
			);
		await putGoal({});
		// Four sends land inside the saved baseline after it was measured.
		await db.insert(tables.growthSend).values(
			Array.from({ length: 4 }, () => ({
				mode: "manual" as const,
				createdAt: shiftDays(new Date(), -10),
				attemptedAt: shiftDays(new Date(), -10),
			})),
		);
		expect(await baseline()).toBe(0);
		await putGoal({ multiplier: 5 });
		expect(await baseline()).toBe(0);
		await putGoal({ resetBaseline: true });
		expect(await baseline()).toBe(1);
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

	it("hides every growth route from support", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "";
		process.env.ADMIN_SUPPORT_EMAILS = "admin@example.com";
		for (const path of [
			"/growth/overview",
			"/growth/prospects",
			"/growth/campaigns",
			"/growth/traffic",
			"/growth/mail",
		]) {
			expect((await call(cookie, path)).status, path).toBe(403);
		}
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
