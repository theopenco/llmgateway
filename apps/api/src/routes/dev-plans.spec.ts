import { createHash, randomBytes } from "node:crypto";

import Stripe from "stripe";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	redisClient,
	swrWrap,
	waitForSwrMirrorWrites,
} from "@llmgateway/cache";
import {
	cdb,
	db,
	eq,
	getTableName,
	organizationCacheTag,
	tables,
} from "@llmgateway/db";
import { getDevPlanCreditsLimit } from "@llmgateway/shared";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

import type * as PaymentsModule from "@/routes/payments.js";
import type * as StripeModule from "stripe";

const stripeMock = vi.hoisted(() => ({
	customers: {
		update: vi.fn(),
	},
	paymentMethods: {
		attach: vi.fn(),
		list: vi.fn(),
		retrieve: vi.fn(),
		detach: vi.fn(),
	},
	prices: {
		retrieve: vi.fn(),
	},
	subscriptions: {
		retrieve: vi.fn(),
		update: vi.fn(),
		cancel: vi.fn(),
		list: vi.fn(),
		create: vi.fn(),
	},
	invoices: {
		retrieve: vi.fn(),
		pay: vi.fn(),
		list: vi.fn(),
		finalizeInvoice: vi.fn(),
		voidInvoice: vi.fn(),
		listLineItems: vi.fn(),
		addLines: vi.fn(),
	},
	invoicePayments: { list: vi.fn() },
	paymentIntents: { retrieve: vi.fn() },
	invoiceItems: {
		create: vi.fn(),
	},
	checkout: { sessions: { retrieve: vi.fn() } },
}));

vi.mock("stripe", async (importOriginal) => {
	const original = await importOriginal<typeof StripeModule>();
	return {
		...original,
		default: Object.assign(
			vi.fn(function () {
				return stripeMock;
			}),
			original.default,
		),
	};
});

vi.mock("@/routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: () => stripeMock,
	};
});

const ORG_ID = "test-dev-plan-org";
const SUBSCRIPTION_ID = "sub_dev_plan_upgrade";
const originalProPriceId = process.env.STRIPE_DEV_PLAN_PRO_PRICE_ID;

// A fresh 30-day period the mocked subscription update anchors to (billing cycle
// resets to now on an upgrade).
const THIRTY_DAYS = 30 * 24 * 60 * 60;

// Set by beforeEach and read by the retrievedSubscription helper below.
let nowSecondsValue: number;

function retrievedSubscription(
	overrides: Record<string, unknown> = {},
	itemOverrides: Record<string, unknown> = {},
) {
	return {
		id: SUBSCRIPTION_ID,
		customer: "cus_dev_plan",
		status: "active",
		metadata: {
			organizationId: ORG_ID,
			subscriptionType: "dev_plan",
			devPlan: "lite",
			devPlanCycle: "monthly",
		},
		items: {
			data: [
				{
					id: "si_dev_plan",
					current_period_start: nowSecondsValue - 500,
					current_period_end: nowSecondsValue + 500,
					price: { id: "price_lite" },
					...itemOverrides,
				},
			],
		},
		...overrides,
	};
}

describe("dev plan finalize", () => {
	let token: string;
	const originalStripeSecretKey = process.env.STRIPE_SECRET_KEY;
	beforeAll(() => {
		process.env.STRIPE_SECRET_KEY ||= "sk_test_finalize";
	});
	afterAll(() => {
		if (originalStripeSecretKey === undefined) {
			delete process.env.STRIPE_SECRET_KEY;
		} else {
			process.env.STRIPE_SECRET_KEY = originalStripeSecretKey;
		}
	});

	beforeEach(async () => {
		vi.resetAllMocks();
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			kind: "devpass",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	function finalize(sessionId: string) {
		return app.request("/dev-plans/finalize", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ sessionId }),
		});
	}

	it("rejects an unknown session with 400", async () => {
		stripeMock.checkout.sessions.retrieve.mockRejectedValue(
			new Stripe.errors.StripeInvalidRequestError({
				type: "invalid_request_error",
				code: "resource_missing",
				message: "No such checkout.session: cs_test_missing",
			}),
		);

		const response = await finalize("cs_test_missing");

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: "Invalid checkout session: not_found",
		});
	});

	it("rejects a session that belongs to another org", async () => {
		stripeMock.checkout.sessions.retrieve.mockResolvedValue({
			id: "cs_test_other",
			mode: "setup",
			metadata: {
				subscriptionType: "dev_plan",
				organizationId: "another-org",
				devPlan: "lite",
				priceId: "price_lite",
			},
		});

		const response = await finalize("cs_test_other");

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: "Invalid checkout session: org_mismatch",
		});
		expect(stripeMock.customers.update).not.toHaveBeenCalled();
	});

	const SETUP_SESSION_ID = "cs_test_setup";

	// The org's own completed setup session, whose subscription already exists
	// on the customer in the given status with a paid first invoice.
	async function mockSetupSessionWithSubscription(
		status: string | null,
		paymentIntent: Record<string, unknown> = { status: "succeeded" },
	) {
		await db
			.update(tables.organization)
			.set({ stripeCustomerId: "cus_dev_plan" })
			.where(eq(tables.organization.id, ORG_ID));
		stripeMock.checkout.sessions.retrieve.mockResolvedValue({
			id: SETUP_SESSION_ID,
			mode: "setup",
			setup_intent: {
				payment_method: {
					id: "pm_setup",
					type: "card",
					card: { fingerprint: "fp_setup" },
				},
			},
			metadata: {
				subscriptionType: "dev_plan",
				organizationId: ORG_ID,
				devPlan: "lite",
				priceId: "price_lite",
			},
		});
		const subscription = retrievedSubscription({
			status: status ?? "active",
			metadata: {
				organizationId: ORG_ID,
				subscriptionType: "dev_plan",
				devPlan: "lite",
				devPlanCycle: "monthly",
				setupSessionId: SETUP_SESSION_ID,
			},
			latest_invoice: {
				id: "in_setup",
				status: "paid",
				amount_paid: 2900,
				currency: "usd",
				payment_intent: {
					id: "pi_setup",
					object: "payment_intent",
					...paymentIntent,
				},
			},
		});
		// A null status means the session has no subscription yet.
		stripeMock.subscriptions.list.mockResolvedValue({
			data: status ? [subscription] : [],
		});
		stripeMock.subscriptions.retrieve.mockResolvedValue(subscription);
		stripeMock.subscriptions.create.mockResolvedValue(subscription);
		stripeMock.paymentMethods.list.mockResolvedValue({ data: [] });
	}

	it.each(["canceled", "incomplete_expired"])(
		"does not reactivate a plan from a setup session whose subscription is %s",
		async (status) => {
			await mockSetupSessionWithSubscription(status);

			const response = await finalize(SETUP_SESSION_ID);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				message: "Invalid checkout session: subscription_ended",
			});
			const org = await db.query.organization.findFirst({
				where: { id: ORG_ID },
			});
			expect(org?.devPlan).toBe("none");
			expect(org?.devPlanStripeSubscriptionId).toBeNull();
			expect(stripeMock.subscriptions.create).not.toHaveBeenCalled();
			expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
			expect(stripeMock.paymentMethods.detach).not.toHaveBeenCalled();
			expect(stripeMock.customers.update).not.toHaveBeenCalledWith(
				"cus_dev_plan",
				expect.objectContaining({ invoice_settings: expect.anything() }),
			);
		},
	);

	it("activates a plan from a setup session whose subscription is active", async () => {
		await mockSetupSessionWithSubscription("active");

		const response = await finalize(SETUP_SESSION_ID);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ status: "ok" });
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanStripeSubscriptionId).toBe(SUBSCRIPTION_ID);
	});

	it("creates the subscription for a setup session that has none yet", async () => {
		await mockSetupSessionWithSubscription(null);

		const response = await finalize(SETUP_SESSION_ID);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ status: "ok" });
		expect(stripeMock.subscriptions.create).toHaveBeenCalledTimes(1);
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org?.devPlan).toBe("lite");
	});

	it("still asks for payment confirmation on an incomplete subscription", async () => {
		await mockSetupSessionWithSubscription("incomplete", {
			status: "requires_action",
			client_secret: "pi_setup_client_secret",
		});

		const response = await finalize(SETUP_SESSION_ID);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "requires_action",
			subscriptionId: SUBSCRIPTION_ID,
		});
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org?.devPlan).toBe("none");
	});
});

