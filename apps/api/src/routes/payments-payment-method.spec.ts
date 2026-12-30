import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { topUpVelocityKey } from "@llmgateway/shared";

const stripeMock = vi.hoisted(() => ({
	customers: {
		update: vi.fn(),
	},
	paymentIntents: {
		create: vi.fn(),
	},
	paymentMethods: {
		retrieve: vi.fn(),
	},
}));

interface StripeModule {
	default: typeof Stripe;
}

vi.mock("stripe", async (importOriginal) => {
	const actual = await importOriginal<StripeModule>();
	return {
		default: Object.assign(
			function MockStripe() {
				return stripeMock;
			},
			{ errors: actual.default.errors },
		),
	};
});

process.env.STRIPE_SECRET_KEY ??= "sk_test_mock";

const ORGANIZATION_ID = "test-payment-org";
const STRIPE_CUSTOMER_ID = "cus_payment";
const PAYMENT_METHOD_ID = "pm_detached";
const UNUSABLE_MESSAGE =
	"This payment method can't be used. Choose another one or add a new card.";

async function createPaymentIntentRequest(token: string) {
	return await app.request("/payments/create-payment-intent", {
		method: "POST",
		headers: {
			Cookie: token,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			amount: 10,
			organizationId: ORGANIZATION_ID,
			stripePaymentMethodId: PAYMENT_METHOD_ID,
		}),
	});
}

describe("payment intent payment method errors", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORGANIZATION_ID,
			name: "Payment Test Organization",
			billingEmail: "admin@example.com",
			stripeCustomerId: STRIPE_CUSTOMER_ID,
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORGANIZATION_ID,
			role: "owner",
		});
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			id: PAYMENT_METHOD_ID,
			customer: null,
			card: { country: "US" },
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	it("forwards Stripe client errors and logs a warning", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const stripeMessage =
			"The provided PaymentMethod was previously used without Customer attachment.";
		stripeMock.paymentIntents.create.mockRejectedValue(
			new Stripe.errors.StripeInvalidRequestError({
				type: "invalid_request_error",
				message: stripeMessage,
				param: "payment_method",
				statusCode: 400,
			}),
		);

		const response = await createPaymentIntentRequest(token);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: stripeMessage,
		});
		expect(warn).toHaveBeenCalledWith(
			"Stripe client error on payment intent creation",
			expect.objectContaining({
				stripeMessage,
				stripeStatusCode: 400,
			}),
		);
	});

	it("forwards Stripe server errors and logs an error", async () => {
		const logError = vi
			.spyOn(logger, "error")
			.mockImplementation(() => undefined);
		const stripeMessage = "Stripe is temporarily unavailable.";
		stripeMock.paymentIntents.create.mockRejectedValue(
			new Stripe.errors.StripeAPIError({
				type: "api_error",
				message: stripeMessage,
				statusCode: 503,
			}),
		);

		const response = await createPaymentIntentRequest(token);

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			message: stripeMessage,
		});
		expect(logError).toHaveBeenCalledWith(
			"Stripe error on payment intent creation",
			expect.any(Stripe.errors.StripeAPIError),
			expect.objectContaining({
				stripeMessage,
				stripeStatusCode: 503,
			}),
		);
	});

	it.each([
		[
			"does not exist",
			() =>
				stripeMock.paymentMethods.retrieve.mockRejectedValue(
					new Stripe.errors.StripeInvalidRequestError({
						type: "invalid_request_error",
						code: "resource_missing",
						message: `No such PaymentMethod: '${PAYMENT_METHOD_ID}'`,
						param: "payment_method",
						statusCode: 404,
					}),
				),
		],
		[
			"belongs to another customer",
			() =>
				stripeMock.paymentMethods.retrieve.mockResolvedValue({
					id: PAYMENT_METHOD_ID,
					customer: "cus_other",
					card: { country: "US" },
				}),
		],
	])(
		"answers 400 with one neutral message when the payment method %s",
		async (_name, mockRetrieve) => {
			vi.stubEnv("GATEWAY_TOPUP_VELOCITY_ENABLED", "true");
			await redisClient.del(topUpVelocityKey(ORGANIZATION_ID));
			const logError = vi
				.spyOn(logger, "error")
				.mockImplementation(() => undefined);
			mockRetrieve();

			const response = await createPaymentIntentRequest(token);

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: true,
				status: 400,
				message: UNUSABLE_MESSAGE,
			});
			expect(logError).not.toHaveBeenCalled();
			expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
			// Nothing was charged, so the top-up allowance is free again.
			expect(await redisClient.get(topUpVelocityKey(ORGANIZATION_ID))).toBe(
				"0",
			);
		},
	);

	it.each([
		[
			"another invalid request",
			new Stripe.errors.StripeInvalidRequestError({
				type: "invalid_request_error",
				code: "parameter_invalid_empty",
				message: "Invalid request",
				statusCode: 400,
			}),
		],
		[
			"a rejected platform key",
			new Stripe.errors.StripeAuthenticationError({
				type: "invalid_request_error",
				message: "Invalid API Key provided",
				statusCode: 401,
			}),
		],
		[
			"a provider outage",
			new Stripe.errors.StripeAPIError({
				type: "api_error",
				message: "Stripe is temporarily unavailable.",
				statusCode: 503,
			}),
		],
		["a network error", new Error("socket hang up")],
	])(
		"keeps the 500 and its log when the lookup fails on %s",
		async (_n, err) => {
			const logError = vi
				.spyOn(logger, "error")
				.mockImplementation(() => undefined);
			stripeMock.paymentMethods.retrieve.mockRejectedValue(err);

			const response = await createPaymentIntentRequest(token);

			expect(response.status).toBe(500);
			expect(await response.json()).toMatchObject({
				message: "Internal Server Error",
			});
			expect(logError).toHaveBeenCalledWith("Unhandled error", err);
			expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		},
	);

	it.each([
		["the organization's own", STRIPE_CUSTOMER_ID, "US", 1050, false],
		["a not yet attached", null, "US", 1050, false],
		["a foreign", STRIPE_CUSTOMER_ID, "DE", 1065, true],
	])(
		"still creates the payment intent with %s card",
		async (_name, customer, country, amount, isInternational) => {
			stripeMock.paymentMethods.retrieve.mockResolvedValue({
				id: PAYMENT_METHOD_ID,
				customer,
				card: { country },
			});
			stripeMock.paymentIntents.create.mockResolvedValue({
				client_secret: "test-client-secret",
			});

			const response = await createPaymentIntentRequest(token);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				clientSecret: "test-client-secret",
				totalAmount: amount / 100,
				isInternational,
			});
			expect(stripeMock.paymentIntents.create).toHaveBeenCalledWith(
				expect.objectContaining({
					amount,
					customer: STRIPE_CUSTOMER_ID,
					payment_method: PAYMENT_METHOD_ID,
				}),
			);
		},
	);
});
