import { Decimal } from "decimal.js";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, eq, pool, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getDevPlanCreditsLimit } from "@llmgateway/shared";

import { watchCreditChanges } from "./lib/credit-changes.js";
import {
	handleChargeRefunded,
	handleInvoicePaymentSucceeded,
	handlePaymentIntentFailed,
	handleSubscriptionCreated,
	handleSubscriptionDeleted,
	handleSubscriptionUpdated,
	stripeRoutes,
} from "./stripe.js";
import { deleteAll } from "./testing.js";

import type * as PaymentsModule from "./routes/payments.js";
import type * as EmailModule from "./utils/email.js";
import type * as InvoiceModule from "./utils/invoice.js";

const stripeMock = vi.hoisted(() => ({
	refunds: { list: vi.fn() },
	invoices: { list: vi.fn(), retrieve: vi.fn() },
	invoicePayments: { list: vi.fn() },
	subscriptions: { retrieve: vi.fn(), cancel: vi.fn() },
	paymentIntents: { retrieve: vi.fn() },
	paymentMethods: { retrieve: vi.fn() },
	webhooks: { constructEvent: vi.fn() },
}));

vi.mock("./routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: () => stripeMock,
	};
});

vi.mock("./utils/email.js", async (importOriginal) => {
	const original = await importOriginal<typeof EmailModule>();
	return {
		...original,
		sendTransactionalEmail: vi.fn(),
	};
});

vi.mock("./posthog.js", () => ({
	posthog: {
		capture: vi.fn(),
		groupIdentify: vi.fn(),
	},
}));

// The real function still runs; the wrapper only records what it was given.
vi.mock("./utils/invoice.js", async (importOriginal) => {
	const original = await importOriginal<typeof InvoiceModule>();
	return {
		...original,
		generateAndEmailInvoice: vi.fn(original.generateAndEmailInvoice),
	};
});

const { sendTransactionalEmail } = await import("./utils/email.js");
const sendEmailMock = vi.mocked(sendTransactionalEmail);
const { generateAndEmailInvoice } = await import("./utils/invoice.js");
const invoiceMock = vi.mocked(generateAndEmailInvoice);

const ORG_ID = "test-org-feedback";
const SUB_ID = "sub_test_feedback_001";

const SECONDS_IN_TWO_WEEKS = 1209600;
// Named so the call sites below don't mix `+` and `*` in one expression,
// which prettier and the no-mixed-operators rule disagree about.
const MS_IN_TWO_WEEKS = SECONDS_IN_TWO_WEEKS * 1000;

function makeUpdatedEvent(overrides: {
	cancelAtPeriodEnd: boolean;
	status?: Stripe.Subscription.Status;
	metadata?: Record<string, string>;
	subscriptionId?: string;
	currentPeriodEnd?: number;
}): Stripe.CustomerSubscriptionUpdatedEvent {
	return {
		id: "evt_test_updated",
		type: "customer.subscription.updated",
		data: {
			object: {
				id: overrides.subscriptionId ?? SUB_ID,
				customer: "cus_test_feedback",
				cancel_at_period_end: overrides.cancelAtPeriodEnd,
				status: overrides.status ?? "active",
				latest_invoice: "in_test_001",
				metadata: overrides.metadata ?? {
					organizationId: ORG_ID,
					subscriptionType: "dev_plan",
				},
				items: {
					data: [
						{
							current_period_end:
								overrides.currentPeriodEnd ??
								Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS,
						},
					],
				},
			},
		},
	} as unknown as Stripe.CustomerSubscriptionUpdatedEvent;
}

async function seedDevPlanOrg(opts?: {
	devPlanCancelled?: boolean;
	kind?: "default" | "devpass" | "chat";
}) {
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Acme Co",
		billingEmail: "billing@acme.test",
		kind: opts?.kind ?? "default",
		devPlan: "pro",
		devPlanCreditsLimit: "100",
		devPlanCreditsUsed: "0",
		devPlanStripeSubscriptionId: SUB_ID,
		devPlanCancelled: opts?.devPlanCancelled ?? false,
	});
}

describe("handleSubscriptionUpdated — dev plan cancellation feedback email", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
		stripeMock.subscriptions.retrieve.mockReset();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("sends feedback email when user cancels at period end", async () => {
		await seedDevPlanOrg();

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: true }),
		);

		expect(sendEmailMock).toHaveBeenCalledTimes(1);
		const call = sendEmailMock.mock.calls[0][0];
		expect(call.to).toBe("billing@acme.test");
		expect(call.subject.toLowerCase()).toContain("feedback");
		expect(call.html?.toLowerCase()).toContain("dev plan");
		expect(call.html?.toLowerCase()).toContain("cancelled");

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCancelled).toBe(true);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_cancel");
		expect(txns[0].stripeInvoiceId).toBeNull();
	});

	test("cancellation does not collide with the payment row's invoice id", async () => {
		await seedDevPlanOrg();

		// The initial checkout already recorded this invoice on the payment row,
		// claiming the unique stripeInvoiceId slot. subscription.latest_invoice on
		// the cancel event is that same invoice.
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			currency: "USD",
			status: "completed",
			stripeInvoiceId: "in_test_001",
			description: "Dev Plan PRO started",
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: true }),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(2);
		const cancel = txns.find((t) => t.type === "dev_plan_cancel");
		expect(cancel).toBeDefined();
		expect(cancel?.stripeInvoiceId).toBeNull();
	});

	test("does not re-send feedback email on duplicate updated event", async () => {
		await seedDevPlanOrg({ devPlanCancelled: true });

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: true }),
		);

		expect(sendEmailMock).not.toHaveBeenCalled();
	});

	test("does not send feedback email on a non-cancellation update", async () => {
		await seedDevPlanOrg();

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false }),
		);

		expect(sendEmailMock).not.toHaveBeenCalled();
	});

	test("records a resume row when a cancelled dev plan is reactivated", async () => {
		await seedDevPlanOrg({ devPlanCancelled: true });

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCancelled).toBe(false);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_resume");
		expect(txns[0].amount).toBeNull();
		expect(txns[0].description).toBe("Dev Plan PRO resumed");
	});

	test("does not record a resume row on a routine active update", async () => {
		await seedDevPlanOrg({ devPlanCancelled: false });

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false }),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);
	});

	test("records a resume row when a cancelled chat plan is reactivated", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			chatPlan: "plus",
			chatPlanStripeSubscriptionId: SUB_ID,
			chatPlanCancelled: true,
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({
				cancelAtPeriodEnd: false,
				metadata: {
					organizationId: ORG_ID,
					subscriptionType: "chat_plan",
				},
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.chatPlanCancelled).toBe(false);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("chat_plan_resume");
		expect(txns[0].description).toBe("Lounge PLUS membership resumed");
	});

	test("does not send dev-plan feedback email for a Pro (non-dev-plan) subscription cancel", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Pro Co",
			billingEmail: "billing@proco.test",
			plan: "pro",
			stripeSubscriptionId: SUB_ID,
			subscriptionCancelled: false,
		});

		const event = makeUpdatedEvent({
			cancelAtPeriodEnd: true,
			metadata: { organizationId: ORG_ID },
		});

		await handleSubscriptionUpdated(event);

		expect(sendEmailMock).not.toHaveBeenCalled();

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionCancelled).toBe(true);
	});
});

function makeInvoiceEvent(overrides: {
	billingReason: Stripe.Invoice["billing_reason"];
	amountPaid: number;
	invoiceId: string;
	metadata?: Record<string, string>;
	periodEnd?: number;
	priceId?: string;
}): Stripe.InvoicePaymentSucceededEvent {
	return {
		id: "evt_test_invoice",
		type: "invoice.payment_succeeded",
		data: {
			object: {
				id: overrides.invoiceId,
				customer: "cus_test_invoice",
				subscription: SUB_ID,
				billing_reason: overrides.billingReason,
				amount_paid: overrides.amountPaid,
				currency: "usd",
				payment_intent: "pi_test_001",
				metadata: overrides.metadata ?? { organizationId: ORG_ID },
				lines: {
					data:
						overrides.periodEnd !== undefined || overrides.priceId
							? [
									{
										...(overrides.periodEnd !== undefined
											? { period: { end: overrides.periodEnd } }
											: {}),
										...(overrides.priceId
											? {
													pricing: {
														price_details: { price: overrides.priceId },
													},
												}
											: {}),
									},
								]
							: [],
				},
			},
		},
	} as unknown as Stripe.InvoicePaymentSucceededEvent;
}

// The allotment a renewal or activation grants comes from the shared plan
// constants, so assert against them rather than a literal that drifts.
const PRO_ALLOTMENT = String(getDevPlanCreditsLimit("pro"));

// A renewal carries the ended cycle's unused allowance forward, capped at half
// the allotment of the tier being renewed into.
type Tier = "lite" | "pro" | "max";
const withCarryOver = (tier: Tier, carried: number) =>
	String(getDevPlanCreditsLimit(tier) + carried);
const withCappedCarryOver = (tier: Tier) =>
	String(getDevPlanCreditsLimit(tier) * 1.5);

