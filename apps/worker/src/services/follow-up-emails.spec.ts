import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	emailUnsubscribe,
	eq,
	followUpEmail,
	organization,
	project,
	projectHourlyStats,
	transaction,
	user,
	userOrganization,
} from "@llmgateway/db";

import {
	processLowUsageEmails,
	processNoPurchaseEmails,
	processNoRepurchaseEmails,
	canSendFollowUp,
} from "./follow-up-emails.js";

import type * as EmailModule from "@llmgateway/shared/email";

const sendEmail = vi.hoisted(() => vi.fn());
const resend = vi.hoisted(() => ({ configured: true }));
vi.mock("@llmgateway/shared/email", async (importOriginal) => ({
	...(await importOriginal<typeof EmailModule>()),
	getResendClient: () =>
		resend.configured ? { emails: { send: sendEmail } } : null,
}));

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const TWO_DAYS_AGO = new Date(Date.now() - TWO_DAYS_MS);

describe("processNoPurchaseEmails DevPass exclusion", () => {
	beforeEach(async () => {
		await db.delete(followUpEmail);
		await db.delete(transaction);
		await db.delete(project);
		await db.delete(userOrganization);
		await db.delete(organization);
		await db.delete(user);
	});

	it("skips the no_purchase email when the owner has a DevPass on another org", async () => {
		const [devpassUser] = await db
			.insert(user)
			.values({
				email: "delivered+devpass@resend.dev",
				name: "DevPass User",
				emailVerified: true,
			})
			.returning();

		// Personal org carrying the active DevPass subscription.
		const [personalOrg] = await db
			.insert(organization)
			.values({
				name: "DevPass",
				status: "active",
				kind: "devpass",
				devPlan: "lite",
				billingEmail: devpassUser.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		// Separate org with no credits purchased — eligible on its own merits.
		const [regularOrg] = await db
			.insert(organization)
			.values({
				name: "Regular",
				status: "active",
				devPlan: "none",
				billingEmail: devpassUser.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db.insert(userOrganization).values([
			{ userId: devpassUser.id, organizationId: personalOrg.id, role: "owner" },
			{ userId: devpassUser.id, organizationId: regularOrg.id, role: "owner" },
		]);

		await processNoPurchaseEmails();

		const sent = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sent).toHaveLength(0);
	});

	it("nudges a shared recipient only once across multiple credit-less orgs", async () => {
		const [owner] = await db
			.insert(user)
			.values({
				email: "delivered+multi@resend.dev",
				name: "Multi Org User",
				emailVerified: true,
			})
			.returning();

		// Both orgs bill the same address, so the recipient must be nudged once.
		const [orgA] = await db
			.insert(organization)
			.values({
				name: "Org A",
				status: "active",
				devPlan: "none",
				billingEmail: "delivered+shared@resend.dev",
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		const [orgB] = await db
			.insert(organization)
			.values({
				name: "Org B",
				status: "active",
				devPlan: "none",
				billingEmail: "delivered+shared@resend.dev",
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db.insert(userOrganization).values([
			{ userId: owner.id, organizationId: orgA.id, role: "owner" },
			{ userId: owner.id, organizationId: orgB.id, role: "owner" },
		]);

		await processNoPurchaseEmails();

		const sent = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sent).toHaveLength(1);
		expect([orgA.id, orgB.id]).toContain(sent[0].organizationId);
		expect(sent[0].sentTo).toBe("delivered+shared@resend.dev");

		// A subsequent run must not email the same recipient again via the other org.
		await processNoPurchaseEmails();

		const sentAfter = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sentAfter).toHaveLength(1);
	});

	it("nudges each distinct recipient even when orgs share an owner", async () => {
		const [owner] = await db
			.insert(user)
			.values({
				email: "delivered+distinct@resend.dev",
				name: "Distinct Recipient User",
				emailVerified: true,
			})
			.returning();

		// Same owner, but each org bills a different address — both addresses are
		// legitimate, never-nudged recipients and should each receive the email.
		const [orgA] = await db
			.insert(organization)
			.values({
				name: "Org A",
				status: "active",
				devPlan: "none",
				billingEmail: "delivered+billing-a@resend.dev",
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		const [orgB] = await db
			.insert(organization)
			.values({
				name: "Org B",
				status: "active",
				devPlan: "none",
				billingEmail: "delivered+billing-b@resend.dev",
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db.insert(userOrganization).values([
			{ userId: owner.id, organizationId: orgA.id, role: "owner" },
			{ userId: owner.id, organizationId: orgB.id, role: "owner" },
		]);

		await processNoPurchaseEmails();

		const sent = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sent).toHaveLength(2);
		expect(sent.map((s) => s.sentTo).sort()).toEqual([
			"delivered+billing-a@resend.dev",
			"delivered+billing-b@resend.dev",
		]);
	});

	it("skips personal (DevPass) and chat orgs, only nudging the normal org", async () => {
		const [owner] = await db
			.insert(user)
			.values({
				email: "delivered+scoped@resend.dev",
				name: "Scoped User",
				emailVerified: true,
			})
			.returning();

		const [personalOrg] = await db
			.insert(organization)
			.values({
				name: "DevPass",
				status: "active",
				kind: "devpass",
				devPlan: "none",
				billingEmail: owner.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		const [chatOrg] = await db
			.insert(organization)
			.values({
				name: "Chat",
				status: "active",
				kind: "chat",
				devPlan: "none",
				billingEmail: owner.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		const [normalOrg] = await db
			.insert(organization)
			.values({
				name: "Default",
				status: "active",
				devPlan: "none",
				billingEmail: owner.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db.insert(userOrganization).values([
			{ userId: owner.id, organizationId: personalOrg.id, role: "owner" },
			{ userId: owner.id, organizationId: chatOrg.id, role: "owner" },
			{ userId: owner.id, organizationId: normalOrg.id, role: "owner" },
		]);

		await processNoPurchaseEmails();

		const sent = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sent).toHaveLength(1);
		expect(sent[0].organizationId).toBe(normalOrg.id);
	});

	it("does not nudge an owner whose only orgs are personal or chat", async () => {
		const [owner] = await db
			.insert(user)
			.values({
				email: "delivered+chatonly@resend.dev",
				name: "Chat Only User",
				emailVerified: true,
			})
			.returning();

		const [chatOrg] = await db
			.insert(organization)
			.values({
				name: "Chat",
				status: "active",
				kind: "chat",
				devPlan: "none",
				billingEmail: owner.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db.insert(userOrganization).values({
			userId: owner.id,
			organizationId: chatOrg.id,
			role: "owner",
		});

		await processNoPurchaseEmails();

		const sent = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sent).toHaveLength(0);
	});

	it("sends the no_purchase email when the owner has no DevPass", async () => {
		const [freeUser] = await db
			.insert(user)
			.values({
				email: "delivered+free@resend.dev",
				name: "Free User",
				emailVerified: true,
			})
			.returning();

		const [regularOrg] = await db
			.insert(organization)
			.values({
				name: "Regular",
				status: "active",
				devPlan: "none",
				billingEmail: freeUser.email,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db.insert(userOrganization).values({
			userId: freeUser.id,
			organizationId: regularOrg.id,
			role: "owner",
		});

		await processNoPurchaseEmails();

		const sent = await db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, "no_purchase"));
		expect(sent).toHaveLength(1);
		expect(sent[0].organizationId).toBe(regularOrg.id);
	});
});

describe("processNoPurchaseEmails opt-outs", () => {
	beforeEach(async () => {
		await db.delete(followUpEmail);
		await db.delete(emailUnsubscribe);
		await db.delete(transaction);
		await db.delete(project);
		await db.delete(userOrganization);
		await db.delete(organization);
		await db.delete(user);
	});

	async function seedEligibleOrg(billingEmail: string) {
		const [owner] = await db
			.insert(user)
			.values({ email: billingEmail, name: "Owner", emailVerified: true })
			.returning();

		const [org] = await db
			.insert(organization)
			.values({
				name: "Eligible",
				status: "active",
				devPlan: "none",
				billingEmail,
				createdAt: TWO_DAYS_AGO,
			})
			.returning();

		await db
			.insert(userOrganization)
			.values({ userId: owner.id, organizationId: org.id, role: "owner" });

		return org;
	}

	it("skips a recipient who unsubscribed and leaves the ledger untouched", async () => {
		await seedEligibleOrg("delivered+optout@resend.dev");
		await db
			.insert(emailUnsubscribe)
			.values({ email: "delivered+optout@resend.dev", category: "marketing" });

		await processNoPurchaseEmails();

		// No ledger row: recording one would burn this org's once-ever slot, so a
		// later resubscribe could never be honoured.
		expect(await db.select().from(followUpEmail)).toHaveLength(0);
	});

	it("releases the claim when the send fails so the next run retries", async () => {
		await seedEligibleOrg("delivered+retry@resend.dev");
		vi.stubEnv("EMAIL_FOLLOW_UPS", "true");
		try {
			sendEmail.mockResolvedValueOnce({
				data: null,
				error: { message: "Temporary failure" },
			});
			await processNoPurchaseEmails();
			expect(await db.select().from(followUpEmail)).toHaveLength(0);

			sendEmail.mockResolvedValueOnce({ data: { id: "sent" }, error: null });
			await processNoPurchaseEmails();
			expect(await db.select().from(followUpEmail)).toHaveLength(1);

			expect(sendEmail).toHaveBeenCalledTimes(2);
			const [first, second] = sendEmail.mock.calls.map((call) => call[1]);
			expect(first).toEqual({ idempotencyKey: expect.any(String) });
			expect(second).toEqual(first);
		} finally {
			vi.unstubAllEnvs();
			sendEmail.mockReset();
		}
	});

	it("releases the claim when Resend is not configured", async () => {
		await seedEligibleOrg("delivered+unconfigured@resend.dev");
		vi.stubEnv("EMAIL_FOLLOW_UPS", "true");
		resend.configured = false;
		try {
			await processNoPurchaseEmails();
			expect(await db.select().from(followUpEmail)).toHaveLength(0);
		} finally {
			resend.configured = true;
			vi.unstubAllEnvs();
		}
	});

	it("reuses the idempotency key when a shared recipient is retried via another org", async () => {
		const org = await seedEligibleOrg("delivered+shared-retry@resend.dev");
		const [otherOrg] = await db
			.insert(organization)
			.values({
				name: "Other",
				status: "active",
				devPlan: "none",
				billingEmail: "delivered+shared-retry@resend.dev",
				createdAt: TWO_DAYS_AGO,
			})
			.returning();
		const [owner] = await db
			.select()
			.from(userOrganization)
			.where(eq(userOrganization.organizationId, org.id));
		await db.insert(userOrganization).values({
			userId: owner.userId,
			organizationId: otherOrg.id,
			role: "owner",
		});
		vi.stubEnv("EMAIL_FOLLOW_UPS", "true");
		try {
			sendEmail
				.mockResolvedValueOnce({ data: null, error: { message: "Timeout" } })
				.mockResolvedValueOnce({ data: { id: "sent" }, error: null });
			await processNoPurchaseEmails();

			expect(await db.select().from(followUpEmail)).toHaveLength(1);
			expect(sendEmail).toHaveBeenCalledTimes(2);
			const [first, second] = sendEmail.mock.calls.map((call) => call[1]);
			expect(second).toEqual(first);
		} finally {
			vi.unstubAllEnvs();
			sendEmail.mockReset();
		}
	});

	it("resumes nudging after the recipient resubscribes", async () => {
		await seedEligibleOrg("delivered+resub@resend.dev");
		await db
			.insert(emailUnsubscribe)
			.values({ email: "delivered+resub@resend.dev", category: "marketing" });

		await processNoPurchaseEmails();
		expect(await db.select().from(followUpEmail)).toHaveLength(0);

		await db.delete(emailUnsubscribe);
		await processNoPurchaseEmails();

		const sent = await db.select().from(followUpEmail);
		expect(sent).toHaveLength(1);
		expect(sent[0].sentTo).toBe("delivered+resub@resend.dev");
	});

	it("ignores a suppression recorded for the other category", async () => {
		await seedEligibleOrg("delivered+othercat@resend.dev");
		await db.insert(emailUnsubscribe).values({
			email: "delivered+othercat@resend.dev",
			category: "credit_alerts",
		});

		await processNoPurchaseEmails();

		expect(await db.select().from(followUpEmail)).toHaveLength(1);
	});
	it("skips a reserved billing recipient and retries after correction", async () => {
		const reserved = await seedEligibleOrg("recipient@example.com");
		const valid = await seedEligibleOrg("delivered+valid@resend.dev");
		await db
			.update(user)
			.set({ email: "delivered+owner@resend.dev" })
			.where(eq(user.email, "recipient@example.com"));
		vi.stubEnv("EMAIL_FOLLOW_UPS", "true");
		sendEmail.mockImplementation(async ({ to }: { to: string[] }) =>
			to[0] === "recipient@example.com"
				? {
						data: null,
						error: {
							message:
								"Invalid `to` field. Please use our testing email address instead of domains like `example.com`.",
						},
					}
				: { data: { id: "sent" }, error: null },
		);
		try {
			await processNoPurchaseEmails();
			await processNoPurchaseEmails();
			expect(sendEmail).toHaveBeenCalledTimes(1);
			expect(sendEmail).toHaveBeenCalledWith(
				expect.objectContaining({ to: ["delivered+valid@resend.dev"] }),
				expect.anything(),
			);
			const sent = await db.select().from(followUpEmail);
			expect(sent.map((row) => row.organizationId)).toEqual([valid.id]);
			await db
				.update(organization)
				.set({ billingEmail: "delivered+corrected@resend.dev" })
				.where(eq(organization.id, reserved.id));
			await processNoPurchaseEmails();
			expect(sendEmail).toHaveBeenCalledTimes(2);
			expect(await db.select().from(followUpEmail)).toHaveLength(2);
		} finally {
			vi.unstubAllEnvs();
			sendEmail.mockReset();
		}
	});
	it("does not consume the dry-run slot for a reserved recipient", async () => {
		await seedEligibleOrg("billing@example.org");
		vi.stubEnv("EMAIL_FOLLOW_UPS", "false");
		try {
			await processNoPurchaseEmails();
			expect(await db.select().from(followUpEmail)).toHaveLength(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("usage-based follow-ups", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const daysAgo = (days: number) => {
		const offsetMs = days * DAY_MS;
		return new Date(Date.now() - offsetMs);
	};

	beforeEach(async () => {
		await db.delete(followUpEmail);
		await db.delete(transaction);
		await db.delete(projectHourlyStats);
		await db.delete(project);
		await db.delete(userOrganization);
		await db.delete(organization);
		await db.delete(user);
	});

	async function seedOrg(opts: {
		email: string;
		topups: { daysAgo: number; credits: number }[];
		spent: number;
	}) {
		const [owner] = await db
			.insert(user)
			.values({ email: opts.email, name: opts.email, emailVerified: true })
			.returning();
		const [org] = await db
			.insert(organization)
			.values({
				name: opts.email,
				status: "active",
				devPlan: "none",
				billingEmail: opts.email,
				createdAt: daysAgo(40),
			})
			.returning();
		await db.insert(userOrganization).values({
			userId: owner.id,
			organizationId: org.id,
			role: "owner",
		});
		await db.insert(transaction).values(
			opts.topups.map((topup) => ({
				organizationId: org.id,
				type: "credit_topup" as const,
				status: "completed" as const,
				amount: String(topup.credits),
				creditAmount: String(topup.credits),
				createdAt: daysAgo(topup.daysAgo),
			})),
		);
		const [proj] = await db
			.insert(project)
			.values({ organizationId: org.id, name: "default" })
			.returning();
		if (opts.spent > 0) {
			await db.insert(projectHourlyStats).values({
				projectId: proj.id,
				hourTimestamp: daysAgo(1),
				cost: opts.spent,
			});
		}
		return org;
	}

	const sentTo = (emailType: "low_usage" | "no_repurchase") =>
		db
			.select()
			.from(followUpEmail)
			.where(eq(followUpEmail.emailType, emailType));

	it("nudges low usage only for orgs whose first topup falls in the window", async () => {
		const idle = await seedOrg({
			email: "delivered+idle@resend.dev",
			topups: [{ daysAgo: 5, credits: 100 }],
			spent: 1,
		});
		await seedOrg({
			email: "delivered+busy@resend.dev",
			topups: [{ daysAgo: 5, credits: 100 }],
			spent: 50,
		});
		// First topup predates the window: not a fresh customer any more.
		await seedOrg({
			email: "delivered+old@resend.dev",
			topups: [
				{ daysAgo: 60, credits: 100 },
				{ daysAgo: 5, credits: 100 },
			],
			spent: 0,
		});
		// Too recent to judge.
		await seedOrg({
			email: "delivered+new@resend.dev",
			topups: [{ daysAgo: 1, credits: 100 }],
			spent: 0,
		});

		await processLowUsageEmails();

		const sent = await sentTo("low_usage");
		expect(sent.map((row) => row.organizationId)).toEqual([idle.id]);
	});

	it("nudges a repurchase only for orgs whose last topup is stale and mostly consumed", async () => {
		const consumed = await seedOrg({
			email: "delivered+consumed@resend.dev",
			topups: [
				{ daysAgo: 60, credits: 100 },
				{ daysAgo: 20, credits: 100 },
			],
			spent: 150,
		});
		await seedOrg({
			email: "delivered+fresh@resend.dev",
			topups: [{ daysAgo: 3, credits: 100 }],
			spent: 90,
		});
		await seedOrg({
			email: "delivered+unused@resend.dev",
			topups: [{ daysAgo: 20, credits: 100 }],
			spent: 10,
		});
		// Last topup predates the window entirely.
		await seedOrg({
			email: "delivered+lapsed@resend.dev",
			topups: [{ daysAgo: 60, credits: 100 }],
			spent: 100,
		});

		await processNoRepurchaseEmails();

		const sent = await sentTo("no_repurchase");
		expect(sent.map((row) => row.organizationId)).toEqual([consumed.id]);
	});
});

describe("follow-up recipient eligibility", () => {
	it.each([
		"user@example.com",
		"user@example.net",
		"user@example.org",
		"user@billing.example.com",
		" USER@EXAMPLE.COM ",
		"user@example.com.",
		"user@project.test",
		"user@project.invalid",
		"user@project.example",
		"user@localhost",
		"user@app.localhost",
	])("rejects reserved address %s for both categories", async (email) => {
		expect(await canSendFollowUp(email, "marketing")).toBe(false);
		expect(await canSendFollowUp(email, "credit_alerts")).toBe(false);
	});
	it.each([
		"delivered+follow-up@resend.dev",
		"recipient@notexample.com",
		"recipient@example.com.org",
		"example.com@resend.dev",
	])("allows non-reserved address %s", async (email) => {
		expect(await canSendFollowUp(email, "marketing")).toBe(true);
		expect(await canSendFollowUp(email, "credit_alerts")).toBe(true);
	});
});
