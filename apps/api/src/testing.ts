import { holdWalletVideo } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import {
	db,
	tables,
	sql,
	projectHourlyStats,
	projectHourlyModelStats,
	projectHourlySourceStats,
	apiKeyHourlyStats,
	apiKeyHourlyModelStats,
	apiKeyHourlySourceStats,
	providerKeyHourlyStats,
	eq,
	inArray,
	isNotNull,
} from "@llmgateway/db";
import { spendHoldKey, walletHoldKey } from "@llmgateway/shared";

import { app } from "./index.js";

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { AnyColumn } from "@llmgateway/db";

const credentials = {
	email: "admin@example.com",
	password: "admin@example.com1A",
};

function isDeadlockError(error: unknown): boolean {
	for (let current = error; current instanceof Error; current = current.cause) {
		if ((current as Error & { code?: unknown }).code === "40P01") {
			return true;
		}
	}
	return false;
}

export async function deleteAll() {
	// await redisClient.flushdb();

	// Delete sequentially, children before parents, so ON DELETE CASCADE from
	// parent tables never races a concurrent delete on the same child rows.
	// Concurrent deletes on cascade-linked tables (e.g. user -> account) lock
	// the same rows in different orders and deadlock (postgres error 40P01).
	// Test files share one database, so retry when two cleanups still collide.
	for (let attempt = 1; ; attempt++) {
		try {
			await db.delete(tables.log);
			await db.delete(tables.growthSend);
			await db.delete(tables.growthTouch);
			await db.delete(tables.growthProspect);
			await db.delete(tables.growthCampaign);
			await db.delete(tables.crmActivity);
			await db.delete(tables.crmContact);
			await db.delete(tables.crmAccount);
			await db.delete(tables.crmIntegration);
			await db.delete(tables.enterpriseContactSubmission);
			await db.delete(tables.abuseReport);
			await db.delete(tables.auditLog);
			await db.delete(tables.platformAuditLog);
			await db.delete(tables.contentFilterHourlyApiKeyStats);
			await db.delete(tables.contentFilterHourlyErrorStats);
			await db.delete(tables.contentFilterHourlyModelStats);
			await db.delete(tables.contentFilterHourlyScoreStats);
			await db.delete(tables.contentFilterHourlyStats);
			await db.delete(tables.childSafetyHourlyStats);
			await db.delete(tables.contentFilterFlaggedPayload);
			await db.delete(tables.childSafetyReviewHit);
			await db.delete(tables.childSafetyReviewCase);
			await db.delete(projectHourlyStats);
			await db.delete(projectHourlyModelStats);
			await db.delete(projectHourlySourceStats);
			await db.delete(tables.projectHourlySourceModelStats);
			await db.delete(tables.projectHourlyRoutingStats);
			await db.delete(tables.projectHourlyWebSearchStats);
			await db.delete(apiKeyHourlyStats);
			await db.delete(apiKeyHourlyModelStats);
			await db.delete(apiKeyHourlySourceStats);
			await db.delete(providerKeyHourlyStats);
			await db.delete(tables.providerKeyInternalHourlyStats);
			await db.delete(tables.globalProviderKeyModelStats);
			await db.delete(tables.apiKey);
			await db.delete(tables.providerKey);
			await db.delete(tables.providerPriceFiling);
			await db.delete(tables.providerDraftModel);
			await db.delete(tables.providerClaim);
			await db.delete(tables.providerCompanyMember);
			await db.delete(tables.providerRoutingSettings);
			await db.delete(tables.providerListingPayment);
			await db.delete(tables.providerCompany);
			await db.delete(tables.routingScoreMultiplier);
			await db.delete(tables.discount);
			await db.delete(tables.organizationInvite);
			await db.delete(tables.userOrganization);
			await db.delete(tables.project);
			await db.delete(tables.session);
			await db.delete(tables.account);
			await db.delete(tables.verification);
			await db.delete(tables.organization);
			await db.delete(tables.user);
			await db.delete(tables.systemSetting);
			// No foreign keys, so nothing cascades it away.
			await db.delete(tables.emailUnsubscribe);
			return;
		} catch (error) {
			if (attempt >= 3 || !isDeadlockError(error)) {
				throw error;
			}
		}
	}
}