describe("handleInvoicePaymentSucceeded — dev plan credit reset", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function seedUsedDevPlanOrg(opts?: { devPlanCreditsLimit?: string }) {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: opts?.devPlanCreditsLimit ?? "237",
			devPlanCreditsUsed: "150",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});
	}

	test("resets usage and caps the carry-over on a true cycle renewal", async () => {
		// The raised limit is left over from a mid-cycle upgrade's rollover. 162
		// of it is unused, more than half of Pro's allotment, so the renewal
		// carries only the cap and the old rollover does not survive on its own.
		await seedUsedDevPlanOrg({ devPlanCreditsLimit: "312" });

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_001",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(withCappedCarryOver("pro"));

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_renewal");
		expect(txns[0].creditAmount).toBe(withCappedCarryOver("pro"));
	});

	async function renewProOrg(seed: { limit: string; used: string }) {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: seed.limit,
			devPlanCreditsUsed: seed.used,
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});
		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_carry_001",
			}),
		);
		return await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
	}

	test("carries the whole remainder when it is under the cap", async () => {
		const org = await renewProOrg({
			limit: PRO_ALLOTMENT,
			used: String(getDevPlanCreditsLimit("pro") - 20.25),
		});

		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(withCarryOver("pro", 20.25));
	});

	test("does not compound an untouched carry-over into the next renewal", async () => {
		// The ended cycle already held a full carry-over and none of it was
		// spent. The next cycle carries the cap again, not the cap on top of it.
		const org = await renewProOrg({
			limit: withCappedCarryOver("pro"),
			used: "0",
		});

		expect(org?.devPlanCreditsLimit).toBe(withCappedCarryOver("pro"));
	});

	test("carries nothing out of a cycle that was spent past its allowance", async () => {
		const org = await renewProOrg({
			limit: PRO_ALLOTMENT,
			used: String(getDevPlanCreditsLimit("pro") + 4.5),
		});

		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(PRO_ALLOTMENT);
	});

	test("itemizes the carried amount on the renewal invoice, to the cent", async () => {
		// Usage is a sum of per-request costs, so the remainder is rarely round.
		const carried = "55.2968154877";
		invoiceMock.mockClear();
		await renewProOrg({
			limit: PRO_ALLOTMENT,
			used: new Decimal(PRO_ALLOTMENT).minus(carried).toString(),
		});

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].creditAmount).toBe(
			new Decimal(PRO_ALLOTMENT).plus(carried).toString(),
		);
		expect(invoiceMock).toHaveBeenCalledTimes(1);
		expect(invoiceMock.mock.calls[0][0].lineItems[0].description).toBe(
			`Dev Plan PRO renewal ($${PRO_ALLOTMENT} credits included + $55.30 unused credits carried over)`,
		);
	});

	// Lets a test act inside the handler's renewal transaction: before its
	// first statement, and at its first insert, which follows the read of the
	// organization row and precedes the reset.
	function interceptRenewalTransaction(hooks: {
		beforeRead?: () => Promise<void>;
		afterRead?: () => void;
	}) {
		const runTransaction = db.transaction.bind(db);
		return vi.spyOn(db, "transaction").mockImplementationOnce(((work, config) =>
			runTransaction(async (tx) => {
				await hooks.beforeRead?.();
				const insert = tx.insert.bind(tx);
				tx.insert = ((table: Parameters<typeof insert>[0]) => {
					hooks.afterRead?.();
					return insert(table);
				}) as typeof tx.insert;
				return await work(tx);
			}, config)) as typeof db.transaction);
	}

	test("carries what is left when the reset runs, not what the event first saw", async () => {
		// Usage settles after the handler looked the organization up and before
		// its transaction reads the row.
		const transaction = interceptRenewalTransaction({
			beforeRead: async () => {
				await db
					.update(tables.organization)
					.set({
						devPlanCreditsUsed: String(getDevPlanCreditsLimit("pro") - 5),
					})
					.where(eq(tables.organization.id, ORG_ID));
			},
		});

		const org = await renewProOrg({
			limit: PRO_ALLOTMENT,
			used: String(getDevPlanCreditsLimit("pro") - 20.25),
		});
		expect(transaction).toHaveBeenCalled();
		transaction.mockRestore();

		expect(org?.devPlanCreditsLimit).toBe(withCarryOver("pro", 5));
	});

	test("holds the organization row from its read to the reset", async () => {
		// A second connection, opened up front, asks for a key-share lock without
		// waiting. Only the renewal's own row lock refuses that; the foreign-key
		// lock of its insert and the reset update would let it through.
		const lockNotAvailable = "55P03";
		const client = await pool.connect();
		let probe: Promise<string> | undefined;
		const transaction = interceptRenewalTransaction({
			afterRead: () => {
				probe ??= client
					.query(
						"select 1 from organization where id = $1 for key share nowait",
						[ORG_ID],
					)
					.then(
						() => "row was free",
						(error: unknown) =>
							error instanceof Error && "code" in error
								? String(error.code)
								: "unknown error",
					);
			},
		});

		try {
			await renewProOrg({ limit: PRO_ALLOTMENT, used: "0" });
			expect(await probe).toBe(lockNotAvailable);
		} finally {
			transaction.mockRestore();
			client.release();
		}
	});

	test("a duplicate delivery that races past the invoice guard is a no-op", async () => {
		// Stripe sends both `invoice.paid` and `invoice.payment_succeeded`; two
		// concurrent deliveries can both pass the early-return invoice lookup.
		// The loser's insert must hit onConflictDoNothing (not throw a unique
		// violation) and must not re-apply the reset or re-send the emails.
		await seedUsedDevPlanOrg();

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_dup_001",
			}),
		);

		// Usage accrues after the winner reset the cycle.
		await db
			.update(tables.organization)
			.set({ devPlanCreditsUsed: "42" })
			.where(eq(tables.organization.id, ORG_ID));
		sendEmailMock.mockClear();

		// Simulate the loser having read the invoice guard before the winner
		// committed.
		const guardSpy = vi
			.spyOn(db.query.transaction, "findFirst")
			.mockResolvedValueOnce(undefined);
		try {
			await expect(
				handleInvoicePaymentSucceeded(
					makeInvoiceEvent({
						billingReason: "subscription_cycle",
						amountPaid: 7900,
						invoiceId: "in_cycle_dup_001",
					}),
				),
			).resolves.toBeUndefined();
		} finally {
			guardSpy.mockRestore();
		}

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsUsed).toBe("42");
		expect(sendEmailMock).not.toHaveBeenCalled();

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
	});

	test("applies a scheduled downgrade at renewal: switches tier and grants the lower allotment", async () => {
		// Org is on pro with a pending downgrade to lite. At the cycle renewal the
		// tier must flip to lite, the pending marker clears, and credits reset to
		// lite's allotment (not pro's). The 87 left of the pro cycle exceeds half
		// of lite's allotment, so the carry-over is capped by the lower tier.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanPendingTier: "lite",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "150",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 2900,
				invoiceId: "in_cycle_downgrade_001",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanPendingTier).toBeNull();
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(withCappedCarryOver("lite"));

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_renewal");
		expect(txns[0].creditAmount).toBe(withCappedCarryOver("lite"));
	});

	test("applies a scheduled upgrade at renewal: switches tier and grants the higher allotment", async () => {
		// Org is on pro with an upgrade to max deferred to renewal. At the cycle
		// renewal the tier flips to max and credits reset to max's allotment plus
		// the 87 left of the pro cycle, which is under max's carry-over cap.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanPendingTier: "max",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "150",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 17900,
				invoiceId: "in_cycle_upgrade_001",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("max");
		expect(org?.devPlanPendingTier).toBeNull();
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(withCarryOver("max", 87));

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_renewal");
		expect(txns[0].creditAmount).toBe(withCarryOver("max", 87));
	});

	test("grants the billed tier and defers the pending change when the invoice billed the old tier", async () => {
		// Repro of a production incident: the MAX cycle's renewal invoice was
		// drafted (at the MAX price) at the period boundary, the first charge
		// attempt failed, and the customer then scheduled a max→pro downgrade.
		// The price swap doesn't touch the already-finalized invoice, so when the
		// retry succeeded days later the customer had paid the MAX price — but
		// the handler granted the pending PRO allotment. The renewal must follow
		// the invoice: grant MAX and keep the downgrade pending for the next
		// cycle (whose invoice bills the swapped PRO price).
		vi.stubEnv("STRIPE_DEV_PLAN_MAX_PRICE_ID", "price_test_max");
		try {
			await db.insert(tables.organization).values({
				id: ORG_ID,
				name: "Acme Co",
				billingEmail: "billing@acme.test",
				devPlan: "max",
				devPlanPendingTier: "pro",
				devPlanCreditsLimit: "537",
				devPlanCreditsUsed: "400",
				devPlanStripeSubscriptionId: SUB_ID,
				devPlanCancelled: false,
			});

			await handleInvoicePaymentSucceeded(
				makeInvoiceEvent({
					billingReason: "subscription_cycle",
					amountPaid: 17900,
					invoiceId: "in_cycle_billed_old_tier_001",
					priceId: "price_test_max",
				}),
			);

			const org = await db.query.organization.findFirst({
				where: { id: { eq: ORG_ID } },
			});
			// 137 of the max cycle is unused, under max's carry-over cap.
			expect(org?.devPlan).toBe("max");
			expect(org?.devPlanPendingTier).toBe("pro");
			expect(org?.devPlanCreditsUsed).toBe("0");
			expect(org?.devPlanCreditsLimit).toBe(withCarryOver("max", 137));

			const txns = await db.query.transaction.findMany({
				where: { organizationId: { eq: ORG_ID } },
			});
			expect(txns).toHaveLength(1);
			expect(txns[0].type).toBe("dev_plan_renewal");
			expect(txns[0].creditAmount).toBe(withCarryOver("max", 137));
			expect(txns[0].description).toBe("Dev Plan MAX renewed");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("applies the pending change when the invoice billed the new tier", async () => {
		// The normal scheduled-downgrade flow: the price swap landed before the
		// renewal invoice was drafted, so the invoice bills the new (pro) price
		// and the pending change applies and clears.
		vi.stubEnv("STRIPE_DEV_PLAN_PRO_PRICE_ID", "price_test_pro");
		try {
			await db.insert(tables.organization).values({
				id: ORG_ID,
				name: "Acme Co",
				billingEmail: "billing@acme.test",
				devPlan: "max",
				devPlanPendingTier: "pro",
				devPlanCreditsLimit: "537",
				devPlanCreditsUsed: "400",
				devPlanStripeSubscriptionId: SUB_ID,
				devPlanCancelled: false,
			});

			await handleInvoicePaymentSucceeded(
				makeInvoiceEvent({
					billingReason: "subscription_cycle",
					amountPaid: 7900,
					invoiceId: "in_cycle_billed_new_tier_001",
					priceId: "price_test_pro",
				}),
			);

			const org = await db.query.organization.findFirst({
				where: { id: { eq: ORG_ID } },
			});
			// 137 of the max cycle is unused, more than half of pro's allotment.
			expect(org?.devPlan).toBe("pro");
			expect(org?.devPlanPendingTier).toBeNull();
			expect(org?.devPlanCreditsLimit).toBe(withCappedCarryOver("pro"));

			const txns = await db.query.transaction.findMany({
				where: { organizationId: { eq: ORG_ID } },
			});
			expect(txns).toHaveLength(1);
			expect(txns[0].creditAmount).toBe(withCappedCarryOver("pro"));
			expect(txns[0].description).toBe("Dev Plan PRO renewed");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("emails an invoice on renewal, falling back to the org's own billing email when no default org exists", async () => {
		await seedUsedDevPlanOrg();

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_email_001",
			}),
		);

		expect(sendEmailMock).toHaveBeenCalledTimes(1);
		const call = sendEmailMock.mock.calls[0][0];
		expect(call.to).toBe("billing@acme.test");
		expect(call.subject).toContain("Invoice");
		expect(call.attachments?.[0]?.filename).toMatch(/\.pdf$/);
	});

	test("addresses the renewal invoice to the default org's billing email when not overridden", async () => {
		const [owner] = await db
			.insert(tables.user)
			.values({ email: "owner@acme.test" })
			.returning();

		const [defaultOrg] = await db
			.insert(tables.organization)
			.values({
				name: "Acme Default",
				kind: "default",
				billingEmail: "default-billing@acme.test",
				billingCompany: "Acme Inc",
			})
			.returning();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme DevPass",
			kind: "devpass",
			billingEmail: "devpass@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "150",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
			devPlanBillingOverride: false,
		});

		await db.insert(tables.userOrganization).values([
			{ userId: owner.id, organizationId: defaultOrg.id, role: "owner" },
			{ userId: owner.id, organizationId: ORG_ID, role: "owner" },
		]);

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_email_002",
			}),
		);

		expect(sendEmailMock).toHaveBeenCalledTimes(1);
		expect(sendEmailMock.mock.calls[0][0].to).toBe("default-billing@acme.test");
	});

	test("records the new period end as the renewal date on a cycle renewal", async () => {
		await seedUsedDevPlanOrg();
		await db
			.update(tables.organization)
			.set({
				subscriptionPaymentStatus: "past_due",
			})
			.where(eq(tables.organization.id, ORG_ID));

		const periodEnd = Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS;
		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_period_001",
				periodEnd,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanExpiresAt?.getTime()).toBe(periodEnd * 1000);
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});

	test("resets to a fresh new-tier cycle on a tier-change invoice (webhook fallback)", async () => {
		// The change-tier endpoint normally resets state synchronously; this exercises
		// the webhook fallback when that process died after Stripe collected payment.
		// An upgrade invoice (`subscription_update`) starts a brand-new cycle: usage
		// zeroes and the limit becomes the new tier's full allowance plus the
		// unused remainder of the replaced cycle (237 - 150 = 87) rolled over. The
		// target tier is read from the subscription metadata the update set.
		const upgradedLimit = String(getDevPlanCreditsLimit("max") + 87);
		await seedUsedDevPlanOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: { devPlan: "max" },
		});

		const periodEnd = Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS;
		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_update",
				amountPaid: 17900,
				invoiceId: "in_upgrade_001",
				periodEnd,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("max");
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(upgradedLimit);
		expect(org?.devPlanExpiresAt?.getTime()).toBe(periodEnd * 1000);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_upgrade");
		expect(txns[0].creditAmount).toBe(upgradedLimit);
		expect(txns[0].amount).toBe("179");
		expect(txns[0].stripeInvoiceId).toBe("in_upgrade_001");
	});

	test("does not reset credits or apply a pending downgrade on a stale renewal invoice", async () => {
		// Repro of a production incident: the old cycle's renewal invoice was
		// drafted at the period boundary but only charged ~1h later — AFTER the
		// customer had upgraded to pro (re-anchoring the billing cycle) and
		// scheduled a downgrade back to lite. The stale charge must not wipe the
		// freshly purchased pro allowance nor apply the pending downgrade early.
		const nowSeconds = Math.floor(Date.now() / 1000);
		const thirtyDaysSeconds = 30 * 86400;
		const upgradedExpiry = new Date((nowSeconds + thirtyDaysSeconds) * 1000);
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanPendingTier: "lite",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "10",
			devPlanExpiresAt: upgradedExpiry,
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		// The stale invoice's period ends 40 minutes before the re-anchored
		// cycle's expiry (the upgrade happened 40 minutes after the old period
		// boundary).
		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 2900,
				invoiceId: "in_cycle_stale_001",
				periodEnd: nowSeconds + thirtyDaysSeconds - 2400,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("pro");
		expect(org?.devPlanPendingTier).toBe("lite");
		expect(org?.devPlanCreditsUsed).toBe("10");
		expect(org?.devPlanCreditsLimit).toBe("237");
		expect(org?.devPlanExpiresAt?.getTime()).toBe(upgradedExpiry.getTime());

		// The charge is still recorded for the audit trail (it is a refund
		// candidate), but grants no credits.
		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_renewal");
		expect(txns[0].amount).toBe("29");
		expect(txns[0].creditAmount).toBeNull();
		expect(txns[0].description).toContain("superseded");

		// No renewal invoice email claiming fresh credits were granted.
		expect(sendEmailMock).not.toHaveBeenCalled();
	});

	test("still applies the renewal when the invoice period matches the stored expiry", async () => {
		// At a normal renewal the `customer.subscription.updated` event can land
		// first and stamp the org's expiry to the new period end. An invoice whose
		// period matches the stored expiry IS the current cycle's renewal and must
		// reset credits as usual.
		const periodEnd = Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS;
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "150",
			devPlanExpiresAt: new Date(periodEnd * 1000),
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_cycle_current_001",
				periodEnd,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(withCappedCarryOver("pro"));
	});

	test("skips processing an invoice that was already recorded", async () => {
		await seedUsedDevPlanOrg();
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			stripeInvoiceId: "in_dup_001",
			status: "completed",
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 7900,
				invoiceId: "in_dup_001",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsUsed).toBe("150");

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
	});
});

