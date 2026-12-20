import { randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { CREDIT_CHANGES_CHANNEL, redisClient } from "@llmgateway/cache";
import {
	cdb,
	eq,
	isNull,
	sql,
	db,
	organizationCacheTag,
	tables,
	log,
	organization,
	project,
	apiKey,
	user,
} from "@llmgateway/db";
import {
	getDevPlanDailyLimit,
	getDevPlanPremiumWeeklyLimit,
	LOUNGE_SOURCE,
} from "@llmgateway/shared";
import { BATCH_SOURCE } from "@llmgateway/shared/batch";

import { acquireLease, batchProcessLogs, releaseLease } from "./worker.js";

describe("Log Processing", () => {
	interface TestIds {
		apiKeyId: string;
		email: string;
		lockKey: string;
		orgId: string;
		projectId: string;
		token: string;
		userId: string;
	}

	const cleanupLogProcessingTestData = async (testIds: TestIds | null) => {
		if (!testIds) {
			return;
		}

		await db.delete(log).where(eq(log.organizationId, testIds.orgId));
		await db.delete(apiKey).where(eq(apiKey.id, testIds.apiKeyId));
		await db.delete(project).where(eq(project.id, testIds.projectId));
		await db.delete(organization).where(eq(organization.id, testIds.orgId));
		await db.delete(user).where(eq(user.email, testIds.email));
		await db.delete(tables.lock).where(eq(tables.lock.key, testIds.lockKey));
	};

	let currentTestIds: TestIds | null = null;
	let testOrg: any;
	let testProject: any;
	let testApiKey: any;

	beforeEach(async () => {
		await cleanupLogProcessingTestData(currentTestIds);

		// batchProcessLogs pulls the 100 oldest unprocessed logs globally, so any
		// stray unprocessed logs left in the shared test DB by an earlier suite can
		// starve this test's own logs out of the batch. Clear them up front.
		await db.delete(log).where(isNull(log.processedAt));

		// The quarantine budget is a Redis counter keyed on the wall-clock window,
		// so it would otherwise carry over between tests and runs.
		const budgetKeys = await redisClient.keys("credit-quarantine-budget:*");
		if (budgetKeys.length > 0) {
			await redisClient.del(budgetKeys);
		}

		const testIdSuffix = randomUUID();
		currentTestIds = {
			apiKeyId: `log-processing-api-key-${testIdSuffix}`,
			email: `log-processing-${testIdSuffix}@example.com`,
			lockKey: "credit_processing",
			orgId: `log-processing-org-${testIdSuffix}`,
			projectId: `log-processing-project-${testIdSuffix}`,
			token: `log-processing-token-${testIdSuffix}`,
			userId: `log-processing-user-${testIdSuffix}`,
		};

		// Create test user
		const users = await db
			.insert(user)
			.values({
				id: currentTestIds.userId,
				email: currentTestIds.email,
				name: "Test User",
			})
			.returning();
		const testUser = users[0];

		// Create test organization
		const orgs = await db
			.insert(organization)
			.values({
				id: currentTestIds.orgId,
				name: "Test Org",
				billingEmail: testUser.email,
				credits: "100.00",
			})
			.returning();
		testOrg = orgs[0];

		// Create test project
		const projects = await db
			.insert(project)
			.values({
				id: currentTestIds.projectId,
				organizationId: testOrg.id,
				name: "Test Project",
				mode: "credits",
			})
			.returning();
		testProject = projects[0];

		// Create test API key
		const keys = await db
			.insert(apiKey)
			.values({
				id: currentTestIds.apiKeyId,
				projectId: testProject.id,
				tokenHash: currentTestIds.token,
				tokenMasked: currentTestIds.token,
				description: "Test Key",
				usage: "0.00",
				createdBy: testUser.id,
			})
			.returning();
		testApiKey = keys[0];
	});

	afterAll(async () => {
		await cleanupLogProcessingTestData(currentTestIds);
	});

	describe("batchProcessLogs", () => {
		test("should process logs and set processedAt timestamp", async () => {
			// Insert unprocessed log directly
			const logEntries = await db
				.insert(log)
				.values({
					requestId: "test-request-batch-1",
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.005,
					cached: false,
					usedMode: "credits",
					duration: 2000,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 150,
					mode: "credits",
				})
				.returning();

			const logEntry = logEntries[0];
			expect(logEntry.processedAt).toBeNull();

			// Process the logs
			await batchProcessLogs();

			// Verify log was marked as processed
			const processedLog = await db.query.log.findFirst({
				where: { id: { eq: logEntry.id } },
			});

			expect(processedLog).toBeTruthy();
			expect(processedLog!.processedAt).toBeTruthy();
			expect(processedLog!.processedAt).toBeInstanceOf(Date);
		});

		test("should deduct credits from organization for credit mode logs", async () => {
			const initialCredits = Number(testOrg.credits);

			// Insert unprocessed log with cost
			await db.insert(log).values({
				requestId: "test-request-credits",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			// Process the logs
			await batchProcessLogs();

			// Verify credits were deducted
			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.01);
		});

		async function processWithChanges(expected: string[]) {
			const subscriber = redisClient.duplicate({ enableAutoPipelining: false });
			try {
				const changes: string[][] = [];
				subscriber.on("message", (_, payload) =>
					changes.push(JSON.parse(payload)),
				);
				await subscriber.subscribe(CREDIT_CHANGES_CHANNEL);
				await batchProcessLogs();
				expect(await batchProcessLogs()).toBe(0);
				await expect.poll(() => changes).toEqual([expected]);
			} finally {
				subscriber.disconnect();
			}
		}

		describe("referral earnings", () => {
			const referrerId = () => `${testOrg.id}-referrer`;

			const seedReferral = async (opts: {
				paidTopUp?: string;
				referredCredits?: string;
				referrerStatus?: "active" | "deleted";
			}) => {
				await db.insert(organization).values({
					id: referrerId(),
					name: "Referrer",
					billingEmail: `referrer-${testOrg.id}@example.com`,
					credits: "0",
					status: opts.referrerStatus ?? "active",
				});
				await db.insert(tables.referral).values({
					referrerOrganizationId: referrerId(),
					referredOrganizationId: testOrg.id,
				});
				if (opts.paidTopUp) {
					await db.insert(tables.transaction).values({
						organizationId: testOrg.id,
						type: "credit_topup",
						amount: opts.paidTopUp,
						creditAmount: opts.paidTopUp,
						currency: "USD",
						status: "completed",
					});
				}
				if (opts.referredCredits) {
					await db
						.update(organization)
						.set({ credits: opts.referredCredits })
						.where(eq(organization.id, testOrg.id));
				}
			};

			const insertCostLog = async (cost: number) => {
				await db.insert(log).values({
					requestId: `referral-${randomUUID()}`,
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost,
					cached: false,
					usedMode: "credits",
					duration: 1000,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					mode: "credits",
				});
			};

			const referrerEarnings = async () => {
				const referrer = await db.query.organization.findFirst({
					where: { id: { eq: referrerId() } },
				});
				return {
					credits: Number(referrer!.credits),
					earnings: Number(referrer!.referralEarnings),
				};
			};

			afterEach(async () => {
				await db.delete(organization).where(eq(organization.id, referrerId()));
				await db
					.delete(tables.transaction)
					.where(eq(tables.transaction.organizationId, testOrg.id));
			});

			test("pays 1% on usage a paying referred org covered", async () => {
				await seedReferral({ paidTopUp: "100" });
				await insertCostLog(1);

				await processWithChanges([testOrg.id, referrerId()]);

				expect(await referrerEarnings()).toEqual({
					credits: 0.01,
					earnings: 0.01,
				});
			});

			test("pays nothing when the referred org never paid", async () => {
				await seedReferral({});
				await insertCostLog(1);

				await batchProcessLogs();

				expect(await referrerEarnings()).toEqual({ credits: 0, earnings: 0 });
			});

			test("pays nothing on the part of a charge that drives the balance negative", async () => {
				await seedReferral({ paidTopUp: "100", referredCredits: "0.5" });
				await insertCostLog(1);

				await batchProcessLogs();

				expect((await referrerEarnings()).earnings).toBeCloseTo(0.005);
			});

			test("pays nothing to a blocked referrer", async () => {
				await seedReferral({ paidTopUp: "100", referrerStatus: "deleted" });
				await insertCostLog(1);

				await processWithChanges([testOrg.id]);

				expect(await referrerEarnings()).toEqual({ credits: 0, earnings: 0 });
			});
		});

		test("bills a Batch API log exactly like the same live request", async () => {
			const credits = async () =>
				new Decimal(
					(await db.query.organization.findFirst({
						where: { id: { eq: testOrg.id } },
					}))!.credits,
				);
			const insert = async (requestId: string, source?: string) =>
				await db.insert(log).values({
					requestId,
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.0123,
					inputCost: 0.0023,
					outputCost: 0.01,
					cached: false,
					usedMode: "credits",
					duration: 2000,
					requestedModel: "gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 150,
					mode: "credits",
					...(source && { source }),
				});

			const start = await credits();
			await insert("live-request");
			await batchProcessLogs();
			const afterLive = await credits();
			await insert("batch_req_parity", BATCH_SOURCE);
			await batchProcessLogs();
			const afterBatch = await credits();

			const liveCharge = start.minus(afterLive);
			expect(liveCharge.gt(0)).toBe(true);
			expect(afterLive.minus(afterBatch).equals(liveCharge)).toBe(true);
		});

		test("evicts the debited org's tagged cache entry after settling", async () => {
			// Same tagged read the gateway's findOrganizationCachedById uses.
			const readCached = async () =>
				(
					await cdb
						.select()
						.from(organization)
						.where(eq(organization.id, testOrg.id))
						.limit(1)
						.$withCache({
							tag: organizationCacheTag(testOrg.id),
							autoInvalidate: true,
						})
				)[0];

			// Prime the cache entry with the pre-debit balance.
			const before = await readCached();
			expect(Number(before.credits)).toBe(100);

			await db.insert(log).values({
				requestId: "test-request-cache-evict",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await processWithChanges([testOrg.id]);

			// The debit goes through the uncached client, so without the
			// worker's eviction this read would serve the stale 100.00 for the
			// full cache TTL.
			const after = await readCached();
			expect(Number(after.credits)).toBe(99.99);
		});

		test("should accrue premium weekly usage for provider-prefixed premium models on dev plans", async () => {
			await db
				.update(organization)
				.set({
					devPlan: "pro",
					devPlanCreditsLimit: "237",
					devPlanCreditsUsed: "0",
					devPlanPremiumCreditsUsed: "0",
					devPlanPremiumWeekStart: null,
				})
				.where(eq(organization.id, testOrg.id));

			// usedModel is stored as `provider/model[:region]`, not the bare
			// catalog id — the premium classification must handle that shape.
			await db.insert(log).values({
				requestId: "test-request-premium",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "anthropic/claude-fable-5",
				requestedProvider: "anthropic",
				usedModel: "anthropic/claude-fable-5",
				usedProvider: "anthropic",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(0.5);
			expect(Number(updatedOrg!.devPlanPremiumCreditsUsed)).toBe(0.5);
			expect(updatedOrg!.devPlanPremiumWeekStart).toBeInstanceOf(Date);
		});

		test("should not accrue premium weekly usage for a model a global discount prices as standard", async () => {
			await db
				.update(organization)
				.set({
					devPlan: "pro",
					devPlanCreditsLimit: "237",
					devPlanCreditsUsed: "0",
					devPlanPremiumCreditsUsed: "0",
					devPlanPremiumWeekStart: null,
				})
				.where(eq(organization.id, testOrg.id));
			const discountId = `log-processing-discount-${randomUUID()}`;
			// Through cdb so its mutation hook drops cached discount lookups.
			await cdb.insert(tables.discount).values({
				id: discountId,
				organizationId: null,
				provider: null,
				model: "claude-fable-5",
				discountPercent: "0.9",
			});

			try {
				await db.insert(log).values({
					requestId: "test-request-premium-discounted",
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.5,
					cached: false,
					usedMode: "credits",
					duration: 2000,
					requestedModel: "anthropic/claude-fable-5",
					requestedProvider: "anthropic",
					usedModel: "anthropic/claude-fable-5",
					usedProvider: "anthropic",
					responseSize: 150,
					mode: "credits",
				});

				await batchProcessLogs();

				const updatedOrg = await db.query.organization.findFirst({
					where: { id: { eq: testOrg.id } },
				});

				expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(0.5);
				expect(Number(updatedOrg!.devPlanPremiumCreditsUsed)).toBe(0);
			} finally {
				await cdb
					.delete(tables.discount)
					.where(eq(tables.discount.id, discountId));
			}
		});

		test("should bill overflow to organization credits once the dev plan pool is exhausted", async () => {
			// PAYG overflow: with the monthly pool fully used, the cost cannot
			// draw from the plan pool, so the worker drains the org's regular
			// credits instead — this is the charging side of the gateway's
			// opt-in overflow gate.
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "237",
					devPlanCreditsUsed: "237",
					devPlanPaygEnabled: true,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-payg-overflow",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.25,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			// The exhausted pool is untouched; the overflow hit the balance.
			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(237);
			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.25);
		});

		test("should route premium spend past the weekly allowance to regular credits when PAYG is enabled", async () => {
			// With the premium counter already at the weekly cap, an over-cap
			// premium request admitted via PAYG overflow must bill the org's
			// balance — draining the monthly pool here would make the weekly
			// cap meaningless.
			const weeklyLimit = getDevPlanPremiumWeeklyLimit("pro");
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanPremiumCreditsUsed: weeklyLimit.toString(),
					devPlanPremiumWeekStart: new Date(),
					devPlanPaygEnabled: true,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-premium-weekly-overflow",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "anthropic/claude-fable-5",
				requestedProvider: "anthropic",
				usedModel: "anthropic/claude-fable-5",
				usedProvider: "anthropic",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			// Plan pool and premium counter untouched; the balance paid.
			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(50);
			expect(Number(updatedOrg!.devPlanPremiumCreditsUsed)).toBeCloseTo(
				weeklyLimit,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.5);
		});

		test("should split premium spend across the weekly allowance boundary when PAYG is enabled", async () => {
			// 0.30 of weekly premium allowance left: a 0.50 premium charge takes
			// 0.30 from the plan pool and overflows the remaining 0.20 to the
			// balance.
			const weeklyLimit = getDevPlanPremiumWeeklyLimit("pro");
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanPremiumCreditsUsed: (weeklyLimit - 0.3).toFixed(2),
					devPlanPremiumWeekStart: new Date(),
					devPlanPaygEnabled: true,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-premium-weekly-split",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "anthropic/claude-fable-5",
				requestedProvider: "anthropic",
				usedModel: "anthropic/claude-fable-5",
				usedProvider: "anthropic",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBeCloseTo(50.3, 6);
			expect(Number(updatedOrg!.devPlanPremiumCreditsUsed)).toBeCloseTo(
				weeklyLimit,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBeCloseTo(initialCredits - 0.2, 6);
		});

		test("should keep over-cap premium spend on the plan pool when PAYG is disabled", async () => {
			// Without the opt-in the gateway never admits over-cap premium
			// requests, but requests already in flight when the cap was crossed
			// can land here. The balance is unspendable without the opt-in, so
			// the spend stays on the plan pool exactly as before.
			const weeklyLimit = getDevPlanPremiumWeeklyLimit("pro");
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanPremiumCreditsUsed: weeklyLimit.toString(),
					devPlanPremiumWeekStart: new Date(),
					devPlanPaygEnabled: false,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-premium-weekly-payg-off",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "anthropic/claude-fable-5",
				requestedProvider: "anthropic",
				usedModel: "anthropic/claude-fable-5",
				usedProvider: "anthropic",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBeCloseTo(50.5, 6);
			expect(Number(updatedOrg!.devPlanPremiumCreditsUsed)).toBeCloseTo(
				weeklyLimit + 0.5,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBe(initialCredits);
		});

		test("should accrue daily pacing usage on every dev plan pool debit", async () => {
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "0",
					devPlanDailyCreditsUsed: "0",
					devPlanDayStart: null,
				})
				.where(eq(organization.id, testOrg.id));

			await db.insert(log).values({
				requestId: "test-request-daily-accrue",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(0.5);
			expect(Number(updatedOrg!.devPlanDailyCreditsUsed)).toBe(0.5);
			expect(updatedOrg!.devPlanDayStart).toBeInstanceOf(Date);
		});

		test("should restart the daily pacing window once it has expired", async () => {
			const staleOffsetMs = 25 * 60 * 60 * 1000;
			const staleStart = new Date(Date.now() - staleOffsetMs);
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "10",
					devPlanDailyCreditsUsed: "4",
					devPlanDayStart: staleStart,
				})
				.where(eq(organization.id, testOrg.id));

			await db.insert(log).values({
				requestId: "test-request-daily-rollover",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.25,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(10.25);
			expect(Number(updatedOrg!.devPlanDailyCreditsUsed)).toBe(0.25);
			expect(updatedOrg!.devPlanDayStart!.getTime()).toBeGreaterThan(
				staleStart.getTime(),
			);
		});

		test("should route spend past the daily pacing allowance to regular credits when PAYG is enabled", async () => {
			const dailyLimit = getDevPlanDailyLimit("pro");
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanDailyCreditsUsed: dailyLimit.toString(),
					devPlanDayStart: new Date(),
					devPlanPaygEnabled: true,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-daily-overflow",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			// Plan pool and daily counter untouched; the balance paid.
			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(50);
			expect(Number(updatedOrg!.devPlanDailyCreditsUsed)).toBeCloseTo(
				dailyLimit,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.5);
		});

		test("should split spend across the daily pacing boundary when PAYG is enabled", async () => {
			// 0.20 of today's allowance left: a 0.50 charge takes 0.20 from the
			// plan pool and overflows the remaining 0.30 to the balance.
			const dailyLimit = getDevPlanDailyLimit("pro");
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanDailyCreditsUsed: (dailyLimit - 0.2).toFixed(2),
					devPlanDayStart: new Date(),
					devPlanPaygEnabled: true,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-daily-split",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBeCloseTo(50.2, 6);
			expect(Number(updatedOrg!.devPlanDailyCreditsUsed)).toBeCloseTo(
				dailyLimit,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBeCloseTo(initialCredits - 0.3, 6);
		});

		test("should apply the daily pacing allowance when the dev plan backs an exhausted chat pool", async () => {
			// Lounge traffic prefers the chat pool. With 0.20 of chat credits
			// left and today's dev allowance spent, a 0.50 charge drains the
			// chat pool first and the rest overflows to the balance instead of
			// pushing the dev pool past its daily allowance.
			const dailyLimit = getDevPlanDailyLimit("pro");
			await db
				.update(organization)
				.set({
					chatPlan: "plus",
					chatPlanCreditsLimit: "19",
					chatPlanCreditsUsed: "18.8",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanDailyCreditsUsed: dailyLimit.toString(),
					devPlanDayStart: new Date(),
					devPlanPaygEnabled: true,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-daily-chat-fallback",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
				source: LOUNGE_SOURCE,
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.chatPlanCreditsUsed)).toBeCloseTo(19, 6);
			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBe(50);
			expect(Number(updatedOrg!.devPlanDailyCreditsUsed)).toBeCloseTo(
				dailyLimit,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBeCloseTo(initialCredits - 0.3, 6);
		});

		test("should keep spend past the daily pacing allowance on the plan pool when PAYG is disabled", async () => {
			const dailyLimit = getDevPlanDailyLimit("pro");
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "158",
					devPlanCreditsUsed: "50",
					devPlanDailyCreditsUsed: dailyLimit.toString(),
					devPlanDayStart: new Date(),
					devPlanPaygEnabled: false,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-daily-payg-off",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.5,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBeCloseTo(50.5, 6);
			expect(Number(updatedOrg!.devPlanDailyCreditsUsed)).toBeCloseTo(
				dailyLimit + 0.5,
				6,
			);
			expect(Number(updatedOrg!.credits)).toBe(initialCredits);
		});

		test("should keep overflow on the plan pool when PAYG is disabled", async () => {
			// Without the overflow opt-in the gateway zeroes the credits pool,
			// so a balance the org holds (an admin gift, a referral payout) is
			// unspendable. Draining it here would silently consume that gift
			// and push an empty balance negative. Requests admitted while the
			// pool still had room can still overshoot it, so the excess stays
			// recorded as plan usage instead.
			await db
				.update(organization)
				.set({
					kind: "devpass",
					devPlan: "pro",
					devPlanCreditsLimit: "237",
					devPlanCreditsUsed: "236.9",
					devPlanPaygEnabled: false,
				})
				.where(eq(organization.id, testOrg.id));
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-payg-off-overflow",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.25,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits);
			expect(Number(updatedOrg!.devPlanCreditsUsed)).toBeCloseTo(237.15, 6);
		});

		test("should not deduct credits for api-keys mode logs (no BYOK fee)", async () => {
			const initialCredits = Number(testOrg.credits);

			// Insert unprocessed log with api-keys mode
			await db.insert(log).values({
				requestId: "test-request-api-keys",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				cached: false,
				usedMode: "api-keys",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "api-keys",
			});

			// Process the logs
			await batchProcessLogs();

			// Verify no credits were deducted for api-keys mode
			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits);
		});

		test("deducts a gateway-run web search for api-keys mode logs, not a native one", async () => {
			const initialCredits = Number(testOrg.credits);
			const base = {
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cached: false,
				usedMode: "api-keys" as const,
				duration: 2000,
				responseSize: 150,
				mode: "api-keys" as const,
			};

			await db.insert(log).values([
				{
					...base,
					requestId: "test-request-api-keys-gateway-search",
					cost: 0.006,
					webSearchCost: 0.005,
					webSearchEngine: "perplexity",
					webSearchType: "gateway",
					webSearchCount: 1,
					requestedModel: "deepinfra/deepseek-v4.1-flash",
					requestedProvider: "deepinfra",
					usedModel: "deepseek-v4.1-flash",
					usedProvider: "deepinfra",
				},
				{
					...base,
					requestId: "test-request-api-keys-native-search",
					cost: 0.02,
					webSearchCost: 0.01,
					webSearchEngine: "openai",
					webSearchType: "native",
					webSearchCount: 1,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
				},
			]);

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBeCloseTo(
				initialCredits - 0.005,
				9,
			);
		});

		test("should deduct storage cost on top of inference cost for credits mode logs", async () => {
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-credits-storage",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				dataStorageCost: "0.002",
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.012);
		});

		test("should deduct only storage cost for api-keys mode logs", async () => {
			const initialCredits = Number(testOrg.credits);

			await db.insert(log).values({
				requestId: "test-request-api-keys-storage",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				dataStorageCost: "0.002",
				cached: false,
				usedMode: "api-keys",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "api-keys",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.002);
		});

		test("should deduct storage cost even when inference cost is zero", async () => {
			const initialCredits = Number(testOrg.credits);

			// Unbilled refusals zero the inference cost but keep the storage cost
			// (retention is billed separately from inference).
			await db.insert(log).values({
				requestId: "test-request-zero-cost-storage",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0,
				dataStorageCost: "0.003",
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.003);
		});

		test("should update API key usage for all non-cached logs with cost", async () => {
			const initialUsage = Number(testApiKey.usage);

			// Insert unprocessed log
			await db.insert(log).values({
				requestId: "test-request-usage",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.02,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			// Process the logs
			await batchProcessLogs();

			// Verify API key usage was updated
			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedKey!.usage)).toBe(initialUsage + 0.02);
		});

		test("should update current period usage for active period limits", async () => {
			const activeWindowOffsetMs = 60 * 60 * 1000;
			const activeWindowStartedAt = new Date(Date.now() - activeWindowOffsetMs);

			await db
				.update(apiKey)
				.set({
					periodUsageLimit: "10.00",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "day",
					currentPeriodUsage: "1.50",
					currentPeriodStartedAt: activeWindowStartedAt,
				})
				.where(eq(apiKey.id, testApiKey.id));

			await db.insert(log).values({
				requestId: "test-request-period-usage",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.25,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedKey!.currentPeriodUsage)).toBe(1.75);
			expect(updatedKey!.currentPeriodStartedAt).not.toBeNull();
		});

		test("should update current period usage for api-keys mode logs", async () => {
			const activeWindowOffsetMs = 60 * 60 * 1000;
			const activeWindowStartedAt = new Date(Date.now() - activeWindowOffsetMs);

			await db
				.update(apiKey)
				.set({
					periodUsageLimit: "10.00",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "day",
					currentPeriodUsage: "1.50",
					currentPeriodStartedAt: activeWindowStartedAt,
				})
				.where(eq(apiKey.id, testApiKey.id));

			await db.insert(log).values({
				requestId: "test-request-period-usage-api-keys",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.25,
				cached: false,
				usedMode: "api-keys",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "api-keys",
			});

			await batchProcessLogs();

			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedKey!.currentPeriodUsage)).toBe(1.75);
			expect(updatedKey!.currentPeriodStartedAt).not.toBeNull();
		});

		test("should reset expired current period usage before adding new cost", async () => {
			const expiredWindowOffsetMs = 2 * 60 * 60 * 1000;
			const expiredWindowStartedAt = new Date(
				Date.now() - expiredWindowOffsetMs,
			);

			await db
				.update(apiKey)
				.set({
					periodUsageLimit: "10.00",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "hour",
					currentPeriodUsage: "4.00",
					currentPeriodStartedAt: expiredWindowStartedAt,
				})
				.where(eq(apiKey.id, testApiKey.id));

			await db.insert(log).values({
				requestId: "test-request-period-reset",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.4,
				cached: false,
				usedMode: "credits",
				duration: 2000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			await batchProcessLogs();

			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedKey!.currentPeriodUsage)).toBe(0.4);
			expect(updatedKey!.currentPeriodStartedAt).not.toBeNull();
			expect(Number(updatedKey!.usage)).toBe(0.4);
		});

		test("should split delayed logs using event timestamps across windows", async () => {
			await db
				.update(apiKey)
				.set({
					periodUsageLimit: "10.00",
					periodUsageDurationValue: 1,
					periodUsageDurationUnit: "hour",
					currentPeriodUsage: "4.00",
					currentPeriodStartedAt: new Date("2026-03-29T10:00:00.000Z"),
				})
				.where(eq(apiKey.id, testApiKey.id));

			await db.insert(log).values([
				{
					requestId: "test-request-period-before-reset",
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.25,
					cached: false,
					usedMode: "credits",
					duration: 2000,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 150,
					mode: "credits",
					createdAt: new Date("2026-03-29T10:30:00.000Z"),
				},
				{
					requestId: "test-request-period-after-reset",
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.4,
					cached: false,
					usedMode: "credits",
					duration: 2000,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 150,
					mode: "credits",
					createdAt: new Date("2026-03-29T11:30:00.000Z"),
				},
			]);

			await batchProcessLogs();

			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedKey!.usage)).toBe(0.65);
			expect(Number(updatedKey!.currentPeriodUsage)).toBe(0.4);
			expect(updatedKey!.currentPeriodStartedAt?.toISOString()).toBe(
				"2026-03-29T11:30:00.000Z",
			);
		});

		test("should not update costs for cached logs", async () => {
			const initialCredits = Number(testOrg.credits);
			const initialUsage = Number(testApiKey.usage);

			// Insert cached log with cost
			await db.insert(log).values({
				requestId: "test-request-cached",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				cached: true,
				usedMode: "credits",
				duration: 100,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 150,
				mode: "credits",
			});

			// Process the logs
			await batchProcessLogs();

			// Verify no costs were deducted for cached log
			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});
			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits);
			expect(Number(updatedKey!.usage)).toBe(initialUsage);
		});

		test("should process multiple logs in a batch", async () => {
			const initialCredits = Number(testOrg.credits);
			const initialUsage = Number(testApiKey.usage);

			// Insert multiple unprocessed logs
			await db.insert(log).values([
				{
					requestId: "test-request-batch-1",
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.01,
					cached: false,
					usedMode: "credits",
					duration: 1000,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					mode: "credits",
				},
				{
					requestId: "test-request-batch-2",
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.02,
					cached: false,
					usedMode: "credits",
					duration: 1500,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 150,
					mode: "credits",
				},
			]);

			// Process the logs
			await batchProcessLogs();

			// Verify all logs were processed
			const processedLogs = await db.query.log.findMany({
				where: {
					organizationId: { eq: testOrg.id },
					processedAt: { isNotNull: true },
				},
			});
			expect(processedLogs).toHaveLength(2);

			// Verify total costs were deducted
			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});
			const updatedKey = await db.query.apiKey.findFirst({
				where: { id: { eq: testApiKey.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits - 0.03);
			expect(Number(updatedKey!.usage)).toBe(initialUsage + 0.03);
		});

		test("should not process already processed logs", async () => {
			const initialCredits = Number(testOrg.credits);

			// Insert already processed log
			await db.insert(log).values({
				requestId: "test-request-already-processed",
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				cost: 0.01,
				cached: false,
				usedMode: "credits",
				duration: 1000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
				processedAt: new Date(),
			});

			// Process the logs
			await batchProcessLogs();

			// Verify credits were not double-deducted
			const updatedOrg = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});

			expect(Number(updatedOrg!.credits)).toBe(initialCredits);
		});
	});

	describe("provider key spend limits", () => {
		const insertProviderLog = (values: {
			providerKeyId: string | null;
			cost: number;
			cached?: boolean;
			usedMode?: "api-keys" | "credits";
		}) =>
			db.insert(log).values({
				requestId: `test-request-pk-${randomUUID()}`,
				organizationId: testOrg.id,
				projectId: testProject.id,
				apiKeyId: testApiKey.id,
				providerKeyId: values.providerKeyId,
				cost: values.cost,
				cached: values.cached ?? false,
				usedMode: values.usedMode ?? "credits",
				duration: 1000,
				requestedModel: "openai/gpt-4o-mini",
				requestedProvider: "openai",
				usedModel: "gpt-4o-mini",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
			});

		const insertByokKey = async (overrides?: {
			usageLimit?: string | null;
			usage?: string;
			status?: "active" | "inactive" | "pending_deletion";
		}) => {
			const tokenId = randomUUID();
			const [key] = await db
				.insert(tables.providerKey)
				.values({
					id: `pk-spend-${randomUUID()}`,
					tokenCiphertext: `encrypted-${tokenId}`,
					tokenHash: `hash-${tokenId}`,
					tokenMasked: `sk-test-${tokenId}`,
					provider: "openai",
					organizationId: testOrg.id,
					usageLimit: overrides?.usageLimit ?? null,
					usage: overrides?.usage ?? "0",
					status: overrides?.status ?? "active",
				})
				.returning();
			return key;
		};

		test("accumulates usage per provider key from log cost", async () => {
			const key = await insertByokKey();

			await insertProviderLog({ providerKeyId: key.id, cost: 0.01 });
			// BYOK traffic (api-keys mode) still spends the credential upstream.
			await insertProviderLog({
				providerKeyId: key.id,
				cost: 0.02,
				usedMode: "api-keys",
			});

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(Number(updated!.usage)).toBeCloseTo(0.03, 8);
			expect(updated!.status).toBe("active");
		});

		test("does not accumulate for cached responses or unattributed logs", async () => {
			const key = await insertByokKey();

			await insertProviderLog({
				providerKeyId: key.id,
				cost: 0.01,
				cached: true,
			});
			await insertProviderLog({ providerKeyId: null, cost: 0.02 });

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(Number(updated!.usage)).toBe(0);
		});

		test("auto-deactivates a key when usage crosses its spend limit", async () => {
			const key = await insertByokKey({ usageLimit: "0.05", usage: "0.04" });

			await insertProviderLog({ providerKeyId: key.id, cost: 0.02 });

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(Number(updated!.usage)).toBeCloseTo(0.06, 8);
			expect(updated!.status).toBe("inactive");
		});

		test("tears down a key pending deletion that crosses its spend limit", async () => {
			const key = await insertByokKey({
				usageLimit: "0.05",
				usage: "0.04",
				status: "pending_deletion",
			});

			await insertProviderLog({ providerKeyId: key.id, cost: 0.02 });

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			// Inactive would bring it back into key lists; deleted ends it.
			expect(updated!.status).toBe("deleted");
		});

		test("leaves a key active while under its spend limit", async () => {
			const key = await insertByokKey({ usageLimit: "1.00" });

			await insertProviderLog({ providerKeyId: key.id, cost: 0.02 });

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(Number(updated!.usage)).toBeCloseTo(0.02, 8);
			expect(updated!.status).toBe("active");
		});

		test("never deactivates a key without a spend limit", async () => {
			const key = await insertByokKey({ usageLimit: null });

			await insertProviderLog({ providerKeyId: key.id, cost: 5 });

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(Number(updated!.usage)).toBe(5);
			expect(updated!.status).toBe("active");
		});

		test("accumulates and deactivates managed credentials (no organization)", async () => {
			const tokenId = randomUUID();
			const [managedKey] = await db
				.insert(tables.providerKey)
				.values({
					id: `pk-spend-managed-${randomUUID()}`,
					tokenCiphertext: `encrypted-${tokenId}`,
					tokenHash: `hash-${tokenId}`,
					tokenMasked: `sk-managed-${tokenId}`,
					provider: "openai",
					managed: true,
					organizationId: null,
					usageLimit: "0.01",
					usage: "0",
				})
				.returning();

			try {
				await insertProviderLog({ providerKeyId: managedKey.id, cost: 0.02 });

				await batchProcessLogs();

				const updated = await db.query.providerKey.findFirst({
					where: { id: { eq: managedKey.id } },
				});
				expect(Number(updated!.usage)).toBeCloseTo(0.02, 8);
				expect(updated!.status).toBe("inactive");
			} finally {
				// Managed rows have no organization, so the org-cascade cleanup in
				// beforeEach never removes them.
				await db
					.delete(tables.providerKey)
					.where(eq(tables.providerKey.id, managedKey.id));
			}
		});

		test("keeps accumulating on an already-inactive key without error", async () => {
			const key = await insertByokKey({
				usageLimit: "0.01",
				usage: "0.05",
				status: "inactive",
			});

			await insertProviderLog({ providerKeyId: key.id, cost: 0.01 });

			await batchProcessLogs();

			const updated = await db.query.providerKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(Number(updated!.usage)).toBeCloseTo(0.06, 8);
			expect(updated!.status).toBe("inactive");
		});
	});

	// Isolate unreadable rows within the shared budget. SQL failures stay queued
	// until recovery; they do not prove that the selected row is corrupt.
	describe("poison log isolation", () => {
		const insertLog = async (overrides: Partial<typeof log.$inferInsert>) => {
			const [entry] = await db
				.insert(log)
				.values({
					requestId: `poison-request-${randomUUID()}`,
					organizationId: testOrg.id,
					projectId: testProject.id,
					apiKeyId: testApiKey.id,
					cost: 0.01,
					cached: false,
					usedMode: "credits",
					duration: 1000,
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					mode: "credits",
					...overrides,
				})
				.returning();
			return entry;
		};

		/**
		 * Runs the queue until it is empty, with a hard cap so a stall fails the
		 * test rather than hanging. beforeEach clears stray unprocessed rows, so
		 * checking globally is safe and covers logs from any organization.
		 */
		const drainQueue = async (maxPasses = 15) => {
			for (let pass = 0; pass < maxPasses; pass++) {
				const [remaining] = await db
					.select({ id: log.id })
					.from(log)
					.where(isNull(log.processedAt))
					.limit(1);
				if (!remaining) {
					return pass;
				}
				await batchProcessLogs();
			}
			throw new Error(`queue still not drained after ${maxPasses} passes`);
		};

		test("processes logs whose project was hard-deleted", async () => {
			// project_mode comes from a left join, so a deleted project yields NULL.
			const entry = await insertLog({
				projectId: `deleted-project-${randomUUID()}`,
			});

			await batchProcessLogs();

			const processed = await db.query.log.findFirst({
				where: { id: { eq: entry.id } },
			});
			expect(processed!.processedAt).toBeTruthy();

			const org = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});
			expect(Number(org!.credits)).toBeCloseTo(99.99, 8);
		});

		test.each([
			["cost", {}],
			["web_search_cost", { webSearchType: "gateway", usedMode: "api-keys" }],
		] as const)(
			"quarantines a non-finite billed %s within the budget",
			async (column, overrides) => {
				const entry = await insertLog(overrides);
				await db.execute(
					sql`update "log" set ${sql.identifier(column)} = 'NaN'::real where id = ${entry.id}`,
				);

				expect(await batchProcessLogs()).toBe(1);

				const processed = await db.query.log.findFirst({
					where: { id: { eq: entry.id } },
				});
				expect(processed!.processedAt).toBeTruthy();
				// Retired through quarantine, so it spends a budget slot rather
				// than being silently read as a zero charge.
				expect(
					await redisClient.keys("credit-quarantine-budget:*"),
				).toHaveLength(1);
				const org = await db.query.organization.findFirst({
					where: { id: { eq: testOrg.id } },
				});
				expect(Number(org!.credits)).toBeCloseTo(100, 8);
			},
		);

		test.each([
			["cost with a billingCost", { billingCost: "0.03" }],
			[
				"native web_search_cost",
				{ billingCost: "0.03", webSearchType: "native" },
			],
		] as const)(
			"bills a row whose unread %s is non-finite",
			async (_case, overrides) => {
				const entry = await insertLog(overrides);
				await db.execute(
					sql`update "log" set cost = 'NaN'::real, web_search_cost = 'NaN'::real where id = ${entry.id}`,
				);

				expect(await batchProcessLogs()).toBe(1);

				const org = await db.query.organization.findFirst({
					where: { id: { eq: testOrg.id } },
				});
				expect(Number(org!.credits)).toBeCloseTo(99.97, 8);
				expect(
					await redisClient.keys("credit-quarantine-budget:*"),
				).toHaveLength(0);
			},
		);

		test("bills storage on a cached row with a non-finite cost", async () => {
			const entry = await insertLog({
				cached: true,
				dataStorageCost: "0.01",
			});
			await db.execute(
				sql`update "log" set cost = 'NaN'::real where id = ${entry.id}`,
			);

			expect(await batchProcessLogs()).toBe(1);

			const org = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});
			expect(Number(org!.credits)).toBeCloseTo(99.99, 8);
			expect(await redisClient.keys("credit-quarantine-budget:*")).toHaveLength(
				0,
			);
		});

		test("tolerates nullable cache flags and malformed error telemetry", async () => {
			const entry = await insertLog({ cost: 0.02 });
			await db.execute(
				sql`update "log" set cached = NULL, error_details = '{"message":"unexpected"}'::json where id = ${entry.id}`,
			);
			expect(await batchProcessLogs()).toBe(1);
			expect(
				Number(
					(await db.query.organization.findFirst({
						where: { id: { eq: testOrg.id } },
					}))!.credits,
				),
			).toBeCloseTo(99.98, 8);
			expect(await redisClient.keys("credit-quarantine-budget:*")).toHaveLength(
				0,
			);
		});

		test("quarantines an unreadable row without blocking the rest", async () => {
			const poison = await insertLog({});
			// `used_mode` has no database-level constraint, so an out-of-enum value
			// is exactly the kind of row the strict parse chokes on.
			await db.execute(
				sql`update "log" set used_mode = 'bogus' where id = ${poison.id}`,
			);
			const healthy = await insertLog({ cost: 0.02 });

			await batchProcessLogs();

			const quarantined = await db.query.log.findFirst({
				where: { id: { eq: poison.id } },
			});
			expect(quarantined!.processedAt).toBeTruthy();

			const processed = await db.query.log.findFirst({
				where: { id: { eq: healthy.id } },
			});
			expect(processed!.processedAt).toBeTruthy();

			// Only the healthy log was billed.
			const org = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});
			expect(Number(org!.credits)).toBeCloseTo(99.98, 8);
		});

		test("preserves failed SQL charges and bills once after recovery", async () => {
			const poisonOrgId = "poison-guard-org";
			await db.delete(organization).where(eq(organization.id, poisonOrgId));
			await db.insert(organization).values({
				id: poisonOrgId,
				name: "Poison Org",
				billingEmail: "poison@example.com",
				credits: "50.00",
			});
			const older = await insertLog({
				cost: 0.01,
				createdAt: new Date(Date.now() - 3000),
			});
			const poison = await insertLog({
				organizationId: poisonOrgId,
				cost: 0.05,
				createdAt: new Date(Date.now() - 2000),
			});
			const newer = await insertLog({
				cost: 0.02,
				createdAt: new Date(Date.now() - 1000),
			});
			try {
				await db.execute(
					sql`drop trigger if exists poison_org_guard on "organization"`,
				);
				await db.execute(
					sql`create or replace function poison_org_guard() returns trigger as $$ begin if new.id = 'poison-guard-org' then raise exception 'update fault'; end if; return new; end; $$ language plpgsql`,
				);
				await db.execute(
					sql`create trigger poison_org_guard before update on "organization" for each row execute function poison_org_guard()`,
				);
				expect(await batchProcessLogs()).toBe(1);
				expect(await batchProcessLogs()).toBe(0);
				expect(
					(await db.query.log.findFirst({ where: { id: { eq: poison.id } } }))!
						.processedAt,
				).toBeNull();
				expect(
					Number(
						(await db.query.organization.findFirst({
							where: { id: { eq: poisonOrgId } },
						}))!.credits,
					),
				).toBe(50);
				await db.execute(sql`drop trigger poison_org_guard on "organization"`);
				await drainQueue();
				await batchProcessLogs();
				expect(
					Number(
						(await db.query.organization.findFirst({
							where: { id: { eq: poisonOrgId } },
						}))!.credits,
					),
				).toBeCloseTo(49.95, 8);
				for (const entry of [older, poison, newer]) {
					expect(
						(await db.query.log.findFirst({ where: { id: { eq: entry.id } } }))!
							.processedAt,
					).toBeTruthy();
				}
				expect(
					Number(
						(await db.query.organization.findFirst({
							where: { id: { eq: testOrg.id } },
						}))!.credits,
					),
				).toBeCloseTo(99.97, 8);
				expect(
					Number(
						(await db.query.apiKey.findFirst({
							where: { id: { eq: testApiKey.id } },
						}))!.usage,
					),
				).toBeCloseTo(0.08, 8);
			} finally {
				await db.execute(
					sql`drop trigger if exists poison_org_guard on "organization"`,
				);
				await db.execute(sql`drop function if exists poison_org_guard()`);
				await db.delete(log).where(eq(log.organizationId, poisonOrgId));
				await db.delete(organization).where(eq(organization.id, poisonOrgId));
			}
		});

		test.each(["0", "-1", "NaN", "Infinity", "101"])(
			"fails closed for quarantine budget %s",
			async (budget) => {
				const previous = process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
				process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = budget;
				try {
					const bad = await insertLog({});
					await db.execute(
						sql`update "log" set used_mode = 'bogus' where id = ${bad.id}`,
					);
					await insertLog({ cost: 0.02 });
					expect(await batchProcessLogs()).toBe(1);
					expect(
						(await db.query.log.findFirst({ where: { id: { eq: bad.id } } }))!
							.processedAt,
					).toBeNull();
					expect(
						Number(
							(await db.query.organization.findFirst({
								where: { id: { eq: testOrg.id } },
							}))!.credits,
						),
					).toBeCloseTo(99.98, 8);
				} finally {
					if (previous === undefined) {
						delete process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
					} else {
						process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = previous;
					}
				}
			},
		);

		test.each(["billing_cost", "data_storage_cost"])(
			"contains nonfinite decimal %s without corrupting balances",
			async (column) => {
				const bad = await insertLog({});
				await db.execute(
					sql`update "log" set ${sql.identifier(column)} = 'Infinity'::numeric where id = ${bad.id}`,
				);
				await insertLog({ cost: 0.02 });
				expect(await batchProcessLogs()).toBe(2);
				expect(
					Number(
						(await db.query.organization.findFirst({
							where: { id: { eq: testOrg.id } },
						}))!.credits,
					),
				).toBeCloseTo(99.98, 8);
				expect(
					Number(
						(await db.query.apiKey.findFirst({
							where: { id: { eq: testApiKey.id } },
						}))!.usage,
					),
				).toBeCloseTo(0.02, 8);
			},
		);

		test("leaves unreadable rows billable when the budget store fails", async () => {
			const bad = await insertLog({});
			await db.execute(
				sql`update "log" set used_mode = 'bogus' where id = ${bad.id}`,
			);
			await insertLog({ cost: 0.02 });
			const fault = vi
				.spyOn(redisClient, "eval")
				.mockRejectedValueOnce(new Error("budget unavailable"));
			try {
				expect(await batchProcessLogs()).toBe(1);
				expect(
					(await db.query.log.findFirst({ where: { id: { eq: bad.id } } }))!
						.processedAt,
				).toBeNull();
			} finally {
				fault.mockRestore();
			}
			expect(await batchProcessLogs()).toBe(1);
			expect(await batchProcessLogs()).toBe(0);
			expect(
				Number(
					(await db.query.organization.findFirst({
						where: { id: { eq: testOrg.id } },
					}))!.credits,
				),
			).toBeCloseTo(99.98, 8);
		});

		test("does not release a successor's credit-processing lease", async () => {
			const bad = await insertLog({});
			await db.execute(
				sql`update "log" set used_mode = 'bogus' where id = ${bad.id}`,
			);
			let enter!: () => void;
			let resume!: () => void;
			const entered = new Promise<void>((resolve) => {
				enter = resolve;
			});
			const resumed = new Promise<void>((resolve) => {
				resume = resolve;
			});
			const pause = vi
				.spyOn(redisClient, "eval")
				.mockImplementationOnce(async () => {
					enter();
					await resumed;
					return 0;
				});
			let lease: string | null = null;
			const previous = process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
			process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = "5";
			const running = batchProcessLogs();
			try {
				await Promise.race([
					entered,
					running.then(() => {
						throw new Error("batch settled before the budget claim");
					}),
				]);
				expect(await batchProcessLogs()).toBe(0);
				await db
					.update(tables.lock)
					.set({ updatedAt: new Date(Date.now() - 360_000) })
					.where(eq(tables.lock.key, "credit_processing"));
				lease = await acquireLease("credit_processing");
				expect(lease).toBeTruthy();
				resume();
				expect(await running).toBe(0);
				expect(
					(await db.query.lock.findFirst({
						where: { key: { eq: "credit_processing" } },
					}))!.id,
				).toBe(lease);
			} finally {
				resume();
				pause.mockRestore();
				if (previous === undefined) {
					delete process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
				} else {
					process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = previous;
				}
				await running.catch(() => undefined);
				if (lease) {
					await releaseLease(lease);
				}
			}
		});

		test("bounds unreadable quarantines and counts committed rows", async () => {
			const previous = process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
			process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = "1";
			// Both passes must share one hourly budget window.
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
			try {
				const bad = await Promise.all([
					insertLog({}),
					insertLog({}),
					insertLog({}),
				]);
				for (const entry of bad) {
					await db.execute(
						sql`update "log" set used_mode = 'bogus' where id = ${entry.id}`,
					);
				}
				const good = await insertLog({ cost: 0.02 });
				expect(await batchProcessLogs()).toBe(2);
				expect(await batchProcessLogs()).toBe(0);
				const states = await Promise.all(
					bad.map(
						async (entry) =>
							await db.query.log.findFirst({ where: { id: { eq: entry.id } } }),
					),
				);
				expect(states.filter((entry) => entry!.processedAt)).toHaveLength(1);
				expect(
					(await db.query.log.findFirst({ where: { id: { eq: good.id } } }))!
						.processedAt,
				).toBeTruthy();
				expect(
					Number(
						(await db.query.organization.findFirst({
							where: { id: { eq: testOrg.id } },
						}))!.credits,
					),
				).toBeCloseTo(99.98, 8);
			} finally {
				now.mockRestore();
				if (previous === undefined) {
					delete process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
				} else {
					process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = previous;
				}
			}
		});

		test("never quarantines healthy rows for a systemic SQL outage", async () => {
			// A fault that is not row-specific fails every batch down to size 1;
			// the queue must stall with every row still billable.

			const entries = [
				await insertLog({ createdAt: new Date(Date.now() - 3000) }),
				await insertLog({ createdAt: new Date(Date.now() - 2000) }),
				await insertLog({ createdAt: new Date(Date.now() - 1000) }),
			];

			try {
				await db.execute(
					sql`drop trigger if exists global_org_guard on "organization"`,
				);
				// Raises for every organization row, the way a worker running ahead
				// of its migration or a broken trigger would.
				await db.execute(sql`
					create or replace function global_org_guard() returns trigger as $$
					begin
						raise exception 'global fault';
					end;
					$$ language plpgsql
				`);
				await db.execute(
					sql`create trigger global_org_guard before update on "organization" for each row execute function global_org_guard()`,
				);

				await batchProcessLogs();
				await batchProcessLogs();
			} finally {
				await db.execute(
					sql`drop trigger if exists global_org_guard on "organization"`,
				);
				await db.execute(sql`drop function if exists global_org_guard()`);
			}

			const states = await Promise.all(
				entries.map(
					async (entry) =>
						await db.query.log.findFirst({ where: { id: { eq: entry.id } } }),
				),
			);
			const quarantined = states.filter((entry) => entry!.processedAt);
			// No SQL exception proves row corruption, and none spends the budget.
			expect(quarantined).toHaveLength(0);
			expect(await redisClient.keys("credit-quarantine-budget:*")).toHaveLength(
				0,
			);
			expect(await batchProcessLogs()).toBe(3);
			expect(await batchProcessLogs()).toBe(0);

			const org = await db.query.organization.findFirst({
				where: { id: { eq: testOrg.id } },
			});
			expect(Number(org!.credits)).toBeCloseTo(99.97, 8);
		});

		test("does not spend the quarantine budget on rolled-back batches", async () => {
			const previous = process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
			process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = "1";
			const faultOrgId = "budget-fault-org";
			await db.delete(organization).where(eq(organization.id, faultOrgId));
			await db.insert(organization).values({
				id: faultOrgId,
				name: "Budget Fault Org",
				billingEmail: "budget-fault@example.com",
				credits: "50.00",
			});
			const bad = await insertLog({
				createdAt: new Date(Date.now() - 2000),
			});
			await db.execute(
				sql`update "log" set used_mode = 'bogus' where id = ${bad.id}`,
			);
			const faulty = await insertLog({
				organizationId: faultOrgId,
				createdAt: new Date(Date.now() - 1000),
			});
			try {
				await db.execute(
					sql`drop trigger if exists budget_fault_guard on "organization"`,
				);
				await db.execute(
					sql`create or replace function budget_fault_guard() returns trigger as $$ begin if new.id = 'budget-fault-org' then raise exception 'update fault'; end if; return new; end; $$ language plpgsql`,
				);
				await db.execute(
					sql`create trigger budget_fault_guard before update on "organization" for each row execute function budget_fault_guard()`,
				);
				// The two-row batch rolls back; the narrowed batch holds only the
				// unreadable row and must still find the single slot unspent.
				expect(await batchProcessLogs()).toBe(1);
				expect(
					(await db.query.log.findFirst({ where: { id: { eq: bad.id } } }))!
						.processedAt,
				).toBeTruthy();
				expect(
					(await db.query.log.findFirst({ where: { id: { eq: faulty.id } } }))!
						.processedAt,
				).toBeNull();
			} finally {
				await db.execute(
					sql`drop trigger if exists budget_fault_guard on "organization"`,
				);
				await db.execute(sql`drop function if exists budget_fault_guard()`);
				await db.delete(log).where(eq(log.organizationId, faultOrgId));
				await db.delete(organization).where(eq(organization.id, faultOrgId));
				if (previous === undefined) {
					delete process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW;
				} else {
					process.env.CREDIT_QUARANTINE_MAX_PER_WINDOW = previous;
				}
			}
		});
	});
});
