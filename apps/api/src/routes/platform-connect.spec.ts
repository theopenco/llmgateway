import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const PLATFORM_SECRET = ["sk", "live", "platform"].join("_");
const ORG_ID = "test-org-id";

const stripeMock = vi.hoisted(() => ({ transfers: { create: vi.fn() } }));

vi.mock("stripe", () => ({
	default: function MockStripe() {
		return stripeMock;
	},
}));

process.env.STRIPE_SECRET_KEY ??= "sk_test_mock";

describe("platform margin payouts", () => {
	beforeEach(async () => {
		stripeMock.transfers.create.mockReset();
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Test Organization",
			billingEmail: "test@example.com",
			endUserMarginBalance: "30",
			stripeConnectAccountId: "acct_margin_payout_test",
			stripeConnectOnboarded: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
		await db.insert(tables.project).values({
			id: "test-project-id",
			name: "Test Project",
			organizationId: ORG_ID,
			endUserEnabled: true,
		});
		await db.insert(tables.apiKey).values({
			id: "test-platform-secret-key-id",
			...hashApiKeyForStorage(PLATFORM_SECRET),
			projectId: "test-project-id",
			description: "Platform secret",
			keyType: "platform_secret",
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	const payout = () =>
		app.request("/v1/connect/payouts", {
			method: "POST",
			headers: { Authorization: `Bearer ${PLATFORM_SECRET}` },
		});

	const marginBalance = async () => {
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		return Number(org?.endUserMarginBalance);
	};

	const payoutRows = async () =>
		await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "end_user_margin_payout" },
			},
		});

	test("transfers the margin balance", async () => {
		const res = await payout();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ amount: "30.00" });
		expect(await marginBalance()).toBe(0);
		expect(await payoutRows()).toMatchObject([
			{
				status: "completed",
				amount: "30.00",
				description: "End-user margin payout (transfer tr_margin_test)",
			},
		]);
	});

	test.each([
		["a timeout", { type: "StripeConnectionError" }],
		["a server error", { type: "StripeAPIError", statusCode: 500 }],
		["a rate limit", { type: "StripeRateLimitError", statusCode: 429 }],
	])("keeps the amount reserved after %s", async (_case, details) => {
		stripeMock.transfers.create.mockRejectedValueOnce(
			Object.assign(new Error("No answer"), details),
		);

		const res = await payout();
		expect(res.status).toBe(502);
		expect(await marginBalance()).toBe(0);
		const [pending] = await payoutRows();
		expect(pending).toMatchObject({ status: "pending", amount: "30.00" });
		// The worker retries a pending row with this same reference and key.
		const [params, options] = stripeMock.transfers.create.mock.calls[0];
		expect(params).toEqual({
			amount: 3000,
			currency: "usd",
			destination: "acct_margin_payout_test",
			metadata: {
				organizationId: ORG_ID,
				kind: "end_user_margin_payout",
				payoutRef: pending.id,
			},
		});
		expect(options.idempotencyKey).toBe(
			`margin_payout_${ORG_ID}_${pending.id}`,
		);

		const again = await payout();
		expect(again.status).toBe(400);
		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(1);
	});

	test("returns the amount to the balance when Stripe refuses the transfer", async () => {
		stripeMock.transfers.create.mockRejectedValueOnce(
			Object.assign(new Error("insufficient platform balance"), {
				type: "StripeInvalidRequestError",
				statusCode: 400,
			}),
		);

		const res = await payout();
		expect(res.status).toBe(500);
		expect(await marginBalance()).toBe(30);
		expect(await payoutRows()).toMatchObject([{ status: "failed" }]);
	});

	test("keeps the margin balance while the organization is under risk review", async () => {
		await db
			.update(tables.organization)
			.set({ riskFlagged: true })
			.where(eq(tables.organization.id, ORG_ID));

		const res = await payout();
		expect(res.status).toBe(403);
		expect(stripeMock.transfers.create).not.toHaveBeenCalled();
		expect(await marginBalance()).toBe(30);
	});

	test("keeps the margin balance when a risk review starts during the request", async () => {
		const transaction = db.transaction.bind(db);
		vi.spyOn(db, "transaction").mockImplementationOnce((async (
			run: Parameters<typeof transaction>[0],
		) => {
			await db
				.update(tables.organization)
				.set({ riskFlagged: true })
				.where(eq(tables.organization.id, ORG_ID));
			return await transaction(run);
		}) as typeof db.transaction);

		const res = await payout();
		expect(res.status).toBe(409);
		expect(stripeMock.transfers.create).not.toHaveBeenCalled();
		expect(await marginBalance()).toBe(30);
	});
});