describe("handleInvoicePaymentSucceeded — chat plan upgrade invoice", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function seedChatPlanOrg(opts: {
		chatPlan: "starter" | "plus" | "pro";
		creditsLimit: string;
		creditsUsed: string;
	}) {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			chatPlan: opts.chatPlan,
			chatPlanCreditsLimit: opts.creditsLimit,
			chatPlanCreditsUsed: opts.creditsUsed,
			chatPlanStripeSubscriptionId: SUB_ID,
		});
	}

	test("a duplicate renewal delivery that races past the invoice guard is a no-op", async () => {
		await seedChatPlanOrg({
			chatPlan: "plus",
			creditsLimit: "47.5",
			creditsUsed: "30",
		});
		const renewal = () =>
			handleInvoicePaymentSucceeded(
				makeInvoiceEvent({
					billingReason: "subscription_cycle",
					amountPaid: 1900,
					invoiceId: "in_chat_cycle_dup",
				}),
			);

		await renewal();
		await db
			.update(tables.organization)
			.set({ chatPlanCreditsUsed: "5" })
			.where(eq(tables.organization.id, ORG_ID));
		sendEmailMock.mockClear();

		const guardSpy = vi
			.spyOn(db.query.transaction, "findFirst")
			.mockResolvedValueOnce(undefined);
		try {
			await expect(renewal()).resolves.toBeUndefined();
		} finally {
			guardSpy.mockRestore();
		}

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.chatPlanCreditsUsed).toBe("5");
		expect(sendEmailMock).not.toHaveBeenCalled();
		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("chat_plan_renewal");
	});

	test("leaves credits untouched when the endpoint already applied the upgrade", async () => {
		// Normal flow: the change-tier endpoint already flipped the org to the new
		// tier and reset the cycle before this webhook arrived. Usage consumed
		// since then must not be re-zeroed.
		await seedChatPlanOrg({
			chatPlan: "plus",
			creditsLimit: "47.5",
			creditsUsed: "12",
		});
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: { chatPlan: "plus" },
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_update",
				amountPaid: 1900,
				invoiceId: "in_chat_upgrade_applied",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.chatPlan).toBe("plus");
		expect(org?.chatPlanCreditsUsed).toBe("12");
		expect(org?.chatPlanCreditsLimit).toBe("47.5");

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("chat_plan_upgrade");
		expect(txns[0].amount).toBe("19");
		expect(txns[0].creditAmount).toBe("47.5");
		expect(txns[0].description).toBe("Lounge PLUS membership upgrade");
	});

	test("resets to a fresh new-tier cycle when the endpoint never completed (webhook fallback)", async () => {
		// Crash window: Stripe collected the full new-tier charge but the endpoint
		// died before updating the org. The webhook must reproduce the fresh-cycle
		// reset — full new allowance, usage zeroed. The old cycle's unused credits
		// (18 - 10 = 8 here) are discarded, not rolled over into the new limit.
		await seedChatPlanOrg({
			chatPlan: "starter",
			creditsLimit: "18",
			creditsUsed: "10",
		});
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: { chatPlan: "plus" },
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_update",
				amountPaid: 1900,
				invoiceId: "in_chat_upgrade_fallback",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.chatPlan).toBe("plus");
		expect(org?.chatPlanCreditsUsed).toBe("0");
		expect(org?.chatPlanCreditsLimit).toBe("47.5");
		expect(org?.chatPlanBillingCycleStart).not.toBeNull();

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("chat_plan_upgrade");
		expect(txns[0].creditAmount).toBe("47.5");
		expect(txns[0].description).toBe("Lounge PLUS membership upgrade");
	});

	test("does not re-apply the reset on a Stripe retry of the same invoice", async () => {
		await seedChatPlanOrg({
			chatPlan: "starter",
			creditsLimit: "18",
			creditsUsed: "10",
		});
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: { chatPlan: "plus" },
		});

		const event = makeInvoiceEvent({
			billingReason: "subscription_update",
			amountPaid: 1900,
			invoiceId: "in_chat_upgrade_retry",
		});
		await handleInvoicePaymentSucceeded(event);

		// Usage accrues on the fresh cycle before the retry lands.
		await db
			.update(tables.organization)
			.set({ chatPlanCreditsUsed: "5" })
			.where(eq(tables.organization.id, ORG_ID));

		await handleInvoicePaymentSucceeded(event);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.chatPlanCreditsUsed).toBe("5");

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
	});

	test("advances the chat renewal date only after payment", async () => {
		await seedChatPlanOrg({
			chatPlan: "starter",
			creditsLimit: "10",
			creditsUsed: "10",
		});
		await db
			.update(tables.organization)
			.set({
				chatPlanExpiresAt: new Date(Date.now() - 60_000),
				subscriptionPaymentStatus: "past_due",
			})
			.where(eq(tables.organization.id, ORG_ID));

		const periodEnd = Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS;
		stripeMock.subscriptions.retrieve.mockResolvedValueOnce({
			id: SUB_ID,
			metadata: { chatPlan: "starter" },
		});
		const watch = await watchCreditChanges(ORG_ID, AbortSignal.timeout(3000));
		try {
			await handleInvoicePaymentSucceeded(
				makeInvoiceEvent({
					billingReason: "subscription_cycle",
					amountPaid: 900,
					invoiceId: "in_chat_renewal_paid",
					periodEnd,
				}),
			);
			expect(await watch.changed).toBe(true);
		} finally {
			watch.close();
		}

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.chatPlanExpiresAt?.getTime()).toBe(periodEnd * 1000);
		expect(org?.subscriptionPaymentStatus).toBe("current");
		expect(org?.chatPlanCreditsUsed).toBe("0");
		expect(org?.chatPlanCreditsLimit).toBe("18");
	});
});

