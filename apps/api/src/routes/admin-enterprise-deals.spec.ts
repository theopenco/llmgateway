import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

const ORG_ID = "admin-enterprise-deals-org";

interface AdminMetricsResponse {
	totalRevenue: number;
	totalProcessed: number;
	totalToppedUp: number;
	payingCustomers: number;
	grossRevenue: number;
	grossEnterpriseDealsRevenue: number;
	grossProviderListingRevenue: number;
}

describe("admin enterprise deals", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Enterprise Deal Org",
			billingEmail: "enterprise-deal@example.com",
			credits: "10",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("records and edits revenue without changing credits", async () => {
		const createResponse = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals`,
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					amount: 1200,
					paymentMethod: "wire",
					transactionDate: "2026-01-15",
					externalReference: "INVOICE-42",
					comment: "Annual agreement",
				}),
			},
		);
		expect(createResponse.status).toBe(200);
		const createBody = (await createResponse.json()) as {
			transactionId: string;
		};

		let org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org!.credits)).toBe(10);

		let deal = await db.query.transaction.findFirst({
			where: { id: { eq: createBody.transactionId } },
		});
		expect(deal).toMatchObject({
			type: "enterprise_license_fee",
			creditAmount: null,
			paymentMethod: "wire",
			externalReference: "INVOICE-42",
			description: "Annual agreement",
		});
		expect(Number(deal!.amount)).toBe(1200);
		expect(deal!.createdAt.toISOString()).toBe("2026-01-15T00:00:00.000Z");

		const updateResponse = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals/${createBody.transactionId}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					amount: 1500,
					paymentMethod: "crypto",
					transactionDate: "2026-02-20",
					externalReference: "INVOICE-43",
					comment: "Updated agreement",
				}),
			},
		);
		expect(updateResponse.status).toBe(200);

		org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org!.credits)).toBe(10);

		deal = await db.query.transaction.findFirst({
			where: { id: { eq: createBody.transactionId } },
		});
		expect(Number(deal!.amount)).toBe(1500);
		expect(deal!.createdAt.toISOString()).toBe("2026-02-20T00:00:00.000Z");
		expect(deal).toMatchObject({
			creditAmount: null,
			paymentMethod: "crypto",
			externalReference: "INVOICE-43",
			description: "Updated agreement",
		});
	});

	test("keeps the card channel of a Stripe-paid deal but never records one by hand", async () => {
		const createCard = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals`,
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ amount: 2100, paymentMethod: "card" }),
			},
		);
		expect(createCard.status).toBe(400);

		const [deal] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "enterprise_license_fee",
				amount: "2100",
				creditAmount: null,
				status: "completed",
				paymentMethod: "card",
				externalReference: "LLMG-0042",
				stripeInvoiceId: "in_admin_card_deal",
			})
			.returning();

		const update = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals/${deal.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					amount: 2100,
					paymentMethod: "card",
					externalReference: "LLMG-0042",
					comment: "Charged by Stripe invoice",
				}),
			},
		);
		expect(update.status).toBe(200);

		const updated = await db.query.transaction.findFirst({
			where: { id: { eq: deal.id } },
		});
		expect(updated).toMatchObject({
			paymentMethod: "card",
			description: "Charged by Stripe invoice",
			stripeInvoiceId: "in_admin_card_deal",
		});

		const [wireDeal] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "enterprise_license_fee",
				amount: "500",
				creditAmount: null,
				status: "completed",
				paymentMethod: "wire",
			})
			.returning();
		const relabel = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals/${wireDeal.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ amount: 500, paymentMethod: "card" }),
			},
		);
		expect(relabel.status).toBe(400);
		const unchanged = await db.query.transaction.findFirst({
			where: { id: { eq: wireDeal.id } },
		});
		expect(unchanged?.paymentMethod).toBe("wire");
	});

	test("defaults the transaction date to now when omitted", async () => {
		const beforeCreate = Date.now();
		const response = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals`,
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ amount: 50, paymentMethod: "other" }),
			},
		);
		const afterCreate = Date.now();
		expect(response.status).toBe(200);

		const deal = await db.query.transaction.findFirst({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "enterprise_license_fee" },
			},
		});
		// `createdAt` is Postgres' `defaultNow()`, so it is read off the database
		// server's clock rather than this process's; in a container those differ by
		// a few milliseconds.
		const clockSkewMs = 1000;
		expect(deal!.createdAt.getTime()).toBeGreaterThanOrEqual(
			beforeCreate - clockSkewMs,
		);
		expect(deal!.createdAt.getTime()).toBeLessThanOrEqual(
			afterCreate + clockSkewMs,
		);
	});

	test("counts provider listing fees as revenue within the date range", async () => {
		await db.insert(tables.providerListingPayment).values([
			{
				source: "airside",
				amount: "2500",
				stripeCheckoutSessionId: "cs_metrics_airside",
				paidAt: new Date("2026-03-10T00:00:00.000Z"),
			},
			{
				source: "listing_request",
				amount: "500",
				stripeCheckoutSessionId: "cs_metrics_request",
				paidAt: new Date("2025-01-10T00:00:00.000Z"),
			},
		]);

		const all = await app.request("/admin/metrics", {
			headers: { Cookie: cookie },
		});
		expect(all.status).toBe(200);
		const allBody = (await all.json()) as AdminMetricsResponse;
		expect(allBody.grossProviderListingRevenue).toBe(3000);
		expect(allBody.grossRevenue).toBe(3000);
		expect(allBody.totalRevenue).toBe(0);
		expect(allBody.payingCustomers).toBe(0);

		const ranged = await app.request(
			"/admin/metrics?from=2026-03-01&to=2026-03-31",
			{ headers: { Cookie: cookie } },
		);
		expect(ranged.status).toBe(200);
		const rangedBody = (await ranged.json()) as AdminMetricsResponse;
		expect(rangedBody.grossProviderListingRevenue).toBe(2500);
	});

	test("reports enterprise revenue separately from credit flow", async () => {
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "enterprise_license_fee",
			amount: "800",
			creditAmount: null,
			paymentMethod: "wire",
			status: "completed",
		});

		const response = await app.request("/admin/metrics", {
			headers: { Cookie: cookie },
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as AdminMetricsResponse;

		expect(body.totalRevenue).toBe(0);
		expect(body.totalProcessed).toBe(0);
		expect(body.totalToppedUp).toBe(0);
		expect(body.payingCustomers).toBe(1);
		expect(body.grossEnterpriseDealsRevenue).toBe(800);
		expect(body.grossRevenue).toBe(800);

		const timeseriesResponse = await app.request(
			"/admin/metrics/timeseries?range=7d",
			{
				headers: { Cookie: cookie },
			},
		);
		expect(timeseriesResponse.status).toBe(200);
		const timeseries = (await timeseriesResponse.json()) as {
			totals: {
				revenue: number;
				processed: number;
				net: number;
				enterpriseRevenue: number;
			};
			data: Array<{ dailyNet: number; dailyEnterpriseRevenue: number }>;
		};
		expect(timeseries.totals).toMatchObject({
			revenue: 0,
			processed: 0,
			net: 0,
			enterpriseRevenue: 800,
		});
		expect(timeseries.data.at(-1)?.dailyNet).toBe(0);
		expect(timeseries.data.at(-1)?.dailyEnterpriseRevenue).toBe(800);
	});

	test("rejects unsupported payment methods", async () => {
		const response = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals`,
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ amount: 50, paymentMethod: "card" }),
			},
		);
		expect(response.status).toBe(400);

		const deals = await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "enterprise_license_fee" },
			},
		});
		expect(deals).toHaveLength(0);
	});

	test("only edits enterprise deal transactions in the organization", async () => {
		const [creditTransaction] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "credit_topup",
				amount: "100",
				creditAmount: "95",
				status: "completed",
			})
			.returning({ id: tables.transaction.id });

		const response = await app.request(
			`/admin/organizations/${ORG_ID}/enterprise-deals/${creditTransaction.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ amount: 50, paymentMethod: "wire" }),
			},
		);
		expect(response.status).toBe(404);

		const unchanged = await db.query.transaction.findFirst({
			where: { id: { eq: creditTransaction.id } },
		});
		expect(Number(unchanged!.amount)).toBe(100);
		expect(Number(unchanged!.creditAmount)).toBe(95);
	});
});
