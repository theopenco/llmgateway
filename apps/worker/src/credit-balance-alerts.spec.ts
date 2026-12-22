import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
	db,
	eq,
	inArray,
	isNull,
	organization,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	dueThresholds,
	paysOutsideStripe,
	processCreditThresholdAlerts,
} from "./services/credit-balance-alerts.js";
import { renderCreditThresholdEmail } from "./services/follow-up-emails.js";
import {
	batchProcessLogs,
	checkLowBalanceAlerts,
	flushBalanceAlertChecks,
} from "./worker.js";

import type * as FollowUpEmailsModule from "./services/follow-up-emails.js";

type FollowUpEmails = typeof FollowUpEmailsModule;

const sendCreditThresholdEmail = vi.hoisted(() =>
	vi.fn<FollowUpEmails["sendCreditThresholdEmail"]>(),
);
const sendLowBalanceEmail = vi.hoisted(() =>
	vi.fn<FollowUpEmails["sendLowBalanceEmail"]>(),
);

vi.mock("./services/follow-up-emails.js", async (importOriginal) => ({
	...(await importOriginal<FollowUpEmails>()),
	sendCreditThresholdEmail,
	sendLowBalanceEmail,
}));

const OWNER_EMAIL = "owner-credit-alerts@llmgateway.io";
const MEMBER_EMAIL = "finance-credit-alerts@llmgateway.io";
const LOCK_KEY = "credit_processing";
const HOUR_MS = 60 * 60 * 1000;
const previousEmailFollowUps = process.env.EMAIL_FOLLOW_UPS;