describe("handleInvoicePaymentSucceeded — initial chat plan invoice", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function seedUnactivatedChatOrg() {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			kind: "chat",
		});
	}

	test("leaves the first invoice to checkout.session.completed instead of recording a Pro subscription", async () => {
		// Webhook ordering race: the first invoice of a new Lounge membership can
		// land before the checkout session that activates the chat plan, so none of
		// the org's chat fields point at the subscription yet. Recording a
		// `subscription_start` row here would make the checkout handler skip its
		// `chat_plan_start` insert (same invoice id), and `subscription_start` is
		// not a self-refund candidate — the member would never get a Refund button.
		await seedUnactivatedChatOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: {
				organizationId: ORG_ID,
				subscriptionType: "chat_plan",
				chatPlan: "plus",
			},
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_create",
				amountPaid: 1900,
				invoiceId: "in_chat_initial_race",
			}),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.plan).toBe("free");
		expect(org?.chatPlan).toBe("none");
		expect(sendEmailMock).not.toHaveBeenCalled();
	});

	test("never flips a non-default org to the Pro plan", async () => {
		// Even without chat-plan metadata, a subscription invoice for a chat or
		// devpass org is not a Pro subscription: those orgs use their own plan
		// fields.
		await seedUnactivatedChatOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: {},
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_create",
				amountPaid: 1900,
				invoiceId: "in_chat_initial_no_metadata",
			}),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.plan).toBe("free");
	});
});

function makeCreatedEvent(
	status: Stripe.Subscription.Status,
): Stripe.CustomerSubscriptionCreatedEvent {
	return {
		id: "evt_test_created",
		type: "customer.subscription.created",
		data: {
			object: {
				id: SUB_ID,
				customer: "cus_test_created",
				status,
				metadata: { organizationId: ORG_ID },
				items: { data: [] },
			},
		},
	} as unknown as Stripe.CustomerSubscriptionCreatedEvent;
}

describe("handleSubscriptionCreated — Pro payment state", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function seedFreeOrg() {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			plan: "free",
		});
	}

	test("records an incomplete subscription as past due", async () => {
		// An invoice.payment_failed that raced ahead of this handler was skipped
		// by its active-subscription guard, so clearing unconditionally here would
		// leave a failed subscription showing as healthy indefinitely.
		await seedFreeOrg();

		await handleSubscriptionCreated(makeCreatedEvent("incomplete"));

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.plan).toBe("pro");
		expect(org?.subscriptionPaymentStatus).toBe("past_due");
	});

	test("records an active subscription as current", async () => {
		await seedFreeOrg();

		await handleSubscriptionCreated(makeCreatedEvent("active"));

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.plan).toBe("pro");
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});

	test("leaves a checkout-recorded subscription's payment state alone", async () => {
		// checkout.session.completed already recorded this subscription and its
		// first invoice (so invoice.payment_succeeded is deduped). A late
		// `incomplete` created event must not flip the paid org to past_due.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			plan: "pro",
			stripeSubscriptionId: SUB_ID,
			subscriptionPaymentStatus: "current",
		});

		await handleSubscriptionCreated(makeCreatedEvent("incomplete"));

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});
});

describe("handleInvoicePaymentSucceeded — superseded Pro subscription", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
		stripeMock.subscriptions.retrieve.mockReset();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("ignores a paid invoice from a superseded Pro subscription", async () => {
		// Org resolution finds the org by customer/metadata regardless of which
		// subscription billed, so without an id check a stale invoice would drag
		// the active subscription's paid-through date backwards.
		const activeThrough = new Date(Date.now() + MS_IN_TWO_WEEKS);
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: {},
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			plan: "pro",
			stripeSubscriptionId: "sub_active_pro",
			planExpiresAt: activeThrough,
			subscriptionPaymentStatus: "past_due",
		});

		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 5000,
				invoiceId: "in_stale_pro",
				periodEnd: Math.floor(Date.now() / 1000) - SECONDS_IN_TWO_WEEKS,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.planExpiresAt?.getTime()).toBe(activeThrough.getTime());
		expect(org?.subscriptionPaymentStatus).toBe("past_due");

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);
	});

	test("still applies an invoice for the active Pro subscription", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUB_ID,
			metadata: {},
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			plan: "pro",
			stripeSubscriptionId: SUB_ID,
			subscriptionPaymentStatus: "past_due",
		});

		const periodEnd = Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS;
		await handleInvoicePaymentSucceeded(
			makeInvoiceEvent({
				billingReason: "subscription_cycle",
				amountPaid: 5000,
				invoiceId: "in_active_pro",
				periodEnd,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.planExpiresAt?.getTime()).toBe(periodEnd * 1000);
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});
});