describe("dev plan renewal recovery after a card update", () => {
	let token: string;
	// ensureStripeCustomer reaches the real getStripe (the payments mock does
	// not cover stripe.ts's own import of it), which refuses to construct the
	// mocked `stripe` client without a key. CI has no .env, so set one here.
	const originalStripeSecretKey = process.env.STRIPE_SECRET_KEY;
	beforeAll(() => {
		process.env.STRIPE_SECRET_KEY ||= "sk_test_renewal_recovery";
	});
	afterAll(() => {
		if (originalStripeSecretKey === undefined) {
			delete process.env.STRIPE_SECRET_KEY;
		} else {
			process.env.STRIPE_SECRET_KEY = originalStripeSecretKey;
		}
	});
	const invoice = {
		id: "in_failed_renewal",
		status: "open",
		attempted: true,
		billing_reason: "subscription_cycle",
	};

	beforeEach(async () => {
		vi.resetAllMocks();
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			kind: "devpass",
			stripeCustomerId: "cus_dev_plan",
			devPlan: "pro",
			devPlanStripeSubscriptionId: SUBSCRIPTION_ID,
			devPlanCreditsUsed: "237",
			devPlanCreditsLimit: "237",
			subscriptionPaymentStatus: "past_due",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			id: "pm_new_card",
			type: "card",
			customer: "cus_dev_plan",
			card: { fingerprint: "fp_new_card", last4: "4242" },
		});
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			status: "past_due",
			latest_invoice: invoice.id,
		});
		stripeMock.invoices.retrieve.mockResolvedValue(invoice);
		stripeMock.invoices.pay.mockResolvedValue({ ...invoice, status: "paid" });
		stripeMock.invoicePayments.list.mockResolvedValue({ data: [] });
	});

	afterEach(async () => {
		await deleteAll();
	});

	function updateCard() {
		return app.request("/dev-plans/update-payment-method", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ paymentMethodId: "pm_new_card" }),
		});
	}

	function getOutstandingInvoice() {
		return app.request("/dev-plans/outstanding-invoice", {
			headers: { Cookie: token },
		});
	}

	function mockOutstandingInvoice(overrides: Record<string, unknown> = {}) {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.invoices.list.mockResolvedValue({
			data: [
				{
					...invoice,
					amount_remaining: 100,
					hosted_invoice_url: "https://invoice.stripe.com/test-invoice",
					...overrides,
				},
			],
			has_more: false,
		});
	}

	it("finds an outstanding renewal even when saved payment status is current", async () => {
		mockOutstandingInvoice();
		await db
			.update(tables.organization)
			.set({ subscriptionPaymentStatus: "current" })
			.where(eq(tables.organization.id, ORG_ID));
		const response = await getOutstandingInvoice();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			invoice: { url: "https://invoice.stripe.com/test-invoice" },
		});
		expect(stripeMock.invoices.list).toHaveBeenCalledWith({
			subscription: SUBSCRIPTION_ID,
			status: "open",
			limit: 100,
		});
		expect(stripeMock.invoices.pay).not.toHaveBeenCalled();
	});

	it.each([
		{ status: "paid" },
		{ status: "void" },
		{ status: "uncollectible" },
		{ status: "draft" },
		{ attempted: false },
		{ amount_remaining: 0 },
		{ billing_reason: "subscription_create" },
		{ billing_reason: "subscription_update" },
	])(
		"does not offer payment for an ineligible invoice: %j",
		async (overrides) => {
			mockOutstandingInvoice(overrides);
			expect(await (await getOutstandingInvoice()).json()).toEqual({
				invoice: null,
			});
		},
	);

	it.each(["processing", "succeeded"])(
		"does not label a %s payment overdue",
		async (status) => {
			mockOutstandingInvoice({
				payment_intent: { id: "pi_renewal", object: "payment_intent", status },
			});
			expect(await (await getOutstandingInvoice()).json()).toEqual({
				invoice: null,
			});
		},
	);

	it("does not offer to pay an ended subscription", async () => {
		mockOutstandingInvoice();
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription({ status: "canceled" }),
		);
		expect(await (await getOutstandingInvoice()).json()).toEqual({
			invoice: null,
		});
		expect(stripeMock.invoices.list).not.toHaveBeenCalled();
	});

	it("keeps a missing payment link distinguishable from no invoice", async () => {
		mockOutstandingInvoice({ hosted_invoice_url: null });
		expect(await (await getOutstandingInvoice()).json()).toEqual({
			invoice: { url: null },
		});
	});

	it("looks beyond the first page for an older failed renewal", async () => {
		mockOutstandingInvoice();
		stripeMock.invoices.list.mockResolvedValueOnce({
			data: [
				{ ...invoice, id: "in_upgrade", billing_reason: "subscription_update" },
			],
			has_more: true,
		});
		expect(await (await getOutstandingInvoice()).json()).toEqual({
			invoice: { url: "https://invoice.stripe.com/test-invoice" },
		});
		expect(stripeMock.invoices.list).toHaveBeenLastCalledWith({
			subscription: SUBSCRIPTION_ID,
			status: "open",
			limit: 100,
			starting_after: "in_upgrade",
		});
	});

	it("does not query Stripe without the caller's subscription", async () => {
		await db
			.update(tables.organization)
			.set({ devPlanStripeSubscriptionId: null })
			.where(eq(tables.organization.id, ORG_ID));
		expect(await (await getOutstandingInvoice()).json()).toEqual({
			invoice: null,
		});
		expect(stripeMock.invoices.list).not.toHaveBeenCalled();
	});

	it("rejects unauthenticated invoice lookups", async () => {
		const response = await app.request("/dev-plans/outstanding-invoice");
		expect(response.status).toBe(401);
		expect(stripeMock.invoices.list).not.toHaveBeenCalled();
	});

	it("reports Stripe outages instead of claiming there is no outstanding invoice", async () => {
		mockOutstandingInvoice();
		stripeMock.invoices.list.mockRejectedValueOnce(
			new Error("Stripe unavailable"),
		);
		expect((await getOutstandingInvoice()).status).toBe(500);
	});

	it("attaches the new card to the subscription's duplicate customer", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan_duplicate",
		});
		const response = await updateCard();
		expect(response.status).toBe(200);
		expect(stripeMock.paymentMethods.attach).toHaveBeenCalledWith(
			"pm_new_card",
			{ customer: "cus_dev_plan_duplicate" },
		);
		expect(stripeMock.customers.update).toHaveBeenCalledWith(
			"cus_dev_plan_duplicate",
			{ invoice_settings: { default_payment_method: "pm_new_card" } },
		);
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			{ default_payment_method: "pm_new_card" },
		);
	});

	it("immediately pays the failed renewal with the saved card", async () => {
		const response = await updateCard();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			renewalPayment: { status: "paid" },
		});
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			{ default_payment_method: "pm_new_card" },
		);
		expect(stripeMock.invoices.pay).toHaveBeenCalledWith(
			invoice.id,
			{ payment_method: "pm_new_card", off_session: false },
			{ idempotencyKey: `dev-plan-renewal:${invoice.id}:pm_new_card` },
		);
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org?.devPlanCreditsUsed).toBe("237");
		expect(org?.subscriptionPaymentStatus).toBe("past_due");
		expect(org?.devPlanCardFingerprint).toBe("fp_new_card");
	});

	it.each([
		{ status: "paid" },
		{ status: "draft" },
		{ status: "void" },
		{ attempted: false },
		{ billing_reason: "subscription_update" },
		{ billing_reason: "subscription_create" },
	])("does not charge an ineligible invoice: %j", async (overrides) => {
		stripeMock.invoices.retrieve.mockResolvedValue({
			...invoice,
			...overrides,
		});
		const response = await updateCard();
		expect(await response.json()).toMatchObject({
			renewalPayment: { status: "not_needed" },
		});
		expect(stripeMock.invoices.pay).not.toHaveBeenCalled();
	});

	it.each(["canceled", "incomplete_expired"])(
		"does not pay an ended subscription: %s",
		async (status) => {
			stripeMock.subscriptions.update.mockResolvedValue({
				id: SUBSCRIPTION_ID,
				status,
				latest_invoice: invoice.id,
			});
			await updateCard();
			expect(stripeMock.invoices.pay).not.toHaveBeenCalled();
		},
	);

	it("saves the card when no renewal invoice exists", async () => {
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			status: "active",
			latest_invoice: null,
		});
		const response = await updateCard();
		expect(await response.json()).toMatchObject({
			success: true,
			renewalPayment: { status: "not_needed" },
		});
		expect(stripeMock.invoices.retrieve).not.toHaveBeenCalled();
	});

	it("reports a decline without losing the saved card or granting credits", async () => {
		stripeMock.invoices.pay.mockRejectedValue({
			type: "StripeCardError",
			message: "Your card was declined.",
		});
		const response = await updateCard();
		expect(await response.json()).toMatchObject({
			success: true,
			renewalPayment: { status: "failed", message: "Your card was declined." },
		});
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org?.devPlanCreditsUsed).toBe("237");
		expect(org?.devPlanCardFingerprint).toBe("fp_new_card");
	});

	it("returns bank authentication for the renewal payment", async () => {
		stripeMock.invoices.pay.mockRejectedValue({
			type: "StripeCardError",
			message: "Authentication required.",
		});
		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ payment: { payment_intent: "pi_renewal" } }],
		});
		stripeMock.paymentIntents.retrieve.mockResolvedValue({
			id: "pi_renewal",
			object: "payment_intent",
			status: "requires_action",
			client_secret: "test_confirmation_secret",
		});
		const response = await updateCard();
		expect(await response.json()).toMatchObject({
			renewalPayment: {
				status: "requires_action",
				clientSecret: "test_confirmation_secret",
			},
		});
	});

	it("handles a Stripe retry paying the same invoice concurrently", async () => {
		stripeMock.invoices.pay.mockRejectedValue({ code: "invoice_already_paid" });
		stripeMock.invoices.retrieve
			.mockResolvedValueOnce(invoice)
			.mockResolvedValueOnce({ ...invoice, status: "paid" });
		const response = await updateCard();
		expect(await response.json()).toMatchObject({
			renewalPayment: { status: "paid" },
		});
	});

	it("reports processing without claiming payment succeeded", async () => {
		stripeMock.invoices.pay.mockResolvedValue(invoice);
		const response = await updateCard();
		expect(await response.json()).toMatchObject({
			renewalPayment: { status: "processing" },
		});
	});

	it("propagates unexpected Stripe failures", async () => {
		stripeMock.invoices.pay.mockRejectedValue(new Error("Stripe unavailable"));
		const response = await updateCard();
		expect(response.status).toBe(500);
	});
});

