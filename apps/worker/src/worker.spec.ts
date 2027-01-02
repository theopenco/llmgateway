import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, eq, inArray, sql, tables } from "@llmgateway/db";
import { toCustomerLog } from "@llmgateway/shared/customer-log";
import { EXPIRED_ERROR_TEXT } from "@llmgateway/shared/log-retention";
import { PLATFORM_PROVIDER_ERROR_MESSAGE } from "@llmgateway/shared/provider-errors";

import {
	acquireLease,
	acquireLock,
	cleanupExpiredLogData,
	cleanupExpiredModelHistory,
	processAutoTopUp,
	releaseLease,
	resetLogRetentionCursor,
	touchLease,
	enforceRetentionPlanGating,
	ERROR_DETAILS_CLEANUP_START_SETTING_ID,
	LeaseLostError,
} from "./worker.js";

const stripeMock = vi.hoisted(() => ({
	subscriptions: {
		retrieve: vi.fn(),
	},
	customers: {
		retrieve: vi.fn(),
	},
	paymentIntents: {
		create: vi.fn(),
	},
	paymentMethods: {
		retrieve: vi.fn(),
	},
}));

// The worker constructs its own `new Stripe()` client lazily; mocking the
// package intercepts it. Only the DevPass auto-reload tests reach Stripe —
// every other test in this file stops before any charge.
vi.mock("stripe", () => ({
	default: function MockStripe() {
		return stripeMock;
	},
}));

process.env.STRIPE_SECRET_KEY ??= "sk_test_mock";