describe("handleSubscriptionUpdated — payment state", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
		stripeMock.subscriptions.retrieve.mockReset();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("does NOT raise a prorated limit on a routine active update (tier change)", async () => {
		// Mirrors the subscription.updated event Stripe emits right after a
		// mid-cycle upgrade: the org is active with a prorated
		// limit below the tier cap. The limit must stay put.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "max",
			devPlanCreditsLimit: "312",
			devPlanCreditsUsed: "0",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false, status: "active" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsLimit).toBe("312");
	});

	test("marks a past-due update without changing paid credits", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({ status: "past_due" });
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "max",
			devPlanCreditsLimit: "312",
			devPlanCreditsUsed: "90",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false, status: "past_due" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsLimit).toBe("312");
		expect(org?.subscriptionPaymentStatus).toBe("past_due");
	});

	test("does not advance the renewal date before payment succeeds", async () => {
		const paidThrough = new Date(Date.now() - 60_000);
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "50",
			devPlanExpiresAt: paidThrough,
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({
				cancelAtPeriodEnd: false,
				status: "active",
				currentPeriodEnd: Math.floor(Date.now() / 1000) + SECONDS_IN_TWO_WEEKS,
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanExpiresAt?.getTime()).toBe(paidThrough.getTime());
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});

	test("keeps a renewal date a concurrent paid renewal advanced", async () => {
		const renewedThrough = new Date("2099-01-01T00:00:00.000Z");
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "50",
			devPlanExpiresAt: new Date(Date.now() - 60_000),
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
			subscriptionPaymentStatus: "past_due",
		});
		// The recovery check is where invoice.payment_succeeded lands in between.
		stripeMock.subscriptions.retrieve.mockImplementation(async () => {
			await db
				.update(tables.organization)
				.set({ devPlanExpiresAt: renewedThrough })
				.where(eq(tables.organization.id, ORG_ID));
			return { status: "active" };
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false, status: "active" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanExpiresAt?.getTime()).toBe(renewedThrough.getTime());
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});

	test("ignores a delayed past_due update after payment recovered", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({ status: "active" });
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "50",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
			subscriptionPaymentStatus: "current",
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false, status: "past_due" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionPaymentStatus).toBe("current");
	});

	test("clears past_due once Stripe reports the subscription active again", async () => {
		// Voiding the failed renewal (or marking it uncollectible) returns the
		// subscription to active without an invoice.paid, so this is the only
		// way back to current in that case.
		stripeMock.subscriptions.retrieve.mockResolvedValue({ status: "active" });
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "50",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
			subscriptionPaymentStatus: "past_due",
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false, status: "active" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionPaymentStatus).toBe("current");
		expect(org?.devPlanCreditsUsed).toBe("50");
	});

	test("keeps past_due when a stale active update arrives but Stripe still reports past_due", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({ status: "past_due" });
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "50",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
			subscriptionPaymentStatus: "past_due",
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({ cancelAtPeriodEnd: false, status: "active" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionPaymentStatus).toBe("past_due");
	});

	test("does not mutate state when a superseded subscription expires", async () => {
		// Repro of the production incident: the customer's first DevPass checkout
		// attempt failed and its incomplete subscription later flipped to
		// `incomplete_expired`. Their *active* subscription is a different id. The
		// stale expiry event must not mutate the healthy plan.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanCreditsUsed: "19.67",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({
				cancelAtPeriodEnd: false,
				status: "incomplete_expired",
				subscriptionId: "sub_stale_first_attempt",
				metadata: {
					organizationId: ORG_ID,
					subscriptionType: "dev_plan",
				},
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsLimit).toBe("237");
		// The stale event must not touch the active subscription's expiry/cancel
		// flags either.
		expect(org?.devPlanCancelled).toBe(false);
	});

	test("does not mark an org without an active plan past due", async () => {
		// A churned org (or one that abandoned its first checkout) has no active
		// subscription id for the superseded-id guard to compare against, so the
		// abandoned subscription's `incomplete_expired` reaches the payment-state
		// update. It must not leave an org with no plan past due.
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			status: "incomplete_expired",
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "none",
			devPlanStripeSubscriptionId: null,
			subscriptionPaymentStatus: "current",
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({
				cancelAtPeriodEnd: false,
				status: "incomplete_expired",
				subscriptionId: "sub_abandoned_checkout",
				metadata: {
					organizationId: ORG_ID,
					subscriptionType: "dev_plan",
				},
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionPaymentStatus).toBe("current");
		expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
	});

	test("ignores a failed update from a superseded Pro subscription", async () => {
		const paidThroughMs = SECONDS_IN_TWO_WEEKS * 1000;
		const paidThrough = new Date(Date.now() + paidThroughMs);
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Pro Co",
			billingEmail: "billing@proco.test",
			plan: "pro",
			stripeSubscriptionId: SUB_ID,
			planExpiresAt: paidThrough,
			subscriptionCancelled: false,
			subscriptionPaymentStatus: "current",
		});

		await handleSubscriptionUpdated(
			makeUpdatedEvent({
				cancelAtPeriodEnd: false,
				status: "past_due",
				subscriptionId: "sub_superseded_pro",
				metadata: { organizationId: ORG_ID },
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.subscriptionPaymentStatus).toBe("current");
		expect(org?.subscriptionCancelled).toBe(false);
		expect(org?.planExpiresAt?.getTime()).toBe(paidThrough.getTime());
		expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
	});
});

function makeDeletedEvent(overrides?: {
	subscriptionId?: string;
	metadata?: Record<string, string>;
}): Stripe.CustomerSubscriptionDeletedEvent {
	return {
		id: "evt_test_deleted",
		type: "customer.subscription.deleted",
		data: {
			object: {
				id: overrides?.subscriptionId ?? SUB_ID,
				customer: "cus_test_feedback",
				status: "canceled",
				metadata: overrides?.metadata ?? {
					organizationId: ORG_ID,
					subscriptionType: "dev_plan",
				},
				items: { data: [] },
			},
		},
	} as unknown as Stripe.CustomerSubscriptionDeletedEvent;
}

describe("handleSubscriptionDeleted — superseded subscription", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("ignores deletion of a superseded dev-plan subscription", async () => {
		// Repro of the production incident: the customer cancelled their old plan
		// at period end, then started a NEW Lite plan before the old period
		// elapsed. Stripe's deletion event for the old subscription arrived hours
		// after the new checkout and wiped the fresh plan back to `none`.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "lite",
			devPlanCreditsLimit: "87",
			devPlanCreditsUsed: "0",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: false,
		});

		await handleSubscriptionDeleted(
			makeDeletedEvent({ subscriptionId: "sub_old_cancelled_plan" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanCreditsLimit).toBe("87");
		expect(org?.devPlanStripeSubscriptionId).toBe(SUB_ID);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);
		expect(sendEmailMock).not.toHaveBeenCalled();
	});

	test("still ends the dev plan when the active subscription is deleted", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			devPlan: "lite",
			devPlanCreditsLimit: "87",
			devPlanCreditsUsed: "10",
			devPlanStripeSubscriptionId: SUB_ID,
			devPlanCancelled: true,
		});

		await handleSubscriptionDeleted(makeDeletedEvent());

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("none");
		expect(org?.devPlanStripeSubscriptionId).toBeNull();
		expect(org?.devPlanCreditsLimit).toBe("0");

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("dev_plan_end");
	});
});

function makeFailedPaymentIntentEvent(overrides: {
	amount: number;
	metadata: Record<string, string>;
	id?: string;
	error?: { message: string; code?: string; decline_code?: string };
}): Stripe.PaymentIntentPaymentFailedEvent {
	return {
		id: "evt_test_pi_failed",
		type: "payment_intent.payment_failed",
		data: {
			object: {
				id: overrides.id ?? "pi_test_failed_001",
				customer: "cus_test_pi_failed",
				amount: overrides.amount,
				currency: "usd",
				metadata: overrides.metadata,
				last_payment_error: overrides.error ?? {
					message: "Your card was declined.",
					code: "card_declined",
					decline_code: "generic_decline",
				},
			},
		},
	} as unknown as Stripe.PaymentIntentPaymentFailedEvent;
}

describe("handlePaymentIntentFailed — dunning email links", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
		stripeMock.invoicePayments.list.mockReset();
		stripeMock.invoices.retrieve.mockReset();
		vi.stubEnv("CODE_URL", "https://code.test");
		vi.stubEnv("UI_URL", "https://ui.test");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	function sentHtml(): string {
		expect(sendEmailMock).toHaveBeenCalledTimes(1);
		return sendEmailMock.mock.calls[0][0].html ?? "";
	}

	test("sends DevPass customers to the DevPass billing page", async () => {
		await seedDevPlanOrg({ kind: "devpass" });

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 7900,
				metadata: { organizationId: ORG_ID },
			}),
		);

		const html = sentHtml();
		expect(html).toContain('href="https://code.test/dashboard/billing"');
		expect(html).toContain("Update Payment Method");
		expect(html).not.toContain("settings/org/billing");
		expect(stripeMock.invoicePayments.list).not.toHaveBeenCalled();
	});

	test("sends team organizations to their own billing page", async () => {
		await seedDevPlanOrg({ kind: "default" });

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 5000,
				metadata: { organizationId: ORG_ID },
			}),
		);

		expect(sentHtml()).toContain(
			`href="https://ui.test/dashboard/${ORG_ID}/org/billing"`,
		);
	});

	test("links the hosted invoice when the bank requires authentication", async () => {
		await seedDevPlanOrg({ kind: "devpass" });
		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_test_renewal" }],
		});
		stripeMock.invoices.retrieve.mockResolvedValue({
			id: "in_test_renewal",
			hosted_invoice_url: "https://invoice.stripe.com/i/test_renewal",
		});

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 7900,
				metadata: { organizationId: ORG_ID },
				error: {
					message:
						"Your card was declined. This transaction requires authentication.",
					code: "authentication_required",
				},
			}),
		);

		const html = sentHtml();
		expect(html).toContain('href="https://invoice.stripe.com/i/test_renewal"');
		expect(html).toContain("Complete Payment");
		expect(html).toContain("https://code.test/dashboard/billing");
		expect(html).toContain("asked to verify this payment");
		expect(stripeMock.invoices.retrieve).toHaveBeenCalledWith(
			"in_test_renewal",
		);
	});

	test("still emails when the hosted invoice cannot be resolved", async () => {
		await seedDevPlanOrg({ kind: "devpass" });
		stripeMock.invoicePayments.list.mockRejectedValue(
			new Error("stripe unavailable"),
		);

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 7900,
				metadata: { organizationId: ORG_ID },
				error: {
					message: "Your card was declined.",
					code: "authentication_required",
				},
			}),
		);

		const html = sentHtml();
		expect(html).toContain('href="https://code.test/dashboard/billing"');
		expect(html).not.toContain("invoice.stripe.com");
	});
});

