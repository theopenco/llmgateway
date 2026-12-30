import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { processMarginPayouts } from "./worker.js";

const stripeMock = vi.hoisted(() => ({
	transfers: {
		create: vi.fn(),
		list: vi.fn(),
	},
}));

vi.mock("stripe", () => ({
	default: function MockStripe() {
		return stripeMock;
	},
}));

process.env.STRIPE_SECRET_KEY ??= "sk_test_mock";

const ORG_ID = "margin-payout-test-org";
const DAY_MS = 24 * 60 * 60 * 1000;

async function cleanup() {
	await db
		.delete(tables.transaction)
		.where(eq(tables.transaction.organizationId, ORG_ID));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
	await db.delete(tables.lock).where(eq(tables.lock.key, "margin_payout"));
}

describe("processMarginPayouts", () => {
	beforeEach(async () => {
		await cleanup();
		stripeMock.transfers.create.mockReset();
		stripeMock.transfers.list.mockReset();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Margin Payout Test",
			billingEmail: "billing@example.com",
			endUserMarginBalance: "30",
			stripeConnectAccountId: "acct_margin_payout_test",
			stripeConnectOnboarded: true,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await cleanup();
	});

	test("does not restore the balance when recording fails after a successful transfer", async () => {
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		const originalUpdate = db.update.bind(db);
		vi.spyOn(db, "update").mockImplementation(((table: unknown) => {
			if (table === tables.transaction) {
				throw new Error("simulated ledger update failure");
			}
			return originalUpdate(table as Parameters<typeof db.update>[0]);
		}) as typeof db.update);

		await processMarginPayouts();
		vi.restoreAllMocks();
		await processMarginPayouts();

		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(2);
		const [first, second] = stripeMock.transfers.create.mock.calls;
		expect(second[1].idempotencyKey).toBe(first[1].idempotencyKey);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(new Decimal(org?.endUserMarginBalance ?? "0").toFixed(2)).toBe(
			"0.00",
		);
		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(1);
		expect(transactions[0].status).toBe("completed");
		expect(transactions[0].description).toContain("tr_margin_test");
	});

	test.each([
		["inactive", { status: "inactive" as const }],
		["deleted", { status: "deleted" as const }],
		["under risk review", { riskFlagged: true }],
	])(
		"keeps the margin balance of an organization that is %s",
		async (_state, change) => {
			await db
				.update(tables.organization)
				.set(change)
				.where(eq(tables.organization.id, ORG_ID));

			await processMarginPayouts();

			expect(stripeMock.transfers.create).not.toHaveBeenCalled();
			const org = await db.query.organization.findFirst({
				where: { id: { eq: ORG_ID } },
			});
			expect(new Decimal(org?.endUserMarginBalance ?? "0").toFixed(2)).toBe(
				"30.00",
			);
		},
	);

	test("holds a pending payout while the organization is under risk review", async () => {
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		await db
			.update(tables.organization)
			.set({ riskFlagged: true })
			.where(eq(tables.organization.id, ORG_ID));
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "end_user_margin_payout",
			amount: "10",
			creditAmount: "10",
			status: "pending",
		});

		await processMarginPayouts();
		expect(stripeMock.transfers.create).not.toHaveBeenCalled();

		await db
			.update(tables.organization)
			.set({ riskFlagged: false })
			.where(eq(tables.organization.id, ORG_ID));
		await processMarginPayouts();
		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(1);
	});

	const pendingPayout = (age: number, id = "pending-margin-payout") =>
		db.insert(tables.transaction).values({
			id,
			organizationId: ORG_ID,
			type: "end_user_margin_payout",
			amount: "10",
			creditAmount: "10",
			status: "pending",
			description: "End-user margin payout (pending transfer)",
			createdAt: new Date(Date.now() - age),
		});

	const readPayout = async (id = "pending-margin-payout") =>
		await db.query.transaction.findFirst({ where: { id: { eq: id } } });

	const readBalance = async () => {
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		return Number(org?.endUserMarginBalance);
	};

	const states = [
		["active", { status: "active" as const }],
		["deleted", { status: "deleted" as const }],
		["under risk review", { riskFlagged: true }],
	] as const;

	test.each(states)(
		"completes a day-old payout Stripe has a transfer for while the organization is %s",
		async (_state, change) => {
			await db
				.update(tables.organization)
				.set({ ...change, endUserMarginBalance: "5" })
				.where(eq(tables.organization.id, ORG_ID));
			await pendingPayout(DAY_MS);
			stripeMock.transfers.list.mockReturnValue([
				{ id: "tr_other", metadata: { payoutRef: "x" }, amount_reversed: 0 },
				{
					id: "tr_found",
					metadata: { payoutRef: "pending-margin-payout" },
					amount_reversed: 0,
				},
			]);

			await processMarginPayouts();

			expect(stripeMock.transfers.create).not.toHaveBeenCalled();
			const [params] = stripeMock.transfers.list.mock.calls[0];
			// Not limited to one account: the organization's can change.
			expect(params.destination).toBeUndefined();
			const now = Date.now() / 1000;
			expect(params.created.gte).toBeLessThan((Date.now() - DAY_MS) / 1000);
			expect(params.created.lte).toBeGreaterThan(now);
			expect(await readPayout()).toMatchObject({
				status: "completed",
				description: "End-user margin payout (transfer tr_found)",
			});
			expect(await readBalance()).toBe(5);
		},
	);

	test.each(states)(
		"returns a day-old payout without a transfer to the balance while the organization is %s",
		async (_state, change) => {
			await db
				.update(tables.organization)
				.set({ ...change, endUserMarginBalance: "5" })
				.where(eq(tables.organization.id, ORG_ID));
			await pendingPayout(DAY_MS);
			stripeMock.transfers.list.mockReturnValue([
				{ id: "tr_other", metadata: { payoutRef: "x" }, amount_reversed: 0 },
			]);

			await processMarginPayouts();
			await processMarginPayouts();

			expect(stripeMock.transfers.create).not.toHaveBeenCalled();
			expect(await readPayout()).toMatchObject({
				status: "failed",
				description: "End-user margin payout failed: no transfer was made",
			});
			expect(await readBalance()).toBe(15);
		},
	);

	test("pays later margin again once a day-old payout is settled", async () => {
		await pendingPayout(DAY_MS);
		stripeMock.transfers.list.mockReturnValue([]);
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });

		await processMarginPayouts();

		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(1);
		expect(stripeMock.transfers.create.mock.calls[0][0].amount).toBe(3000);
	});

	test.each([
		[
			"Stripe fails while listing",
			async function* () {
				yield { id: "tr_other", metadata: {}, amount_reversed: 0 };
				throw new Error("Request timed out");
			},
		],
		[
			"the transfer was reversed",
			async function* () {
				yield {
					id: "tr_reversed",
					metadata: { payoutRef: "pending-margin-payout" },
					amount_reversed: 1000,
				};
			},
		],
	])("changes nothing and reports it when %s", async (_case, list) => {
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		await pendingPayout(DAY_MS);
		stripeMock.transfers.list.mockImplementation(list);
		const error = vi.spyOn(logger, "error");

		await processMarginPayouts();

		expect((await readPayout())?.status).toBe("pending");
		// Later margin is still paid out, without the unclear amount.
		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(1);
		expect(stripeMock.transfers.create.mock.calls[0][0].amount).toBe(3000);
		expect(await readBalance()).toBe(0);
		const reports = error.mock.calls.filter(([message]) =>
			String(message).includes("pending-margin-payout"),
		);
		expect(reports).toHaveLength(1);
	});

	test("neither retries nor settles a payout between the last retry and the lookup", async () => {
		await pendingPayout(23.5 * 60 * 60 * 1000);

		await processMarginPayouts();

		expect(stripeMock.transfers.create).not.toHaveBeenCalled();
		expect(stripeMock.transfers.list).not.toHaveBeenCalled();
		expect((await readPayout())?.status).toBe("pending");
	});

	test("retries every pending payout of an organization", async () => {
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		await pendingPayout(0, "pending-margin-payout-a");
		await pendingPayout(0, "pending-margin-payout-b");

		await processMarginPayouts();

		const keys = stripeMock.transfers.create.mock.calls.map(
			([, options]) => options.idempotencyKey,
		);
		expect(keys.sort()).toEqual([
			`margin_payout_${ORG_ID}_pending-margin-payout-a`,
			`margin_payout_${ORG_ID}_pending-margin-payout-b`,
		]);
	});

	test.each([
		[
			"a risk review starts",
			() =>
				db
					.update(tables.organization)
					.set({ riskFlagged: true })
					.where(eq(tables.organization.id, ORG_ID)),
			"pending",
		],
		[
			"the payout is settled",
			() =>
				db
					.update(tables.transaction)
					.set({ status: "failed" })
					.where(eq(tables.transaction.organizationId, ORG_ID)),
			"failed",
		],
	] as const)(
		"does not retry a payout when %s during the run",
		async (_case, change, status) => {
			await pendingPayout(0);
			const findPending = db.query.transaction.findMany.bind(
				db.query.transaction,
			);
			vi.spyOn(db.query.transaction, "findMany").mockImplementationOnce(((
				config: Parameters<typeof findPending>[0],
			) =>
				findPending(config).then(async (rows) => {
					await change();
					return rows;
				})) as unknown as typeof findPending);

			await processMarginPayouts();

			expect(stripeMock.transfers.create).not.toHaveBeenCalled();
			expect((await readPayout())?.status).toBe(status);
			expect(await readBalance()).toBe(30);
		},
	);

	test("does not return a payout to the balance that was settled during the lookup", async () => {
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		await pendingPayout(DAY_MS);
		stripeMock.transfers.list.mockImplementation(async function* () {
			await db
				.update(tables.transaction)
				.set({ status: "completed" })
				.where(eq(tables.transaction.organizationId, ORG_ID));
			yield { id: "tr_other", metadata: {}, amount_reversed: 0 };
		});

		await processMarginPayouts();

		expect((await readPayout())?.status).toBe("completed");
		// Only the automatic payout of the balance itself took place.
		expect(await readBalance()).toBe(0);
		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(1);
		expect(stripeMock.transfers.create.mock.calls[0][0].amount).toBe(3000);
	});

	test("pays an organization without a status", async () => {
		stripeMock.transfers.create.mockResolvedValue({ id: "tr_margin_test" });
		await db
			.update(tables.organization)
			.set({ status: null })
			.where(eq(tables.organization.id, ORG_ID));

		await processMarginPayouts();

		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(1);
		expect(await readBalance()).toBe(0);
	});

	test("reserves nothing when a risk review starts during the run", async () => {
		const findPending = db.query.transaction.findMany.bind(
			db.query.transaction,
		);
		vi.spyOn(db.query.transaction, "findMany").mockImplementationOnce(((
			config: Parameters<typeof findPending>[0],
		) =>
			db
				.update(tables.organization)
				.set({ riskFlagged: true })
				.where(eq(tables.organization.id, ORG_ID))
				.then(() => findPending(config))) as unknown as typeof findPending);

		await processMarginPayouts();

		expect(stripeMock.transfers.create).not.toHaveBeenCalled();
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.endUserMarginBalance)).toBe(30);
	});

	test("restores the balance when Stripe rejects the transfer", async () => {
		stripeMock.transfers.create.mockRejectedValue(
			Object.assign(new Error("insufficient platform balance"), {
				type: "StripeInvalidRequestError",
				statusCode: 400,
			}),
		);

		await processMarginPayouts();

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(new Decimal(org?.endUserMarginBalance ?? "0").toFixed(2)).toBe(
			"30.00",
		);
		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(1);
		expect(transactions[0].status).toBe("failed");
	});

	test("keeps the reservation when a retry is rate limited", async () => {
		stripeMock.transfers.create.mockRejectedValue(
			Object.assign(new Error("Too many requests"), {
				type: "StripeRateLimitError",
				statusCode: 429,
			}),
		);

		await processMarginPayouts();

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(new Decimal(org?.endUserMarginBalance ?? "0").toFixed(2)).toBe(
			"0.00",
		);
		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(1);
		expect(transactions[0].status).toBe("pending");
	});

	test("retries a timed-out transfer with the same idempotency key instead of paying twice", async () => {
		stripeMock.transfers.create
			.mockRejectedValueOnce(
				Object.assign(new Error("Request timed out"), {
					type: "StripeConnectionError",
				}),
			)
			.mockResolvedValueOnce({ id: "tr_margin_retry" });

		await processMarginPayouts();

		const afterTimeout = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(
			new Decimal(afterTimeout?.endUserMarginBalance ?? "0").toFixed(2),
		).toBe("0.00");
		const pending = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(pending).toHaveLength(1);
		expect(pending[0].status).toBe("pending");

		await processMarginPayouts();

		expect(stripeMock.transfers.create).toHaveBeenCalledTimes(2);
		const [first, second] = stripeMock.transfers.create.mock.calls;
		expect(second[1].idempotencyKey).toBe(first[1].idempotencyKey);
		expect(second[1].idempotencyKey).toBe(
			`margin_payout_${ORG_ID}_${pending[0].id}`,
		);
		expect(second[0]).toEqual(first[0]);
		expect(first[0].amount).toBe(3000);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(new Decimal(org?.endUserMarginBalance ?? "0").toFixed(2)).toBe(
			"0.00",
		);
		const transactions = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(transactions).toHaveLength(1);
		expect(transactions[0].status).toBe("completed");
		expect(transactions[0].description).toContain("tr_margin_retry");
	});
});