describe("dev plan tier changes", () => {
	let token: string;
	let nowSeconds: number;
	let dateNowSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(async () => {
		vi.clearAllMocks();
		// No pending cycle-renewal invoices by default; upgrades list them to
		// void any the old cycle left behind.
		stripeMock.invoices.list.mockResolvedValue({ data: [] });
		vi.stubEnv("STRIPE_DEV_PLAN_PRO_PRICE_ID", "price_pro");
		token = await createTestUser();
		nowSeconds = Math.floor(Date.now() / 1000);
		nowSecondsValue = nowSeconds;
		dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			stripeCustomerId: "cus_dev_plan",
			kind: "devpass",
			devPlan: "lite",
			devPlanCreditsUsed: "12.5",
			devPlanCreditsLimit: "87",
			devPlanStripeSubscriptionId: SUBSCRIPTION_ID,
			devPlanCycle: "monthly",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		if (originalProPriceId === undefined) {
			delete process.env.STRIPE_DEV_PLAN_PRO_PRICE_ID;
		} else {
			process.env.STRIPE_DEV_PLAN_PRO_PRICE_ID = originalProPriceId;
		}
		dateNowSpy.mockRestore();
		await db.delete(tables.transaction);
		await deleteAll();
	});

	it("previews the full upgrade charge, new-tier credits and rollover", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		// Full monthly price of the pro tier ($79).
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });

		const res = await app.request("/dev-plans/change-tier-preview", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
			}),
		});

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({
			currentTier: "lite",
			newTier: "pro",
			isUpgrade: true,
			// Full new-tier price charged today, not a prorated slice.
			amountDueCents: 7900,
			currency: "USD",
			currentCreditsLimit: 87,
			// New allowance = the new tier's full allotment plus the unused
			// remainder of the current cycle (87 - 12.5 = 74.5) rolled over.
			newCreditsLimit: getDevPlanCreditsLimit("pro") + 74.5,
			rolloverCredits: 74.5,
			billingPeriodStart: new Date((nowSeconds - 500) * 1000).toISOString(),
			billingPeriodEnd: new Date((nowSeconds + 500) * 1000).toISOString(),
		});
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});

	it("serializes concurrent API key rotations", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values({
			id: "test-dev-plan-api-key",
			...hashApiKeyForStorage("test-dev-plan-token"),
			projectId: "test-dev-plan-project",
			description: "Dev Plan API Key",
			createdBy: "test-user-id",
		});

		const responses = await Promise.all([
			app.request("/dev-plans/rotate-api-key", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({ apiKeyId: "test-dev-plan-api-key" }),
			}),
			app.request("/dev-plans/rotate-api-key", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({ apiKeyId: "test-dev-plan-api-key" }),
			}),
		]);

		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 409,
		]);
		const successfulResponse = responses.find(
			(response) => response.status === 200,
		);
		expect(successfulResponse).toBeDefined();
		const body = await successfulResponse!.json();
		const activeKeys = await db.query.apiKey.findMany({
			where: {
				projectId: { eq: "test-dev-plan-project" },
				status: { eq: "active" },
			},
		});
		expect(activeKeys).toHaveLength(1);
		expect(activeKeys[0]?.id).toBe(body.apiKeyId);
		expect(activeKeys[0]?.tokenHash).toBe(getApiKeyFingerprint(body.apiKey));
	});

	it("rolls the DevPass key for a CLI login and hands back a one-time code", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values({
			id: "test-dev-plan-api-key",
			...hashApiKeyForStorage("test-dev-plan-token"),
			projectId: "test-dev-plan-project",
			description: "Dev Plan API Key",
			createdBy: "test-user-id",
		});
		const verifier = randomBytes(32).toString("base64url");

		const response = await app.request("/dev-plans/rotate-api-key/cli-code", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({
				apiKeyId: "test-dev-plan-api-key",
				codeChallenge: createHash("sha256")
					.update(verifier)
					.digest("base64url"),
			}),
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect("apiKey" in body).toBe(false);

		const redeemed = await app.request("/public/cli-auth/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: body.code, code_verifier: verifier }),
		});
		expect(redeemed.status).toBe(200);
		const { api_key, expires_at } = await redeemed.json();
		expect(expires_at).toBeNull();
		const activeKey = await db.query.apiKey.findFirst({
			where: {
				projectId: { eq: "test-dev-plan-project" },
				status: { eq: "active" },
			},
		});
		expect(activeKey?.id).toBe(body.apiKeyId);
		expect(activeKey?.tokenHash === getApiKeyFingerprint(api_key)).toBe(true);
	});

	it("preserves playground sessions when rotating the DevPass key", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values([
			{
				id: "test-dev-plan-api-key",
				...hashApiKeyForStorage("test-dev-plan-token"),
				projectId: "test-dev-plan-project",
				description: "Dev Plan API Key",
				createdBy: "test-user-id",
			},
			{
				id: "test-playground-session-key",
				...hashApiKeyForStorage("test-playground-session-token"),
				projectId: "test-dev-plan-project",
				description: "Session key",
				kind: "playground",
				createdBy: "test-user-id",
			},
		]);

		const response = await app.request("/dev-plans/rotate-api-key", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ apiKeyId: "test-dev-plan-api-key" }),
		});

		expect(response.status).toBe(200);
		const playgroundKey = await db.query.apiKey.findFirst({
			where: { id: { eq: "test-playground-session-key" } },
		});
		expect(playgroundKey?.status).toBe("active");
	});

	it("returns the DevPass key when playground sessions share its project", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values([
			{
				id: "test-playground-session-key",
				...hashApiKeyForStorage("test-playground-session-token"),
				projectId: "test-dev-plan-project",
				description: "Session key",
				kind: "playground",
				createdBy: "test-user-id",
			},
			{
				id: "test-dev-plan-api-key",
				...hashApiKeyForStorage("test-dev-plan-token"),
				projectId: "test-dev-plan-project",
				description: "Dev Plan API Key",
				createdBy: "test-user-id",
			},
		]);

		const response = await app.request("/dev-plans/status", {
			headers: { Cookie: token },
		});

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.apiKey?.id).toBe("test-dev-plan-api-key");
	});

	it("does not mint a second key after the DevPass key is renamed", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values({
			id: "test-dev-plan-api-key",
			...hashApiKeyForStorage("test-dev-plan-token"),
			projectId: "test-dev-plan-project",
			description: "Renamed key",
			createdBy: "test-user-id",
		});

		const response = await app.request("/dev-plans/status", {
			headers: { Cookie: token },
		});

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.apiKey?.id).toBe("test-dev-plan-api-key");
		const activeKeys = await db.query.apiKey.findMany({
			where: {
				projectId: { eq: "test-dev-plan-project" },
				status: { eq: "active" },
			},
		});
		expect(activeKeys).toHaveLength(1);
	});

	it("creates a single key for concurrent status requests", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});

		const responses = await Promise.all(
			Array.from({ length: 3 }, () =>
				app.request("/dev-plans/status", { headers: { Cookie: token } }),
			),
		);

		expect(responses.map((response) => response.status)).toEqual([
			200, 200, 200,
		]);
		const activeKeys = await db.query.apiKey.findMany({
			where: {
				projectId: { eq: "test-dev-plan-project" },
				status: { eq: "active" },
			},
		});
		expect(activeKeys).toHaveLength(1);
	});

	it("revokes leftover developer keys when rotating", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values([
			{
				id: "test-legacy-manual-key",
				...hashApiKeyForStorage("test-legacy-manual-token"),
				projectId: "test-dev-plan-project",
				description: "Manual key",
				createdBy: "test-user-id",
				createdAt: new Date(Date.now() - 60_000),
			},
			{
				id: "test-dev-plan-api-key",
				...hashApiKeyForStorage("test-dev-plan-token"),
				projectId: "test-dev-plan-project",
				description: "Dev Plan API Key",
				createdBy: "test-user-id",
			},
		]);

		const response = await app.request("/dev-plans/rotate-api-key", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ apiKeyId: "test-dev-plan-api-key" }),
		});

		expect(response.status).toBe(200);
		const body = await response.json();
		const activeKeys = await db.query.apiKey.findMany({
			where: {
				projectId: { eq: "test-dev-plan-project" },
				status: { eq: "active" },
			},
		});
		expect(activeKeys.map((key) => key.id)).toEqual([body.apiKeyId]);
	});

	it("provisions an active key when only an inactive DevPass key exists", async () => {
		await db.insert(tables.project).values({
			id: "test-dev-plan-project",
			name: "Default Project",
			organizationId: ORG_ID,
		});
		await db.insert(tables.apiKey).values({
			id: "test-inactive-dev-plan-api-key",
			...hashApiKeyForStorage("test-inactive-dev-plan-token"),
			projectId: "test-dev-plan-project",
			description: "Dev Plan API Key",
			status: "inactive",
			createdBy: "test-user-id",
		});

		const statusResponse = await app.request("/dev-plans/status", {
			headers: { Cookie: token },
		});
		expect(statusResponse.status).toBe(200);
		const statusBody = await statusResponse.json();
		expect(statusBody.apiKey?.id).not.toBe("test-inactive-dev-plan-api-key");

		const rotateResponse = await app.request("/dev-plans/rotate-api-key", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ apiKeyId: statusBody.apiKey?.id }),
		});
		expect(rotateResponse.status).toBe(200);
	});

	it("rejects an upgrade if the full price exceeds the confirmed amount", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 2400,
			}),
		});

		expect(res.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();

		// The lease is released when the change aborts before Stripe, so the user
		// isn't locked out of retrying.
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();
	});

	it("charges the full price, resets usage, and rolls unused credits into the new limit", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			metadata: { devPlan: "pro" },
			latest_invoice: {
				id: "in_upgrade",
				amount_paid: 7900,
				payment_intent: { id: "pi_upgrade" },
			},
			items: {
				data: [
					{
						id: "si_dev_plan",
						current_period_end: nowSeconds + THIRTY_DAYS,
					},
				],
			},
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 7900,
			}),
		});

		expect(res.status).toBe(200);
		// Upgrade resets the billing cycle to now, charges the full new price, and
		// suppresses proration.
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			expect.objectContaining({
				items: [{ id: "si_dev_plan", price: "price_pro" }],
				proration_behavior: "none",
				billing_cycle_anchor: "now",
				payment_behavior: "error_if_incomplete",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: {
				id: {
					eq: ORG_ID,
				},
			},
		});
		expect(org?.devPlan).toBe("pro");
		// Fresh cycle: usage wiped, limit set to the full new-tier allowance
		// plus the unused remainder of the old cycle (87 - 12.5 = 74.5).
		const upgradedLimit = String(getDevPlanCreditsLimit("pro") + 74.5);
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(upgradedLimit);
		expect(org?.devPlanBillingCycleStart).not.toBeNull();
		expect(org?.devPlanExpiresAt).toEqual(
			new Date((nowSeconds + THIRTY_DAYS) * 1000),
		);
		// The completed upgrade released the lease.
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();

		const transaction = await db.query.transaction.findFirst({
			where: {
				organizationId: {
					eq: ORG_ID,
				},
			},
		});
		expect(transaction?.type).toBe("dev_plan_upgrade");
		expect(transaction?.amount).toBe("79.00");
		expect(transaction?.creditAmount).toBe(upgradedLimit);
		expect(transaction?.stripeInvoiceId).toBe("in_upgrade");
		expect(transaction?.stripePaymentIntentId).toBe("pi_upgrade");
	});

	it("returns requires_action with a client secret when the bank demands 3DS", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		// The atomic `error_if_incomplete` attempt fails because the card needs
		// customer authentication; the retry as a pending update returns an open
		// invoice whose payment intent carries the confirmable client secret.
		stripeMock.subscriptions.update
			.mockRejectedValueOnce({
				code: "subscription_payment_intent_requires_action",
				message:
					"This payment requires additional user action before it can be completed successfully.",
			})
			.mockResolvedValueOnce({
				id: SUBSCRIPTION_ID,
				customer: "cus_dev_plan",
				status: "active",
				metadata: { devPlan: "pro" },
				latest_invoice: {
					id: "in_pending_update",
					status: "open",
					payment_intent: {
						object: "payment_intent",
						id: "pi_3ds",
						status: "requires_action",
						client_secret: "pi_3ds_secret_123",
					},
				},
				items: {
					data: [
						{
							id: "si_dev_plan",
							current_period_end: nowSeconds + THIRTY_DAYS,
						},
					],
				},
			});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 7900,
			}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			status: "requires_action",
			clientSecret: "pi_3ds_secret_123",
		});

		expect(stripeMock.subscriptions.update).toHaveBeenNthCalledWith(
			1,
			SUBSCRIPTION_ID,
			expect.objectContaining({ payment_behavior: "error_if_incomplete" }),
		);
		expect(stripeMock.subscriptions.update).toHaveBeenNthCalledWith(
			2,
			SUBSCRIPTION_ID,
			expect.objectContaining({
				items: [{ id: "si_dev_plan", price: "price_pro" }],
				proration_behavior: "none",
				billing_cycle_anchor: "now",
				payment_behavior: "pending_if_incomplete",
			}),
		);

		// Nothing is applied locally until the invoice.payment_succeeded webhook
		// confirms the 3DS payment: tier and credits untouched, no transaction
		// row, and the lease released so a retry isn't locked out.
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanCreditsUsed).toBe("12.5");
		expect(org?.devPlanCreditsLimit).toBe("87");
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();

		const transaction = await db.query.transaction.findFirst({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transaction).toBeUndefined();
	});

	it("surfaces Stripe's card error message as a 402, not a generic 500", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		// `error_if_incomplete` rejects the update when the card itself is
		// refused (wrong CVC here, but equally expired card, insufficient funds,
		// a plain decline, ...) and leaves the subscription on the old tier. The
		// error's message is Stripe's user-facing explanation and must reach the
		// client verbatim so the user knows what to fix.
		stripeMock.subscriptions.update.mockRejectedValue({
			type: "StripeCardError",
			rawType: "card_error",
			code: "incorrect_cvc",
			message: "Your card's security code is incorrect.",
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 7900,
			}),
		});

		expect(res.status).toBe(402);
		const body = await res.json();
		expect(body.message).toBe(
			"Your card's security code is incorrect. Update your payment method and try again.",
		);

		// Nothing was applied locally and the lease is released, so the user can
		// fix the card and retry immediately.
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanCreditsUsed).toBe("12.5");
		expect(org?.devPlanCreditsLimit).toBe("87");
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();

		const transaction = await db.query.transaction.findFirst({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transaction).toBeUndefined();
	});

	it("voids a pending cycle-renewal invoice before re-anchoring the cycle", async () => {
		// The old cycle just ended: Stripe drafted its renewal invoice but has
		// not charged it yet (that happens ~1h after drafting). The upgrade must
		// kill it before re-anchoring, or it would later double-charge for a
		// cycle the upgrade replaces.
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		stripeMock.invoices.list.mockImplementation((params: { status: string }) =>
			Promise.resolve({
				data:
					params.status === "draft"
						? [
								{
									id: "in_pending_renewal",
									status: "draft",
									billing_reason: "subscription_cycle",
								},
							]
						: [],
			}),
		);
		stripeMock.invoices.finalizeInvoice.mockResolvedValue({
			id: "in_pending_renewal",
			status: "open",
		});
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			metadata: { devPlan: "pro" },
			latest_invoice: {
				id: "in_upgrade_void",
				amount_paid: 7900,
				payment_intent: { id: "pi_upgrade_void" },
			},
			items: {
				data: [
					{
						id: "si_dev_plan",
						current_period_end: nowSeconds + THIRTY_DAYS,
					},
				],
			},
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 7900,
			}),
		});

		expect(res.status).toBe(200);
		expect(stripeMock.invoices.finalizeInvoice).toHaveBeenCalledWith(
			"in_pending_renewal",
			{ auto_advance: false },
		);
		expect(stripeMock.invoices.voidInvoice).toHaveBeenCalledWith(
			"in_pending_renewal",
		);
		// The void happens before the cycle is re-anchored.
		expect(
			stripeMock.invoices.voidInvoice.mock.invocationCallOrder[0],
		).toBeLessThan(stripeMock.subscriptions.update.mock.invocationCallOrder[0]);
	});

	it("rolls over a fractional remainder without float artifacts", async () => {
		// The org has heavy prior usage this period; the usage counter resets to 0
		// and only the exact unused remainder (87 - 80.42 = 6.58) rolls over —
		// computed with Decimal, so the stored limit carries exactly two decimals
		// and no float artifacts.
		await db
			.update(tables.organization)
			.set({
				devPlanCreditsLimit: "87",
				devPlanCreditsUsed: "80.42",
			})
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			metadata: { devPlan: "pro" },
			latest_invoice: {
				id: "in_upgrade",
				amount_paid: 7900,
				payment_intent: { id: "pi_upgrade" },
			},
			items: {
				data: [
					{ id: "si_dev_plan", current_period_end: nowSeconds + THIRTY_DAYS },
				],
			},
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 7900,
			}),
		});

		expect(res.status).toBe(200);

		const org = await db.query.organization.findFirst({
			where: {
				id: {
					eq: ORG_ID,
				},
			},
		});
		expect(org?.devPlan).toBe("pro");
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(
			(getDevPlanCreditsLimit("pro") + 6.58).toFixed(2),
		);
	});

	it("grants only the new-tier allotment when the old allowance is fully used", async () => {
		// Usage at (or past) the limit leaves nothing to roll over: the new cycle
		// starts with exactly the new tier's allotment.
		await db
			.update(tables.organization)
			.set({
				devPlanCreditsLimit: "87",
				devPlanCreditsUsed: "88.31",
			})
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			metadata: { devPlan: "pro" },
			latest_invoice: {
				id: "in_upgrade",
				amount_paid: 7900,
				payment_intent: { id: "pi_upgrade" },
			},
			items: {
				data: [
					{ id: "si_dev_plan", current_period_end: nowSeconds + THIRTY_DAYS },
				],
			},
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				expectedAmountDueCents: 7900,
			}),
		});

		expect(res.status).toBe(200);

		const org = await db.query.organization.findFirst({
			where: {
				id: {
					eq: ORG_ID,
				},
			},
		});
		expect(org?.devPlan).toBe("pro");
		expect(org?.devPlanCreditsUsed).toBe("0");
		expect(org?.devPlanCreditsLimit).toBe(
			String(getDevPlanCreditsLimit("pro")),
		);
	});

	it("schedules an upgrade for renewal when timing is next_cycle", async () => {
		// The user opted to defer the upgrade: no charge today, no cycle reset.
		// Like a downgrade, the Stripe price is swapped so the renewal bills the
		// new tier, the target tier is recorded as pending, and the current
		// cycle's credits stay untouched.
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
				timing: "next_cycle",
			}),
		});

		expect(res.status).toBe(200);
		// No full-price charge is prepared and the cycle is NOT reset.
		expect(stripeMock.prices.retrieve).not.toHaveBeenCalled();
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			expect.objectContaining({
				items: [{ id: "si_dev_plan", price: "price_pro" }],
				proration_behavior: "none",
			}),
		);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			expect.objectContaining({ billing_cycle_anchor: "now" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		// Current tier and allowance are preserved for the rest of the cycle.
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanPendingTier).toBe("pro");
		expect(org?.devPlanCreditsUsed).toBe("12.5");
		expect(org?.devPlanCreditsLimit).toBe("87");
		// Scheduled changes never claim the upgrade lease.
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();

		// No transaction row: dev_plan_upgrade rows are payment rows (invoice
		// list, self-refund eligibility), so scheduling records only an audit
		// event.
		const transaction = await db.query.transaction.findFirst({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transaction).toBeUndefined();
	});

	it("blocks scheduling an upgrade while another change is pending", async () => {
		vi.stubEnv("STRIPE_DEV_PLAN_MAX_PRICE_ID", "price_max");
		await db
			.update(tables.organization)
			.set({ devPlanPendingTier: "pro" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "max",
				timing: "next_cycle",
			}),
		});

		expect(res.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});

	it("blocks a duplicate upgrade while another is in flight", async () => {
		// A double-clicked confirm: another request holds a fresh upgrade lease, so
		// the second request is rejected before any Stripe call, preventing a
		// second full-price charge and cycle reset.
		const leaseClaimedAt = new Date(nowSeconds * 1000);
		await db
			.update(tables.organization)
			.set({ devPlanTierChangeClaimedAt: leaseClaimedAt })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
			}),
		});

		expect(res.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("lite");
		// A rejected attempt must not release the lease held by the in-flight
		// upgrade.
		expect(org?.devPlanTierChangeClaimedAt?.getTime()).toBe(
			leaseClaimedAt.getTime(),
		);
	});

	it("re-claims a stale lease leaked by a request that never finished", async () => {
		// A prior upgrade attempt took the lease but died before completing or
		// releasing (crash, restart). The lease is well past the staleness window,
		// so a retry treats it as abandoned and the upgrade goes through instead of
		// 409ing indefinitely.
		await db
			.update(tables.organization)
			.set({
				devPlanTierChangeClaimedAt: new Date((nowSeconds - 1200) * 1000),
			})
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 7900 });
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			metadata: { devPlan: "pro" },
			latest_invoice: {
				id: "in_upgrade",
				amount_paid: 7900,
				payment_intent: { id: "pi_upgrade" },
			},
			items: {
				data: [
					{ id: "si_dev_plan", current_period_end: nowSeconds + THIRTY_DAYS },
				],
			},
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
			}),
		});

		expect(res.status).toBe(200);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("pro");
		// The completed upgrade released the lease.
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();
	});

	it("rejects a tier change on an already-ended subscription", async () => {
		// The subscription is fully canceled in Stripe but the
		// `customer.subscription.deleted` webhook hasn't reset the org yet. Stripe
		// would reject the price update with `invalid_canceled_subscription_fields`,
		// so bail out with a 409 before ever calling update.
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription({ status: "canceled" }),
		);

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "pro",
			}),
		});

		expect(res.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();

		// The change aborted before taking the lease, so nothing is persisted.
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("lite");
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();
	});

	it("self-heals an ended subscription on resume instead of failing", async () => {
		// The org still references a subscription Stripe has fully canceled (the
		// `customer.subscription.deleted` webhook was delayed or missed). Resuming
		// by clearing `cancel_at_period_end` would be rejected with
		// `invalid_canceled_subscription_fields`, so the handler must instead reset
		// the org to "none" and signal `ended` so the UI prompts a fresh subscribe.
		await db
			.update(tables.organization)
			.set({ devPlanCancelled: true })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription({
				status: "canceled",
				cancel_at_period_end: false,
			}),
		);

		const res = await app.request("/dev-plans/resume", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: false, ended: true });
		// Never attempt the update Stripe would reject.
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("none");
		expect(org?.devPlanCancelled).toBe(false);
		expect(org?.devPlanStripeSubscriptionId).toBeNull();
	});

	it("requires a payment method before resuming", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription({
				cancel_at_period_end: true,
				default_payment_method: null,
			}),
		);

		const res = await app.request("/dev-plans/resume", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({}),
		});

		expect(res.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});

	it("schedules a downgrade for renewal instead of applying it immediately", async () => {
		// Start on pro so switching to lite is a downgrade. The lower tier must not
		// take effect until renewal: devPlan stays pro, the current cycle's credits
		// are untouched, and the target tier is recorded as pending.
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		await db
			.update(tables.organization)
			.set({
				devPlan: "pro",
				devPlanCreditsLimit: "237",
				devPlanCreditsUsed: "40",
			})
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				newTier: "lite",
			}),
		});

		expect(res.status).toBe(200);
		// Stripe price is swapped so the renewal invoice bills the lower tier, but no
		// charge is collected and the cycle is NOT reset for a downgrade.
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			expect.objectContaining({
				items: [{ id: "si_dev_plan", price: "price_lite" }],
				proration_behavior: "none",
			}),
		);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			expect.objectContaining({ billing_cycle_anchor: "now" }),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		// Current tier and allowance are preserved for the rest of the cycle.
		expect(org?.devPlan).toBe("pro");
		expect(org?.devPlanPendingTier).toBe("lite");
		expect(org?.devPlanCreditsLimit).toBe("237");
		expect(org?.devPlanCreditsUsed).toBe("40");

		const transaction = await db.query.transaction.findFirst({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transaction?.type).toBe("dev_plan_downgrade");
	});

	it("rejects a scheduled downgrade while another tier change holds the lease", async () => {
		// Scheduled changes also write draft invoice amounts and must serialize.
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		await db
			.update(tables.organization)
			.set({
				devPlan: "pro",
				devPlanCreditsLimit: "237",
				devPlanTierChangeClaimedAt: new Date(nowSeconds * 1000),
			})
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});

		expect(res.status).toBe(409);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("pro");
		expect(org?.devPlanPendingTier).toBeNull();
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});

	it("blocks scheduling another downgrade while one is already pending", async () => {
		// A second downgrade can't be scheduled while one is pending; the user must
		// upgrade or cancel the pending downgrade first. No Stripe call is made.
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanPendingTier: "lite" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);

		const downgrade = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});
		expect(downgrade.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});

	it("allows an upgrade while a downgrade is pending and clears the pending tier", async () => {
		// An upgrade supersedes a scheduled downgrade: it applies immediately, starts
		// a fresh cycle and clears devPlanPendingTier.
		vi.stubEnv("STRIPE_DEV_PLAN_MAX_PRICE_ID", "price_max");
		await db
			.update(tables.organization)
			.set({
				devPlan: "pro",
				devPlanPendingTier: "lite",
				devPlanCreditsLimit: "237",
				devPlanCreditsUsed: "40",
			})
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.prices.retrieve.mockResolvedValue({ unit_amount: 17900 });
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			metadata: { devPlan: "max" },
			latest_invoice: {
				id: "in_max",
				amount_paid: 17900,
				payment_intent: { id: "pi_max" },
			},
			items: {
				data: [
					{ id: "si_dev_plan", current_period_end: nowSeconds + THIRTY_DAYS },
				],
			},
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "max" }),
		});

		expect(res.status).toBe(200);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("max");
		expect(org?.devPlanPendingTier).toBeNull();
		expect(org?.devPlanCreditsUsed).toBe("0");
		// Max allotment plus the unused pro remainder (237 - 40 = 197).
		expect(org?.devPlanCreditsLimit).toBe(
			String(getDevPlanCreditsLimit("max") + 197),
		);
	});

	it("cancels a scheduled downgrade and reverts the Stripe price to the current tier", async () => {
		// Cancelling reverts the price swapped in when the downgrade was scheduled,
		// keeps the user on their current tier, and clears the pending tier.
		vi.stubEnv("STRIPE_DEV_PLAN_MAX_PRICE_ID", "price_max");
		await db
			.update(tables.organization)
			.set({ devPlan: "max", devPlanPendingTier: "pro" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "max" } },
				// Price was swapped to the lower (pro) tier when scheduling.
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});

		const res = await app.request("/dev-plans/cancel-downgrade", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		expect(res.status).toBe(200);
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			expect.objectContaining({
				items: [{ id: "si_dev_plan", price: "price_max" }],
				proration_behavior: "none",
			}),
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("max");
		expect(org?.devPlanPendingTier).toBeNull();
	});

	it("cancel-downgrade returns 400 when there is no scheduled downgrade", async () => {
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanPendingTier: null })
			.where(eq(tables.organization.id, ORG_ID));

		const res = await app.request("/dev-plans/cancel-downgrade", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(400);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});

	it("re-prices an already-drafted renewal invoice when scheduling a downgrade", async () => {
		// Stripe drafts the renewal invoice up to an hour before charging it. A
		// downgrade inside that window swaps the subscription price too late for
		// the draft, so without an adjustment the renewal bills the old (higher)
		// tier while the webhook grants the lower tier's credits.
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanCreditsLimit: "237" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});
		stripeMock.invoices.list.mockResolvedValue({
			data: [
				{
					id: "in_renewal_draft",
					status: "draft",
					customer: "cus_dev_plan",
					billing_reason: "subscription_cycle",
					currency: "usd",
					lines: {
						data: [
							{
								amount: 7900,
								parent: { type: "subscription_item_details" },
								metadata: {},
							},
						],
					},
				},
			],
		});
		stripeMock.prices.retrieve.mockResolvedValue({
			id: "price_lite",
			unit_amount: 2900,
			currency: "usd",
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});

		expect(res.status).toBe(200);
		// The draft still bills pro ($79); the adjustment brings it down to the
		// lite price ($29) the renewal webhook will apply.
		expect(stripeMock.prices.retrieve).toHaveBeenCalledWith("price_lite");
		expect(stripeMock.invoices.addLines).toHaveBeenCalledWith(
			"in_renewal_draft",
			expect.objectContaining({
				invoice_metadata: { devPlanRenewalPriceId: "price_lite" },
				lines: [
					expect.objectContaining({
						amount: -5000,
						metadata: expect.objectContaining({
							devPlanRenewalReprice: "true",
						}),
					}),
				],
			}),
			{
				idempotencyKey:
					"dev-plan-renewal-reprice-v2:in_renewal_draft:0:7900:price_lite",
			},
		);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlan).toBe("pro");
		expect(org?.devPlanPendingTier).toBe("lite");
	});

	it("skips the draft adjustment when the draft already bills the new price", async () => {
		// The draft can be created concurrently with (or after) the price swap, in
		// which case it already bills the new tier and must not be adjusted again.
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanCreditsLimit: "237" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});
		stripeMock.invoices.list.mockResolvedValue({
			data: [
				{
					id: "in_renewal_draft",
					status: "draft",
					customer: "cus_dev_plan",
					billing_reason: "subscription_cycle",
					currency: "usd",
					lines: {
						data: [
							{
								amount: 2900,
								parent: { type: "subscription_item_details" },
								metadata: {},
							},
						],
					},
				},
			],
		});
		stripeMock.prices.retrieve.mockResolvedValue({
			id: "price_lite",
			unit_amount: 2900,
			currency: "usd",
		});

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});

		expect(res.status).toBe(200);
		expect(stripeMock.invoices.addLines).not.toHaveBeenCalled();
	});

	it("schedules the downgrade even if re-pricing the draft fails", async () => {
		// Re-pricing is best-effort: a Stripe failure there must not leave the
		// price swapped without the pending tier recorded (the reverse mismatch).
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanCreditsLimit: "237" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});
		stripeMock.invoices.list.mockRejectedValue(new Error("stripe unavailable"));

		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});

		expect(res.status).toBe(200);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanPendingTier).toBe("lite");
	});

	it("re-prices the draft back to the current tier on cancel-downgrade", async () => {
		// Scheduling the downgrade inside the pre-renewal window added a negative
		// adjustment to the draft; cancelling must bring the draft back to the
		// current tier's price, netting out the earlier adjustment.
		vi.stubEnv("STRIPE_DEV_PLAN_PRO_PRICE_ID", "price_pro");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanPendingTier: "lite" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				// Price was swapped to the lower (lite) tier when scheduling.
				{ price: { id: "price_lite" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});
		stripeMock.invoices.list.mockResolvedValue({
			data: [
				{
					id: "in_renewal_draft",
					status: "draft",
					customer: "cus_dev_plan",
					billing_reason: "subscription_cycle",
					currency: "usd",
					lines: {
						data: [
							{
								amount: 7900,
								parent: { type: "subscription_item_details" },
								metadata: {},
							},
							{
								amount: -5000,
								parent: { type: "invoice_item_details" },
								metadata: { devPlanRenewalReprice: "true" },
							},
						],
					},
				},
			],
		});
		stripeMock.prices.retrieve.mockResolvedValue({
			id: "price_pro",
			unit_amount: 7900,
			currency: "usd",
		});

		const res = await app.request("/dev-plans/cancel-downgrade", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		expect(res.status).toBe(200);
		// Net billed is $29 (7900 - 5000); the counter-adjustment restores $79.
		expect(stripeMock.prices.retrieve).toHaveBeenCalledWith("price_pro");
		expect(stripeMock.invoices.addLines).toHaveBeenCalledWith(
			"in_renewal_draft",
			expect.objectContaining({
				invoice_metadata: { devPlanRenewalPriceId: "price_pro" },
				lines: [
					expect.objectContaining({
						amount: 5000,
						metadata: expect.objectContaining({
							devPlanRenewalReprice: "true",
						}),
					}),
				],
			}),
			{
				idempotencyKey:
					"dev-plan-renewal-reprice-v2:in_renewal_draft:1:2900:price_pro",
			},
		);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanPendingTier).toBeNull();
	});

	it("nets adjustment lines beyond the embedded first page of the draft", async () => {
		// Stripe only embeds the first page of an invoice's lines. Earlier
		// adjustments past that page must still be netted, or the new adjustment
		// would overshoot the target price.
		vi.stubEnv("STRIPE_DEV_PLAN_PRO_PRICE_ID", "price_pro");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanPendingTier: "lite" })
			.where(eq(tables.organization.id, ORG_ID));

		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_lite" } },
			),
		);
		stripeMock.subscriptions.update.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			items: { data: [{ id: "si_dev_plan" }] },
		});
		stripeMock.invoices.list.mockResolvedValue({
			data: [
				{
					id: "in_renewal_draft",
					status: "draft",
					customer: "cus_dev_plan",
					billing_reason: "subscription_cycle",
					currency: "usd",
					lines: {
						has_more: true,
						data: [
							{
								id: "il_sub",
								amount: 7900,
								parent: { type: "subscription_item_details" },
								metadata: {},
							},
						],
					},
				},
			],
		});
		stripeMock.invoices.listLineItems.mockResolvedValue({
			has_more: false,
			data: [
				{
					id: "il_adjust",
					amount: -5000,
					parent: { type: "invoice_item_details" },
					metadata: { devPlanRenewalReprice: "true" },
				},
			],
		});
		stripeMock.prices.retrieve.mockResolvedValue({
			id: "price_pro",
			unit_amount: 7900,
			currency: "usd",
		});

		const res = await app.request("/dev-plans/cancel-downgrade", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		expect(res.status).toBe(200);
		expect(stripeMock.invoices.listLineItems).toHaveBeenCalledWith(
			"in_renewal_draft",
			{ limit: 100, starting_after: "il_sub" },
		);
		expect(stripeMock.invoices.addLines).toHaveBeenCalledWith(
			"in_renewal_draft",
			expect.objectContaining({
				lines: [expect.objectContaining({ amount: 5000 })],
			}),
			{
				idempotencyKey:
					"dev-plan-renewal-reprice-v2:in_renewal_draft:1:2900:price_pro",
			},
		);
	});
	it("serializes different scheduled targets and cancellation against the same draft", async () => {
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		vi.stubEnv("STRIPE_DEV_PLAN_MAX_PRICE_ID", "price_max");
		await db
			.update(tables.organization)
			.set({ devPlan: "pro", devPlanPendingTier: null })
			.where(eq(tables.organization.id, ORG_ID));
		let started!: () => void;
		let finish!: () => void;
		const entered = new Promise<void>((r) => {
			started = r;
		});
		const held = new Promise<void>((r) => {
			finish = r;
		});
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(
				{ metadata: { devPlan: "pro" } },
				{ price: { id: "price_pro" } },
			),
		);
		stripeMock.subscriptions.update.mockImplementationOnce(async () => {
			started();
			await held;
			return { id: SUBSCRIPTION_ID };
		});
		const request = (newTier: string) =>
			app.request("/dev-plans/change-tier", {
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({ newTier, timing: "next_cycle" }),
			});
		const first = request("lite");
		await entered;
		try {
			expect((await request("max")).status).toBe(409);
			expect(stripeMock.subscriptions.update).toHaveBeenCalledTimes(1);
		} finally {
			finish();
		}
		expect((await first).status).toBe(200);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanPendingTier).toBe("lite");
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();
	});
	it("rejects a stale scheduling snapshot before the Stripe write", async () => {
		await db
			.update(tables.organization)
			.set({ devPlan: "pro" })
			.where(eq(tables.organization.id, ORG_ID));
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		stripeMock.subscriptions.retrieve.mockImplementationOnce(async () => {
			await db
				.update(tables.organization)
				.set({ devPlanPendingTier: "max" })
				.where(eq(tables.organization.id, ORG_ID));
			return retrievedSubscription();
		});
		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});
		expect(res.status).toBe(409);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
	});
	it("keeps the pending tier unchanged when the Stripe price update fails", async () => {
		await db
			.update(tables.organization)
			.set({ devPlan: "pro" })
			.where(eq(tables.organization.id, ORG_ID));
		vi.stubEnv("STRIPE_DEV_PLAN_LITE_PRICE_ID", "price_lite");
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);
		stripeMock.subscriptions.update.mockRejectedValueOnce(
			new Error("fixture failure"),
		);
		const res = await app.request("/dev-plans/change-tier", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ newTier: "lite" }),
		});
		expect(res.status).toBe(500);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.devPlanPendingTier).toBeNull();
		expect(org?.devPlanTierChangeClaimedAt).toBeNull();
	});
});