describe("DevPass renewal atomicity", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
		await seedDevPlanOrg({ kind: "devpass" });
		await db
			.update(tables.organization)
			.set({
				credits: "100",
				devPlanCreditsUsed: "150",
				devPlanPremiumCreditsUsed: "25",
				devPlanDailyCreditsUsed: "9",
				devPlanIncludedResetPassesUsed: 1,
				subscriptionPaymentStatus: "past_due",
			})
			.where(eq(tables.organization.id, ORG_ID));
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("concurrent paired deliveries commit one reset and one email", async () => {
		await db.insert(tables.organization).values({
			id: "test-other-devpass",
			name: "Other Test Organization",
			billingEmail: "other@example.com",
			kind: "devpass",
			devPlan: "pro",
			devPlanCreditsUsed: "17",
			devPlanStripeSubscriptionId: "sub_test_other",
		});
		let release!: () => void;
		const bothRead = new Promise<void>((resolve) => {
			release = resolve;
		});
		let arrivals = 0;
		const findFirst = db.query.transaction.findFirst.bind(db.query.transaction);
		const readBeforeInsert: typeof db.query.transaction.findFirst = (
			config,
		) => {
			const query = findFirst(config);
			const execute = query.execute.bind(query);
			vi.spyOn(query, "execute").mockImplementationOnce(async () => {
				const result = await execute();
				if (++arrivals === 2) {
					release();
				}
				await bothRead;
				return result;
			});
			return query;
		};
		const guard = vi
			.spyOn(db.query.transaction, "findFirst")
			.mockImplementationOnce(readBeforeInsert)
			.mockImplementationOnce(readBeforeInsert);
		const event = makeInvoiceEvent({
			billingReason: "subscription_cycle",
			amountPaid: 7900,
			invoiceId: "in_atomic_concurrent",
		});
		try {
			const results = await Promise.allSettled([
				handleInvoicePaymentSucceeded(event),
				handleInvoicePaymentSucceeded(event),
			]);
			expect(results.map((result) => result.status)).toEqual([
				"fulfilled",
				"fulfilled",
			]);
		} finally {
			guard.mockRestore();
		}
		const rows = await db.query.transaction.findMany({
			where: { stripeInvoiceId: { eq: event.data.object.id } },
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].organizationId).toBe(ORG_ID);
		expect(rows[0].creditAmount).toBe(PRO_ALLOTMENT);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org).toMatchObject({
			credits: "100",
			devPlanCreditsUsed: "0",
			devPlanPremiumCreditsUsed: "0",
			devPlanDailyCreditsUsed: "0",
			devPlanDayStart: null,
			devPlanIncludedResetPassesUsed: 0,
			subscriptionPaymentStatus: "current",
		});
		expect(sendEmailMock).toHaveBeenCalledTimes(1);
		const other = await db.query.organization.findFirst({
			where: { id: { eq: "test-other-devpass" } },
		});
		expect(other?.devPlanCreditsUsed).toBe("17");
	});

	test("a rejected reset rolls back its invoice marker and remains retryable", async () => {
		const event = makeInvoiceEvent({
			billingReason: "subscription_cycle",
			amountPaid: 7900,
			invoiceId: "in_atomic_retry",
		});
		await db.execute(
			sql`ALTER TABLE organization ADD CONSTRAINT test_dev_plan_renewal_failure CHECK (id <> 'test-org-feedback' OR dev_plan_credits_used <> '0') NOT VALID`,
		);
		try {
			await expect(handleInvoicePaymentSucceeded(event)).rejects.toThrow();
			expect(
				await db.query.transaction.findFirst({
					where: { stripeInvoiceId: { eq: event.data.object.id } },
				}),
			).toBeUndefined();
			const org = await db.query.organization.findFirst({
				where: { id: { eq: ORG_ID } },
			});
			expect(org).toMatchObject({
				devPlanCreditsUsed: "150",
				devPlanPremiumCreditsUsed: "25",
				devPlanDailyCreditsUsed: "9",
				subscriptionPaymentStatus: "past_due",
			});
			expect(sendEmailMock).not.toHaveBeenCalled();
		} finally {
			await db.execute(
				sql`ALTER TABLE organization DROP CONSTRAINT test_dev_plan_renewal_failure`,
			);
		}
		await handleInvoicePaymentSucceeded(event);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(
			await db.query.transaction.findMany({
				where: { stripeInvoiceId: { eq: event.data.object.id } },
			}),
		).toHaveLength(1);
		expect(sendEmailMock).toHaveBeenCalledTimes(1);
	});
});

describe("DevPass renewal webhook", () => {
	test("signed paired invoice events preserve usage after the first reset", async () => {
		await deleteAll();
		await seedDevPlanOrg({ kind: "devpass" });
		sendEmailMock.mockClear();
		const secret = "local-renewal-webhook-fixture";
		const previousSecret = process.env.STRIPE_WEBHOOK_SECRET;
		process.env.STRIPE_WEBHOOK_SECRET = secret;
		const signer = new Stripe(["sk", "test", "renewal"].join("_"));
		const verify = vi
			.spyOn(stripeMock.webhooks, "constructEvent")
			.mockImplementation((payload, header, webhookSecret) =>
				signer.webhooks.constructEvent(payload, header, webhookSecret),
			);
		const event = makeInvoiceEvent({
			billingReason: "subscription_cycle",
			amountPaid: 7900,
			invoiceId: "in_signed_renewal",
		});
		try {
			for (const type of ["invoice.payment_succeeded", "invoice.paid"]) {
				const payload = JSON.stringify({ ...event, type });
				const signature = signer.webhooks.generateTestHeaderString({
					payload,
					secret,
				});
				const response = await stripeRoutes.request("/webhook", {
					method: "POST",
					headers: { "stripe-signature": signature },
					body: payload,
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ received: true });
				const org = await db.query.organization.findFirst({
					where: { id: { eq: ORG_ID } },
				});
				expect(org?.devPlanCreditsUsed).toBe(
					type === "invoice.paid" ? "2.125" : "0",
				);
				await db
					.update(tables.organization)
					.set({
						devPlanCreditsUsed: sql`${tables.organization.devPlanCreditsUsed} + 2.125`,
					})
					.where(eq(tables.organization.id, ORG_ID));
			}
			expect(
				await db.query.transaction.findMany({
					where: { stripeInvoiceId: { eq: event.data.object.id } },
				}),
			).toHaveLength(1);
			expect(sendEmailMock).toHaveBeenCalledTimes(1);
		} finally {
			verify.mockRestore();
			if (previousSecret === undefined) {
				delete process.env.STRIPE_WEBHOOK_SECRET;
			} else {
				process.env.STRIPE_WEBHOOK_SECRET = previousSecret;
			}
			await deleteAll();
		}
	});
});

describe("handlePaymentIntentFailed — subscription invoice vs credit top-up", () => {
	beforeEach(async () => {
		await deleteAll();
		sendEmailMock.mockClear();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("does not record a credit_topup for a failed subscription invoice payment", async () => {
		await seedDevPlanOrg();

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 7900,
				metadata: {
					organizationId: ORG_ID,
					subscriptionType: "dev_plan",
				},
			}),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);

		// Subscription-failure tracking still runs (count bumped, dunning email).
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.paymentFailureCount).toBe(1);
		expect(sendEmailMock).toHaveBeenCalledTimes(1);
	});

	test("records a credit_topup for a failed manual credit purchase", async () => {
		await seedDevPlanOrg();

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 5150,
				metadata: {
					organizationId: ORG_ID,
					baseAmount: "50",
				},
			}),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].type).toBe("credit_topup");
		expect(txns[0].status).toBe("failed");
		expect(txns[0].creditAmount).toBe("50");
	});

	test("skips dunning for a DevPass off-session attempt that goes on-session next", async () => {
		await seedDevPlanOrg({ kind: "devpass" });

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 2625,
				metadata: {
					organizationId: ORG_ID,
					baseAmount: "25",
					chargeMode: "devpass_off_session",
				},
				error: {
					message: "This payment requires authentication.",
					code: "authentication_required",
				},
			}),
		);

		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(0);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.paymentFailureCount).toBe(0);
		expect(sendEmailMock).not.toHaveBeenCalled();
	});

	test("frees the gate of a DevPass top-up whose bank challenge failed", async () => {
		await seedDevPlanOrg({ kind: "devpass" });
		const marker = `topup_velocity:devpass_gate:${ORG_ID}:attempt-failed-3ds`;
		await redisClient.set(marker, "1", "EX", 600);

		await handlePaymentIntentFailed(
			makeFailedPaymentIntentEvent({
				amount: 2663,
				metadata: {
					organizationId: ORG_ID,
					baseAmount: "25",
					purchaseId: "attempt-failed-3ds",
					chargeMode: "devpass_on_session",
				},
				error: {
					message: "The bank could not authenticate the payment.",
					code: "payment_intent_authentication_failure",
				},
			}),
		);

		expect(await redisClient.exists(marker)).toBe(0);
		// A real failed payment: still recorded for the member and the admins.
		const txns = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txns).toHaveLength(1);
		expect(txns[0].status).toBe("failed");
	});
});

