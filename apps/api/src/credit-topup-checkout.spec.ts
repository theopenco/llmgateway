import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, eq, tables } from "@llmgateway/db";

import { watchCreditChanges } from "./lib/credit-changes.js";
import { stripeRoutes } from "./stripe.js";
import { deleteAll } from "./testing.js";

import type * as PaymentsModule from "./routes/payments.js";
import type * as EmailModule from "./utils/email.js";
import type Stripe from "stripe";

// discord.ts resolves DISCORD_NOTIFICATION_URL at module load, and the webhook
// route needs a live signing secret, so both have to be set before the module
// graph is imported.
const DISCORD_URL = vi.hoisted(() => {
	const url = "https://discord.test/webhook";
	process.env.DISCORD_NOTIFICATION_URL = url;
	process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
	process.env.FIRST_TIME_CREDIT_BONUS_MULTIPLIER = "0";
	delete process.env.STRIPE_WEBHOOK_SECRET_TEST;
	return url;
});

const stripeMock = vi.hoisted(() => ({
	webhooks: { constructEvent: vi.fn() },
	refunds: { list: vi.fn() },
	invoices: { list: vi.fn() },
	invoicePayments: { list: vi.fn() },
	subscriptions: { retrieve: vi.fn(), cancel: vi.fn() },
	paymentIntents: { retrieve: vi.fn() },
	paymentMethods: { retrieve: vi.fn() },
}));

vi.mock("./routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: () => stripeMock,
	};
});

vi.mock("./posthog.js", () => ({
	posthog: {
		capture: vi.fn(),
		groupIdentify: vi.fn(),
	},
}));

vi.mock("./utils/invoice.js", () => ({
	generateAndEmailInvoice: vi.fn(),
}));

vi.mock("./utils/email.js", async (importOriginal) => {
	const original = await importOriginal<typeof EmailModule>();
	return {
		...original,
		sendTransactionalEmail: vi.fn(),
	};
});

const ORG_ID = "org-topup-checkout";
const USER_ID = "user-topup-checkout";
const USER_EMAIL = "buyer@acme.test";
const CUSTOMER_ID = "cus_topup_checkout";
const PAYMENT_INTENT_ID = "pi_topup_checkout";

// $10 of credits plus the 3.5% platform fee the checkout page charges.
const BASE_AMOUNT = 10;
const TOTAL_AMOUNT = 10.35;

const checkoutMetadata: Record<string, string> = {
	organizationId: ORG_ID,
	type: "credit_topup",
	baseAmount: BASE_AMOUNT.toString(),
	platformFee: "0.35",
	internationalFee: "0",
	totalAmount: TOTAL_AMOUNT.toString(),
	userEmail: USER_EMAIL,
	userId: USER_ID,
};

const fetchMock = vi.fn(
	async (_url: string, _init?: { body?: string }) =>
		new Response("{}", { status: 200 }),
);

function checkoutSessionCompletedEvent(
	metadata: Record<string, string> = checkoutMetadata,
): Stripe.Event {
	return {
		id: "evt_checkout_completed",
		type: "checkout.session.completed",
		data: {
			object: {
				id: "cs_topup_checkout",
				mode: "payment",
				customer: CUSTOMER_ID,
				payment_status: "paid",
				payment_intent: PAYMENT_INTENT_ID,
				amount_total: Math.round(TOTAL_AMOUNT * 100),
				currency: "usd",
				subscription: null,
				metadata,
			},
		},
	} as unknown as Stripe.Event;
}

function paymentIntentEvent(
	type: "payment_intent.succeeded" | "payment_intent.payment_failed",
	metadata: Record<string, string>,
): Stripe.Event {
	return {
		id: `evt_${type}`,
		type,
		data: {
			object: {
				id: PAYMENT_INTENT_ID,
				customer: CUSTOMER_ID,
				amount: Math.round(TOTAL_AMOUNT * 100),
				currency: "usd",
				last_payment_error: { message: "Your card was declined." },
				metadata,
			},
		},
	} as unknown as Stripe.Event;
}