describe("DevPass no-training settings", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			kind: "devpass",
			devPlan: "pro",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	it("defaults status to standard routing", async () => {
		const response = await app.request("/dev-plans/status", {
			headers: { Cookie: token },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ blockApiTraining: false });
	});

	it("enables no-training routing with a canonical policy", async () => {
		const response = await app.request("/dev-plans/settings", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ blockApiTraining: true }),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ blockApiTraining: true });
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: ORG_ID } },
				})
			)?.providerCompliancePolicy,
		).toEqual({ enabled: true, blockApiTraining: true });

		const auditLog = await db.query.auditLog.findFirst({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "dev_plan.update_settings" },
			},
		});
		expect(auditLog?.metadata).toMatchObject({
			changes: {
				blockApiTraining: { old: false, new: true },
			},
		});
	});

	it("invalidates the gateway organization cache", async () => {
		await redisClient.flushdb();
		const organizationTableName = getTableName(tables.organization);
		const readGatewayPolicy = async () =>
			await swrWrap(`org:${ORG_ID}`, [organizationTableName], async () => {
				const organizations = await cdb
					.select()
					.from(tables.organization)
					.where(eq(tables.organization.id, ORG_ID))
					.limit(1)
					.$withCache({
						tag: organizationCacheTag(ORG_ID),
						autoInvalidate: true,
					});
				return organizations[0]?.providerCompliancePolicy;
			});

		expect(await readGatewayPolicy()).toBeNull();
		await waitForSwrMirrorWrites();

		const response = await app.request("/dev-plans/settings", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ blockApiTraining: true }),
		});
		expect(response.status).toBe(200);
		expect(await readGatewayPolicy()).toEqual({
			enabled: true,
			blockApiTraining: true,
		});
	});

	it("returns to standard routing by clearing a canonical policy", async () => {
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					blockApiTraining: true,
				},
			})
			.where(eq(tables.organization.id, ORG_ID));

		const response = await app.request("/dev-plans/settings", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ blockApiTraining: false }),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ blockApiTraining: false });
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: ORG_ID } },
				})
			)?.providerCompliancePolicy,
		).toBeNull();
	});

	it("preserves enterprise compliance settings when toggling", async () => {
		// A devpass-kind org with enterprise access may hold a full policy; the
		// toggle must only flip blockApiTraining, never wipe the other settings.
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					blockApiTraining: true,
					requireGdpr: true,
					allowedProviders: ["openai"],
				},
			})
			.where(eq(tables.organization.id, ORG_ID));

		const response = await app.request("/dev-plans/settings", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ blockApiTraining: false }),
		});

		expect(response.status).toBe(200);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: ORG_ID } },
				})
			)?.providerCompliancePolicy,
		).toEqual({
			enabled: true,
			blockApiTraining: false,
			requireGdpr: true,
			allowedProviders: ["openai"],
		});
	});

	it("rejects updates without an active DevPass subscription", async () => {
		await db
			.update(tables.organization)
			.set({ devPlan: "none" })
			.where(eq(tables.organization.id, ORG_ID));

		const response = await app.request("/dev-plans/settings", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ blockApiTraining: true }),
		});

		expect(response.status).toBe(400);
	});
});