describe("DevPass renewal unrelated conflicts", () => {
	test("a primary-key conflict fails without acknowledging the paid renewal", async () => {
		await deleteAll();
		await seedDevPlanOrg({ kind: "devpass" });
		await db
			.update(tables.organization)
			.set({ devPlanCreditsUsed: "150", subscriptionPaymentStatus: "past_due" })
			.where(eq(tables.organization.id, ORG_ID));
		await db.insert(tables.transaction).values({
			id: "test-renewal-collision",
			organizationId: ORG_ID,
			type: "credit_gift",
		});
		sendEmailMock.mockClear();
		const event = makeInvoiceEvent({
			billingReason: "subscription_cycle",
			amountPaid: 7900,
			invoiceId: "in_unrelated_conflict",
		});
		const id = vi
			.spyOn(
				tables.transaction.id as typeof tables.transaction.id & {
					defaultFn: NonNullable<typeof tables.transaction.id.defaultFn>;
				},
				"defaultFn",
			)
			.mockReturnValueOnce("test-renewal-collision");
		try {
			await expect(handleInvoicePaymentSucceeded(event)).rejects.toMatchObject({
				cause: { code: "23505", constraint: "transaction_pkey" },
			});
			expect(
				await db.query.transaction.findFirst({
					where: { stripeInvoiceId: { eq: event.data.object.id } },
				}),
			).toBeUndefined();
			expect(
				await db.query.organization.findFirst({
					where: { id: { eq: ORG_ID } },
				}),
			).toMatchObject({
				devPlanCreditsUsed: "150",
				subscriptionPaymentStatus: "past_due",
			});
			expect(sendEmailMock).not.toHaveBeenCalled();
			id.mockRestore();
			await handleInvoicePaymentSucceeded(event);
			expect(
				await db.query.transaction.findMany({
					where: { stripeInvoiceId: { eq: event.data.object.id } },
				}),
			).toHaveLength(1);
			expect(
				await db.query.organization.findFirst({
					where: { id: { eq: ORG_ID } },
				}),
			).toMatchObject({
				devPlanCreditsUsed: "0",
				subscriptionPaymentStatus: "current",
			});
			expect(sendEmailMock).toHaveBeenCalledTimes(1);
		} finally {
			id.mockRestore();
			await deleteAll();
		}
	});
});

function makeChargeRefundedEvent(overrides: {
	paymentIntentId: string;
	customer: string;
	refunded?: boolean;
	amount?: number;
}): Stripe.ChargeRefundedEvent {
	return {
		id: "evt_test_charge_refunded",
		type: "charge.refunded",
		data: {
			object: {
				id: "ch_test_refund_001",
				payment_intent: overrides.paymentIntentId,
				customer: overrides.customer,
				// true when the charge is fully refunded; false for a partial refund.
				refunded: overrides.refunded ?? false,
				amount: overrides.amount,
				amount_captured: overrides.amount,
				// Current Stripe API versions omit the invoice link on the charge.
				invoice: null,
			},
		},
	} as unknown as Stripe.ChargeRefundedEvent;
}

describe("handleChargeRefunded — dev plan refund tracking", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await deleteAll();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("records a refund for a dev_plan_start that stored only the invoice id", async () => {
		// The DevPass setup-mode checkout records dev_plan_start with the invoice id
		// but no payment intent, and current Stripe API versions no longer expose the
		// invoice link on the refunded charge. The handler must resolve the invoice
		// from the customer's invoices and still record the refund.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_devpass_refund",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: SUB_ID,
		});
		const [original] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "dev_plan_start",
				amount: "79",
				creditAmount: "237",
				currency: "USD",
				status: "completed",
				stripeInvoiceId: "in_devpass_refund",
				description: "Dev Plan PRO started via Stripe Checkout",
			})
			.returning();

		// No payment-intent match; resolve the invoice by scanning the customer's
		// invoices for the one this payment intent paid.
		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_devpass_refund" }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_devpass_refund", amount: 7900, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_devpass_refund",
				customer: "cus_devpass_refund",
			}),
		);

		const refund = await db.query.transaction.findFirst({
			where: { stripeRefundId: { eq: "re_devpass_refund" } },
		});
		expect(refund?.type).toBe("subscription_refund");
		expect(refund?.amount).toBe("79");
		expect(refund?.relatedTransactionId).toBe(original.id);

		// A dev plan refund is recorded for reporting only; it must not deduct from
		// the org's pay-as-you-go credit balance.
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.credits).toBe("0");
	});

	test("emails the organization a credit note for the refund", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_devpass_refund",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: SUB_ID,
		});
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "79",
			currency: "USD",
			status: "completed",
			stripeInvoiceId: "in_devpass_refund",
		});

		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_devpass_refund" }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_devpass_refund", amount: 7900, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_devpass_refund",
				customer: "cus_devpass_refund",
			}),
		);

		const refund = await db.query.transaction.findFirst({
			where: { stripeRefundId: { eq: "re_devpass_refund" } },
		});
		expect(sendEmailMock).toHaveBeenCalledWith(
			expect.objectContaining({
				to: "billing@acme.test",
				organizationId: ORG_ID,
				subject: `Credit note ${refund?.id} - LLMGateway`,
				html: expect.stringContaining("5–10 business days"),
				attachments: [
					expect.objectContaining({
						filename: `credit-note-${refund?.id}.pdf`,
					}),
				],
			}),
		);
	});

	test("cancels the subscription on a full dev plan refund", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_devpass_refund",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: SUB_ID,
		});
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "79",
			currency: "USD",
			status: "completed",
			stripeInvoiceId: "in_devpass_refund",
		});

		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_devpass_refund" }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_devpass_refund", amount: 7900, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_devpass_refund",
				customer: "cus_devpass_refund",
				refunded: true,
			}),
		);

		expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith(SUB_ID);
	});

	test("does not cancel the subscription on a partial dev plan refund", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_devpass_refund",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: SUB_ID,
		});
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "79",
			currency: "USD",
			status: "completed",
			stripeInvoiceId: "in_devpass_refund",
		});

		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_devpass_refund" }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_devpass_partial", amount: 1000, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_devpass_refund",
				customer: "cus_devpass_refund",
				refunded: false,
			}),
		);

		expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
	});

	test("does not double-record when the same refund is delivered twice", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_devpass_refund",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: SUB_ID,
		});
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "79",
			currency: "USD",
			status: "completed",
			stripeInvoiceId: "in_devpass_refund",
		});

		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_devpass_refund" }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_devpass_refund", amount: 7900, reason: null }],
		});

		const event = makeChargeRefundedEvent({
			paymentIntentId: "pi_devpass_refund",
			customer: "cus_devpass_refund",
		});
		await handleChargeRefunded(event);
		await handleChargeRefunded(event);
		expect(sendEmailMock).toHaveBeenCalledOnce();

		const refunds = await db.query.transaction.findMany({
			where: { stripeRefundId: { eq: "re_devpass_refund" } },
		});
		expect(refunds).toHaveLength(1);
	});

	test("books an earlier partial refund delivered after a later one", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_devpass_refund",
			devPlan: "pro",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: SUB_ID,
		});
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "79",
			currency: "USD",
			status: "completed",
			stripeInvoiceId: "in_devpass_refund",
		});
		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_devpass_refund" }],
		});
		// Stripe lists newest first; the second refund completes the charge.
		stripeMock.refunds.list.mockResolvedValue({
			data: [
				{ id: "re_second", amount: 5900, reason: null, status: "succeeded" },
				{ id: "re_failed", amount: 7900, reason: null, status: "failed" },
				{ id: "re_first", amount: 2000, reason: null, status: "succeeded" },
			],
		});

		// The first refund's delayed event still carries its partial snapshot.
		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_devpass_refund",
				customer: "cus_devpass_refund",
				refunded: false,
				amount: 7900,
			}),
		);
		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_devpass_refund",
				customer: "cus_devpass_refund",
				refunded: true,
				amount: 7900,
			}),
		);

		const refunds = await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "subscription_refund" },
			},
			orderBy: { createdAt: "asc" },
		});
		expect(refunds.map((r) => [r.stripeRefundId, r.amount])).toEqual([
			["re_first", "20"],
			["re_second", "59"],
		]);
		expect(sendEmailMock).toHaveBeenCalledTimes(2);
		expect(stripeMock.subscriptions.cancel).toHaveBeenCalledOnce();
		expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith(SUB_ID);
	});

	test("records a refund for a chat_plan_start that stored only the invoice id", async () => {
		// Chat plan checkout records chat_plan_start with the invoice id but no
		// payment intent, exactly like DevPass. The handler must resolve the invoice
		// and record the refund instead of logging "Original transaction not found".
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_chat_refund",
			chatPlan: "pro",
			chatPlanCreditsLimit: "100",
			chatPlanStripeSubscriptionId: SUB_ID,
		});
		const [original] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "chat_plan_start",
				amount: "20",
				creditAmount: "100",
				currency: "USD",
				status: "completed",
				stripeInvoiceId: "in_chat_refund",
				description: "Chat Plan PRO started via Stripe Checkout",
			})
			.returning();

		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: "in_chat_refund" }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_chat_refund", amount: 2000, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_chat_refund",
				customer: "cus_chat_refund",
			}),
		);

		const refund = await db.query.transaction.findFirst({
			where: { stripeRefundId: { eq: "re_chat_refund" } },
		});
		expect(refund?.type).toBe("subscription_refund");
		expect(refund?.amount).toBe("20");
		expect(refund?.relatedTransactionId).toBe(original.id);

		// Chat plans use virtual plan credits, so the refund must not deduct from the
		// org's pay-as-you-go credit balance.
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.credits).toBe("0");
	});

	test("records a refund for a chat_plan_upgrade paid mid-cycle charge", async () => {
		// A mid-cycle chat plan upgrade is recorded by the invoice.payment_succeeded
		// webhook with the proration invoice's payment intent and invoice id, so a
		// refund of that charge resolves directly by payment intent.
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_chat_upgrade_refund",
			chatPlan: "pro",
			chatPlanCreditsLimit: "100",
			chatPlanStripeSubscriptionId: SUB_ID,
		});
		const [original] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "chat_plan_upgrade",
				amount: "10",
				currency: "USD",
				status: "completed",
				stripeInvoiceId: "in_chat_upgrade",
				stripePaymentIntentId: "pi_chat_upgrade",
				description: "Chat Plan PRO upgrade",
			})
			.returning();

		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_chat_upgrade", amount: 1000, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_chat_upgrade",
				customer: "cus_chat_upgrade_refund",
			}),
		);

		const refund = await db.query.transaction.findFirst({
			where: { stripeRefundId: { eq: "re_chat_upgrade" } },
		});
		expect(refund?.type).toBe("subscription_refund");
		expect(refund?.amount).toBe("10");
		expect(refund?.relatedTransactionId).toBe(original.id);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.credits).toBe("0");
	});

	test("records a credit_topup refund as credit_refund and deducts credits", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_topup_refund",
			credits: "100",
		});
		const [original] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: "50",
				creditAmount: "50",
				currency: "USD",
				status: "completed",
				stripePaymentIntentId: "pi_topup_refund",
			})
			.returning();

		// Partial refund of half the purchase deducts half the credits.
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_topup_refund", amount: 2500, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_topup_refund",
				customer: "cus_topup_refund",
			}),
		);

		const refund = await db.query.transaction.findFirst({
			where: { stripeRefundId: { eq: "re_topup_refund" } },
		});
		expect(refund?.type).toBe("credit_refund");
		expect(refund?.amount).toBe("25");
		expect(refund?.creditAmount).toBe("-25");
		expect(refund?.relatedTransactionId).toBe(original.id);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.credits).toBe("75");
	});
});

