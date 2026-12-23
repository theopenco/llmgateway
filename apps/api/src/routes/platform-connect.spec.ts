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

	test("transfers the margin balance", async () => {
		const res = await payout();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ amount: "30.00" });
		expect(await marginBalance()).toBe(0);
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
		const update = db.update.bind(db);
		vi.spyOn(db, "update").mockImplementationOnce(((
			table: typeof tables.organization,
		) => ({
			set: (values: object) => ({
				where: (condition: undefined) => ({
					returning: async () => {
						await update(table)
							.set({ riskFlagged: true })
							.where(eq(table.id, ORG_ID));
						return await update(table).set(values).where(condition).returning();
					},
				}),
			}),
		})) as unknown as typeof db.update);

		const res = await payout();
		expect(res.status).toBe(409);
		expect(stripeMock.transfers.create).not.toHaveBeenCalled();
		expect(await marginBalance()).toBe(30);
	});
});