describe("dev plan status billing history", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			kind: "devpass",
			devPlan: "lite",
			devPlanStripeSubscriptionId: SUBSCRIPTION_ID,
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function getStatus() {
		const res = await app.request("/dev-plans/status", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		return await res.json();
	}

	it("reports no billing history before the first charge", async () => {
		expect(await getStatus()).toMatchObject({
			hasPersonalOrg: true,
			hasBillingHistory: false,
		});
	});

	it("reports billing history once a plan payment exists", async () => {
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "29",
			currency: "USD",
			status: "completed",
		});

		expect(await getStatus()).toMatchObject({ hasBillingHistory: true });
	});

	it("keeps reporting billing history after the plan ends", async () => {
		// Ending a plan clears every devPlan* column, so the invoices are the only
		// remaining signal that this user still needs the billing page.
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "29",
			currency: "USD",
			status: "completed",
		});
		await db
			.update(tables.organization)
			.set({ devPlan: "none", devPlanStripeSubscriptionId: null })
			.where(eq(tables.organization.id, ORG_ID));

		expect(await getStatus()).toMatchObject({
			devPlan: "none",
			hasBillingHistory: true,
		});
	});

	it("ignores non-invoice bookkeeping rows", async () => {
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_cancel",
			currency: "USD",
			status: "completed",
		});

		expect(await getStatus()).toMatchObject({ hasBillingHistory: false });
	});

	it("counts legacy pre-rename subscription rows", async () => {
		// Dev plans were billed as `subscription_*` before the DevPass rename; on
		// a devpass-kind org those rows are a past DevPass subscriber.
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "subscription_start",
			amount: "50",
			currency: "USD",
			status: "completed",
		});
		await db
			.update(tables.organization)
			.set({ devPlan: "none", devPlanStripeSubscriptionId: null })
			.where(eq(tables.organization.id, ORG_ID));

		expect(await getStatus()).toMatchObject({ hasBillingHistory: true });
	});

	it("counts an unsettled charge, matching the invoice list", async () => {
		// The invoices endpoint renders pending and failed charges too (with a
		// status badge), so the page has content to show and must stay reachable.
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_start",
			amount: "29",
			currency: "USD",
			status: "failed",
		});

		expect(await getStatus()).toMatchObject({ hasBillingHistory: true });
	});
});