describe("credit balance threshold alerts", () => {
	let orgId: string;
	let projectId: string;
	let apiKeyId: string;

	async function cleanup() {
		await db.delete(tables.log).where(isNull(tables.log.processedAt));
		if (orgId) {
			await db.delete(tables.log).where(eq(tables.log.organizationId, orgId));
			await db.delete(tables.apiKey).where(eq(tables.apiKey.id, apiKeyId));
			await db.delete(tables.project).where(eq(tables.project.id, projectId));
			await db.delete(organization).where(eq(organization.id, orgId));
		}
		await db
			.delete(tables.user)
			.where(inArray(tables.user.email, [OWNER_EMAIL, MEMBER_EMAIL]));
		await db
			.delete(tables.emailUnsubscribe)
			.where(
				inArray(tables.emailUnsubscribe.email, [OWNER_EMAIL, MEMBER_EMAIL]),
			);
		await db.delete(tables.lock).where(eq(tables.lock.key, LOCK_KEY));
	}

	beforeEach(async () => {
		process.env.EMAIL_FOLLOW_UPS = "true";
		sendCreditThresholdEmail.mockReset();
		sendLowBalanceEmail.mockReset();
		await cleanup();

		const suffix = randomUUID();
		orgId = `credit-alerts-org-${suffix}`;
		projectId = `credit-alerts-project-${suffix}`;
		apiKeyId = `credit-alerts-key-${suffix}`;

		const [owner, member] = await db
			.insert(tables.user)
			.values([
				{ email: OWNER_EMAIL, name: "Owner", emailVerified: true },
				{ email: MEMBER_EMAIL, name: "Finance", emailVerified: true },
			])
			.returning();
		await db.insert(organization).values({
			id: orgId,
			name: "Credit Alerts Org",
			billingEmail: OWNER_EMAIL,
			credits: "2010",
		});
		await db.insert(tables.userOrganization).values([
			{ userId: owner.id, organizationId: orgId, role: "owner" },
			{ userId: member.id, organizationId: orgId, role: "developer" },
		]);
		await db.insert(tables.project).values({
			id: projectId,
			organizationId: orgId,
			name: "Credit Alerts Project",
			mode: "credits",
		});
		await db.insert(tables.apiKey).values({
			id: apiKeyId,
			projectId,
			tokenHash: `credit-alerts-token-${suffix}`,
			tokenMasked: "credit-alerts-token",
			description: "Credit alerts key",
			usage: "0",
			createdBy: owner.id,
		});
	});

	afterAll(async () => {
		await cleanup();
		if (previousEmailFollowUps === undefined) {
			delete process.env.EMAIL_FOLLOW_UPS;
		} else {
			process.env.EMAIL_FOLLOW_UPS = previousEmailFollowUps;
		}
	});

	async function configure(
		thresholds: string[],
		recipients: string[] | null = null,
	) {
		await db
			.update(organization)
			.set({ creditAlertRecipients: recipients })
			.where(eq(organization.id, orgId));
		if (thresholds.length > 0) {
			await db
				.insert(tables.creditBalanceAlert)
				.values(
					thresholds.map((threshold) => ({ organizationId: orgId, threshold })),
				);
		}
	}

	/** Bills one request through the worker's deduction path. */
	async function spend(cost: number) {
		await bill(cost);
		await flushBalanceAlertChecks();
	}

	/** Bills one request without waiting for the alert check it starts. */
	async function bill(cost: number) {
		await db.insert(tables.log).values({
			requestId: `credit-alerts-${randomUUID()}`,
			organizationId: orgId,
			projectId,
			apiKeyId,
			cost,
			cached: false,
			usedMode: "credits",
			duration: 100,
			requestedModel: "openai/gpt-4o-mini",
			requestedProvider: "openai",
			usedModel: "gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 10,
			mode: "credits",
		});
		await batchProcessLogs();
	}

	/** Adds credits the way the admin manual-credits route does. */
	async function addCredits(amount: number) {
		await db
			.update(organization)
			.set({ credits: sql`${organization.credits} + ${amount}` })
			.where(eq(organization.id, orgId));
	}

	/** What a worker killed after the debit commits leaves behind. */
	async function debitWithoutCheck(amount: number) {
		await db
			.update(organization)
			.set({ credits: sql`${organization.credits} - ${amount}` })
			.where(eq(organization.id, orgId));
	}

	/** The re-arm a debit starting above the threshold applies. */
	async function rearm() {
		await db
			.update(tables.creditBalanceAlert)
			.set({
				firedAt: null,
				pendingBalance: null,
				epoch: sql`${tables.creditBalanceAlert.epoch} + 1`,
			})
			.where(eq(tables.creditBalanceAlert.organizationId, orgId));
	}

	function failTimes(n: number) {
		for (let i = 0; i < n; i++) {
			sendCreditThresholdEmail.mockRejectedValueOnce(
				new Error("provider down"),
			);
		}
	}

	function failFor(email: string, n: number) {
		let failures = 0;
		sendCreditThresholdEmail.mockImplementation(async (opts) => {
			if (opts.to === email && failures < n) {
				failures++;
				throw new Error("Too many requests");
			}
		});
	}

	async function alertRows() {
		return await db.query.creditBalanceAlert.findMany({
			where: { organizationId: { eq: orgId } },
		});
	}

	function sentTo() {
		return sendCreditThresholdEmail.mock.calls.map(([opts]) => [
			opts.to,
			opts.threshold,
		]);
	}

	test("crossing down sends once to every recipient; spending further sends nothing", async () => {
		await configure(["2000"], [OWNER_EMAIL, MEMBER_EMAIL]);

		await spend(20);
		expect(sentTo()).toEqual([
			[OWNER_EMAIL, "2000.00"],
			[MEMBER_EMAIL, "2000.00"],
		]);
		const [opts] = sendCreditThresholdEmail.mock.calls[0];
		expect(opts).toMatchObject({
			organizationId: orgId,
			organizationName: "Credit Alerts Org",
			currentBalance: "1990.00",
			invoiced: false,
		});
		const [row] = await db.query.creditBalanceAlert.findMany({
			where: { organizationId: { eq: orgId } },
		});
		expect(row.lastAlertedAt).not.toBeNull();
		expect(Number(row.lastAlertedBalance)).toBe(1990);

		await spend(10);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(2);
	});

	test("a manual credit above the threshold re-arms it", async () => {
		await configure(["2000"]);
		await spend(20);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(1);

		await addCredits(100);
		await spend(10);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(1);

		await spend(100);
		expect(sentTo()).toEqual([
			[OWNER_EMAIL, "2000.00"],
			[OWNER_EMAIL, "2000.00"],
		]);
	});

	test("a re-cross that ends at the same balance alerts again", async () => {
		await configure(["2000"]);
		await spend(20);
		await addCredits(100);
		await spend(100);

		expect(sentTo()).toEqual([
			[OWNER_EMAIL, "2000.00"],
			[OWNER_EMAIL, "2000.00"],
		]);
		const keys = sendCreditThresholdEmail.mock.calls.map(
			([opts]) => opts.idempotencyKey,
		);
		expect(new Set(keys).size).toBe(2);
	});

	test("a send failing all three tries stays due and goes out with the next debit", async () => {
		await configure(["2000"]);
		failTimes(3);

		await spend(20);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(3);
		let [row] = await alertRows();
		expect(row.firedAt).toBeNull();
		expect(row.lastAlertedAt).toBeNull();
		expect(row.claimedAt).toBeNull();

		await spend(10);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(4);
		[row] = await alertRows();
		expect(row.firedAt).not.toBeNull();
		// The retry names the balance of the first attempt.
		expect(Number(row.lastAlertedBalance)).toBe(1990);

		await spend(5);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(4);
	});

	test("a recipient whose send fails is retried in the same check under the same key", async () => {
		await configure(["2000"], [OWNER_EMAIL, MEMBER_EMAIL]);
		failFor(MEMBER_EMAIL, 2);

		await spend(20);
		const calls = sendCreditThresholdEmail.mock.calls.map(([opts]) => opts);
		expect(calls.map((opts) => opts.to)).toEqual([
			OWNER_EMAIL,
			MEMBER_EMAIL,
			MEMBER_EMAIL,
			MEMBER_EMAIL,
		]);
		const memberKeys = new Set(
			calls.filter((o) => o.to === MEMBER_EMAIL).map((o) => o.idempotencyKey),
		);
		expect(memberKeys.size).toBe(1);
		const [row] = await alertRows();
		expect(row.firedAt).not.toBeNull();
	});

	test("a recipient failing every try is logged once another got the alert", async () => {
		await configure(["2000"], [OWNER_EMAIL, MEMBER_EMAIL]);
		failFor(MEMBER_EMAIL, 3);
		const errors = vi.spyOn(logger, "error");

		await spend(20);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(4);
		expect(errors).toHaveBeenCalledWith(
			"Credit threshold alert not delivered to some recipients; not retried",
			expect.objectContaining({ organizationId: orgId, undelivered: 1 }),
		);
		errors.mockRestore();
		const [row] = await alertRows();
		expect(row.firedAt).not.toBeNull();

		await spend(10);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(4);
	});

	test("a failing provider with retries does not hold up the next batch", async () => {
		await configure(["2000"]);
		sendCreditThresholdEmail.mockRejectedValue(new Error("provider down"));

		await bill(20);
		const started = Date.now();
		await bill(10);
		expect(Date.now() - started).toBeLessThan(1000);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: orgId } },
		});
		expect(Number(org?.credits)).toBe(1980);
		await flushBalanceAlertChecks();
	});

	test("a re-arm while a send is held keeps the threshold armed", async () => {
		await configure(["2000"]);
		await debitWithoutCheck(20);
		sendCreditThresholdEmail.mockImplementationOnce(async () => {
			// What a top-up above plus a new crossing debit do meanwhile.
			await rearm();
			await debitWithoutCheck(100);
		});

		await checkLowBalanceAlerts([orgId]);
		let [row] = await alertRows();
		expect(row.firedAt).toBeNull();

		await checkLowBalanceAlerts([orgId]);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(2);
		expect(sendCreditThresholdEmail.mock.calls[1][0].currentBalance).toBe(
			"1890.00",
		);
		[row] = await alertRows();
		expect(row.firedAt).not.toBeNull();
	});

	test("a worker returning after its lease was taken over changes nothing", async () => {
		await configure(["2000"]);
		await debitWithoutCheck(20);
		const first = deferred();
		const second = deferred();
		sendCreditThresholdEmail
			.mockImplementationOnce(() => first.promise)
			.mockImplementationOnce(() => second.promise)
			.mockRejectedValueOnce(new Error("provider down"))
			.mockRejectedValueOnce(new Error("provider down"));

		const late = checkLowBalanceAlerts([orgId]);
		await vi.waitFor(() =>
			expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(1),
		);
		await db
			.update(tables.creditBalanceAlert)
			.set({ claimedAt: new Date(Date.now() - HOUR_MS) })
			.where(eq(tables.creditBalanceAlert.organizationId, orgId));
		const successor = checkLowBalanceAlerts([orgId]);
		await vi.waitFor(() =>
			expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(2),
		);

		// The late worker fails all its tries and finalizes while the
		// successor still holds the claim.
		first.reject(new Error("provider down"));
		await late;
		await checkLowBalanceAlerts([orgId]);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(4);

		second.resolve();
		await successor;
		const [row] = await alertRows();
		expect(row.firedAt).not.toBeNull();
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(4);
	});

	test("a dead worker's leftover claim does not re-arm on every debit", async () => {
		await configure(["2000"]);
		await db
			.update(tables.creditBalanceAlert)
			.set({
				claimedAt: new Date(Date.now() - HOUR_MS),
				claimToken: "dead-worker",
			})
			.where(eq(tables.creditBalanceAlert.organizationId, orgId));

		await spend(1);
		await spend(1);
		await spend(1);
		const [row] = await alertRows();
		expect(row.epoch).toBe(0);
		expect(sendCreditThresholdEmail).not.toHaveBeenCalled();
	});

	test("a retried send repeats the same email under the same key", async () => {
		await configure(["2000"]);
		sendCreditThresholdEmail.mockRejectedValueOnce(new Error("timeout"));

		await spend(20);
		await spend(10);
		const [first, second] = sendCreditThresholdEmail.mock.calls.map(
			([opts]) => opts,
		);
		expect(second.idempotencyKey).toBe(first.idempotencyKey);
		expect(second.currentBalance).toBe(first.currentBalance);
		expect(first.currentBalance).toBe("1990.00");
	});

	test("a pending retry is re-armed by a top-up and names the new crossing", async () => {
		await configure(["2000"]);
		failTimes(3);

		await spend(20);
		await addCredits(100);
		await spend(200);
		const calls = sendCreditThresholdEmail.mock.calls.map(([opts]) => opts);
		const [first, second] = [calls[0], calls[3]];
		expect(first.currentBalance).toBe("1990.00");
		expect(second.currentBalance).toBe("1890.00");
		expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
	});

	test("a check that read an older epoch does not claim the alert", async () => {
		await configure(["2000"], [OWNER_EMAIL, MEMBER_EMAIL]);
		await debitWithoutCheck(20);
		const stale = await db.query.organization.findFirst({
			where: { id: { eq: orgId } },
			with: { creditBalanceAlerts: true },
		});
		await db
			.update(tables.creditBalanceAlert)
			.set({ epoch: sql`${tables.creditBalanceAlert.epoch} + 1` })
			.where(eq(tables.creditBalanceAlert.organizationId, orgId));

		if (!stale) {
			throw new Error("organization missing");
		}
		await processCreditThresholdAlerts(stale, stale.creditBalanceAlerts);
		expect(sendCreditThresholdEmail).not.toHaveBeenCalled();

		await checkLowBalanceAlerts([orgId]);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(2);
		const keys = sendCreditThresholdEmail.mock.calls.map(
			([opts]) => opts.idempotencyKey,
		);
		expect(keys.every((key) => key && key.length <= 256)).toBe(true);
		expect(keys.join()).not.toContain(OWNER_EMAIL);
		const [row] = await alertRows();
		expect(row.firedAt).not.toBeNull();
		expect(row.claimToken).toBeNull();
	});

	test("an expired send lease is taken over", async () => {
		await configure(["2000"]);
		await db
			.update(tables.creditBalanceAlert)
			.set({
				claimedAt: new Date(Date.now() - HOUR_MS),
				claimToken: "crashed-worker",
			})
			.where(eq(tables.creditBalanceAlert.organizationId, orgId));

		await spend(20);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(1);
		const [row] = await alertRows();
		expect(row.firedAt).not.toBeNull();
		expect(row.claimToken).toBeNull();
	});

	test("a failure after the debit commits is caught up by the next debit", async () => {
		await configure(["2000"]);
		const read = vi
			.spyOn(db.query.organization, "findMany")
			.mockRejectedValueOnce(new Error("connection reset"));

		await spend(20);
		expect(sendCreditThresholdEmail).not.toHaveBeenCalled();
		read.mockRestore();

		await spend(10);
		expect(sentTo()).toEqual([[OWNER_EMAIL, "2000.00"]]);
		expect(sendCreditThresholdEmail.mock.calls[0][0].currentBalance).toBe(
			"1980.00",
		);
	});

	test("a worker restart between debit and send is caught up", async () => {
		await configure(["2000"]);
		await debitWithoutCheck(20);

		await spend(10);
		expect(sentTo()).toEqual([[OWNER_EMAIL, "2000.00"]]);
	});

	test("two workers checking the same due alert send it once", async () => {
		await configure(["2000"], [OWNER_EMAIL, MEMBER_EMAIL]);
		await debitWithoutCheck(20);

		await Promise.all([
			checkLowBalanceAlerts([orgId]),
			checkLowBalanceAlerts([orgId]),
		]);
		expect(sentTo()).toEqual([
			[OWNER_EMAIL, "2000.00"],
			[MEMBER_EMAIL, "2000.00"],
		]);
	});

	test("dry run and opted-out recipients send nothing and record no alert", async () => {
		await configure(["2000"]);
		process.env.EMAIL_FOLLOW_UPS = "false";
		await spend(20);
		await db.insert(tables.emailUnsubscribe).values({
			email: OWNER_EMAIL,
			category: "credit_alerts",
		});
		process.env.EMAIL_FOLLOW_UPS = "true";
		await spend(10);

		expect(sendCreditThresholdEmail).not.toHaveBeenCalled();
		const [row] = await alertRows();
		expect(row.firedAt).toBeNull();
		expect(row.lastAlertedAt).toBeNull();
	});

	test("a negative balance is reported with the sign first", async () => {
		await db
			.update(organization)
			.set({ credits: "5" })
			.where(eq(organization.id, orgId));
		await configure(["2"]);

		await spend(10);
		const [opts] = sendCreditThresholdEmail.mock.calls[0];
		expect(opts.currentBalance).toBe("-5.00");
		expect(renderCreditThresholdEmail({ ...opts }).text).toContain(
			"Current balance: -$5.00",
		);
	});

	test("two thresholds fire separately", async () => {
		await addCredits(3000);
		await configure(["5000", "2000"]);

		await spend(20);
		expect(sentTo()).toEqual([[OWNER_EMAIL, "5000.00"]]);
		await spend(1000);
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(1);
		await spend(2000);
		expect(sentTo()).toEqual([
			[OWNER_EMAIL, "5000.00"],
			[OWNER_EMAIL, "2000.00"],
		]);
	});

	test("one debit across both thresholds sends one email for the lower", async () => {
		await addCredits(3000);
		await configure(["5000", "2000"]);

		await spend(4000);
		expect(sentTo()).toEqual([[OWNER_EMAIL, "2000.00"]]);
		const rows = await db.query.creditBalanceAlert.findMany({
			where: { organizationId: { eq: orgId } },
		});
		expect(rows.every((row) => row.lastAlertedAt !== null)).toBe(true);
	});

	test("an unsubscribed recipient gets nothing", async () => {
		await configure(["2000"], [OWNER_EMAIL, MEMBER_EMAIL]);
		await db.insert(tables.emailUnsubscribe).values({
			email: MEMBER_EMAIL,
			category: "credit_alerts",
		});

		await spend(20);
		expect(sentTo()).toEqual([[OWNER_EMAIL, "2000.00"]]);
	});

	test("a recipient who left the organization falls back to the default", async () => {
		await configure(["2000"], [MEMBER_EMAIL]);
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.role, "developer"));

		await spend(20);
		expect(sentTo()).toEqual([[OWNER_EMAIL, "2000.00"]]);
	});

	test("fires even when auto top-up is on, and tells manual payers to contact us", async () => {
		await db
			.update(organization)
			.set({ autoTopUpEnabled: true })
			.where(eq(organization.id, orgId));
		await db.insert(tables.transaction).values({
			organizationId: orgId,
			type: "credit_manual_payment",
			amount: "2010",
			creditAmount: "2010",
			paymentMethod: "wire",
		});
		await configure(["2000"]);

		await spend(20);
		expect(sendCreditThresholdEmail.mock.calls[0][0].invoiced).toBe(true);
	});

	test("thresholds replace the percentage alerts", async () => {
		await db
			.update(organization)
			.set({ lastTopUpAmount: "100000" })
			.where(eq(organization.id, orgId));
		await configure(["2000"]);

		await spend(20);
		expect(sendLowBalanceEmail).not.toHaveBeenCalled();
		expect(sendCreditThresholdEmail).toHaveBeenCalledTimes(1);
	});

	test("an org without thresholds keeps the percentage alerts only", async () => {
		await db
			.update(organization)
			.set({ lastTopUpAmount: "100000" })
			.where(eq(organization.id, orgId));

		await spend(20);
		expect(sendCreditThresholdEmail).not.toHaveBeenCalled();
		expect(sendLowBalanceEmail).toHaveBeenCalledTimes(2);
		expect(sendLowBalanceEmail.mock.calls[0][0]).toMatchObject({
			to: OWNER_EMAIL,
			invoiced: false,
		});
	});
});