async function deliver(event: Stripe.Event) {
	stripeMock.webhooks.constructEvent.mockReturnValue(event);
	const res = await stripeRoutes.request("/webhook", {
		method: "POST",
		headers: { "stripe-signature": "sig" },
		body: JSON.stringify(event),
	});
	expect(res.status).toBe(200);
}

function discordNotification() {
	const call = fetchMock.mock.calls.find(([url]) => url === DISCORD_URL);
	if (!call) {
		return null;
	}
	const payload = JSON.parse(String(call[1]?.body)) as {
		embeds: { title: string; fields: { name: string; value: string }[] }[];
	};
	return {
		title: payload.embeds[0].title,
		fields: Object.fromEntries(
			payload.embeds[0].fields.map((field) => [field.name, field.value]),
		),
	};
}

describe("credit top-up via Stripe Checkout", () => {
	beforeEach(async () => {
		await deleteAll();
		fetchMock.mockClear();
		vi.stubGlobal("fetch", fetchMock);
		stripeMock.webhooks.constructEvent.mockReset();

		await db.insert(tables.user).values({
			id: USER_ID,
			name: "Buyer Example",
			email: USER_EMAIL,
			emailVerified: true,
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Acme Co",
			billingEmail: "billing@acme.test",
			stripeCustomerId: CUSTOMER_ID,
			credits: "0",
		});
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("credits the organization and reports the top-up to Discord", async () => {
		const watch = await watchCreditChanges(ORG_ID, AbortSignal.timeout(3000));
		try {
			await deliver(checkoutSessionCompletedEvent());
			expect(await watch.changed).toBe(true);
		} finally {
			watch.close();
		}

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.credits)).toBe(BASE_AMOUNT);

		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(1);
		expect(transactions[0].type).toBe("credit_topup");
		expect(transactions[0].status).toBe("completed");
		expect(transactions[0].stripePaymentIntentId).toBe(PAYMENT_INTENT_ID);

		const notification = discordNotification();
		expect(notification?.title).toBe("Credits Purchased");
		expect(notification?.fields).toMatchObject({
			Email: USER_EMAIL,
			Name: "Buyer Example",
			Credits: "$10.00",
			Gross: "$10.35",
			Fee: "$0.35",
			Source: "Stripe Checkout",
			Organization: `Acme Co (${ORG_ID})`,
		});
	});

	test("reports the top-up even when the session carries no user email", async () => {
		const { userEmail: _userEmail, ...metadata } = checkoutMetadata;

		await deliver(checkoutSessionCompletedEvent(metadata));

		const notification = discordNotification();
		expect(notification?.title).toBe("Credits Purchased");
		expect(notification?.fields.Email).toBe("billing@acme.test");
	});

	test("does not credit twice when the payment intent also succeeds", async () => {
		await deliver(checkoutSessionCompletedEvent());
		fetchMock.mockClear();

		await deliver(
			paymentIntentEvent("payment_intent.succeeded", {
				...checkoutMetadata,
				source: "stripe_checkout",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.credits)).toBe(BASE_AMOUNT);

		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(1);
		expect(discordNotification()).toBeNull();
	});

	test.each([
		[
			"payment_intent.succeeded",
			() => paymentIntentEvent("payment_intent.succeeded", checkoutMetadata),
		],
		["checkout.session.completed", () => checkoutSessionCompletedEvent()],
	])(
		"credits once when %s is delivered concurrently",
		async (_type, makeEvent) => {
			const event = makeEvent();
			await Promise.all([deliver(event), deliver(event)]);

			const org = await db.query.organization.findFirst({
				where: { id: { eq: ORG_ID } },
			});
			expect(Number(org?.credits)).toBe(BASE_AMOUNT);
			const topups = await db.query.transaction.findMany({
				where: {
					organizationId: { eq: ORG_ID },
					type: { eq: "credit_topup" },
				},
			});
			expect(topups).toHaveLength(1);
		},
	);

	test("grants the first-purchase bonus once across concurrent top-ups", async () => {
		vi.stubEnv("FIRST_TIME_CREDIT_BONUS_MULTIPLIER", "2");
		const topUp = (id: string) => {
			const event = paymentIntentEvent(
				"payment_intent.succeeded",
				checkoutMetadata,
			);
			const intent = event.data.object as Stripe.PaymentIntent;
			return {
				...event,
				id: `evt_${id}`,
				data: { object: { ...intent, id } },
			} as Stripe.Event;
		};

		// Each request must see its own event, so parse the delivered body.
		stripeMock.webhooks.constructEvent.mockImplementation((payload: string) =>
			JSON.parse(payload),
		);
		const post = async (event: Stripe.Event) => {
			const res = await stripeRoutes.request("/webhook", {
				method: "POST",
				headers: { "stripe-signature": "sig" },
				body: JSON.stringify(event),
			});
			expect(res.status).toBe(200);
		};
		await Promise.all([post(topUp("pi_first")), post(topUp("pi_second"))]);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		// Two $10 top-ups plus a single $10 first-purchase bonus.
		expect(Number(org?.credits)).toBe(30);
		const topups = await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "credit_topup" },
			},
		});
		expect(topups).toHaveLength(2);
		expect(
			topups.filter((row) => row.description?.includes("first-time bonus")),
		).toHaveLength(1);
	});

	test("credits an auto top-up once when delivered concurrently", async () => {
		const [pending] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: TOTAL_AMOUNT.toString(),
				creditAmount: BASE_AMOUNT.toString(),
				status: "pending",
			})
			.returning();
		const event = paymentIntentEvent("payment_intent.succeeded", {
			...checkoutMetadata,
			transactionId: pending.id,
		});
		await Promise.all([deliver(event), deliver(event)]);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.credits)).toBe(BASE_AMOUNT);
	});

	test("a redelivered chat plan checkout keeps recorded usage", async () => {
		await db.insert(tables.organization).values({
			id: "org-chat-redelivery",
			name: "Chat Org",
			kind: "chat",
			billingEmail: "billing@acme.test",
			stripeCustomerId: "cus_chat_redelivery",
		});
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: "sub_chat_redelivery",
			status: "active",
			default_payment_method: {
				id: "pm_chat_redelivery",
				type: "card",
				card: { fingerprint: "fp_chat_redelivery" },
			},
			latest_invoice: null,
			metadata: {},
		});
		const event = {
			id: "evt_chat_redelivery",
			type: "checkout.session.completed",
			data: {
				object: {
					id: "cs_chat_redelivery",
					mode: "subscription",
					customer: "cus_chat_redelivery",
					subscription: "sub_chat_redelivery",
					invoice: "in_chat_redelivery",
					payment_status: "paid",
					amount_total: 900,
					currency: "usd",
					metadata: {
						organizationId: "org-chat-redelivery",
						subscriptionType: "chat_plan",
						chatPlan: "starter",
					},
				},
			},
		} as unknown as Stripe.Event;

		await deliver(event);
		await db
			.update(tables.organization)
			.set({ chatPlanCreditsUsed: "12.25" })
			.where(eq(tables.organization.id, "org-chat-redelivery"));
		await deliver(event);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: "org-chat-redelivery" } },
		});
		expect(Number(org?.chatPlanCreditsUsed)).toBe(12.25);
	});

	test("does not record a failed transaction for a declined checkout attempt", async () => {
		await deliver(
			paymentIntentEvent("payment_intent.payment_failed", {
				...checkoutMetadata,
				source: "stripe_checkout",
			}),
		);

		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(0);

		// The decline itself is still tracked for the admin dashboard.
		const failures = await db.query.paymentFailure.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(failures).toHaveLength(1);
	});
});