describe("dev plan billing history list", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			kind: "devpass",
			devPlan: "none",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function getInvoices() {
		const res = await app.request("/dev-plans/invoices", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			invoices: {
				id: string;
				type: string;
				amount: string | null;
				creditAmount: string | null;
			}[];
		};
		return body.invoices;
	}

	it("lists refunds and plan lifecycle rows alongside the charges", async () => {
		await db.insert(tables.transaction).values([
			{
				id: "tx-start",
				organizationId: ORG_ID,
				type: "dev_plan_start",
				amount: "29",
				creditAmount: "87",
				status: "completed",
				createdAt: new Date("2026-07-15T00:00:00Z"),
			},
			{
				id: "tx-cancel",
				organizationId: ORG_ID,
				type: "dev_plan_cancel",
				status: "completed",
				createdAt: new Date("2026-07-31T00:00:00Z"),
			},
			{
				id: "tx-refund",
				organizationId: ORG_ID,
				type: "credit_refund",
				amount: "29",
				creditAmount: "0",
				status: "completed",
				relatedTransactionId: "tx-start",
				createdAt: new Date("2026-08-12T00:00:00Z"),
			},
			{
				id: "tx-end",
				organizationId: ORG_ID,
				type: "dev_plan_end",
				status: "completed",
				createdAt: new Date("2026-08-12T00:01:00Z"),
			},
		]);

		const invoices = await getInvoices();

		expect(invoices.map((i) => i.id)).toEqual([
			"tx-end",
			"tx-refund",
			"tx-cancel",
			"tx-start",
		]);
		expect(invoices[1]).toMatchObject({
			type: "credit_refund",
			amount: "29",
		});
	});

	it("still hides negative top-up reversal rows", async () => {
		await db.insert(tables.transaction).values([
			{
				id: "tx-topup",
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: "26.25",
				creditAmount: "25",
				status: "completed",
				createdAt: new Date("2026-08-02T00:00:00Z"),
			},
			{
				id: "tx-topup-reversal",
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: "-26.25",
				creditAmount: "-25",
				status: "completed",
				createdAt: new Date("2026-08-03T00:00:00Z"),
			},
		]);

		expect((await getInvoices()).map((i) => i.id)).toEqual(["tx-topup"]);
	});
});