function deferred() {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("dueThresholds", () => {
	const fired = new Date();
	const rows = [
		{ id: "5000", threshold: "5000", firedAt: fired, epoch: 0 },
		{ id: "2000", threshold: "2000", firedAt: null, epoch: 0 },
		{ id: "100.50", threshold: "100.50", firedAt: null, epoch: 0 },
	];

	test("armed thresholds above the balance", () => {
		const ids = (balance: string) =>
			dueThresholds(rows, balance).map((row) => row.id);
		expect(ids("2000")).toEqual([]);
		expect(ids("1999.99")).toEqual(["2000"]);
		expect(ids("-1")).toEqual(["2000", "100.50"]);
	});
});

describe("paysOutsideStripe", () => {
	test("enterprise orgs pay outside Stripe without a lookup", async () => {
		expect(await paysOutsideStripe({ id: "missing", plan: "enterprise" })).toBe(
			true,
		);
	});
});

describe("renderCreditThresholdEmail", () => {
	const base = {
		organizationId: "org-1",
		organizationName: "Acme\nInc",
		threshold: "2000",
		currentBalance: "1990.5",
	};

	test("states the organization, threshold and balance", () => {
		const { subject, text } = renderCreditThresholdEmail({
			...base,
			invoiced: false,
		});
		expect(subject).toBe(
			"Acme Inc: LLM Gateway credit balance below $2,000.00",
		);
		expect(text).toContain('organization "Acme Inc"');
		expect(text).toContain("Alert threshold: $2,000.00");
		expect(text).toContain("Current balance: $1,990.50");
		expect(text).toContain("/dashboard/org-1/org/billing");
	});

	test("never tells invoiced orgs to pay by card or enable auto top-up", () => {
		const { text } = renderCreditThresholdEmail({ ...base, invoiced: true });
		expect(text).toContain("account contact");
		expect(text).not.toMatch(/card|auto-reload|auto top-up/i);
	});
});