/**
 * Common aggregation fields for stats tables
 */
function getCommonAggregationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		errorCount:
			sql<number>`sum(case when ${tables.log.hasError} = true then 1 else 0 end)::int`.as(
				"errorCount",
			),
		cacheCount:
			sql<number>`sum(case when ${tables.log.cached} = true then 1 else 0 end)::int`.as(
				"cacheCount",
			),
		streamedCount:
			sql<number>`sum(case when ${tables.log.streamed} = true then 1 else 0 end)::int`.as(
				"streamedCount",
			),
		nonStreamedCount:
			sql<number>`sum(case when ${tables.log.streamed} = false or ${tables.log.streamed} is null then 1 else 0 end)::int`.as(
				"nonStreamedCount",
			),
		completedCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'completed' then 1 else 0 end)::int`.as(
				"completedCount",
			),
		lengthLimitCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'length_limit' then 1 else 0 end)::int`.as(
				"lengthLimitCount",
			),
		contentFilterCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'content_filter' then 1 else 0 end)::int`.as(
				"contentFilterCount",
			),
		toolCallsCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'tool_calls' then 1 else 0 end)::int`.as(
				"toolCallsCount",
			),
		canceledCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'canceled' then 1 else 0 end)::int`.as(
				"canceledCount",
			),
		unknownFinishCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'unknown' or ${tables.log.unifiedFinishReason} is null then 1 else 0 end)::int`.as(
				"unknownFinishCount",
			),
		clientErrorCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'client_error' then 1 else 0 end)::int`.as(
				"clientErrorCount",
			),
		gatewayErrorCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
				"gatewayErrorCount",
			),
		upstreamErrorCount:
			sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
				"upstreamErrorCount",
			),
		inputTokens:
			sql<string>`coalesce(sum(cast(${tables.log.promptTokens} as numeric)), 0)`.as(
				"inputTokens",
			),
		outputTokens:
			sql<string>`coalesce(sum(cast(${tables.log.completionTokens} as numeric)), 0)`.as(
				"outputTokens",
			),
		totalTokens:
			sql<string>`coalesce(sum(cast(${tables.log.totalTokens} as numeric)), 0)`.as(
				"totalTokens",
			),
		reasoningTokens:
			sql<string>`coalesce(sum(cast(${tables.log.reasoningTokens} as numeric)), 0)`.as(
				"reasoningTokens",
			),
		cachedTokens:
			sql<string>`coalesce(sum(cast(${tables.log.cachedTokens} as numeric)), 0)`.as(
				"cachedTokens",
			),
		cacheWriteTokens:
			sql<string>`coalesce(sum(cast(${tables.log.cacheWriteTokens} as numeric)), 0)`.as(
				"cacheWriteTokens",
			),
		totalDuration:
			sql<number>`coalesce(sum(${tables.log.duration}), 0)::bigint`.as(
				"totalDuration",
			),
		durationCount: sql<number>`count(${tables.log.duration})::int`.as(
			"durationCount",
		),
		totalTimeToFirstToken:
			sql<number>`coalesce(sum(${tables.log.timeToFirstToken}), 0)::bigint`.as(
				"totalTimeToFirstToken",
			),
		timeToFirstTokenCount:
			sql<number>`count(${tables.log.timeToFirstToken})::int`.as(
				"timeToFirstTokenCount",
			),
		totalTimeToFirstReasoningToken:
			sql<number>`coalesce(sum(${tables.log.timeToFirstReasoningToken}), 0)::bigint`.as(
				"totalTimeToFirstReasoningToken",
			),
		timeToFirstReasoningTokenCount:
			sql<number>`count(${tables.log.timeToFirstReasoningToken})::int`.as(
				"timeToFirstReasoningTokenCount",
			),
		cost: sql<number>`coalesce(sum(cast(${tables.log.cost} as double precision)), 0)`.as(
			"cost",
		),
		inputCost:
			sql<number>`coalesce(sum(cast(${tables.log.inputCost} as double precision)), 0)`.as(
				"inputCost",
			),
		outputCost:
			sql<number>`coalesce(sum(cast(${tables.log.outputCost} as double precision)), 0)`.as(
				"outputCost",
			),
		requestCost:
			sql<number>`coalesce(sum(cast(${tables.log.requestCost} as double precision)), 0)`.as(
				"requestCost",
			),
		webSearchCost:
			sql<number>`coalesce(sum(cast(${tables.log.webSearchCost} as double precision)), 0)`.as(
				"webSearchCost",
			),
		dataStorageCost:
			sql<number>`coalesce(sum(cast(${tables.log.dataStorageCost} as double precision)), 0)`.as(
				"dataStorageCost",
			),
		discountSavings: sql<number>`coalesce(
			sum(
				case
					when ${tables.log.discount} > 0 and ${tables.log.discount} < 1
					then cast(${tables.log.cost} as double precision) * ${tables.log.discount} / (1 - ${tables.log.discount})
					else 0
				end
			),
			0
		)`.as("discountSavings"),
		imageInputCost:
			sql<number>`coalesce(sum(cast(${tables.log.imageInputCost} as double precision)), 0)`.as(
				"imageInputCost",
			),
		imageOutputCost:
			sql<number>`coalesce(sum(cast(${tables.log.imageOutputCost} as double precision)), 0)`.as(
				"imageOutputCost",
			),
		audioInputCost:
			sql<number>`coalesce(sum(cast(${tables.log.audioInputCost} as double precision)), 0)`.as(
				"audioInputCost",
			),
		audioOutputCost:
			sql<number>`coalesce(sum(cast(${tables.log.audioOutputCost} as double precision)), 0)`.as(
				"audioOutputCost",
			),
		videoOutputCost:
			sql<number>`coalesce(sum(cast(${tables.log.videoOutputCost} as double precision)), 0)`.as(
				"videoOutputCost",
			),
		cachedInputCost:
			sql<number>`coalesce(sum(cast(${tables.log.cachedInputCost} as double precision)), 0)`.as(
				"cachedInputCost",
			),
		cacheWriteInputCost:
			sql<number>`coalesce(sum(cast(${tables.log.cacheWriteInputCost} as double precision)), 0)`.as(
				"cacheWriteInputCost",
			),
		// Per-mode breakdowns
		creditsRequestCount:
			sql<number>`sum(case when ${tables.log.usedMode} = 'credits' then 1 else 0 end)::int`.as(
				"creditsRequestCount",
			),
		apiKeysRequestCount:
			sql<number>`sum(case when ${tables.log.usedMode} = 'api-keys' then 1 else 0 end)::int`.as(
				"apiKeysRequestCount",
			),
		creditsCost:
			sql<number>`coalesce(sum(case when ${tables.log.usedMode} = 'credits' then cast(${tables.log.cost} as double precision) else 0 end), 0)`.as(
				"creditsCost",
			),
		apiKeysCost:
			sql<number>`coalesce(sum(case when ${tables.log.usedMode} = 'api-keys' then cast(${tables.log.cost} as double precision) else 0 end), 0)`.as(
				"apiKeysCost",
			),
		creditsDataStorageCost:
			sql<number>`coalesce(sum(case when ${tables.log.usedMode} = 'credits' then cast(${tables.log.dataStorageCost} as double precision) else 0 end), 0)`.as(
				"creditsDataStorageCost",
			),
		apiKeysDataStorageCost:
			sql<number>`coalesce(sum(case when ${tables.log.usedMode} = 'api-keys' then cast(${tables.log.dataStorageCost} as double precision) else 0 end), 0)`.as(
				"apiKeysDataStorageCost",
			),
	};
}

/**
 * BYOK subset of the error and latency fields on the project and API key
 * hourly (model) stats, mirroring the worker's `getApiKeysModeFields`.
 */
function getApiKeysModeFields() {
	const byok = sql`${tables.log.usedMode} = 'api-keys'`;
	const errors = (reason: string, alias: string) =>
		sql<number>`sum(case when ${byok} and ${tables.log.unifiedFinishReason} = ${reason} then 1 else 0 end)::int`.as(
			alias,
		);
	const total = (column: AnyColumn, alias: string) =>
		sql<number>`coalesce(sum(${column}) filter (where ${byok}), 0)::bigint`.as(
			alias,
		);
	const samples = (column: AnyColumn, alias: string) =>
		sql<number>`(count(${column}) filter (where ${byok}))::int`.as(alias);
	return {
		apiKeysClientErrorCount: errors("client_error", "apiKeysClientErrorCount"),
		apiKeysGatewayErrorCount: errors(
			"gateway_error",
			"apiKeysGatewayErrorCount",
		),
		apiKeysUpstreamErrorCount: errors(
			"upstream_error",
			"apiKeysUpstreamErrorCount",
		),
		apiKeysTotalDuration: total(tables.log.duration, "apiKeysTotalDuration"),
		apiKeysDurationCount: samples(tables.log.duration, "apiKeysDurationCount"),
		apiKeysTotalTimeToFirstToken: total(
			tables.log.timeToFirstToken,
			"apiKeysTotalTimeToFirstToken",
		),
		apiKeysTimeToFirstTokenCount: samples(
			tables.log.timeToFirstToken,
			"apiKeysTimeToFirstTokenCount",
		),
		apiKeysTotalTimeToFirstReasoningToken: total(
			tables.log.timeToFirstReasoningToken,
			"apiKeysTotalTimeToFirstReasoningToken",
		),
		apiKeysTimeToFirstReasoningTokenCount: samples(
			tables.log.timeToFirstReasoningToken,
			"apiKeysTimeToFirstReasoningTokenCount",
		),
	};
}

/**
 * Aggregates logs into the hourly stats tables for testing purposes.
 * This mimics what the worker does in production.
 *
 * Uses single-query aggregation (grouping by project+hour in one SELECT)
 * to avoid timezone issues when round-tripping timestamps through JS Date objects.
 * The hourTimestamp is returned as a string and passed back via sql`` to avoid
 * the pg driver's local-timezone interpretation of `timestamp without timezone`.
 */
export async function aggregateLogsForTesting() {
	// Clear existing aggregation data to ensure a clean state
	await Promise.all([
		db.delete(projectHourlyStats),
		db.delete(projectHourlyModelStats),
		db.delete(apiKeyHourlyStats),
		db.delete(apiKeyHourlyModelStats),
		db.delete(providerKeyHourlyStats),
	]);

	const hourTrunc = sql`date_trunc('hour', ${tables.log.createdAt})`;

	// Project hourly stats - aggregate in a single query
	const projectStats = await db
		.select({
			projectId: tables.log.projectId,
			hourTimestamp:
				sql<string>`to_char(${hourTrunc}, 'YYYY-MM-DD HH24:MI:SS')`.as(
					"hourTimestamp",
				),
			...getCommonAggregationFields(),
			...getApiKeysModeFields(),
		})
		.from(tables.log)
		.groupBy(tables.log.projectId, hourTrunc);

	for (const stats of projectStats) {
		const { projectId, hourTimestamp, ...fields } = stats;
		if (fields.requestCount > 0) {
			await db
				.insert(projectHourlyStats)
				.values({
					projectId,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
					...fields,
				})
				.onConflictDoUpdate({
					target: [
						projectHourlyStats.projectId,
						projectHourlyStats.hourTimestamp,
					],
					set: {
						...fields,
						updatedAt: new Date(),
					},
				});
		}
	}

	// Project hourly model stats
	const modelStats = await db
		.select({
			projectId: tables.log.projectId,
			hourTimestamp:
				sql<string>`to_char(${hourTrunc}, 'YYYY-MM-DD HH24:MI:SS')`.as(
					"hourTimestamp",
				),
			usedModel: tables.log.usedModel,
			usedProvider: tables.log.usedProvider,
			...getCommonAggregationFields(),
			...getApiKeysModeFields(),
		})
		.from(tables.log)
		.groupBy(
			tables.log.projectId,
			hourTrunc,
			tables.log.usedModel,
			tables.log.usedProvider,
		);

	for (const stat of modelStats) {
		const { projectId, hourTimestamp, usedModel, usedProvider, ...fields } =
			stat;
		await db
			.insert(projectHourlyModelStats)
			.values({
				projectId,
				hourTimestamp: sql`${hourTimestamp}::timestamp`,
				usedModel,
				usedProvider,
				...fields,
			})
			.onConflictDoUpdate({
				target: [
					projectHourlyModelStats.projectId,
					projectHourlyModelStats.hourTimestamp,
					projectHourlyModelStats.usedModel,
					projectHourlyModelStats.usedProvider,
				],
				set: {
					...fields,
					updatedAt: new Date(),
				},
			});
	}

	// API key hourly stats
	const apiKeyStats = await db
		.select({
			apiKeyId: tables.log.apiKeyId,
			projectId: tables.log.projectId,
			hourTimestamp:
				sql<string>`to_char(${hourTrunc}, 'YYYY-MM-DD HH24:MI:SS')`.as(
					"hourTimestamp",
				),
			...getCommonAggregationFields(),
			...getApiKeysModeFields(),
		})
		.from(tables.log)
		.innerJoin(tables.apiKey, eq(tables.apiKey.id, tables.log.apiKeyId))
		.where(inArray(tables.apiKey.keyType, ["user", "end_user_customer"]))
		.groupBy(tables.log.apiKeyId, tables.log.projectId, hourTrunc);

	for (const stat of apiKeyStats) {
		const { apiKeyId, projectId, hourTimestamp, ...fields } = stat;
		await db
			.insert(apiKeyHourlyStats)
			.values({
				apiKeyId,
				projectId,
				hourTimestamp: sql`${hourTimestamp}::timestamp`,
				...fields,
			})
			.onConflictDoUpdate({
				target: [apiKeyHourlyStats.apiKeyId, apiKeyHourlyStats.hourTimestamp],
				set: {
					...fields,
					updatedAt: new Date(),
				},
			});
	}

	// API key hourly model stats
	const apiKeyModelStats = await db
		.select({
			apiKeyId: tables.log.apiKeyId,
			projectId: tables.log.projectId,
			hourTimestamp:
				sql<string>`to_char(${hourTrunc}, 'YYYY-MM-DD HH24:MI:SS')`.as(
					"hourTimestamp",
				),
			usedModel: tables.log.usedModel,
			usedProvider: tables.log.usedProvider,
			...getCommonAggregationFields(),
			...getApiKeysModeFields(),
		})
		.from(tables.log)
		.innerJoin(tables.apiKey, eq(tables.apiKey.id, tables.log.apiKeyId))
		.where(inArray(tables.apiKey.keyType, ["user", "end_user_customer"]))
		.groupBy(
			tables.log.apiKeyId,
			tables.log.projectId,
			hourTrunc,
			tables.log.usedModel,
			tables.log.usedProvider,
		);

	for (const stat of apiKeyModelStats) {
		const {
			apiKeyId,
			projectId,
			hourTimestamp,
			usedModel,
			usedProvider,
			...fields
		} = stat;
		await db
			.insert(apiKeyHourlyModelStats)
			.values({
				apiKeyId,
				projectId,
				hourTimestamp: sql`${hourTimestamp}::timestamp`,
				usedModel,
				usedProvider,
				...fields,
			})
			.onConflictDoUpdate({
				target: [
					apiKeyHourlyModelStats.apiKeyId,
					apiKeyHourlyModelStats.hourTimestamp,
					apiKeyHourlyModelStats.usedModel,
					apiKeyHourlyModelStats.usedProvider,
				],
				set: {
					...fields,
					updatedAt: new Date(),
				},
			});
	}

	// Provider key hourly stats. Mirrors the worker's slimmer column set: only
	// the attributed upstream cost plus volume and upstream-error signal.
	const providerKeyStats = await db
		.select({
			providerKeyId: sql<string>`${tables.log.providerKeyId}`.as(
				"providerKeyId",
			),
			projectId: tables.log.projectId,
			hourTimestamp:
				sql<string>`to_char(${hourTrunc}, 'YYYY-MM-DD HH24:MI:SS')`.as(
					"hourTimestamp",
				),
			requestCount: sql<number>`count(*)::int`.as("requestCount"),
			errorCount:
				sql<number>`sum(case when ${tables.log.hasError} = true then 1 else 0 end)::int`.as(
					"errorCount",
				),
			clientErrorCount:
				sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'client_error' then 1 else 0 end)::int`.as(
					"clientErrorCount",
				),
			gatewayErrorCount:
				sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
					"gatewayErrorCount",
				),
			upstreamErrorCount:
				sql<number>`sum(case when ${tables.log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
					"upstreamErrorCount",
				),
			cacheCount:
				sql<number>`sum(case when ${tables.log.cached} = true then 1 else 0 end)::int`.as(
					"cacheCount",
				),
			inputTokens:
				sql<string>`coalesce(sum(cast(${tables.log.promptTokens} as numeric)), 0)`.as(
					"inputTokens",
				),
			outputTokens:
				sql<string>`coalesce(sum(cast(${tables.log.completionTokens} as numeric)), 0)`.as(
					"outputTokens",
				),
			totalTokens:
				sql<string>`coalesce(sum(cast(${tables.log.totalTokens} as numeric)), 0)`.as(
					"totalTokens",
				),
			cost: sql<number>`coalesce(sum(cast(${tables.log.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(tables.log)
		.where(isNotNull(tables.log.providerKeyId))
		.groupBy(tables.log.providerKeyId, tables.log.projectId, hourTrunc);

	for (const stat of providerKeyStats) {
		const { providerKeyId, projectId, hourTimestamp, ...fields } = stat;
		await db
			.insert(providerKeyHourlyStats)
			.values({
				providerKeyId,
				projectId,
				hourTimestamp: sql`${hourTimestamp}::timestamp`,
				...fields,
			})
			.onConflictDoUpdate({
				target: [
					providerKeyHourlyStats.providerKeyId,
					providerKeyHourlyStats.projectId,
					providerKeyHourlyStats.hourTimestamp,
				],
				set: {
					...fields,
					updatedAt: new Date(),
				},
			});
	}
}

export async function createTestUser() {
	await deleteAll();

	// Create test user
	await db.insert(tables.user).values({
		id: "test-user-id",
		name: "Test User",
		email: "admin@example.com",
		emailVerified: true,
	});

	// Create test account
	await db.insert(tables.account).values({
		id: "test-account-id",
		providerId: "credential",
		accountId: "test-user-id",
		userId: "test-user-id",
		password:
			"c11ef27a7f9264be08db228ebb650888:a4d985a9c6bd98608237fd507534424950aa7fc255930d972242b81cbe78594f8568feb0d067e95ddf7be242ad3e9d013f695f4414fce68bfff091079f1dc460",
	});

	return await getTestToken(app);
}

export async function getTestToken(app: OpenAPIHono<any>) {
	const auth = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
		body: JSON.stringify(credentials),
	});
	if (auth.status !== 200) {
		throw new Error(`Failed to authenticate: ${auth.status}`);
	}
	return auth.headers.get("set-cookie")!;
}

/**
 * Holds $20 of an empty wallet, as a running video would. Resolves to a reader of
 * the part that its organization covers, in USD.
 */
export async function holdWalletVideoForTests(
	organizationId: string,
	walletId: string,
): Promise<() => Promise<number>> {
	const field = walletHoldKey(walletId);
	await redisClient.del(spendHoldKey(organizationId), field);
	await holdWalletVideo(
		{ organizationId, walletId },
		{ balance: "0", updatedAt: new Date(0) },
		"video-1",
		20,
		60_000,
	);
	return async () => {
		const hold = await redisClient.hget(spendHoldKey(organizationId), field);
		return Number(hold?.split("|")[0] ?? 0) / 1_000_000;
	};
}