describe("webhook route — invalid signature", () => {
	const realStripe = new Stripe("sk_test_dummy");
	const secret = "whsec_test_secret";
	const now = Math.floor(Date.now() / 1000);

	beforeEach(() => {
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", secret);
		// Defer to the real Stripe SDK so its actual errors reach the handler.
		stripeMock.webhooks.constructEvent.mockImplementation(
			(body: string, sig: string, webhookSecret: string) =>
				realStripe.webhooks.constructEvent(body, sig, webhookSecret),
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		stripeMock.webhooks.constructEvent.mockReset();
	});

	// The empty, `v1==` and non-ASCII cases make the SDK throw a plain Error or
	// RangeError rather than StripeSignatureVerificationError.
	test.each([
		"fake_signature",
		`t=${now},v1=abc`,
		`t=${now},v1=`,
		`t=${now},v1`,
		`t=${now},v1==abc`,
		`t=${now},v1=,v1=abc`,
		`t=${now},v1=${"é".repeat(64)}`,
	])("returns 400 and warns for %s", async (header) => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

		const res = await stripeRoutes.request("/webhook", {
			method: "POST",
			headers: { "stripe-signature": header },
			body: JSON.stringify({ type: "checkout.session.completed" }),
		});

		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Invalid signature");
		expect(warnSpy).toHaveBeenCalledWith(
			"Ignoring Stripe webhook with invalid signature",
			expect.objectContaining({ message: expect.any(String) }),
		);
		expect(errorSpy).not.toHaveBeenCalled();
	});

	test("accepts a correctly signed event", async () => {
		const payload = JSON.stringify({
			id: "evt_test_signed",
			type: "test.unhandled",
			data: { object: {} },
		});
		const header = realStripe.webhooks.generateTestHeaderString({
			payload,
			secret,
		});

		const res = await stripeRoutes.request("/webhook", {
			method: "POST",
			headers: { "stripe-signature": header },
			body: payload,
		});

		expect(res.status).toBe(200);
	});
});

describe("handleChargeRefunded — credit top-up after a declined attempt", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await deleteAll();
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("claws back the completed purchase, not the failed attempt", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_topup_retry",
			credits: "150",
		});
		// The declined attempt on the same payment intent records base credits
		// only; the retry that succeeded also granted a first-top-up bonus.
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "credit_topup",
			amount: "103.5",
			creditAmount: "100",
			currency: "USD",
			status: "failed",
			stripePaymentIntentId: "pi_topup_retry",
		});
		const [completed] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: "103.5",
				creditAmount: "150",
				currency: "USD",
				status: "completed",
				stripePaymentIntentId: "pi_topup_retry",
			})
			.returning();
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_topup_retry", amount: 10350, reason: null }],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_topup_retry",
				customer: "cus_topup_retry",
				refunded: true,
			}),
		);

		const refund = await db.query.transaction.findFirst({
			where: { stripeRefundId: { eq: "re_topup_retry" } },
		});
		expect(refund?.relatedTransactionId).toBe(completed.id);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.credits)).toBe(0);
	});

	test("deducts credits for every partial refund not yet booked", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_topup_partial",
			credits: "150",
		});
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "credit_topup",
			amount: "100",
			creditAmount: "100",
			currency: "USD",
			status: "completed",
			stripePaymentIntentId: "pi_topup_partial",
			description: "Credit purchase",
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [
				{ id: "re_topup_b", amount: 3000, reason: null },
				{ id: "re_topup_a", amount: 2000, reason: null },
			],
		});
		const event = makeChargeRefundedEvent({
			paymentIntentId: "pi_topup_partial",
			customer: "cus_topup_partial",
			amount: 10000,
		});

		await handleChargeRefunded(event);
		await handleChargeRefunded(event);

		const refunds = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID }, type: { eq: "credit_refund" } },
		});
		expect(
			refunds.map((r) => [r.stripeRefundId, r.description]).sort(),
		).toEqual([
			["re_topup_a", "Partial refund (20.0%): Credit purchase"],
			["re_topup_b", "Partial refund (30.0%): Credit purchase"],
		]);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.credits)).toBe(100);
	});

	test("skips refunds booked before rows carried a Stripe refund id", async () => {
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_topup_legacy",
			credits: "80",
		});
		const [original] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: "100",
				creditAmount: "100",
				currency: "USD",
				status: "completed",
				stripePaymentIntentId: "pi_topup_legacy",
			})
			.returning();
		const legacyBookedAt = new Date("2026-01-01T00:00:00Z");
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "credit_refund",
			amount: "20",
			creditAmount: "-20",
			currency: "USD",
			status: "completed",
			stripePaymentIntentId: "pi_topup_legacy",
			relatedTransactionId: original.id,
			createdAt: legacyBookedAt,
		});
		const legacySeconds = legacyBookedAt.getTime() / 1000;
		stripeMock.refunds.list.mockResolvedValue({
			data: [
				{
					id: "re_topup_new",
					amount: 3000,
					reason: null,
					created: legacySeconds + 60,
				},
				{
					id: "re_topup_legacy",
					amount: 2000,
					reason: null,
					created: legacySeconds - 5,
				},
			],
		});

		await handleChargeRefunded(
			makeChargeRefundedEvent({
				paymentIntentId: "pi_topup_legacy",
				customer: "cus_topup_legacy",
				amount: 10000,
			}),
		);

		const booked = await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				stripeRefundId: { isNotNull: true },
			},
		});
		expect(booked.map((r) => r.stripeRefundId)).toEqual(["re_topup_new"]);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.credits)).toBe(50);
	});
});