describe("worker", () => {
	const previousDataRetentionCleanup =
		process.env.ENABLE_DATA_RETENTION_CLEANUP;
	const retentionTestIds = {
		apiKeyId: "retention-test-api-key",
		lockKeys: [
			"data_retention_cleanup",
			"retention_plan_gating",
			"test-lock-1",
			"test-lock-2",
			"test-lock-3",
			"test-lock-4a",
			"test-lock-4b",
			"test-lease-1",
		],
		logId: "retention-test-log",
		orgId: "retention-test-org",
		projectId: "retention-test-project",
		requestId: "retention-test-request",
		userId: "retention-test-user",
	};

	const cleanupWorkerTestData = async () => {
		await db.delete(tables.auditLog);
		await db.delete(tables.log);
		await db.delete(tables.transaction);
		await db.delete(tables.paymentMethod);
		await db.delete(tables.apiKey);
		await db.delete(tables.project);
		await db.delete(tables.userOrganization);
		await db.delete(tables.organization);
		await db.delete(tables.user);
		await db.delete(tables.lock);
	};

	const cleanupRetentionTestData = async () => {
		await db
			.delete(tables.modelProviderMappingHistory)
			.where(
				inArray(tables.modelProviderMappingHistory.id, [
					"mph-old",
					"mph-recent",
				]),
			);
		await db
			.delete(tables.modelHistory)
			.where(inArray(tables.modelHistory.id, ["mh-old", "mh-recent"]));
		await db
			.delete(tables.log)
			.where(eq(tables.log.id, retentionTestIds.logId));
		await db
			.delete(tables.apiKey)
			.where(eq(tables.apiKey.id, retentionTestIds.apiKeyId));
		await db
			.delete(tables.project)
			.where(eq(tables.project.id, retentionTestIds.projectId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, retentionTestIds.orgId));
		await db
			.delete(tables.user)
			.where(eq(tables.user.id, retentionTestIds.userId));
		await db
			.delete(tables.lock)
			.where(inArray(tables.lock.key, retentionTestIds.lockKeys));
		await db
			.delete(tables.systemSetting)
			.where(
				eq(tables.systemSetting.id, ERROR_DETAILS_CLEANUP_START_SETTING_ID),
			);
	};

	beforeEach(async () => {
		resetLogRetentionCursor();
		await cleanupWorkerTestData();
		await cleanupRetentionTestData();
	});

	afterEach(() => {
		process.env.ENABLE_DATA_RETENTION_CLEANUP = previousDataRetentionCleanup;
	});

	afterAll(async () => {
		await cleanupWorkerTestData();
		await cleanupRetentionTestData();
	});

	describe("acquireLock", () => {
		test("should return true when acquiring a new lock", async () => {
			const lockKey = "test-lock-1";
			const result = await acquireLock(lockKey);

			expect(result).toBe(true);

			const locks = await db.query.lock.findMany({
				where: {
					key: { eq: lockKey },
				},
			});
			expect(locks).toHaveLength(1);
			expect(locks[0].key).toBe(lockKey);
		});

		test("should return false when acquiring a duplicate lock", async () => {
			const lockKey = "test-lock-2";

			const firstResult = await acquireLock(lockKey);
			expect(firstResult).toBe(true);

			const secondResult = await acquireLock(lockKey);
			expect(secondResult).toBe(false);

			const locks = await db.query.lock.findMany({
				where: {
					key: { eq: lockKey },
				},
			});
			expect(locks).toHaveLength(1);
		});

		test("should clean up expired locks and allow re-acquisition", async () => {
			const lockKey = "test-lock-3";

			// eslint-disable-next-line no-mixed-operators
			const expiredTime = new Date(Date.now() - 15 * 60 * 1000);
			await db.insert(tables.lock).values({
				key: lockKey,
				updatedAt: expiredTime,
				createdAt: expiredTime,
			});

			const expiredLocks = await db.query.lock.findMany({
				where: {
					key: { eq: lockKey },
				},
			});
			expect(expiredLocks).toHaveLength(1);

			const result = await acquireLock(lockKey);
			expect(result).toBe(true);

			const newLocks = await db.query.lock.findMany({
				where: {
					key: { eq: lockKey },
				},
			});
			expect(newLocks).toHaveLength(1);
			const timeDiff = Date.now() - newLocks[0].updatedAt.getTime();
			expect(timeDiff).toBeLessThan(5000);
		});

		test("should handle multiple different locks simultaneously", async () => {
			const lockKey1 = "test-lock-4a";
			const lockKey2 = "test-lock-4b";

			const result1 = await acquireLock(lockKey1);
			const result2 = await acquireLock(lockKey2);

			expect(result1).toBe(true);
			expect(result2).toBe(true);

			const locks = await db.query.lock.findMany();
			expect(locks).toHaveLength(2);

			const lockKeys = locks.map((lock) => lock.key).sort();
			expect(lockKeys).toEqual([lockKey1, lockKey2].sort());
		});
	});

	describe("leases", () => {
		test("a stale holder cannot touch or release a lease taken over after expiry", async () => {
			const key = "test-lease-1";
			const stale = await acquireLease(key);
			expect(stale).toBeTruthy();
			// eslint-disable-next-line no-mixed-operators
			const expired = new Date(Date.now() - 15 * 60 * 1000);
			await db
				.update(tables.lock)
				.set({ updatedAt: expired })
				.where(eq(tables.lock.key, key));

			const current = await acquireLease(key);
			expect(current).toBeTruthy();
			expect(current).not.toBe(stale);
			expect(await touchLease(stale!)).toBe(false);
			await releaseLease(stale!);
			const held = await db.query.lock.findMany({
				where: { key: { eq: key } },
			});
			expect(held.map((lock) => lock.id)).toEqual([current]);

			expect(await touchLease(current!)).toBe(true);
			await releaseLease(current!);
			expect(
				await db.query.lock.findMany({ where: { key: { eq: key } } }),
			).toHaveLength(0);
		});
	});

	describe("processAutoTopUp", () => {
		test("should disable auto top-up after 7 days of payment failures", async () => {
			const eightDaysMs = 8 * 24 * 60 * 60 * 1000;

			await db.insert(tables.user).values({
				id: "worker-test-user",
				email: "worker@example.com",
			});

			await db.insert(tables.organization).values({
				id: "org-disable-auto-topup",
				name: "Disable Auto Top-up",
				billingEmail: "billing@example.com",
				credits: "0",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "10",
				paymentFailureCount: 8,
				lastPaymentFailureAt: new Date(),
				paymentFailureStartedAt: new Date(Date.now() - eightDaysMs),
			});

			await db.insert(tables.userOrganization).values({
				userId: "worker-test-user",
				organizationId: "org-disable-auto-topup",
				role: "owner",
			});

			await processAutoTopUp();

			const organization = await db.query.organization.findFirst({
				where: {
					id: {
						eq: "org-disable-auto-topup",
					},
				},
			});

			expect(organization?.autoTopUpEnabled).toBe(false);
			expect(organization?.paymentFailureCount).toBe(0);
			expect(organization?.lastPaymentFailureAt).toBeNull();
			expect(organization?.paymentFailureStartedAt).toBeNull();

			const transactions = await db.query.transaction.findMany({
				where: {
					organizationId: {
						eq: "org-disable-auto-topup",
					},
				},
			});
			expect(transactions).toHaveLength(0);

			const auditLogs = await db.query.auditLog.findMany({
				where: {
					organizationId: {
						eq: "org-disable-auto-topup",
					},
					action: {
						eq: "payment.auto_topup.disable",
					},
				},
			});
			expect(auditLogs).toHaveLength(1);
			expect(auditLogs[0]?.userId).toBe("worker-test-user");
			expect(auditLogs[0]?.metadata).toMatchObject({
				automatic: true,
				reason: "payment_failures_exceeded_7_days",
				changes: {
					autoTopUpEnabled: {
						old: true,
						new: false,
					},
				},
				paymentFailureCount: 8,
			});
		});

		test("should keep auto top-up enabled when failures are newer than 7 days", async () => {
			const sixDaysMs = 6 * 24 * 60 * 60 * 1000;

			await db.insert(tables.organization).values({
				id: "org-keep-auto-topup",
				name: "Keep Auto Top-up",
				billingEmail: "billing@example.com",
				credits: "0",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "10",
				paymentFailureCount: 3,
				lastPaymentFailureAt: new Date(),
				paymentFailureStartedAt: new Date(Date.now() - sixDaysMs),
			});

			await processAutoTopUp();

			const organization = await db.query.organization.findFirst({
				where: {
					id: {
						eq: "org-keep-auto-topup",
					},
				},
			});

			expect(organization?.autoTopUpEnabled).toBe(true);
			expect(organization?.paymentFailureCount).toBe(3);
			expect(organization?.paymentFailureStartedAt).not.toBeNull();
		});

		test("skips devpass orgs without the pay-as-you-go opt-in", async () => {
			await db.insert(tables.organization).values({
				id: "org-devpass-payg-off",
				name: "DevPass PAYG Off",
				billingEmail: "billing@example.com",
				kind: "devpass",
				devPlan: "pro",
				devPlanPaygEnabled: false,
				credits: "0",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "25",
				stripeCustomerId: "cus_devpass_off",
			});

			await processAutoTopUp();

			// Filtered out before any Stripe call or pending transaction:
			// without the overflow opt-in the org cannot spend credits, so
			// auto-reload must never charge it.
			const transactions = await db.query.transaction.findMany({
				where: {
					organizationId: { eq: "org-devpass-payg-off" },
				},
			});
			expect(transactions).toHaveLength(0);
			expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		});

		test("charges a devpass org via the subscription default card", async () => {
			await db.insert(tables.user).values({
				id: "devpass-topup-user",
				email: "devpass-topup@example.com",
			});

			// No payment_method table row on purpose: DevPass cards live on the
			// Stripe subscription, and the worker must fall back to it.
			await db.insert(tables.organization).values({
				id: "org-devpass-payg-on",
				name: "DevPass PAYG On",
				billingEmail: "billing@example.com",
				kind: "devpass",
				devPlan: "pro",
				devPlanPaygEnabled: true,
				devPlanStripeSubscriptionId: "sub_devpass_topup",
				credits: "2",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "25",
				stripeCustomerId: "cus_devpass_on",
			});

			await db.insert(tables.userOrganization).values({
				userId: "devpass-topup-user",
				organizationId: "org-devpass-payg-on",
				role: "owner",
			});

			stripeMock.subscriptions.retrieve.mockResolvedValue({
				default_payment_method: "pm_devpass_sub",
			});
			stripeMock.paymentMethods.retrieve.mockResolvedValue({
				customer: "cus_devpass_on",
				card: { country: "US" },
			});
			stripeMock.paymentIntents.create.mockResolvedValue({
				id: "pi_devpass_auto_topup",
				status: "succeeded",
			});

			await processAutoTopUp();

			expect(stripeMock.paymentIntents.create).toHaveBeenCalledTimes(1);
			const params = stripeMock.paymentIntents.create.mock.calls[0][0];
			expect(params.payment_method).toBe("pm_devpass_sub");
			expect(params.customer).toBe("cus_devpass_on");
			expect(params.metadata.autoTopUp).toBe("true");
			// $25 + 5% platform fee, domestic card.
			expect(params.amount).toBe(2625);

			const transactions = await db.query.transaction.findMany({
				where: {
					organizationId: { eq: "org-devpass-payg-on" },
				},
			});
			expect(transactions).toHaveLength(1);
			expect(transactions[0].stripePaymentIntentId).toBe(
				"pi_devpass_auto_topup",
			);
		});

		test("charges a devpass card under the subscription's duplicate customer", async () => {
			await db.insert(tables.user).values({
				id: "devpass-dup-user",
				email: "devpass-dup@example.com",
			});
			await db.insert(tables.organization).values({
				id: "org-devpass-dup",
				name: "DevPass Duplicate Customer",
				billingEmail: "billing@example.com",
				kind: "devpass",
				devPlan: "pro",
				devPlanPaygEnabled: true,
				devPlanStripeSubscriptionId: "sub_devpass_dup",
				credits: "2",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "25",
				stripeCustomerId: "cus_devpass_org",
			});
			await db.insert(tables.userOrganization).values({
				userId: "devpass-dup-user",
				organizationId: "org-devpass-dup",
				role: "owner",
			});

			stripeMock.subscriptions.retrieve.mockResolvedValue({
				customer: "cus_devpass_duplicate",
				default_payment_method: "pm_devpass_dup",
			});
			stripeMock.paymentMethods.retrieve.mockResolvedValue({
				customer: "cus_devpass_duplicate",
				card: { country: "US" },
			});
			stripeMock.paymentIntents.create.mockResolvedValue({
				id: "pi_devpass_dup_topup",
				status: "succeeded",
			});

			await processAutoTopUp();

			const params = stripeMock.paymentIntents.create.mock.calls
				.map(([call]) => call)
				.find((call) => call.metadata.organizationId === "org-devpass-dup");
			expect(params.payment_method).toBe("pm_devpass_dup");
			expect(params.customer).toBe("cus_devpass_duplicate");
			expect(params.metadata.organizationId).toBe("org-devpass-dup");
		});

		test("never requests 3DS, whatever the platform setting says", async () => {
			vi.clearAllMocks();
			// Both levers on at once: the admin dashboard row and the env
			// override. Neither may reach an auto top-up.
			vi.stubEnv("STRIPE_FORCE_3DS", "challenge");
			await db.insert(tables.systemSetting).values({
				id: "force_3ds",
				enabled: true,
				value: "challenge",
			});

			await db.insert(tables.organization).values({
				id: "org-devpass-payg-3ds",
				name: "DevPass PAYG 3DS",
				billingEmail: "billing@example.com",
				kind: "devpass",
				devPlan: "pro",
				devPlanPaygEnabled: true,
				devPlanStripeSubscriptionId: "sub_devpass_3ds",
				credits: "2",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "25",
				stripeCustomerId: "cus_devpass_3ds",
			});

			stripeMock.subscriptions.retrieve.mockResolvedValue({
				default_payment_method: "pm_devpass_3ds",
			});
			stripeMock.paymentMethods.retrieve.mockResolvedValue({
				customer: "cus_devpass_3ds",
				card: { country: "US" },
			});
			stripeMock.paymentIntents.create.mockResolvedValue({
				id: "pi_devpass_3ds",
				status: "succeeded",
			});

			await processAutoTopUp();

			// Nobody is present to answer a challenge on a scheduled charge, so
			// requesting one would turn every auto top-up into an
			// `authentication_required` decline.
			expect(stripeMock.paymentIntents.create).toHaveBeenCalledTimes(1);
			const params = stripeMock.paymentIntents.create.mock.calls[0][0];
			expect(params.off_session).toBe(true);
			expect(params.payment_method_options).toBeUndefined();

			await db.delete(tables.systemSetting);
			vi.unstubAllEnvs();
		});

		test.each(["inactive", "deleted"] as const)(
			"never charges a %s organization",
			async (status) => {
				vi.clearAllMocks();

				await db.insert(tables.organization).values({
					id: "org-topup-not-active",
					name: "Not Active",
					billingEmail: "billing@example.com",
					status,
					kind: "devpass",
					devPlan: "pro",
					devPlanPaygEnabled: true,
					devPlanStripeSubscriptionId: "sub_not_active",
					credits: "2",
					autoTopUpEnabled: true,
					autoTopUpThreshold: "10",
					autoTopUpAmount: "25",
					stripeCustomerId: "cus_not_active",
				});
				stripeMock.subscriptions.retrieve.mockResolvedValue({
					default_payment_method: "pm_not_active",
				});
				stripeMock.paymentMethods.retrieve.mockResolvedValue({
					customer: "cus_not_active",
					card: { country: "US" },
				});

				await processAutoTopUp();

				expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
				expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
				const transactions = await db.query.transaction.findMany({
					where: { organizationId: { eq: "org-topup-not-active" } },
				});
				expect(transactions).toHaveLength(0);
			},
		);

		test.each([
			{ devPlanPaygEnabled: false },
			{ status: "inactive" as const },
			{ status: "deleted" as const },
		])(
			"stops before charging when eligibility changes mid-pass: %j",
			async (change) => {
				// The charging test above already invoked the payment mocks.
				vi.clearAllMocks();

				await db.insert(tables.organization).values({
					id: "org-devpass-payg-race",
					name: "DevPass PAYG Race",
					billingEmail: "billing@example.com",
					kind: "devpass",
					devPlan: "pro",
					devPlanPaygEnabled: true,
					devPlanStripeSubscriptionId: "sub_devpass_race",
					credits: "2",
					autoTopUpEnabled: true,
					autoTopUpThreshold: "10",
					autoTopUpAmount: "25",
					stripeCustomerId: "cus_devpass_race",
				});

				stripeMock.subscriptions.retrieve.mockResolvedValue({
					default_payment_method: "pm_devpass_race",
				});
				// The org changes while the worker is resolving the card (this mock
				// runs before the pre-charge re-authorization). The recheck must
				// catch the change and stop before any transaction or
				// PaymentIntent is created.
				stripeMock.paymentMethods.retrieve.mockImplementation(async () => {
					await db
						.update(tables.organization)
						.set(change)
						.where(eq(tables.organization.id, "org-devpass-payg-race"));
					return { customer: "cus_devpass_race", card: { country: "US" } };
				});

				await processAutoTopUp();

				expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
				const transactions = await db.query.transaction.findMany({
					where: {
						organizationId: { eq: "org-devpass-payg-race" },
					},
				});
				expect(transactions).toHaveLength(0);
			},
		);

		test("stops before charging once another worker takes the lease over", async () => {
			vi.clearAllMocks();

			await db.insert(tables.organization).values({
				id: "org-topup-lease-lost",
				name: "Lease Lost",
				billingEmail: "billing@example.com",
				kind: "devpass",
				devPlan: "pro",
				devPlanPaygEnabled: true,
				devPlanStripeSubscriptionId: "sub_lease_lost",
				credits: "2",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "25",
				stripeCustomerId: "cus_lease_lost",
			});

			stripeMock.subscriptions.retrieve.mockResolvedValue({
				default_payment_method: "pm_lease_lost",
			});
			// The Stripe lookups outlast the lock TTL and another replica takes
			// the pass over; it would charge the same org from its own pass.
			let takeover: string | null = null;
			// Older than the worker's lock TTL.
			const lockExpiredMs = 15 * 60_000;
			stripeMock.paymentMethods.retrieve.mockImplementationOnce(async () => {
				const expired = new Date(Date.now() - lockExpiredMs);
				await db
					.update(tables.lock)
					.set({ updatedAt: expired })
					.where(eq(tables.lock.key, "auto_topup_check"));
				takeover = await acquireLease("auto_topup_check");
				return { customer: "cus_lease_lost", card: { country: "US" } };
			});

			await expect(processAutoTopUp()).rejects.toBeInstanceOf(LeaseLostError);

			expect(takeover).toBeTruthy();
			expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
			const transactions = await db.query.transaction.findMany({
				where: {
					organizationId: { eq: "org-topup-lease-lost" },
				},
			});
			expect(transactions).toHaveLength(0);
			// The stale pass must not release the new holder's lease.
			const held = await db.query.lock.findMany({
				where: { key: { eq: "auto_topup_check" } },
			});
			expect(held.map((lock) => lock.id)).toEqual([takeover]);
		});

		test("skips the charge when another pass claimed the top-up meanwhile", async () => {
			vi.clearAllMocks();

			await db.insert(tables.organization).values({
				id: "org-topup-claimed",
				name: "Claimed",
				billingEmail: "billing@example.com",
				kind: "devpass",
				devPlan: "pro",
				devPlanPaygEnabled: true,
				devPlanStripeSubscriptionId: "sub_claimed",
				credits: "2",
				autoTopUpEnabled: true,
				autoTopUpThreshold: "10",
				autoTopUpAmount: "25",
				stripeCustomerId: "cus_claimed",
			});

			stripeMock.subscriptions.retrieve.mockResolvedValue({
				default_payment_method: "pm_claimed",
			});

			// A pass that stalled past the lease TTL resumes after the replica
			// that took over already claimed this org's top-up.
			stripeMock.paymentMethods.retrieve.mockImplementationOnce(async () => {
				await db.insert(tables.transaction).values({
					id: "tx-claimed-by-other-pass",
					organizationId: "org-topup-claimed",
					type: "credit_topup",
					creditAmount: "25",
					amount: "26",
					currency: "USD",
					status: "pending",
				});
				return { customer: "cus_claimed", card: { country: "US" } };
			});

			await processAutoTopUp();

			expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
			const transactions = await db.query.transaction.findMany({
				where: { organizationId: { eq: "org-topup-claimed" } },
			});
			expect(transactions.map((row) => row.id)).toEqual([
				"tx-claimed-by-other-pass",
			]);
		});

		test("skips the charge when the top-up velocity cap is reached", async () => {
			vi.clearAllMocks();
			vi.stubEnv("GATEWAY_TOPUP_VELOCITY_ENABLED", "true");

			try {
				// Brand-new devpass org => Tier 0 => $100/24h top-up cap.
				await db.insert(tables.organization).values({
					id: "org-topup-velocity",
					name: "Velocity Capped",
					billingEmail: "billing@example.com",
					kind: "devpass",
					devPlan: "pro",
					devPlanPaygEnabled: true,
					devPlanStripeSubscriptionId: "sub_velocity",
					credits: "2",
					autoTopUpEnabled: true,
					autoTopUpThreshold: "10",
					autoTopUpAmount: "25",
					stripeCustomerId: "cus_velocity",
				});
				// A completed top-up already fills the window; the next $26.25
				// gross attempt would exceed the $100 cap.
				await db.insert(tables.transaction).values({
					organizationId: "org-topup-velocity",
					type: "credit_topup",
					amount: "95",
					creditAmount: "95",
					currency: "USD",
					status: "completed",
				});

				stripeMock.subscriptions.retrieve.mockResolvedValue({
					default_payment_method: "pm_velocity",
				});
				stripeMock.paymentMethods.retrieve.mockResolvedValue({
					customer: "cus_velocity",
					card: { country: "US" },
				});

				await processAutoTopUp();

				// Skipped before the pending transaction and the PaymentIntent.
				expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
				const transactions = await db.query.transaction.findMany({
					where: {
						organizationId: { eq: "org-topup-velocity" },
					},
				});
				expect(transactions).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
			}
		});
	});

	describe("cleanupExpiredLogData", () => {
		test("should clear expired payloads and routing metadata", async () => {
			process.env.ENABLE_DATA_RETENTION_CLEANUP = "true";

			const testUser = await db
				.insert(tables.user)
				.values({
					id: retentionTestIds.userId,
					email: "retention@example.com",
					name: "Retention Test User",
				})
				.returning()
				.then((rows) => rows[0]);

			const testOrg = await db
				.insert(tables.organization)
				.values({
					id: retentionTestIds.orgId,
					name: "Retention Test Org",
					billingEmail: testUser.email,
				})
				.returning()
				.then((rows) => rows[0]);

			const testProject = await db
				.insert(tables.project)
				.values({
					id: retentionTestIds.projectId,
					organizationId: testOrg.id,
					name: "Retention Test Project",
					mode: "credits",
				})
				.returning()
				.then((rows) => rows[0]);

			const testApiKey = await db
				.insert(tables.apiKey)
				.values({
					id: retentionTestIds.apiKeyId,
					projectId: testProject.id,
					tokenHash: "retention-test-token",
					tokenMasked: "retention-test-token",
					description: "Retention Test API Key",
					createdBy: testUser.id,
				})
				.returning()
				.then((rows) => rows[0]);

			// eslint-disable-next-line no-mixed-operators
			const oldCreatedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);

			const [expiredLog] = await db
				.insert(tables.log)
				.values({
					id: retentionTestIds.logId,
					requestId: retentionTestIds.requestId,
					createdAt: oldCreatedAt,
					updatedAt: oldCreatedAt,
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					duration: 100,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					content: "response content",
					messages: [{ role: "user", content: "hello" }],
					rawRequest: { input: "hello" },
					upstreamResponse: { output: "response content" },
					userAgent: "test-user-agent",
					routingMetadata: {
						selectedProvider: "openai",
						// Classifier verdicts are derived from the prompt, so they must
						// not outlive the payloads they were derived from.
						smartRouting: {
							classifier: "jev",
							eligibleModels: ["gpt-4o"],
							candidateModels: ["gpt-4o"],
							difficulty: "high",
							task: "coding",
							selectedModel: "gpt-4o",
							classifierFailed: false,
						},
						dynamicRoute: {
							name: "smart",
							version: 1,
							path: ["rate", "big"],
							classifier: { kind: "jev", difficulty: "high", task: "coding" },
						},
					},
					gatewayContentFilterResponse: [
						{
							id: "modr-retention-test",
							model: "omni-moderation-latest",
							results: [
								{
									flagged: true,
									categories: {
										violence: true,
									},
									category_scores: {
										violence: 0.95,
									},
								},
							],
						},
					],
					mode: "credits",
					usedMode: "credits",
				})
				.returning();

			await db.insert(tables.log).values({
				...expiredLog,
				id: "retention-recent-log",
				requestId: "retention-recent-request",
				createdAt: new Date(),
			});

			await cleanupExpiredLogData();

			const cleanedLog = await db.query.log.findFirst({
				where: {
					id: {
						eq: retentionTestIds.logId,
					},
				},
			});

			expect(cleanedLog).toBeTruthy();
			expect(cleanedLog?.content).toBeNull();
			expect(cleanedLog?.messages).toBeNull();
			expect(cleanedLog?.rawRequest).toBeNull();
			expect(cleanedLog?.upstreamResponse).toBeNull();
			expect(cleanedLog?.userAgent).toBeNull();
			expect(cleanedLog?.gatewayContentFilterResponse).toBeNull();
			// Nulling the whole column is what clears the classifier verdicts too.
			expect(cleanedLog?.routingMetadata).toBeNull();
			expect(cleanedLog?.dataRetentionCleanedUp).toBe(true);

			const recentLog = await db.query.log.findFirst({
				where: { id: { eq: "retention-recent-log" } },
			});
			expect(recentLog?.routingMetadata).toEqual(expiredLog.routingMetadata);
			expect(recentLog?.dataRetentionCleanedUp).toBe(false);
		});

		test("skips organizations on legal hold until the hold lapses", async () => {
			process.env.ENABLE_DATA_RETENTION_CLEANUP = "true";
			const DAY_MS = 24 * 60 * 60 * 1000;
			const now = Date.now();

			await db.insert(tables.organization).values([
				{
					id: "retention-held-org",
					name: "Held Org",
					billingEmail: "held@example.com",
					legalHoldUntil: new Date(now + DAY_MS),
				},
				{
					id: "retention-lapsed-org",
					name: "Lapsed Org",
					billingEmail: "lapsed@example.com",
					legalHoldUntil: new Date(now - DAY_MS),
				},
			]);

			const RETENTION_PASSED_MS = 31 * DAY_MS;
			const oldCreatedAt = new Date(now - RETENTION_PASSED_MS);
			const base = {
				createdAt: oldCreatedAt,
				updatedAt: oldCreatedAt,
				projectId: "retention-hold-project",
				apiKeyId: "retention-hold-key",
				duration: 100,
				requestedModel: "openai/gpt-4o-mini",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 100,
				content: "response content",
				messages: [{ role: "user", content: "hello" }],
				mode: "credits" as const,
				usedMode: "credits" as const,
			};
			await db.insert(tables.log).values([
				{
					...base,
					id: "retention-held-log",
					requestId: "retention-held-request",
					organizationId: "retention-held-org",
				},
				{
					...base,
					id: "retention-lapsed-log",
					requestId: "retention-lapsed-request",
					organizationId: "retention-lapsed-org",
				},
			]);

			await cleanupExpiredLogData();

			const held = await db.query.log.findFirst({
				where: { id: { eq: "retention-held-log" } },
			});
			expect(held?.content).toBe("response content");
			expect(held?.messages).toEqual(base.messages);
			expect(held?.dataRetentionCleanedUp).toBe(false);

			const lapsed = await db.query.log.findFirst({
				where: { id: { eq: "retention-lapsed-log" } },
			});
			expect(lapsed?.content).toBeNull();
			expect(lapsed?.messages).toBeNull();
			expect(lapsed?.dataRetentionCleanedUp).toBe(true);

			// The next run starts from the cursor and still cleans newer rows.
			const newerCreatedAt = new Date(oldCreatedAt.getTime() + DAY_MS);
			await db.insert(tables.log).values({
				...base,
				createdAt: newerCreatedAt,
				updatedAt: newerCreatedAt,
				id: "retention-newer-log",
				requestId: "retention-newer-request",
				organizationId: "retention-lapsed-org",
			});
			await cleanupExpiredLogData();
			const newer = await db.query.log.findFirst({
				where: { id: { eq: "retention-newer-log" } },
			});
			expect(newer?.dataRetentionCleanedUp).toBe(true);
			const stillHeld = await db.query.log.findFirst({
				where: { id: { eq: "retention-held-log" } },
			});
			expect(stillHeld?.content).toBe("response content");
		});

		describe("error details", () => {
			const DAY_MS = 24 * 60 * 60 * 1000;
			const daysAgo = (days: number) => {
				const ageMs = days * DAY_MS;
				return new Date(Date.now() - ageMs);
			};
			const PRIVATE = "invented-private-text";
			const errorDetails = {
				statusCode: 429,
				statusText: PRIVATE,
				responseText: `{"statusCode":401,"error":"${PRIVATE}"}`,
				cause: PRIVATE,
			};
			const internalErrorDetails = { ...errorDetails, statusCode: 418 };
			const KEPT = { errorDetails, internalErrorDetails };
			const expired = (
				statusCode: number,
				responseText = EXPIRED_ERROR_TEXT,
			) => ({ statusCode, statusText: "", responseText });
			const CLEARED = {
				errorDetails: expired(429),
				internalErrorDetails: null,
			};
			const PAYLOAD_CLEARED = { content: null, cleaned: true };

			const insertOrg = async (id: string, legalHoldUntil?: Date) => {
				await db.insert(tables.organization).values({
					id,
					name: id,
					billingEmail: "errors@example.com",
					legalHoldUntil,
				});
			};
			const insertLog = async (
				id: string,
				createdAt: Date,
				overrides: Partial<typeof tables.log.$inferInsert> = {},
			) => {
				await db.insert(tables.log).values({
					id,
					requestId: id,
					createdAt,
					updatedAt: createdAt,
					organizationId: "errors-org",
					projectId: "errors-project",
					apiKeyId: "errors-key",
					duration: 100,
					requestedModel: "openai/gpt-4o-mini",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					content: "response content",
					hasError: true,
					errorCategory: "rate_limit",
					finishReason: "upstream_error",
					unifiedFinishReason: "upstream_error",
					...KEPT,
					mode: "credits",
					usedMode: "credits",
					...overrides,
				});
			};
			const moveLog = async (id: string, microseconds: number) => {
				await db
					.update(tables.log)
					.set({
						createdAt: sql`${tables.log.createdAt} + ${microseconds} * interval '1 microsecond'`,
					})
					.where(eq(tables.log.id, id));
			};
			const startErrorCleanupAt = async (createdAt: Date) => {
				await db.insert(tables.systemSetting).values({
					id: ERROR_DETAILS_CLEANUP_START_SETTING_ID,
					enabled: true,
					createdAt,
					// Never read, so a broken one changes nothing.
					value: "-infinity, not a date",
				});
			};
			const readStart = async () =>
				await db.query.systemSetting.findFirst({
					where: { id: { eq: ERROR_DETAILS_CLEANUP_START_SETTING_ID } },
				});
			const readLogs = async () => {
				const rows = await db
					.select({
						id: tables.log.id,
						content: tables.log.content,
						errorDetails: tables.log.errorDetails,
						internalErrorDetails: tables.log.internalErrorDetails,
						cleaned: tables.log.dataRetentionCleanedUp,
						hasError: tables.log.hasError,
						errorCategory: tables.log.errorCategory,
						finishReason: tables.log.finishReason,
						unifiedFinishReason: tables.log.unifiedFinishReason,
						// Changes whenever the row is written.
						version: sql<string>`${tables.log}.xmin::text`,
					})
					.from(tables.log);
				return Object.fromEntries(rows.map((row) => [row.id, row]));
			};
			const readAsCustomer = async (id: string) => {
				const [row] = await db
					.select()
					.from(tables.log)
					.where(eq(tables.log.id, id));
				return toCustomerLog(row);
			};

			beforeEach(async () => {
				process.env.ENABLE_DATA_RETENTION_CLEANUP = "true";
				await insertOrg("errors-org");
			});

			test("records the start once and keeps them on every earlier log", async () => {
				await insertLog("pending", daysAgo(31));
				await insertLog("cleaned", daysAgo(60), {
					content: null,
					dataRetentionCleanedUp: true,
				});
				await insertLog("recent", daysAgo(1));
				const before = await readLogs();

				await cleanupExpiredLogData();

				const start = await readStart();
				const sinceStart = Date.now() - start!.createdAt.getTime();
				expect(Math.abs(sinceStart)).toBeLessThan(60_000);
				const logs = await readLogs();
				expect(logs.pending).toMatchObject({ ...PAYLOAD_CLEARED, ...KEPT });
				expect(logs.cleaned).toEqual(before.cleaned);
				expect(logs.recent).toEqual(before.recent);

				resetLogRetentionCursor();
				await cleanupExpiredLogData();
				expect(await readStart()).toEqual(start);
				expect(await readLogs()).toEqual(logs);
			});

			test("does not record a start while the cleanup is disabled", async () => {
				process.env.ENABLE_DATA_RETENTION_CLEANUP = "false";
				await cleanupExpiredLogData();
				expect(await readStart()).toBeUndefined();
			});

			test("keeps only the status of expired logs created since the start", async () => {
				const start = daysAgo(40);
				await startErrorCleanupAt(start);
				await insertLog("before", start);
				await moveLog("before", -1);
				await insertLog("at", start);
				await insertLog("after", start);
				await moveLog("after", 1);
				await insertLog("unexpired", daysAgo(29));
				const cleaned = { content: null, dataRetentionCleanedUp: true };
				await insertLog("cleaned-before", daysAgo(50), cleaned);
				await insertLog("cleaned-after", daysAgo(35), cleaned);
				const before = await readLogs();

				await cleanupExpiredLogData();

				const logs = await readLogs();
				expect(logs.before).toMatchObject({ ...PAYLOAD_CLEARED, ...KEPT });
				for (const id of ["at", "after"]) {
					expect(logs[id]).toEqual({
						...before[id],
						...PAYLOAD_CLEARED,
						...CLEARED,
						version: logs[id].version,
					});
				}
				for (const id of ["unexpired", "cleaned-before", "cleaned-after"]) {
					expect(logs[id]).toEqual(before[id]);
				}

				resetLogRetentionCursor();
				await cleanupExpiredLogData();
				expect(await readLogs()).toEqual(logs);
			});

			test("keeps both on hold, and the earlier log's after release", async () => {
				const start = daysAgo(40);
				await startErrorCleanupAt(start);
				await insertOrg("errors-held-org", new Date(Date.now() + DAY_MS));
				const held = { organizationId: "errors-held-org" };
				await insertLog("held-before", daysAgo(41), held);
				await insertLog("held-after", daysAgo(39), held);
				const before = await readLogs();

				await cleanupExpiredLogData();
				expect(await readLogs()).toEqual(before);

				await db
					.update(tables.organization)
					.set({ legalHoldUntil: null })
					.where(eq(tables.organization.id, "errors-held-org"));
				await cleanupExpiredLogData();

				const logs = await readLogs();
				expect(logs["held-before"]).toMatchObject({
					...PAYLOAD_CLEARED,
					...KEPT,
				});
				expect(logs["held-after"]).toMatchObject({
					...PAYLOAD_CLEARED,
					...CLEARED,
				});
			});

			test("keeps a valid public status and nothing else", async () => {
				await startErrorCleanupAt(daysAgo(40));
				const quoted =
					'"statusCode":500,"responseText":"This operation was aborted"';
				const cases: [string, unknown, number | null][] = [
					["timeout", { ...errorDetails, statusCode: 0 }, 0],
					["nul", { ...errorDetails, responseText: "a\u0000b" }, 429],
					["half-emoji", { ...errorDetails, responseText: "a\ud83d" }, 429],
					["marker", { ...errorDetails, customerText: "neutral" }, 429],
					["quoted", { statusCode: 400, statusText: quoted }, 400],
					["none", null, null],
					["missing", { responseText: quoted }, null],
					["nested", { cause: { statusCode: 500 } }, null],
					["text", { ...errorDetails, statusCode: "429" }, null],
					["negative", { ...errorDetails, statusCode: -1 }, null],
					["fraction", { ...errorDetails, statusCode: 429.5 }, null],
					["huge", { ...errorDetails, statusCode: 99_999_999_999 }, null],
					["below-http", { ...errorDetails, statusCode: 99 }, null],
					["lowest", { ...errorDetails, statusCode: 100 }, 100],
					["highest", { ...errorDetails, statusCode: 599 }, 599],
					["above-http", { ...errorDetails, statusCode: 600 }, null],
					["three-digits", { ...errorDetails, statusCode: 999 }, null],
				];
				for (const [id, details] of cases) {
					await insertLog(id, daysAgo(35), {
						errorDetails: details as typeof errorDetails,
					});
				}

				await cleanupExpiredLogData();

				const logs = await readLogs();
				for (const [id, , status] of cases) {
					expect(logs[id], id).toMatchObject({
						...PAYLOAD_CLEARED,
						errorDetails: status === null ? null : expired(status),
						internalErrorDetails: null,
					});
				}
			});

			test("customers read the same kind of error with the same status", async () => {
				await startErrorCleanupAt(daysAgo(40));
				const cancelText = "Speech request canceled";
				const cancel = {
					finishReason: "canceled",
					unifiedFinishReason: "canceled",
					canceled: true,
				};
				const ordinary = {
					...cancel,
					errorDetails: {
						statusCode: 499,
						statusText: "canceled",
						responseText: cancelText,
					},
				};
				const own = { usedMode: "api-keys", mode: "api-keys" } as const;
				// A failed cancel that holds a cancel text anywhere else.
				const failedCancel = (details: object) => ({
					...cancel,
					errorDetails: details as typeof errorDetails,
				});
				const nested = { responseText: cancelText };
				const failed = { ...errorDetails, responseText: "provider failure" };
				const quoted = `","responseText":"${cancelText}"`;
				const refused = {
					finishReason: "client_error",
					unifiedFinishReason: "client_error",
					errorDetails: { ...errorDetails, statusCode: 400 },
				};
				const neutral = {
					statusCode: 502,
					statusText: "Bad Gateway",
					responseText: PLATFORM_PROVIDER_ERROR_MESSAGE,
				};
				const cases = {
					failure: [{}, neutral],
					"failed-cancel": [cancel, neutral],
					"nested-after": [
						failedCancel({ ...failed, message: nested }),
						neutral,
					],
					"nested-before": [
						failedCancel({
							statusCode: 429,
							message: nested,
							statusText: PRIVATE,
							responseText: "provider failure",
						}),
						neutral,
					],
					"nested-status-text": [
						failedCancel({ ...failed, statusText: nested }),
						neutral,
					],
					"quoted-status-text": [
						failedCancel({ ...failed, statusText: quoted }),
						neutral,
					],
					"quoted-response": [
						failedCancel({ ...failed, responseText: quoted }),
						neutral,
					],
					"longer-text": [
						failedCancel({ ...failed, responseText: `${cancelText} by us` }),
						neutral,
					],
					cancel: [ordinary, expired(499, cancelText)],
					"cancel-with-escapes": [
						{
							...ordinary,
							errorDetails: {
								...ordinary.errorDetails,
								statusText: 'a "b" \\ \u0000 \ud83d',
								cause: PRIVATE,
							},
						},
						expired(499, cancelText),
					],
					"cancel-without-details": [
						{ ...cancel, hasError: false, errorDetails: null },
						null,
					],
					refused: [refused, expired(400)],
					"own-failure": [own, expired(429)],
					"own-failed-cancel": [{ ...cancel, ...own }, expired(429)],
					"own-cancel": [{ ...ordinary, ...own }, expired(499, cancelText)],
				} as const;
				const before = new Map<string, number | undefined>();
				for (const [id, [overrides]] of Object.entries(cases)) {
					await insertLog(id, daysAgo(35), overrides);
					const shown = await readAsCustomer(id);
					before.set(id, shown.errorDetails?.statusCode);
				}

				await cleanupExpiredLogData();

				for (const [id, [, details]] of Object.entries(cases)) {
					const shown = await readAsCustomer(id);
					expect(shown.dataRetentionCleanedUp).toBe(true);
					expect(shown.errorDetails, id).toEqual(details);
					expect(shown.errorDetails?.statusCode, id).toBe(before.get(id));
				}
			});
		});
	});

	describe("cleanupExpiredModelHistory", () => {
		test("should delete history rows older than the retention window", async () => {
			process.env.ENABLE_DATA_RETENTION_CLEANUP = "true";

			// eslint-disable-next-line no-mixed-operators
			const oldTimestamp = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
			// eslint-disable-next-line no-mixed-operators
			const recentTimestamp = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);

			await db.insert(tables.modelProviderMappingHistory).values([
				{
					id: "mph-old",
					modelId: "retention-model",
					providerId: "retention-provider",
					modelProviderMappingId: "retention-mapping",
					minuteTimestamp: oldTimestamp,
				},
				{
					id: "mph-recent",
					modelId: "retention-model",
					providerId: "retention-provider",
					modelProviderMappingId: "retention-mapping",
					minuteTimestamp: recentTimestamp,
				},
			]);

			await db.insert(tables.modelHistory).values([
				{
					id: "mh-old",
					modelId: "retention-model",
					minuteTimestamp: oldTimestamp,
				},
				{
					id: "mh-recent",
					modelId: "retention-model",
					minuteTimestamp: recentTimestamp,
				},
			]);

			await cleanupExpiredModelHistory();

			const mappingRows = await db.query.modelProviderMappingHistory.findMany({
				where: { id: { in: ["mph-old", "mph-recent"] } },
			});
			const modelRows = await db.query.modelHistory.findMany({
				where: { id: { in: ["mh-old", "mh-recent"] } },
			});

			expect(mappingRows.map((r) => r.id)).toEqual(["mph-recent"]);
			expect(modelRows.map((r) => r.id)).toEqual(["mh-recent"]);
		});
	});

	describe("enforceRetentionPlanGating", () => {
		const gatingOrgIds = [
			"gating-free-retain",
			"gating-free-metadata",
			"gating-enterprise-retain",
			"gating-enterprise-no-feature",
			"gating-pro-retain",
		];

		const seedGatingOrgs = async () => {
			await db.insert(tables.organization).values([
				{
					id: "gating-free-retain",
					name: "Gating Free Retain",
					billingEmail: "gating-free@example.com",
					plan: "free",
					retentionLevel: "retain",
				},
				{
					id: "gating-free-metadata",
					name: "Gating Free Metadata",
					billingEmail: "gating-free-metadata@example.com",
					plan: "free",
					retentionLevel: "none",
				},
				{
					id: "gating-enterprise-retain",
					name: "Gating Enterprise Retain",
					billingEmail: "gating-enterprise@example.com",
					plan: "enterprise",
					enterpriseFeatures: ["data_retention"],
					retentionLevel: "retain",
				},
				{
					id: "gating-enterprise-no-feature",
					name: "Gating Enterprise Without Retention",
					billingEmail: "gating-enterprise-no-feature@example.com",
					plan: "enterprise",
					enterpriseFeatures: ["sso"],
					retentionLevel: "retain",
				},
				{
					id: "gating-pro-retain",
					name: "Gating Pro Retain",
					billingEmail: "gating-pro@example.com",
					plan: "pro",
					retentionLevel: "retain",
				},
			]);
		};

		const retentionByOrg = async () => {
			const rows = await db
				.select({
					id: tables.organization.id,
					retentionLevel: tables.organization.retentionLevel,
				})
				.from(tables.organization)
				.where(inArray(tables.organization.id, gatingOrgIds));
			return Object.fromEntries(rows.map((r) => [r.id, r.retentionLevel]));
		};

		const previousHosted = process.env.HOSTED;

		afterEach(() => {
			if (previousHosted === undefined) {
				delete process.env.HOSTED;
			} else {
				process.env.HOSTED = previousHosted;
			}
		});

		test("leaves every organization alone before the cutoff", async () => {
			process.env.HOSTED = "true";
			await seedGatingOrgs();

			const switched = await enforceRetentionPlanGating(
				new Date("2026-11-07T23:59:59Z"),
			);

			expect(switched).toBe(0);
			expect(await retentionByOrg()).toEqual({
				"gating-free-retain": "retain",
				"gating-free-metadata": "none",
				"gating-enterprise-retain": "retain",
				"gating-enterprise-no-feature": "retain",
				"gating-pro-retain": "retain",
			});
		});

		test("switches organizations without the retention feature to Metadata Only after the cutoff", async () => {
			process.env.HOSTED = "true";
			await seedGatingOrgs();

			const switched = await enforceRetentionPlanGating(
				new Date("2026-11-08T00:00:00Z"),
			);

			expect(switched).toBe(3);
			expect(await retentionByOrg()).toEqual({
				"gating-free-retain": "none",
				"gating-free-metadata": "none",
				"gating-enterprise-retain": "retain",
				"gating-enterprise-no-feature": "none",
				"gating-pro-retain": "none",
			});

			expect(
				await enforceRetentionPlanGating(new Date("2026-11-09T00:00:00Z")),
			).toBe(0);
		});

		test("never downgrades self-hosted installs", async () => {
			delete process.env.HOSTED;
			await seedGatingOrgs();

			const switched = await enforceRetentionPlanGating(
				new Date("2026-11-08T00:00:00Z"),
			);

			expect(switched).toBe(0);
			expect(await retentionByOrg()).toEqual({
				"gating-free-retain": "retain",
				"gating-free-metadata": "none",
				"gating-enterprise-retain": "retain",
				"gating-enterprise-no-feature": "retain",
				"gating-pro-retain": "retain",
			});
		});
	});
});