describe("dev plan payment method removal", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			stripeCustomerId: "cus_dev_plan",
			kind: "devpass",
			devPlan: "lite",
			devPlanStripeSubscriptionId: SUBSCRIPTION_ID,
			devPlanCardFingerprint: "fp_current",
			autoTopUpEnabled: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});

		stripeMock.customers.update.mockResolvedValue({ id: "cus_dev_plan" });
		stripeMock.paymentMethods.detach.mockResolvedValue({ id: "pm_current" });
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			id: "pm_current",
			type: "card",
			customer: "cus_dev_plan",
			card: {
				brand: "visa",
				last4: "4242",
				exp_month: 12,
				exp_year: 2030,
				fingerprint: "fp_current",
			},
		});
		stripeMock.paymentMethods.list.mockResolvedValue({
			data: [
				{
					id: "pm_current",
					type: "card",
					customer: "cus_dev_plan",
					card: {
						brand: "visa",
						last4: "4242",
						exp_month: 12,
						exp_year: 2030,
						fingerprint: "fp_current",
					},
				},
			],
			has_more: false,
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	it("rejects removal while the subscription can still renew", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			cancel_at_period_end: false,
			default_payment_method: "pm_current",
		});

		const response = await app.request("/dev-plans/payment-method", {
			method: "DELETE",
			headers: { Cookie: token },
		});

		expect(response.status).toBe(409);
		expect(stripeMock.paymentMethods.detach).not.toHaveBeenCalled();
		expect(
			await db.query.devPlanCardFingerprintHistory.findMany(),
		).toHaveLength(0);
	});

	it("detaches cards after cancellation and retains every fingerprint", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			cancel_at_period_end: true,
			default_payment_method: "pm_current",
		});
		stripeMock.paymentMethods.list.mockResolvedValue({
			data: [
				{
					id: "pm_current",
					type: "card",
					customer: "cus_dev_plan",
					card: { fingerprint: "fp_current" },
				},
				{
					id: "pm_previous",
					type: "card",
					customer: "cus_dev_plan",
					card: { fingerprint: "fp_previous" },
				},
			],
			has_more: false,
		});
		await db.insert(tables.paymentMethod).values({
			organizationId: ORG_ID,
			stripePaymentMethodId: "pm_current",
			type: "card",
			isDefault: true,
		});

		const response = await app.request("/dev-plans/payment-method", {
			method: "DELETE",
			headers: { Cookie: token },
		});

		expect(response.status).toBe(200);
		expect(stripeMock.paymentMethods.detach).toHaveBeenCalledTimes(2);
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			{ default_payment_method: "" },
		);
		expect(stripeMock.customers.update).toHaveBeenCalledWith("cus_dev_plan", {
			invoice_settings: { default_payment_method: "" },
		});
		const fingerprints = await db.query.devPlanCardFingerprintHistory.findMany({
			orderBy: { fingerprint: "asc" },
		});
		expect(fingerprints.map((entry) => entry.fingerprint)).toEqual([
			"fp_current",
			"fp_previous",
		]);
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org).toMatchObject({
			autoTopUpEnabled: false,
			devPlanCardFingerprint: "fp_current",
		});
		expect(await db.query.paymentMethod.findMany()).toHaveLength(0);
	});

	it("allows a card from a subscription that never became active", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "incomplete",
			cancel_at_period_end: false,
			default_payment_method: "pm_current",
		});

		const getResponse = await app.request("/dev-plans/payment-method", {
			headers: { Cookie: token },
		});
		expect(getResponse.status).toBe(200);
		expect(await getResponse.json()).toMatchObject({
			canRemove: true,
			card: { brand: "visa", last4: "4242" },
		});

		const deleteResponse = await app.request("/dev-plans/payment-method", {
			method: "DELETE",
			headers: { Cookie: token },
		});
		expect(deleteResponse.status).toBe(200);
	});

	it("continues cleanup when detaching a card fails", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			id: SUBSCRIPTION_ID,
			customer: "cus_dev_plan",
			status: "active",
			cancel_at_period_end: true,
			default_payment_method: "pm_current",
		});
		stripeMock.paymentMethods.detach.mockRejectedValueOnce(
			new Error("resource_missing"),
		);
		await db.insert(tables.paymentMethod).values({
			organizationId: ORG_ID,
			stripePaymentMethodId: "pm_current",
			type: "card",
			isDefault: true,
		});

		const response = await app.request("/dev-plans/payment-method", {
			method: "DELETE",
			headers: { Cookie: token },
		});

		expect(response.status).toBe(200);
		expect(await db.query.paymentMethod.findMany()).toHaveLength(0);
		const org = await db.query.organization.findFirst({
			where: { id: ORG_ID },
		});
		expect(org?.autoTopUpEnabled).toBe(false);
	});
});

describe("dev plan cancellation", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		stripeMock.invoices.list.mockResolvedValue({ data: [] });
		stripeMock.subscriptions.update.mockResolvedValue({ status: "active" });
		token = await createTestUser();
		nowSecondsValue = Math.floor(Date.now() / 1000);

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			stripeCustomerId: "cus_dev_plan",
			kind: "devpass",
			devPlan: "pro",
			devPlanCreditsUsed: "302.79",
			devPlanCreditsLimit: "302.79",
			devPlanStripeSubscriptionId: SUBSCRIPTION_ID,
			devPlanCycle: "monthly",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function cancel() {
		return await app.request("/dev-plans/cancel", {
			method: "POST",
			headers: { Cookie: token },
		});
	}

	it("defers an active subscription to period end", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription(),
		);

		const res = await cancel();

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true, immediate: false });
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			{ cancel_at_period_end: true },
		);
		expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripeMock.invoices.voidInvoice).not.toHaveBeenCalled();
	}, 15_000);

	it("ends an unpaid subscription now and voids the failed renewal invoice", async () => {
		// The renewal invoice failed and Stripe keeps retrying it; deferring the
		// cancel to period end would leave those retries running for weeks.
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription({ status: "past_due" }),
		);
		stripeMock.invoices.list.mockImplementation(
			(params: { status: "draft" | "open" }) =>
				Promise.resolve({
					data:
						params.status === "open"
							? [
									{
										id: "in_failed_renewal",
										status: "open",
										billing_reason: "subscription_cycle",
									},
								]
							: [],
				}),
		);

		const res = await cancel();

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true, immediate: true });
		expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith(
			SUBSCRIPTION_ID,
			{ invoice_now: false, prorate: false },
		);
		expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
		expect(stripeMock.invoices.voidInvoice).toHaveBeenCalledWith(
			"in_failed_renewal",
		);
		expect(
			await db.query.organization.findFirst({ where: { id: ORG_ID } }),
		).toMatchObject({
			devPlan: "none",
			devPlanStripeSubscriptionId: null,
			devPlanCreditsLimit: "0",
		});
	}, 15_000);

	it.each(["canceled", "incomplete_expired"])(
		"self-heals and audits an already %s subscription",
		async (status) => {
			stripeMock.subscriptions.retrieve.mockResolvedValue(
				retrievedSubscription({ status }),
			);
			const res = await cancel();
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ success: true, immediate: true });
			expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
			expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
			expect(
				await db.query.organization.findFirst({ where: { id: ORG_ID } }),
			).toMatchObject({ devPlan: "none", devPlanStripeSubscriptionId: null });
			expect(
				await db.query.auditLog.findFirst({
					where: { organizationId: ORG_ID, action: "dev_plan.cancel" },
				}),
			).toBeDefined();
		},
	);

	it("does not clear a replacement subscription activated during cancellation", async () => {
		stripeMock.subscriptions.retrieve.mockResolvedValue(
			retrievedSubscription({ status: "past_due" }),
		);
		stripeMock.subscriptions.cancel.mockImplementationOnce(async () => {
			await db
				.update(tables.organization)
				.set({ devPlanStripeSubscriptionId: "sub_replacement" })
				.where(eq(tables.organization.id, ORG_ID));
		});
		expect((await cancel()).status).toBe(200);
		expect(
			await db.query.organization.findFirst({ where: { id: ORG_ID } }),
		).toMatchObject({
			devPlan: "pro",
			devPlanStripeSubscriptionId: "sub_replacement",
		});
	});
});

describe("chat plan cancellation", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		stripeMock.invoices.list.mockResolvedValue({ data: [] });
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Personal Org",
			billingEmail: "admin@example.com",
			kind: "chat",
			chatPlan: "pro",
			chatPlanCreditsLimit: "100",
			chatPlanStripeSubscriptionId: SUBSCRIPTION_ID,
			chatPlanCardFingerprint: "fp_chat_cancel",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	it.each(["past_due", "canceled"])(
		"clears local state and audits a %s subscription",
		async (status) => {
			stripeMock.subscriptions.retrieve.mockResolvedValue({ status });
			const res = await app.request("/chat-plans/cancel", {
				method: "POST",
				headers: { Cookie: token },
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ success: true, immediate: true });
			expect(
				await db.query.organization.findFirst({ where: { id: ORG_ID } }),
			).toMatchObject({
				chatPlan: "none",
				chatPlanStripeSubscriptionId: null,
				chatPlanCreditsLimit: "0",
				chatPlanCardFingerprint: null,
			});
			expect(
				await db.query.auditLog.findFirst({
					where: { organizationId: ORG_ID, action: "chat_plan.cancel" },
				}),
			).toBeDefined();
		},
	);
});
