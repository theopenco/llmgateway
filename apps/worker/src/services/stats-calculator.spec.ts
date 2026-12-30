import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { AIRSIDE_INFERENCE_LOG_SOURCE } from "@llmgateway/actions";
import {
	db,
	provider,
	model,
	modelProviderMapping,
	modelProviderMappingHistory,
	modelHistory,
	modelProviderMappingHistoryHourly,
	modelHistoryHourly,
	routingElectionHourly,
	aggregationProgress,
	routingExclusionHourly,
	log,
	organization,
	project,
	apiKey,
	providerKey,
	eq,
	and,
	inArray,
	user,
	getTableColumns,
	sql,
	systemSetting,
	countMappingHistoryOnce,
	MAPPING_HISTORY_CUTOVER_SETTING_ID,
} from "@llmgateway/db";
import { withErrorAlertExclusion } from "@llmgateway/shared";
import * as logRetention from "@llmgateway/shared/log-retention";

import * as contentFilterStats from "./content-filter-stats-aggregator.js";
import { queryMappingErrorCounts } from "./model-error-rate-alerts.js";
import * as routingTelemetry from "./routing-telemetry-aggregator.js";
import {
	getModelHistoryRetentionCutoff,
	calculateMinutelyHistory,
	calculateCurrentMinuteHistory,
	calculateAggregatedStatistics,
	calculateHourlyHistory,
	backfillHistoryIfNeeded,
	initializeMinuteRecovery,
	backfillHourlyHistoryIfNeeded,
	resetMinuteWriteCache,
	ensureMappingHistoryCutover,
	reconcileAlertExclusions,
	repairLegacyMinutesAfterCutover,
} from "./stats-calculator.js";

// Mock current time for consistent testing
const mockDate = new Date("2024-01-01T12:30:00.000Z");

describe("stats-calculator", () => {
	beforeEach(async () => {
		// Mock Date to have consistent time-based tests
		vi.setSystemTime(mockDate);
		resetMinuteWriteCache();

		// Clean up test data before each test
		await db.delete(aggregationProgress);
		await db
			.delete(systemSetting)
			.where(eq(systemSetting.id, MAPPING_HISTORY_CUTOVER_SETTING_ID));
		await db.delete(log);
		await db.delete(routingElectionHourly);
		await db.delete(routingExclusionHourly);
		await db.delete(modelProviderMappingHistoryHourly);
		await db.delete(modelHistoryHourly);
		await db.delete(modelProviderMappingHistory);
		await db.delete(modelHistory);
		await db.delete(modelProviderMapping);
		await db.delete(model);
		await db.delete(provider);
		await db.delete(apiKey);
		await db.delete(project);
		await db.delete(organization);
		await db.delete(user);

		// Create test user
		const users = await db
			.insert(user)
			.values({
				email: "test@example.com",
				name: "Test User",
			})
			.returning();
		const testUser = users[0];

		// Set up basic test data - organization, project, api key first
		await db.insert(organization).values([
			{
				id: "org-1",
				name: "Test Organization",
				billingEmail: testUser.email,
			},
		]);

		await db.insert(project).values([
			{
				id: "proj-1",
				name: "Test Project",
				organizationId: "org-1",
			},
		]);

		await db.insert(apiKey).values([
			{
				id: "key-1",
				description: "Test API Key",
				tokenHash: "test-key",
				tokenMasked: "test-key",
				projectId: "proj-1",
				createdBy: testUser.id,
			},
		]);

		// Set up test providers
		await db.insert(provider).values([
			{
				id: "openai",
				name: "OpenAI",
				description: "OpenAI provider",
				cancellation: false,
				color: "#ffffff",
				website: "https://openai.com",
				status: "active",
			},
			{
				id: "anthropic",
				name: "Anthropic",
				description: "Anthropic provider",
				cancellation: false,
				color: "#000000",
				website: "https://anthropic.com",
				status: "active",
			},
		]);

		// Set up test models
		await db.insert(model).values([
			{
				id: "gpt-4",
				name: "GPT-4",
				family: "gpt",
				status: "active",
			},
			{
				id: "claude-3-5-sonnet",
				name: "Claude 3.5 Sonnet",
				family: "claude",
				status: "active",
			},
		]);

		// Set up model-provider mappings
		await db.insert(modelProviderMapping).values([
			{
				id: "mapping-1",
				modelId: "gpt-4",
				providerId: "openai",
				externalId: "gpt-4",
				status: "active",
			},
			{
				id: "mapping-2",
				modelId: "claude-3-5-sonnet",
				providerId: "anthropic",
				externalId: "claude-3-5-sonnet-20241022",
				status: "active",
			},
		]);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each(["minute", "hour"] as const)(
		"skips unchanged %s history while applying metric corrections",
		async (grain) => {
			const tables =
				grain === "minute"
					? [modelHistory, modelProviderMappingHistory]
					: [modelHistoryHourly, modelProviderMappingHistoryHourly];
			const refresh = async () => {
				await calculateMinutelyHistory();
				if (grain === "hour") {
					await calculateHourlyHistory();
				}
			};
			const readHistory = async () => {
				const records = [];
				for (const table of tables) {
					records.push(
						await db
							.select({
								...getTableColumns(table),
								rowVersion: sql<string>`xmin::text`,
							})
							.from(table)
							.orderBy(table.id),
					);
				}
				return records;
			};

			await db.insert(log).values({
				id: "log-1",
				requestId: "req-1",
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				mode: "api-keys",
				usedMode: "api-keys",
				cost: 0.3,
				inputCost: 0.1,
				createdAt: new Date("2024-01-01T12:29:30.000Z"),
			});
			await refresh();
			const initial = await readHistory();
			for (const rows of initial) {
				expect(rows).toHaveLength(1);
				expect(rows.filter((row) => row.logsCount === 0)).toHaveLength(0);
			}

			await refresh();
			expect(await readHistory()).toEqual(initial);

			await db.update(log).set({ inputCost: 0.25 }).where(eq(log.id, "log-1"));
			await refresh();
			const corrected = await readHistory();
			for (const [index, rows] of corrected.entries()) {
				for (const row of rows) {
					const previous = initial[index]!.find((entry) => entry.id === row.id);
					if (row.modelId === "gpt-4" && row.usedMode === "api-keys") {
						expect(row.logsCount).toBe(1);
						expect(row.totalInputCost).toBeCloseTo(0.25);
						expect(row.rowVersion).not.toBe(previous!.rowVersion);
					} else {
						expect(row).toEqual(previous);
					}
				}
			}
			await refresh();
			expect(await readHistory()).toEqual(corrected);

			await db.delete(log);
			await refresh();
			for (const rows of await readHistory()) {
				expect(rows).toHaveLength(0);
				for (const row of rows) {
					expect(row.logsCount).toBe(0);
					expect(row.totalInputCost).toBe(0);
				}
			}
		},
	);

	it("writes every history row across bulk insert chunks", async () => {
		const models = Array.from({ length: 501 }, (_, i) => ({
			id: `batch-model-${i}`,
			name: `Batch model ${i}`,
			family: "test",
		}));
		await db.insert(model).values(models);
		await db.insert(modelProviderMapping).values(
			models.map(({ id }) => ({
				id: `mapping-${id}`,
				modelId: id,
				providerId: "openai",
				externalId: id,
			})),
		);
		await db.insert(log).values(
			models.flatMap(({ id }) =>
				(["credits", "api-keys"] as const).map((usedMode) => ({
					id: `log-${id}-${usedMode}`,
					requestId: `req-${id}-${usedMode}`,
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					requestedModel: id,
					usedModel: `openai/${id}`,
					usedProvider: "openai",
					mode: usedMode,
					usedMode,
					duration: 0,
					responseSize: 0,
					createdAt: new Date("2024-01-01T12:29:00Z"),
				})),
			),
		);

		await calculateMinutelyHistory();
		await calculateHourlyHistory();

		for (const table of [
			modelHistory,
			modelProviderMappingHistory,
			modelHistoryHourly,
			modelProviderMappingHistoryHourly,
		]) {
			const rows = await db.select().from(table);
			expect(rows).toHaveLength(1002);
			expect(new Set(rows.map((row) => row.modelId)).size).toBe(501);
		}
	});

	describe("calculateMinutelyHistory", () => {
		it("should calculate minutely statistics for model-provider mappings", async () => {
			// Insert test logs for the previous minute (12:29-12:30)
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			await db.insert(log).values([
				{
					id: "log-1",
					requestId: "req-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 100,
					hasError: false,
					promptTokens: "80",
					completionTokens: "100",
					totalTokens: "180",
					reasoningTokens: "10",
					cachedTokens: "5",
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					cost: 0.3,
					inputCost: 0.1,
					outputCost: 0.18,
					cachedInputCost: 0.02,
					createdAt: new Date(previousMinuteStart.getTime() + 30000), // 30 seconds in
				},
				{
					id: "log-2",
					requestId: "req-2",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 2000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 50,
					hasError: true,
					promptTokens: "60",
					completionTokens: "50",
					totalTokens: "110",
					reasoningTokens: "8",
					cachedTokens: "3",
					unifiedFinishReason: "upstream_error",
					mode: "api-keys",
					usedMode: "api-keys",
					cost: 0.15,
					inputCost: 0.06,
					outputCost: 0.08,
					cachedInputCost: 0.01,
					createdAt: new Date(previousMinuteStart.getTime() + 45000), // 45 seconds in
				},
				{
					id: "log-3",
					requestId: "req-3",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1500,
					requestedModel: "claude-3-5-sonnet",
					requestedProvider: "anthropic",
					usedModel: "anthropic/claude-3-5-sonnet",
					usedProvider: "anthropic",
					responseSize: 200,
					hasError: false,
					promptTokens: "120",
					completionTokens: "200",
					totalTokens: "320",
					reasoningTokens: "15",
					cachedTokens: "0",
					cacheWriteTokens: "40",
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					cost: 0.5,
					inputCost: 0.2,
					outputCost: 0.3,
					cachedInputCost: 0,
					cacheWriteInputCost: 0.05,
					createdAt: new Date(previousMinuteStart.getTime() + 30000), // 30 seconds in
				},
			]);

			await calculateMinutelyHistory();

			// Check that history records were created
			const historyRecords = await db
				.select()
				.from(modelProviderMappingHistory);

			expect(historyRecords).toHaveLength(2);

			// Check OpenAI GPT-4 record
			const gptRecord = historyRecords.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.providerId === "openai" &&
					r.usedMode === "api-keys",
			);
			expect(gptRecord).toBeTruthy();
			expect(gptRecord?.logsCount).toBe(2);
			expect(gptRecord?.errorsCount).toBe(1);
			expect(gptRecord?.clientErrorsCount).toBe(0);
			expect(gptRecord?.gatewayErrorsCount).toBe(0);
			expect(gptRecord?.upstreamErrorsCount).toBe(1); // One upstream error
			expect(gptRecord?.totalInputTokens).toBe(140); // 80 + 60
			expect(gptRecord?.totalOutputTokens).toBe(150); // 100 + 50
			expect(gptRecord?.totalTokens).toBe(290); // 180 + 110
			expect(gptRecord?.totalReasoningTokens).toBe(18); // 10 + 8
			expect(gptRecord?.totalCachedTokens).toBe(8); // 5 + 3
			expect(gptRecord?.totalDuration).toBe(3000); // 1000 + 2000
			expect(gptRecord?.cachedCount).toBe(0); // No cached requests for gpt-4
			expect(gptRecord?.totalCost).toBeCloseTo(0.45); // 0.3 + 0.15
			expect(gptRecord?.totalInputCost).toBeCloseTo(0.16); // 0.1 + 0.06
			expect(gptRecord?.totalOutputCost).toBeCloseTo(0.26); // 0.18 + 0.08
			expect(gptRecord?.totalCachedInputCost).toBeCloseTo(0.03); // 0.02 + 0.01
			expect(gptRecord?.minuteTimestamp).toEqual(previousMinuteStart);

			// Check Anthropic Claude record
			const claudeRecord = historyRecords.find(
				(r) =>
					r.modelId === "claude-3-5-sonnet" &&
					r.providerId === "anthropic" &&
					r.usedMode === "api-keys",
			);
			expect(claudeRecord).toBeTruthy();
			expect(claudeRecord?.logsCount).toBe(1);
			expect(claudeRecord?.errorsCount).toBe(0);
			expect(claudeRecord?.clientErrorsCount).toBe(0);
			expect(claudeRecord?.gatewayErrorsCount).toBe(0);
			expect(claudeRecord?.upstreamErrorsCount).toBe(0);
			expect(claudeRecord?.totalInputTokens).toBe(120);
			expect(claudeRecord?.totalOutputTokens).toBe(200);
			expect(claudeRecord?.totalTokens).toBe(320);
			expect(claudeRecord?.totalReasoningTokens).toBe(15);
			expect(claudeRecord?.totalCachedTokens).toBe(0);
			expect(claudeRecord?.totalDuration).toBe(1500);
			expect(claudeRecord?.cachedCount).toBe(0); // No cached requests for claude
			expect(claudeRecord?.totalInputCost).toBeCloseTo(0.2);
			expect(claudeRecord?.totalOutputCost).toBeCloseTo(0.3);
			expect(claudeRecord?.totalCachedInputCost).toBeCloseTo(0);
			expect(claudeRecord?.totalCacheWriteTokens).toBe(40);
			expect(claudeRecord?.totalCacheWriteInputCost).toBeCloseTo(0.05);
			expect(gptRecord?.totalCacheWriteTokens).toBe(0);
		});

		it("stores Credits and BYOK history separately", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");
			const base = {
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				hasError: false,
				cached: false,
				createdAt: new Date(previousMinuteStart.getTime() + 30000),
			};
			await db.insert(log).values([
				{
					...base,
					id: "credits-log",
					requestId: "credits-request",
					promptTokens: "30",
					totalTokens: "30",
					cost: 0.3,
					mode: "credits",
					usedMode: "credits",
				},
				{
					...base,
					id: "byok-log",
					requestId: "byok-request",
					promptTokens: "20",
					totalTokens: "20",
					cost: 0.2,
					mode: "api-keys",
					usedMode: "api-keys",
				},
			]);

			await calculateMinutelyHistory();

			const rows = await db
				.select()
				.from(modelHistory)
				.where(eq(modelHistory.modelId, "gpt-4"))
				.orderBy(modelHistory.usedMode);
			expect(
				rows.map((row) => ({
					mode: row.usedMode,
					requests: row.logsCount,
					tokens: row.totalTokens,
					cost: row.totalCost,
				})),
			).toEqual([
				{ mode: "api-keys", requests: 1, tokens: 20, cost: 0.2 },
				{ mode: "credits", requests: 1, tokens: 30, cost: 0.3 },
			]);
		});

		it("splits routing metrics by requested service tier", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");
			const base = {
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				hasError: false,
				cached: false,
				promptTokens: "10",
				completionTokens: "100",
				totalTokens: "110",
				unifiedFinishReason: "completed",
				mode: "credits" as const,
				usedMode: "credits" as const,
				createdAt: new Date(previousMinuteStart.getTime() + 30000),
			};
			await db.insert(log).values([
				{ ...base, id: "standard-log", requestId: "standard" },
				{
					...base,
					id: "flex-error-log",
					requestId: "flex-error",
					requestedServiceTier: "flex",
					hasError: true,
					unifiedFinishReason: "upstream_error",
					completionTokens: "0",
					duration: 500,
				},
				{
					...base,
					id: "flex-ok-log",
					requestId: "flex-ok",
					requestedServiceTier: "flex",
					duration: 4000,
				},
				{
					...base,
					id: "priority-log",
					requestId: "priority",
					requestedServiceTier: "priority",
					streamed: true,
					timeToFirstToken: 150,
				},
			]);

			await calculateMinutelyHistory();

			const [row] = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(
					and(
						eq(modelProviderMappingHistory.modelId, "gpt-4"),
						eq(modelProviderMappingHistory.providerId, "openai"),
						eq(modelProviderMappingHistory.usedMode, "credits"),
					),
				);
			expect(row).toMatchObject({
				logsCount: 4,
				upstreamErrorsCount: 1,
				flexLogsCount: 2,
				flexUpstreamErrorsCount: 1,
				flexClientErrorsCount: 0,
				flexTotalDuration: 4500,
				flexTotalOutputTokens: 100,
				flexTimeToFirstTokenCount: 0,
				priorityLogsCount: 1,
				priorityUpstreamErrorsCount: 0,
				priorityTotalDuration: 1000,
				priorityTotalOutputTokens: 100,
				priorityTotalTimeToFirstToken: 150,
				priorityTimeToFirstTokenCount: 1,
			});
		});

		it("should only count requests that recorded a time to first token", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			const base = {
				requestId: "req",
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				hasError: false,
				promptTokens: "80",
				completionTokens: "100",
				totalTokens: "180",
				unifiedFinishReason: "completed",
				mode: "api-keys" as const,
				usedMode: "api-keys" as const,
				createdAt: new Date(previousMinuteStart.getTime() + 30000),
			};

			await db.insert(log).values([
				// Streamed: contributes both a TTFT sample and its latency.
				{ ...base, id: "log-streamed", streamed: true, timeToFirstToken: 200 },
				// Non-streaming requests never record a TTFT, so they must not end
				// up in the denominator — otherwise the average is halved here.
				{
					...base,
					id: "log-non-streamed",
					streamed: false,
					timeToFirstToken: null,
				},
			]);

			await calculateMinutelyHistory();

			// Filter on the mapping: the rollup also writes zero-stat rows for
			// every other active mapping, so an unfiltered select would pick an
			// arbitrary one.
			const [mappingRecord] = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(
					and(
						eq(modelProviderMappingHistory.modelId, "gpt-4"),
						eq(modelProviderMappingHistory.providerId, "openai"),
						eq(modelProviderMappingHistory.usedMode, "api-keys"),
					),
				);
			expect(mappingRecord?.logsCount).toBe(2);
			expect(mappingRecord?.totalTimeToFirstToken).toBe(200);
			expect(mappingRecord?.timeToFirstTokenCount).toBe(1);

			const [modelRecord] = await db
				.select()
				.from(modelHistory)
				.where(
					and(
						eq(modelHistory.modelId, "gpt-4"),
						eq(modelHistory.usedMode, "api-keys"),
					),
				);
			expect(modelRecord?.logsCount).toBe(2);
			expect(modelRecord?.totalTimeToFirstToken).toBe(200);
			expect(modelRecord?.timeToFirstTokenCount).toBe(1);
		});

		it("pairs timing and token samples before rolling up regions and hours", async () => {
			await db.insert(modelProviderMapping).values({
				id: "regional",
				modelId: "gpt-4",
				providerId: "openai",
				externalId: "gpt-4:west",
				region: "west",
			});
			const base = {
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				mode: "credits",
				usedMode: "credits",
				createdAt: new Date("2024-01-01T12:29:30Z"),
				responseSize: 10,
				duration: 1000,
				completionTokens: "12",
				streamed: true,
				unifiedFinishReason: "completed",
				timeToFirstToken: 300,
			} as const;
			const samples = [
				{},
				{ usedModel: "openai/gpt-4:west", timeToFirstReasoningToken: 50 },
				{ timeToFirstReasoningToken: 400 },
				{ timeToFirstReasoningToken: 100, timeToFirstToken: null },
				{ streamed: false, duration: 2000, completionTokens: "24" },
				{ streamed: false, completionTokens: null },
				{ cached: true },
				{ cached: true, unifiedFinishReason: "upstream_error" },
				{ cached: true, unifiedFinishReason: "client_error" },
				{ hasError: true, unifiedFinishReason: "gateway_error" },
				{ unifiedFinishReason: "upstream_error" },
				{ unifiedFinishReason: "client_error" },
				{ canceled: true },
				{ duration: 0 },
				{
					duration: 2500,
					timeToFirstToken: null,
					routingMetadata: { providerTimingUnavailable: true },
				},
			];
			await db.insert(log).values(
				samples.map((sample, i) => ({
					...base,
					...sample,
					requestId: `request-${i}`,
				})),
			);
			const refresh = async () => {
				await calculateMinutelyHistory();
				await calculateHourlyHistory();
			};
			await refresh();
			for (const table of [
				modelProviderMappingHistory,
				modelProviderMappingHistoryHourly,
			]) {
				const rows = await db.select().from(table);
				expect(
					rows.find((row) => row.modelProviderMappingId === "mapping-1"),
				).toMatchObject({
					logsCount: 15,
					totalDuration: 16500,
					performanceRequestCount: 10,
					performanceGatewayErrors: 1,
					performanceUpstreamErrors: 1,
					effectiveTtftMs: 750,
					effectiveTtftCount: 4,
					responseDurationMs: 7000,
					responseCount: 6,
					throughputDurationMs: 6000,
					throughputOutputTokens: 72,
				});
				expect(
					rows.find((row) => row.modelProviderMappingId === "regional"),
				).toMatchObject({ effectiveTtftMs: 50, effectiveTtftCount: 1 });
			}
			await db
				.update(log)
				.set({ streamed: false })
				.where(eq(log.requestId, "request-1"));
			await refresh();
			const [root] = await db
				.select()
				.from(modelProviderMappingHistoryHourly)
				.where(
					eq(
						modelProviderMappingHistoryHourly.modelProviderMappingId,
						"mapping-1",
					),
				);
			expect(root).toMatchObject({
				hourTimestamp: new Date("2024-01-01T12:00:00Z"),
				effectiveTtftMs: 700,
				effectiveTtftCount: 3,
			});
		});

		it("should attribute region-suffixed logs to the matching regional mappings", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			await db.insert(provider).values({
				id: "alibaba",
				name: "Alibaba",
				description: "Alibaba provider",
				cancellation: false,
				color: "#ff6a00",
				website: "https://www.alibabacloud.com",
				status: "active",
			});

			await db.insert(model).values({
				id: "deepseek-v3.2",
				name: "DeepSeek V3.2",
				family: "deepseek",
				status: "active",
			});

			await db.insert(modelProviderMapping).values([
				{
					id: "mapping-aggregate",
					modelId: "deepseek-v3.2",
					providerId: "alibaba",
					externalId: "deepseek-v3.2",
					status: "active",
				},
				{
					id: "mapping-3",
					modelId: "deepseek-v3.2",
					providerId: "alibaba",
					externalId: "deepseek-v3.2:singapore",
					region: "singapore",
					status: "active",
				},
				{
					id: "mapping-4",
					modelId: "deepseek-v3.2",
					providerId: "alibaba",
					externalId: "deepseek-v3.2:cn-beijing",
					region: "cn-beijing",
					status: "active",
				},
			]);

			await db.insert(log).values([
				{
					id: "log-region-1",
					requestId: "req-region-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1200,
					requestedModel: "alibaba/deepseek-v3.2:singapore",
					requestedProvider: "alibaba",
					usedModel: "alibaba/deepseek-v3.2:singapore",
					usedProvider: "alibaba",
					responseSize: 100,
					hasError: false,
					promptTokens: "100",
					completionTokens: "80",
					totalTokens: "180",
					cost: 0.12,
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 10000),
				},
				{
					id: "log-region-2",
					requestId: "req-region-2",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1500,
					requestedModel: "alibaba/deepseek-v3.2:cn-beijing",
					requestedProvider: "alibaba",
					usedModel: "alibaba/deepseek-v3.2:cn-beijing",
					usedProvider: "alibaba",
					responseSize: 120,
					hasError: false,
					promptTokens: "120",
					completionTokens: "90",
					totalTokens: "210",
					cost: 0.21,
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 20000),
				},
			]);

			await calculateMinutelyHistory();

			const deepseekHistory = (await db.select().from(modelHistory)).find(
				(record) =>
					record.modelId === "deepseek-v3.2" && record.usedMode === "api-keys",
			);

			expect(deepseekHistory).toBeTruthy();
			expect(deepseekHistory?.logsCount).toBe(2);
			expect(deepseekHistory?.totalInputTokens).toBe(220);
			expect(deepseekHistory?.totalOutputTokens).toBe(170);
			expect(deepseekHistory?.totalCost).toBeCloseTo(0.33);

			const regionHistory = await db.select().from(modelProviderMappingHistory);
			const aggregateHistory = regionHistory.find(
				(record) =>
					record.modelProviderMappingId === "mapping-aggregate" &&
					record.usedMode === "api-keys",
			);
			const singaporeHistory = regionHistory.find(
				(record) =>
					record.modelProviderMappingId === "mapping-3" &&
					record.usedMode === "api-keys",
			);
			const beijingHistory = regionHistory.find(
				(record) =>
					record.modelProviderMappingId === "mapping-4" &&
					record.usedMode === "api-keys",
			);

			expect(aggregateHistory).toBeTruthy();
			expect(aggregateHistory?.logsCount).toBe(2);
			expect(aggregateHistory?.totalInputTokens).toBe(220);
			expect(aggregateHistory?.totalOutputTokens).toBe(170);
			expect(aggregateHistory?.totalCost).toBeCloseTo(0.33);

			expect(singaporeHistory).toBeTruthy();
			expect(singaporeHistory?.logsCount).toBe(1);
			expect(singaporeHistory?.totalInputTokens).toBe(100);
			expect(singaporeHistory?.totalOutputTokens).toBe(80);
			expect(singaporeHistory?.totalCost).toBeCloseTo(0.12);

			expect(beijingHistory).toBeTruthy();
			expect(beijingHistory?.logsCount).toBe(1);
			expect(beijingHistory?.totalInputTokens).toBe(120);
			expect(beijingHistory?.totalOutputTokens).toBe(90);
			expect(beijingHistory?.totalCost).toBeCloseTo(0.21);
		});

		it.each([
			{
				layout: "exact",
				cutover: "2024-01-01T12:00:00.000Z",
				root: { logsCount: 2, errorsCount: 1 },
			},
			{
				layout: "legacy",
				cutover: "2024-01-01T13:00:00.000Z",
				root: { logsCount: 5, errorsCount: 3 },
			},
		])(
			"writes the $layout layout and readers count each request once",
			async ({ cutover, root }) => {
				await db.insert(systemSetting).values({
					id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
					enabled: true,
					value: cutover,
				});
				const minute = new Date("2024-01-01T12:29:00.000Z");
				await db.insert(provider).values({
					id: "alibaba",
					name: "Alibaba",
					description: "Alibaba provider",
					cancellation: false,
					color: "#ff6a00",
					website: "https://www.alibabacloud.com",
					status: "active",
				});
				await db.insert(model).values({
					id: "qwen3-vl-plus",
					name: "Qwen3 VL Plus",
					family: "qwen",
					status: "active",
				});
				await db.insert(modelProviderMapping).values([
					{
						id: "mapping-qwen-base",
						modelId: "qwen3-vl-plus",
						providerId: "alibaba",
						externalId: "qwen3-vl-plus",
						status: "active",
					},
					{
						id: "mapping-qwen-beijing",
						modelId: "qwen3-vl-plus",
						providerId: "alibaba",
						externalId: "qwen3-vl-plus:cn-beijing",
						region: "cn-beijing",
						status: "active",
					},
				]);
				const requests = [
					{ usedModel: "alibaba/qwen3-vl-plus", hasError: false },
					{ usedModel: "alibaba/qwen3-vl-plus", hasError: true },
					{ usedModel: "alibaba/qwen3-vl-plus:cn-beijing", hasError: false },
					{ usedModel: "alibaba/qwen3-vl-plus:cn-beijing", hasError: true },
					{ usedModel: "alibaba/qwen3-vl-plus:cn-beijing", hasError: true },
				];
				await db.insert(log).values(
					requests.map(({ usedModel, hasError }, i) => ({
						id: `log-qwen-${i}`,
						requestId: `req-qwen-${i}`,
						organizationId: "org-1",
						projectId: "proj-1",
						apiKeyId: "key-1",
						duration: 1000,
						requestedModel: "qwen3-vl-plus",
						usedModel,
						usedProvider: "alibaba",
						responseSize: 10,
						hasError,
						unifiedFinishReason: hasError ? "upstream_error" : "completed",
						mode: "credits" as const,
						usedMode: "credits" as const,
						createdAt: new Date(new Date(minute).setUTCSeconds(i + 1)),
					})),
				);

				await calculateMinutelyHistory();
				await calculateHourlyHistory();

				for (const [table, bucket] of [
					[
						modelProviderMappingHistory,
						modelProviderMappingHistory.minuteTimestamp,
					],
					[
						modelProviderMappingHistoryHourly,
						modelProviderMappingHistoryHourly.hourTimestamp,
					],
				] as const) {
					const rows = (await db.select().from(table)).filter(
						(row) => row.modelId === "qwen3-vl-plus",
					);
					const byMapping = (id: string) =>
						rows.find((row) => row.modelProviderMappingId === id);
					expect(byMapping("mapping-qwen-base")).toMatchObject(root);
					expect(byMapping("mapping-qwen-beijing")).toMatchObject({
						logsCount: 3,
						errorsCount: 2,
					});
					// In either layout, provider totals must reproduce the log table.
					const [counted] = await db
						.select({
							logsCount: sql<number>`sum(${table.logsCount})::int`,
							errorsCount: sql<number>`sum(${table.errorsCount})::int`,
						})
						.from(table)
						.where(
							and(
								eq(table.modelId, "qwen3-vl-plus"),
								countMappingHistoryOnce(table, bucket),
							),
						);
					expect(counted).toEqual({ logsCount: 5, errorsCount: 3 });
				}
			},
		);

		// One root and two regional requests, written in the legacy layout by a
		// pre-change worker, before the cutover is moved behind that minute.
		async function seedLegacyMinuteAfterCutover() {
			const minute = new Date("2024-01-01T12:29:00.000Z");
			await db.insert(provider).values({
				id: "alibaba",
				name: "Alibaba",
				description: "Alibaba provider",
				cancellation: false,
				color: "#ff6a00",
				website: "https://www.alibabacloud.com",
				status: "active",
			});
			await db.insert(model).values({
				id: "qwen3-vl-plus",
				name: "Qwen3 VL Plus",
				family: "qwen",
				status: "active",
			});
			await db.insert(modelProviderMapping).values([
				{
					id: "mapping-qwen-base",
					modelId: "qwen3-vl-plus",
					providerId: "alibaba",
					externalId: "qwen3-vl-plus",
					status: "active",
				},
				{
					id: "mapping-qwen-beijing",
					modelId: "qwen3-vl-plus",
					providerId: "alibaba",
					externalId: "qwen3-vl-plus:cn-beijing",
					region: "cn-beijing",
					status: "active",
				},
			]);
			await db.insert(log).values(
				[
					"alibaba/qwen3-vl-plus",
					"alibaba/qwen3-vl-plus:cn-beijing",
					"alibaba/qwen3-vl-plus:cn-beijing",
				].map((usedModel, i) => ({
					id: `log-repair-${i}`,
					requestId: `req-repair-${i}`,
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "qwen3-vl-plus",
					usedModel,
					usedProvider: "alibaba",
					responseSize: 10,
					unifiedFinishReason: "completed",
					mode: "credits" as const,
					usedMode: "credits" as const,
					createdAt: new Date(new Date(minute).setUTCSeconds(i + 1)),
				})),
			);
			const rootLogs = async () =>
				(
					await db
						.select()
						.from(modelProviderMappingHistory)
						.where(
							eq(
								modelProviderMappingHistory.modelProviderMappingId,
								"mapping-qwen-base",
							),
						)
				)[0]?.logsCount;

			// A pre-change worker writes the minute in the legacy layout (it
			// ignores the cutover), recording the minute's progress.
			await db.insert(systemSetting).values({
				id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
				enabled: true,
				value: "2024-01-01T13:00:00.000Z",
			});
			await calculateMinutelyHistory();
			expect(await rootLogs()).toBe(3);
			await db
				.update(systemSetting)
				.set({ value: "2024-01-01T12:00:00.000Z" })
				.where(eq(systemSetting.id, MAPPING_HISTORY_CUTOVER_SETTING_ID));
			return { minute, rootLogs };
		}

		const minuteProgress = (minute: Date) =>
			and(
				eq(aggregationProgress.job, "minute-usage"),
				eq(aggregationProgress.bucketTimestamp, minute),
			);
		const progressAt = async (job: string, minute: Date) =>
			(
				await db
					.select({ refreshedAt: aggregationProgress.refreshedAt })
					.from(aggregationProgress)
					.where(
						and(
							eq(aggregationProgress.job, job),
							eq(aggregationProgress.bucketTimestamp, minute),
						),
					)
			)[0]?.refreshedAt?.toISOString();

		it("rebuilds minutes a pre-change worker wrote after the cutover", async () => {
			const { minute, rootLogs } = await seedLegacyMinuteAfterCutover();

			expect(await repairLegacyMinutesAfterCutover(10)).toBe(1);
			expect(await rootLogs()).toBe(1);
			// The rebuilt minute carries a current marker, so a rerun is a no-op.
			expect(await repairLegacyMinutesAfterCutover(10)).toBe(0);

			// A later legacy write to the same minute is caught again.
			vi.setSystemTime(new Date("2024-01-01T12:31:00.000Z"));
			await db
				.update(aggregationProgress)
				.set({ refreshedAt: new Date() })
				.where(minuteProgress(minute));
			expect(await repairLegacyMinutesAfterCutover(10)).toBe(1);
		});

		it("rewrites a root mapping deactivated since the legacy write", async () => {
			const { rootLogs } = await seedLegacyMinuteAfterCutover();
			await db
				.update(modelProviderMapping)
				.set({ status: "inactive" })
				.where(eq(modelProviderMapping.id, "mapping-qwen-base"));

			expect(await repairLegacyMinutesAfterCutover(10)).toBe(1);

			expect(await rootLogs()).toBe(1);
			const rows = await db
				.select({ logsCount: modelProviderMappingHistory.logsCount })
				.from(modelProviderMappingHistory)
				.where(eq(modelProviderMappingHistory.modelId, "qwen3-vl-plus"));
			expect(rows.reduce((sum, row) => sum + row.logsCount, 0)).toBe(3);
		});

		it("keeps a legacy write that lands during a refresh visible", async () => {
			const { minute } = await seedLegacyMinuteAfterCutover();
			const refreshStart = new Date("2024-01-01T12:31:00.000Z");
			const legacyWrite = new Date("2024-01-01T12:31:10.000Z");
			vi.setSystemTime(refreshStart);

			// While the repair writes the minute's history, a pre-change worker
			// writes the same minute and the refresh runs on past it.
			const insert = db.insert.bind(db);
			let legacyWriteDone: Promise<unknown> | undefined;
			const spy = vi.spyOn(db, "insert").mockImplementation(((
				table: Parameters<typeof db.insert>[0],
			) => {
				if (table === modelProviderMappingHistory && !legacyWriteDone) {
					vi.setSystemTime(new Date("2024-01-01T12:31:20.000Z"));
					// Started now, not awaited: it runs alongside the refresh.
					legacyWriteDone = db
						.update(aggregationProgress)
						.set({ refreshedAt: legacyWrite })
						.where(minuteProgress(minute))
						.execute();
				}
				return insert(table);
			}) as typeof db.insert);
			try {
				expect(await repairLegacyMinutesAfterCutover(10)).toBe(1);
				await legacyWriteDone;
			} finally {
				spy.mockRestore();
			}

			// The marker keeps the refresh start, so the legacy write stays newer.
			expect(await progressAt("minute-usage", minute)).toBe(
				legacyWrite.toISOString(),
			);
			expect(await progressAt("mapping-exact-layout", minute)).toBe(
				refreshStart.toISOString(),
			);
			expect(await repairLegacyMinutesAfterCutover(10)).toBe(1);
			expect(await repairLegacyMinutesAfterCutover(10)).toBe(0);
		});

		it("records the cutover once, on an hour boundary two hours ahead", async () => {
			await ensureMappingHistoryCutover(new Date("2024-01-01T12:30:00.000Z"));
			await ensureMappingHistoryCutover(new Date("2024-01-01T18:00:00.000Z"));
			const [setting] = await db
				.select()
				.from(systemSetting)
				.where(eq(systemSetting.id, MAPPING_HISTORY_CUTOVER_SETTING_ID));
			expect(setting?.value).toBe("2024-01-01T15:00:00.000Z");
		});

		describe("alert exclusions", () => {
			const minute = new Date("2024-01-01T12:29:00.000Z");
			const at = (time: string) => new Date(`2024-01-01T12:${time}Z`);
			const keyIds = ["alert-counted", "alert-toggled"];

			async function toggle(exclude: boolean, when: Date) {
				const key = await db.query.providerKey.findFirst({
					where: { id: { eq: "alert-toggled" } },
				});
				await db
					.update(providerKey)
					.set(withErrorAlertExclusion(key!, exclude, when))
					.where(eq(providerKey.id, "alert-toggled"));
			}

			const entry = (
				id: string,
				providerKeyId: string | null,
				fields: Partial<typeof log.$inferInsert> = {},
			) => ({
				id,
				requestId: id,
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				providerKeyId,
				duration: 100,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				hasError: Boolean(
					fields.unifiedFinishReason &&
					fields.unifiedFinishReason !== "completed",
				),
				unifiedFinishReason: "completed",
				mode: "credits" as const,
				usedMode: "credits" as const,
				createdAt: at("29:05.000"),
				...fields,
			});

			async function rootRow(minuteTimestamp = minute) {
				const [row] = await db
					.select()
					.from(modelProviderMappingHistory)
					.where(
						and(
							eq(
								modelProviderMappingHistory.modelProviderMappingId,
								"mapping-1",
							),
							eq(modelProviderMappingHistory.minuteTimestamp, minuteTimestamp),
							eq(modelProviderMappingHistory.usedMode, "credits"),
						),
					);
				return row;
			}

			/** What the admin error-rate alerts judge. */
			async function alertCounts() {
				const rows = await queryMappingErrorCounts(5, {
					withoutExcludedCredentials: true,
				});
				const row = rows.find(({ mappingId }) => mappingId === "mapping-1");
				return [row?.logsCount, row?.upstreamErrorsCount];
			}

			beforeEach(async () => {
				// Before the cutover its traffic is merged into the root row as well.
				await db.insert(modelProviderMapping).values({
					id: "mapping-1-eu",
					modelId: "gpt-4",
					providerId: "openai",
					externalId: "gpt-4",
					region: "eu",
					status: "active",
				});
				await db.insert(providerKey).values(
					keyIds.map((id) => ({
						id,
						provider: "openai",
						managed: true,
						tokenCiphertext: "test",
						tokenMasked: "test",
						tokenHash: id,
					})),
				);
				await db.insert(log).values([
					entry("env-ok", null),
					entry("counted-ok", "alert-counted"),
					entry("counted-failed", "alert-counted", {
						unifiedFinishReason: "upstream_error",
					}),
					entry("toggled-ok", "alert-toggled"),
					entry("toggled-regional", "alert-toggled", {
						usedModel: "openai/gpt-4:eu",
					}),
					entry("toggled-client", "alert-toggled", {
						unifiedFinishReason: "client_error",
					}),
					entry("toggled-gateway", "alert-toggled", {
						unifiedFinishReason: "gateway_error",
					}),
					entry("toggled-retried", "alert-toggled", {
						unifiedFinishReason: "upstream_error",
						retried: true,
						retriedByLogId: "elsewhere",
					}),
				]);
			});

			afterEach(async () => {
				await db.delete(providerKey).where(inArray(providerKey.id, keyIds));
			});

			// The full counts, which every dashboard and routing read.
			const totals = {
				logsCount: 8,
				errorsCount: 4,
				clientErrorsCount: 1,
				gatewayErrorsCount: 1,
				upstreamErrorsCount: 2,
				retriedUpstreamErrorsCount: 1,
			};
			const nothingExcluded = {
				alertExcludedLogsCount: 0,
				alertExcludedClientErrorsCount: 0,
				alertExcludedGatewayErrorsCount: 0,
				alertExcludedUpstreamErrorsCount: 0,
				alertExcludedRetriedGatewayErrorsCount: 0,
				alertExcludedRetriedUpstreamErrorsCount: 0,
			};
			const toggledExcluded = {
				...nothingExcluded,
				alertExcludedLogsCount: 5,
				alertExcludedClientErrorsCount: 1,
				alertExcludedGatewayErrorsCount: 1,
				alertExcludedUpstreamErrorsCount: 1,
				alertExcludedRetriedUpstreamErrorsCount: 1,
			};

			it.each([{ excluded: true }, { excluded: false }])(
				"keeps a closed minute's decision when the setting changes from $excluded and the worker restarts",
				async ({ excluded }) => {
					if (excluded) {
						await toggle(true, at("00:00.000"));
					}
					const decided = excluded ? toggledExcluded : nothingExcluded;
					await calculateMinutelyHistory();
					expect(await rootRow()).toMatchObject({ ...totals, ...decided });
					expect(await alertCounts()).toEqual(excluded ? [3, 1] : [8, 2]);

					await toggle(!excluded, at("30:10.000"));
					vi.setSystemTime(at("30:20.000"));
					resetMinuteWriteCache();
					// The first thing a started worker does.
					await calculateMinutelyHistory();
					expect(await rootRow()).toMatchObject({ ...totals, ...decided });
					expect(await alertCounts()).toEqual(excluded ? [3, 1] : [8, 2]);

					// Rows that show up later still count, on the side of their time.
					await db.insert(log).values([
						entry("late-counted", "alert-counted"),
						entry("late-toggled", "alert-toggled", {
							unifiedFinishReason: "upstream_error",
							createdAt: at("29:59.999"),
						}),
					]);
					// Recovered on the same mapping since: the attempt leaves the totals.
					await db
						.update(log)
						.set({ retriedByLogId: "toggled-ok" })
						.where(eq(log.id, "toggled-retried"));
					const replayed = {
						...totals,
						logsCount: 9,
						retriedUpstreamErrorsCount: 0,
						...decided,
						...(excluded ? { alertExcludedRetriedUpstreamErrorsCount: 0 } : {}),
					};
					await calculateMinutelyHistory();
					expect(await rootRow()).toMatchObject(replayed);
					expect(await alertCounts()).toEqual(excluded ? [4, 1] : [9, 2]);

					// Recovery of a minute that was left open decides the same.
					await db
						.update(aggregationProgress)
						.set({ finalizedAt: null })
						.where(eq(aggregationProgress.bucketTimestamp, minute));
					await db.delete(modelProviderMappingHistory);
					expect(await backfillHistoryIfNeeded()).toBe(true);
					expect(await rootRow()).toMatchObject(replayed);
				},
			);

			/** A worker without exclusion counts finalizes the minute at `when`. */
			async function oldWorkerWrites(when: Date, minuteTimestamp = minute) {
				await db
					.update(modelProviderMappingHistory)
					.set(nothingExcluded)
					.where(
						eq(modelProviderMappingHistory.minuteTimestamp, minuteTimestamp),
					);
				await db
					.update(aggregationProgress)
					.set({ refreshedAt: when, finalizedAt: when })
					.where(
						and(
							eq(aggregationProgress.job, "minute-usage"),
							eq(aggregationProgress.bucketTimestamp, minuteTimestamp),
						),
					);
			}

			it("recounts a minute an older worker finalized last", async () => {
				await toggle(true, at("00:00.000"));
				await calculateMinutelyHistory();
				expect(await reconcileAlertExclusions()).toBe(true);
				await oldWorkerWrites(at("30:05.000"));
				vi.setSystemTime(at("30:20.000"));

				// Finalized, so recovery leaves it alone.
				expect(await backfillHistoryIfNeeded()).toBe(true);
				expect(await rootRow()).toMatchObject(nothingExcluded);

				expect(await reconcileAlertExclusions()).toBe(true);
				expect(await rootRow()).toMatchObject({
					...totals,
					...toggledExcluded,
				});

				// Nothing is left to do, and a second older write is caught again.
				const insert = vi.spyOn(db, "insert");
				expect(await reconcileAlertExclusions()).toBe(true);
				expect(insert).not.toHaveBeenCalled();
				insert.mockRestore();
				await oldWorkerWrites(at("30:30.000"));
				vi.setSystemTime(at("30:40.000"));
				await reconcileAlertExclusions();
				expect(await rootRow()).toMatchObject(toggledExcluded);
			});

			it("recounts before it judges, in bounded steps", async () => {
				await toggle(true, at("00:00.000"));
				const earlier = at("28:00.000");
				await db.insert(log).values(
					entry("earlier", "alert-toggled", {
						createdAt: at("28:05.000"),
						unifiedFinishReason: "upstream_error",
					}),
				);
				vi.setSystemTime(at("29:01.000"));
				await calculateMinutelyHistory();
				vi.setSystemTime(mockDate);
				await calculateMinutelyHistory();
				await oldWorkerWrites(at("30:05.000"), earlier);
				await oldWorkerWrites(at("30:05.000"));
				vi.setSystemTime(at("30:20.000"));

				expect(await reconcileAlertExclusions(1)).toBe(false);
				expect((await rootRow(earlier)).alertExcludedLogsCount).toBe(1);
				expect((await rootRow()).alertExcludedLogsCount).toBe(0);
				expect(await reconcileAlertExclusions(1)).toBe(true);
				expect((await rootRow()).alertExcludedLogsCount).toBe(5);
			});

			it("recounts nothing without exclusions or before the first one", async () => {
				await calculateMinutelyHistory();
				await oldWorkerWrites(at("30:05.000"));
				vi.setSystemTime(at("30:20.000"));
				const insert = vi.spyOn(db, "insert");
				expect(await reconcileAlertExclusions()).toBe(true);
				await toggle(true, at("30:10.000"));
				expect(await reconcileAlertExclusions()).toBe(true);
				expect(insert).not.toHaveBeenCalled();
				insert.mockRestore();
			});

			it("splits the minute of a change by each request's time", async () => {
				const current = at("30:00.000");
				await toggle(true, at("30:10.000"));
				await toggle(false, at("30:20.000"));
				await toggle(true, at("30:30.000"));
				// Saving the same value again starts no new period.
				await toggle(true, at("30:35.000"));
				await db.insert(log).values(
					["09.999", "10.000", "19.999", "20.000", "29.999", "30.000"].map(
						(second) =>
							entry(`at-${second}`, "alert-toggled", {
								unifiedFinishReason: "upstream_error",
								createdAt: at(`30:${second}`),
							}),
					),
				);
				vi.setSystemTime(at("30:40.000"));
				const expected = {
					logsCount: 6,
					upstreamErrorsCount: 6,
					alertExcludedLogsCount: 3,
					alertExcludedUpstreamErrorsCount: 3,
				};
				await calculateCurrentMinuteHistory();
				expect(await rootRow(current)).toMatchObject(expected);
				await toggle(false, at("31:05.000"));
				vi.setSystemTime(at("31:10.000"));
				await calculateMinutelyHistory();
				expect(await rootRow(current)).toMatchObject(expected);
			});
		});

		it("should exclude same-provider recovered retries from health stats", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			await db.insert(modelProviderMapping).values({
				id: "mapping-3",
				modelId: "gpt-4",
				providerId: "anthropic",
				externalId: "gpt-4-on-anthropic",
				status: "active",
			});

			await db.insert(log).values([
				{
					id: "log-same-provider-failed",
					requestId: "req-same-provider",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 600,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 0,
					hasError: true,
					unifiedFinishReason: "upstream_error",
					mode: "api-keys",
					usedMode: "api-keys",
					retried: true,
					retriedByLogId: "log-same-provider-success",
					createdAt: new Date(previousMinuteStart.getTime() + 5000),
				},
				{
					id: "log-same-provider-success",
					requestId: "req-same-provider",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 120,
					hasError: false,
					promptTokens: "80",
					completionTokens: "100",
					totalTokens: "180",
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 10000),
				},
				{
					id: "log-provider-fallback-failed",
					requestId: "req-provider-fallback",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 700,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 0,
					hasError: true,
					unifiedFinishReason: "upstream_error",
					mode: "api-keys",
					usedMode: "api-keys",
					retried: true,
					retriedByLogId: "log-provider-fallback-success",
					createdAt: new Date(previousMinuteStart.getTime() + 15000),
				},
				{
					id: "log-provider-fallback-success",
					requestId: "req-provider-fallback",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 900,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "anthropic/gpt-4",
					usedProvider: "anthropic",
					responseSize: 140,
					hasError: false,
					promptTokens: "70",
					completionTokens: "120",
					totalTokens: "190",
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 20000),
				},
			]);

			await calculateMinutelyHistory();
			await calculateAggregatedStatistics();

			const mappingHistoryRecords = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(
					eq(modelProviderMappingHistory.minuteTimestamp, previousMinuteStart),
				);
			const openaiHistory = mappingHistoryRecords.find(
				(record) =>
					record.modelProviderMappingId === "mapping-1" &&
					record.usedMode === "api-keys",
			);
			const anthropicHistory = mappingHistoryRecords.find(
				(record) =>
					record.modelProviderMappingId === "mapping-3" &&
					record.usedMode === "api-keys",
			);

			expect(openaiHistory?.logsCount).toBe(2);
			expect(openaiHistory?.errorsCount).toBe(1);
			// The cross-provider fallback attempt stays, marked as retried.
			expect(openaiHistory?.retriedUpstreamErrorsCount).toBe(1);
			expect(openaiHistory?.retriedGatewayErrorsCount).toBe(0);
			expect(anthropicHistory?.logsCount).toBe(1);
			expect(anthropicHistory?.errorsCount).toBe(0);

			const gpt4ModelHistory = (await db.select().from(modelHistory)).find(
				(record) =>
					record.modelId === "gpt-4" &&
					record.usedMode === "api-keys" &&
					record.minuteTimestamp.getTime() === previousMinuteStart.getTime(),
			);
			expect(gpt4ModelHistory?.logsCount).toBe(3);
			expect(gpt4ModelHistory?.errorsCount).toBe(1);

			const mappings = await db
				.select()
				.from(modelProviderMapping)
				.where(eq(modelProviderMapping.modelId, "gpt-4"));
			const openaiMapping = mappings.find(
				(mapping) => mapping.id === "mapping-1",
			);
			const anthropicMapping = mappings.find(
				(mapping) => mapping.id === "mapping-3",
			);

			expect(openaiMapping).toBeDefined();
			expect(anthropicMapping).toBeDefined();
		});

		it("should keep failed regional attempts in mapping stats when recovery switches regions", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			await db.insert(provider).values({
				id: "alibaba",
				name: "Alibaba",
				description: "Alibaba provider",
				cancellation: false,
				color: "#ff6a00",
				website: "https://www.alibabacloud.com",
				status: "active",
			});

			await db.insert(model).values({
				id: "deepseek-v3.2",
				name: "DeepSeek V3.2",
				family: "deepseek",
				status: "active",
			});

			await db.insert(modelProviderMapping).values([
				{
					id: "mapping-aggregate-region-retry",
					modelId: "deepseek-v3.2",
					providerId: "alibaba",
					externalId: "deepseek-v3.2",
					status: "active",
				},
				{
					id: "mapping-region-singapore",
					modelId: "deepseek-v3.2",
					providerId: "alibaba",
					externalId: "deepseek-v3.2:singapore",
					region: "singapore",
					status: "active",
				},
				{
					id: "mapping-region-beijing",
					modelId: "deepseek-v3.2",
					providerId: "alibaba",
					externalId: "deepseek-v3.2:cn-beijing",
					region: "cn-beijing",
					status: "active",
				},
			]);

			await db.insert(log).values([
				{
					id: "log-region-retry-failed",
					requestId: "req-region-retry",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 600,
					requestedModel: "alibaba/deepseek-v3.2",
					requestedProvider: "alibaba",
					usedModel: "alibaba/deepseek-v3.2:singapore",
					usedProvider: "alibaba",
					responseSize: 0,
					hasError: true,
					unifiedFinishReason: "upstream_error",
					mode: "api-keys",
					usedMode: "api-keys",
					retried: true,
					retriedByLogId: "log-region-retry-success",
					createdAt: new Date(previousMinuteStart.getTime() + 5000),
				},
				{
					id: "log-region-retry-success",
					requestId: "req-region-retry",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 900,
					requestedModel: "alibaba/deepseek-v3.2",
					requestedProvider: "alibaba",
					usedModel: "alibaba/deepseek-v3.2:cn-beijing",
					usedProvider: "alibaba",
					responseSize: 140,
					hasError: false,
					promptTokens: "70",
					completionTokens: "120",
					totalTokens: "190",
					unifiedFinishReason: "completed",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 10000),
				},
			]);

			await calculateMinutelyHistory();
			await calculateAggregatedStatistics();

			const mappingHistoryRecords = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(
					eq(modelProviderMappingHistory.minuteTimestamp, previousMinuteStart),
				);
			const aggregateHistory = mappingHistoryRecords.find(
				(record) =>
					record.modelProviderMappingId === "mapping-aggregate-region-retry" &&
					record.usedMode === "api-keys",
			);
			const singaporeHistory = mappingHistoryRecords.find(
				(record) =>
					record.modelProviderMappingId === "mapping-region-singapore" &&
					record.usedMode === "api-keys",
			);
			const beijingHistory = mappingHistoryRecords.find(
				(record) =>
					record.modelProviderMappingId === "mapping-region-beijing" &&
					record.usedMode === "api-keys",
			);

			expect(aggregateHistory?.logsCount).toBe(2);
			expect(aggregateHistory?.errorsCount).toBe(1);
			expect(singaporeHistory?.logsCount).toBe(1);
			expect(singaporeHistory?.errorsCount).toBe(1);
			expect(beijingHistory?.logsCount).toBe(1);
			expect(beijingHistory?.errorsCount).toBe(0);

			const regionalMappings = await db
				.select()
				.from(modelProviderMapping)
				.where(eq(modelProviderMapping.modelId, "deepseek-v3.2"));
			const singaporeMapping = regionalMappings.find(
				(mapping) => mapping.id === "mapping-region-singapore",
			);
			const beijingMapping = regionalMappings.find(
				(mapping) => mapping.id === "mapping-region-beijing",
			);

			expect(singaporeMapping).toBeDefined();
			expect(beijingMapping).toBeDefined();

			const deepseekModelHistory = (await db.select().from(modelHistory)).find(
				(record) =>
					record.modelId === "deepseek-v3.2" &&
					record.usedMode === "api-keys" &&
					record.minuteTimestamp.getTime() === previousMinuteStart.getTime(),
			);
			expect(deepseekModelHistory?.logsCount).toBe(2);
			expect(deepseekModelHistory?.errorsCount).toBe(1);
		});

		it("should keep failed attempts when the same-provider retry also failed", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			await db.insert(log).values([
				{
					id: "log-same-provider-failed-1",
					requestId: "req-same-provider-all-failed",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 600,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 0,
					hasError: true,
					unifiedFinishReason: "upstream_error",
					mode: "api-keys",
					usedMode: "api-keys",
					retried: true,
					retriedByLogId: "log-same-provider-failed-2",
					createdAt: new Date(previousMinuteStart.getTime() + 5000),
				},
				{
					id: "log-same-provider-failed-2",
					requestId: "req-same-provider-all-failed",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 700,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 0,
					hasError: true,
					unifiedFinishReason: "upstream_error",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 10000),
				},
			]);

			await calculateMinutelyHistory();

			const mappingHistoryRecords = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(
					eq(modelProviderMappingHistory.minuteTimestamp, previousMinuteStart),
				);
			const openaiHistory = mappingHistoryRecords.find(
				(record) =>
					record.modelProviderMappingId === "mapping-1" &&
					record.usedMode === "api-keys",
			);

			expect(openaiHistory?.logsCount).toBe(2);
			expect(openaiHistory?.errorsCount).toBe(2);

			const gpt4ModelHistory = (await db.select().from(modelHistory)).find(
				(record) =>
					record.modelId === "gpt-4" &&
					record.usedMode === "api-keys" &&
					record.minuteTimestamp.getTime() === previousMinuteStart.getTime(),
			);
			expect(gpt4ModelHistory?.logsCount).toBe(2);
			expect(gpt4ModelHistory?.errorsCount).toBe(2);
		});

		it("should exclude internal Airside inference from health stats", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");
			const base = {
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 300,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				mode: "credits" as const,
				usedMode: "credits" as const,
				createdAt: new Date(previousMinuteStart.getTime() + 5000),
			};
			await db.insert(log).values([
				{
					...base,
					id: "log-airside-probe",
					requestId: "req-airside-probe",
					source: AIRSIDE_INFERENCE_LOG_SOURCE,
					hasError: true,
					unifiedFinishReason: "upstream_error",
				},
				{
					...base,
					id: "log-customer",
					requestId: "req-customer",
					hasError: false,
					unifiedFinishReason: "completed",
				},
			]);

			await calculateMinutelyHistory();

			const openaiHistory = (
				await db
					.select()
					.from(modelProviderMappingHistory)
					.where(
						eq(
							modelProviderMappingHistory.minuteTimestamp,
							previousMinuteStart,
						),
					)
			).find(
				(record) =>
					record.modelProviderMappingId === "mapping-1" &&
					record.usedMode === "credits",
			);
			expect(openaiHistory?.logsCount).toBe(1);
			expect(openaiHistory?.errorsCount).toBe(0);

			const gpt4ModelHistory = (await db.select().from(modelHistory)).find(
				(record) =>
					record.modelId === "gpt-4" &&
					record.usedMode === "credits" &&
					record.minuteTimestamp.getTime() === previousMinuteStart.getTime(),
			);
			expect(gpt4ModelHistory?.logsCount).toBe(1);
			expect(gpt4ModelHistory?.errorsCount).toBe(0);
		});

		it("should exclude gateway content filter blocks from health stats", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");
			const base = {
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				hasError: false,
				mode: "credits" as const,
				usedMode: "credits" as const,
				createdAt: new Date(previousMinuteStart.getTime() + 5000),
			};
			await db.insert(log).values([
				{
					...base,
					id: "log-blocked",
					requestId: "req-blocked",
					duration: 0,
					finishReason: "llmgateway_content_filter",
					unifiedFinishReason: "content_filter",
				},
				{
					...base,
					id: "log-served",
					requestId: "req-served",
					duration: 300,
					unifiedFinishReason: "completed",
				},
			]);

			await calculateMinutelyHistory();

			const openaiHistory = (
				await db
					.select()
					.from(modelProviderMappingHistory)
					.where(
						eq(
							modelProviderMappingHistory.minuteTimestamp,
							previousMinuteStart,
						),
					)
			).find(
				(record) =>
					record.modelProviderMappingId === "mapping-1" &&
					record.usedMode === "credits",
			);
			expect(openaiHistory?.logsCount).toBe(1);
			expect(openaiHistory?.contentFilterCount).toBe(0);
			expect(openaiHistory?.totalDuration).toBe(300);

			const gpt4ModelHistory = (await db.select().from(modelHistory)).find(
				(record) =>
					record.modelId === "gpt-4" &&
					record.usedMode === "credits" &&
					record.minuteTimestamp.getTime() === previousMinuteStart.getTime(),
			);
			expect(gpt4ModelHistory?.logsCount).toBe(1);
			expect(gpt4ModelHistory?.totalDuration).toBe(300);
		});

		it("should handle cached requests correctly by ignoring tokens but counting requests", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			// Insert mix of cached and non-cached logs
			await db.insert(log).values([
				{
					id: "log-1",
					requestId: "req-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 100,
					hasError: false,
					unifiedFinishReason: "completed",
					promptTokens: "80",
					completionTokens: "100",
					totalTokens: "180",
					reasoningTokens: "10",
					cachedTokens: "5",
					cached: false, // Not cached
					mode: "hybrid",
					usedMode: "api-keys",
					createdAt: previousMinuteStart,
				},
				{
					id: "log-2",
					requestId: "req-2",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 500,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 50,
					hasError: false,
					unifiedFinishReason: "completed",
					promptTokens: "60",
					completionTokens: "50",
					totalTokens: "110",
					reasoningTokens: "8",
					cachedTokens: "3",
					cached: true, // Cached - tokens should be ignored
					mode: "hybrid",
					usedMode: "api-keys",
					createdAt: previousMinuteStart,
				},
			]);

			await calculateMinutelyHistory();

			const historyRecords = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(
					eq(modelProviderMappingHistory.minuteTimestamp, previousMinuteStart),
				);

			// Should have record for our openai/gpt-4 mapping only
			const openaiRecord = historyRecords.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.providerId === "openai" &&
					r.usedMode === "api-keys",
			);
			expect(openaiRecord).toBeTruthy();
			const record = openaiRecord!;

			// Check that we count all logs
			expect(record.logsCount).toBe(2); // Both cached and non-cached
			expect(record.cachedCount).toBe(1); // Only one cached request

			// Check that tokens only include non-cached requests
			expect(record.totalInputTokens).toBe(80); // Only from log-1 (non-cached)
			expect(record.totalOutputTokens).toBe(100); // Only from log-1 (non-cached)
			expect(record.totalTokens).toBe(180); // Only from log-1 (non-cached)
			expect(record.totalReasoningTokens).toBe(10); // Only from log-1 (non-cached)
			expect(record.totalCachedTokens).toBe(5); // Only from log-1 (non-cached)
		});

		it("should skip logs with non-existent models or providers", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			// Insert log with non-existent model/provider
			await db.insert(log).values([
				{
					id: "log-1",
					requestId: "req-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "non-existent-model",
					requestedProvider: "non-existent-provider",
					usedModel: "non-existent-model",
					usedProvider: "non-existent-provider",
					responseSize: 100,
					hasError: false,
					completionTokens: "100",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 30000),
				},
			]);

			await calculateMinutelyHistory();

			// Should create history records for existing mappings only, ignoring the invalid log
			const historyRecords = await db
				.select()
				.from(modelProviderMappingHistory);
			expect(historyRecords).toHaveLength(0);

			// All should have zero stats since the log was for non-existent model/provider
			for (const record of historyRecords) {
				expect(record.logsCount).toBe(0);
				expect(record.totalOutputTokens).toBe(0);
			}
		});

		it("should handle empty logs gracefully", async () => {
			await calculateMinutelyHistory();
			expect(await db.select().from(modelHistory)).toEqual([]);
			expect(await db.select().from(modelProviderMappingHistory)).toEqual([]);
			const progress = await db.select().from(aggregationProgress);
			expect(progress).toHaveLength(1);
			expect(progress[0]).toMatchObject({
				job: "minute-usage",
				bucketTimestamp: new Date("2024-01-01T12:29:00Z"),
				refreshedAt: mockDate,
				finalizedAt: mockDate,
			});
		});

		it("should update existing history records on conflict", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			// Create initial history record
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp: previousMinuteStart,
				usedMode: "api-keys",
				logsCount: 1,
				errorsCount: 0,
				cachedCount: 0,
				totalOutputTokens: 50,
				totalDuration: 1000,
			});

			// Insert new log for the same minute
			await db.insert(log).values([
				{
					id: "log-1",
					requestId: "req-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 100,
					hasError: false,
					completionTokens: "100",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 30000),
				},
			]);

			await calculateMinutelyHistory();

			// Should have records for both mappings (including inactive one)
			const historyRecords = await db
				.select()
				.from(modelProviderMappingHistory);
			expect(historyRecords).toHaveLength(1);

			// Check the active mapping was updated
			const gptRecord = historyRecords.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.providerId === "openai" &&
					r.usedMode === "api-keys",
			);
			expect(gptRecord).toBeTruthy();
			expect(gptRecord?.logsCount).toBe(1);
			expect(gptRecord?.totalOutputTokens).toBe(100);

			// Check inactive mapping has zero stats
			const claudeRecord = historyRecords.find(
				(r) =>
					r.modelId === "claude-3-5-sonnet" && r.providerId === "anthropic",
			);
			expect(claudeRecord).toBeUndefined();

			// Check that model history was also created
			const modelHistoryRecords = await db.select().from(modelHistory);
			expect(modelHistoryRecords).toHaveLength(1);

			const gptModelRecord = modelHistoryRecords.find(
				(r) => r.modelId === "gpt-4" && r.usedMode === "api-keys",
			);
			expect(gptModelRecord).toBeTruthy();
			expect(gptModelRecord?.logsCount).toBe(1); // Only one log in this test
			expect(gptModelRecord?.totalOutputTokens).toBe(100); // Only 100 tokens

			const claudeModelRecord = modelHistoryRecords.find(
				(r) => r.modelId === "claude-3-5-sonnet",
			);
			expect(claudeModelRecord).toBeUndefined();
		});

		it("should record progress for idle mappings", async () => {
			await calculateMinutelyHistory();
			expect(await db.select().from(modelHistory)).toEqual([]);
			expect(await db.select().from(modelProviderMappingHistory)).toEqual([]);
			const progress = await db.select().from(aggregationProgress);
			expect(progress).toHaveLength(1);
			expect(progress[0]).toMatchObject({
				job: "minute-usage",
				bucketTimestamp: new Date("2024-01-01T12:29:00Z"),
				refreshedAt: mockDate,
				finalizedAt: mockDate,
			});
		});
	});

	describe("model history tracking", () => {
		it("should create model history records aggregated across all providers", async () => {
			// Insert test logs using both providers for the same model
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			// Add a second mapping for the same model with different provider
			await db.insert(modelProviderMapping).values([
				{
					id: "mapping-3",
					modelId: "gpt-4", // Same model, different provider
					providerId: "anthropic", // Using anthropic as second provider for gpt-4
					externalId: "gpt-4-on-anthropic",
					status: "active",
				},
			]);

			await db.insert(log).values([
				{
					id: "log-1",
					requestId: "req-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 100,
					hasError: false,
					completionTokens: "100",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 30000),
				},
				{
					id: "log-2",
					requestId: "req-2",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 2000,
					requestedModel: "gpt-4",
					requestedProvider: "anthropic",
					usedModel: "anthropic/gpt-4", // Must match usedProvider for correct stats tracking
					usedProvider: "anthropic",
					responseSize: 150,
					hasError: true,
					completionTokens: "200",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 45000),
				},
			]);

			await calculateMinutelyHistory();

			// Check model history aggregates across providers
			const modelHistoryRecords = await db.select().from(modelHistory);
			const gptModelRecord = modelHistoryRecords.find(
				(r) => r.modelId === "gpt-4" && r.usedMode === "api-keys",
			);

			expect(gptModelRecord).toBeTruthy();
			expect(gptModelRecord?.logsCount).toBe(2); // Both logs combined
			expect(gptModelRecord?.errorsCount).toBe(1); // One error
			expect(gptModelRecord?.totalOutputTokens).toBe(300); // 100 + 200
			expect(gptModelRecord?.totalDuration).toBe(3000); // 1000 + 2000
			expect(gptModelRecord?.cachedCount).toBe(0); // No cached requests

			// Also check model-provider mappings are separate
			const mappingRecords = await db
				.select()
				.from(modelProviderMappingHistory);
			const openaiMapping = mappingRecords.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.providerId === "openai" &&
					r.usedMode === "api-keys",
			);
			const anthropicMapping = mappingRecords.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.providerId === "anthropic" &&
					r.usedMode === "api-keys",
			);

			expect(openaiMapping?.logsCount).toBe(1);
			expect(anthropicMapping?.logsCount).toBe(1);
		});

		it("should record progress for idle models", async () => {
			await calculateMinutelyHistory();
			expect(await db.select().from(modelHistory)).toEqual([]);
			expect(await db.select().from(modelProviderMappingHistory)).toEqual([]);
			const progress = await db.select().from(aggregationProgress);
			expect(progress).toHaveLength(1);
			expect(progress[0]).toMatchObject({
				job: "minute-usage",
				bucketTimestamp: new Date("2024-01-01T12:29:00Z"),
				refreshedAt: mockDate,
				finalizedAt: mockDate,
			});
		});

		it("should handle model history conflicts with upsert", async () => {
			const previousMinuteStart = new Date("2024-01-01T12:29:00.000Z");

			// Create initial model history record
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: previousMinuteStart,
				usedMode: "api-keys",
				logsCount: 1,
				errorsCount: 0,
				cachedCount: 0,
				totalOutputTokens: 50,
				totalDuration: 1000,
			});

			// Insert new log for the same minute
			await db.insert(log).values([
				{
					id: "log-1",
					requestId: "req-1",
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					duration: 1000,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 100,
					hasError: false,
					completionTokens: "100",
					mode: "api-keys",
					usedMode: "api-keys",
					createdAt: new Date(previousMinuteStart.getTime() + 30000),
				},
			]);

			await calculateMinutelyHistory();

			const modelHistoryRecords = await db.select().from(modelHistory);
			const gptRecord = modelHistoryRecords.find(
				(r) => r.modelId === "gpt-4" && r.usedMode === "api-keys",
			);

			expect(gptRecord).toBeTruthy();
			expect(gptRecord?.logsCount).toBe(1); // Should be updated, not added to existing
			expect(gptRecord?.totalOutputTokens).toBe(100);
		});
	});

	describe("calculateAggregatedStatistics", () => {
		/** Helper to compute a Date N minutes before `now` without triggering no-mixed-operators. */
		function minutesAgo(now: Date, minutes: number): Date {
			const offsetMs = minutes * 60 * 1000;
			return new Date(now.getTime() - offsetMs);
		}

		it("should calculate and update provider statistics", async () => {
			const now = new Date("2024-01-01T12:30:00.000Z");

			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					usedMode: "credits",
					minuteTimestamp: minutesAgo(now, 4), // 4 minutes ago
					logsCount: 10,
					errorsCount: 1,
					cachedCount: 0,
				},
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					usedMode: "credits",
					minuteTimestamp: minutesAgo(now, 3), // 3 minutes ago
					logsCount: 15,
					errorsCount: 2,
					cachedCount: 0,
				},
			]);

			await calculateAggregatedStatistics();

			// Check provider statistics were updated
			const providers = await db
				.select()
				.from(provider)
				.where(eq(provider.id, "openai"));

			expect(providers).toHaveLength(1);
			const openaiProvider = providers[0]!;
			expect(openaiProvider.logsCount).toBe(25); // 10 + 15
			expect(openaiProvider.errorsCount).toBe(3); // 1 + 2
			expect(openaiProvider.cachedCount).toBe(0);
			expect(openaiProvider.clientErrorsCount).toBe(0);
			expect(openaiProvider.gatewayErrorsCount).toBe(0);
			expect(openaiProvider.upstreamErrorsCount).toBe(0);
			expect(openaiProvider.statsUpdatedAt).not.toBeNull();
		});

		it.each([
			{ layout: "legacy", cutover: null, rootLogs: 100, rootErrors: 40 },
			{
				layout: "exact",
				cutover: "2024-01-01T12:00:00.000Z",
				rootLogs: 40,
				rootErrors: 0,
			},
		])(
			"counts regional traffic once in provider and model stats ($layout layout)",
			async ({ cutover, rootLogs, rootErrors }) => {
				const now = new Date("2024-01-01T12:30:00.000Z");
				if (cutover) {
					await db.insert(systemSetting).values({
						id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
						enabled: true,
						value: cutover,
					});
				}
				await db.insert(modelProviderMapping).values({
					id: "mapping-1-eu",
					modelId: "gpt-4",
					providerId: "openai",
					externalId: "gpt-4",
					region: "eu",
					status: "active",
				});
				// 40 base requests and 60 regional requests (40 failing).
				const row = {
					modelId: "gpt-4",
					providerId: "openai",
					usedMode: "credits" as const,
					minuteTimestamp: minutesAgo(now, 4),
				};
				await db.insert(modelProviderMappingHistory).values([
					{
						...row,
						modelProviderMappingId: "mapping-1",
						logsCount: rootLogs,
						errorsCount: rootErrors,
						upstreamErrorsCount: rootErrors,
					},
					{
						...row,
						modelProviderMappingId: "mapping-1-eu",
						logsCount: 60,
						errorsCount: 40,
						upstreamErrorsCount: 40,
					},
				]);

				await calculateAggregatedStatistics();

				const [openai] = await db
					.select()
					.from(provider)
					.where(eq(provider.id, "openai"));
				const [gpt4] = await db
					.select()
					.from(model)
					.where(eq(model.id, "gpt-4"));
				for (const stats of [openai, gpt4]) {
					expect(stats).toMatchObject({ logsCount: 100, errorsCount: 40 });
				}
				const mappings = await db
					.select()
					.from(modelProviderMapping)
					.where(eq(modelProviderMapping.modelId, "gpt-4"));
				expect(
					mappings.find((mapping) => mapping.id === "mapping-1"),
				).toMatchObject({ logsCount: rootLogs });
				expect(
					mappings.find((mapping) => mapping.id === "mapping-1-eu"),
				).toMatchObject({ logsCount: 60 });
			},
		);

		it("should calculate and update model statistics", async () => {
			const now = new Date("2024-01-01T12:30:00.000Z");

			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					usedMode: "credits",
					minuteTimestamp: minutesAgo(now, 4),
					logsCount: 20,
					errorsCount: 2,
					cachedCount: 0,
				},
			]);

			await calculateAggregatedStatistics();

			// Check model statistics were updated
			const models = await db.select().from(model).where(eq(model.id, "gpt-4"));

			expect(models).toHaveLength(1);
			const gptModel = models[0]!;
			expect(gptModel.logsCount).toBe(20);
			expect(gptModel.errorsCount).toBe(2);
			expect(gptModel.cachedCount).toBe(0);
			expect(gptModel.clientErrorsCount).toBe(0);
			expect(gptModel.gatewayErrorsCount).toBe(0);
			expect(gptModel.upstreamErrorsCount).toBe(0);
			expect(gptModel.statsUpdatedAt).not.toBeNull();
		});

		it("should calculate and update model-provider mapping statistics", async () => {
			const now = new Date("2024-01-01T12:30:00.000Z");

			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					usedMode: "credits",
					minuteTimestamp: minutesAgo(now, 4),
					logsCount: 30,
					errorsCount: 3,
					cachedCount: 0,
					totalOutputTokens: 600,
					totalDuration: 3000,
					totalTimeToFirstToken: 900,
					totalTimeToFirstReasoningToken: 0,
				},
			]);

			await calculateAggregatedStatistics();

			const mappings = await db
				.select()
				.from(modelProviderMapping)
				.where(
					and(
						eq(modelProviderMapping.modelId, "gpt-4"),
						eq(modelProviderMapping.providerId, "openai"),
					),
				);

			expect(mappings).toHaveLength(1);
			const mapping = mappings[0]!;
			expect(mapping.logsCount).toBe(30);
			expect(mapping.errorsCount).toBe(3);
			expect(mapping.cachedCount).toBe(0);
			expect(mapping.statsUpdatedAt).not.toBeNull();
		});

		it("should handle empty history data gracefully", async () => {
			await calculateAggregatedStatistics();

			const providers = await db.select().from(provider);
			expect(providers).toHaveLength(2); // Our test providers
		});

		it("should only process history from the last 60 minutes", async () => {
			const now = new Date("2024-01-01T12:30:00.000Z");

			// Insert old history data (> 60 min ago, should be ignored)
			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: minutesAgo(now, 90), // 90 min ago
					logsCount: 100,
					errorsCount: 10,
					cachedCount: 0,
				},
			]);

			await calculateAggregatedStatistics();

			// Provider statistics should not be updated with old data
			const providers = await db
				.select()
				.from(provider)
				.where(eq(provider.id, "openai"));

			expect(providers).toHaveLength(1);
			const openaiProvider = providers[0]!;
			expect(openaiProvider.logsCount).toBe(0); // Should remain 0
			expect(openaiProvider.statsUpdatedAt).toBeNull(); // Should not be updated
		});
	});

	describe("backfillHistoryIfNeeded", () => {
		it("should backfill when no history exists", async () => {
			await backfillHistoryIfNeeded();
			expect(await db.select().from(modelHistory)).toEqual([]);
			expect(await db.select().from(modelProviderMappingHistory)).toEqual([]);
			const progress = await db
				.select()
				.from(aggregationProgress)
				.orderBy(aggregationProgress.bucketTimestamp);
			expect(progress).toHaveLength(5);
			expect(progress[0].bucketTimestamp).toEqual(
				new Date("2024-01-01T12:25:00Z"),
			);
			expect(progress.every((row) => row.finalizedAt !== null)).toBe(true);
			resetMinuteWriteCache();
			await backfillHistoryIfNeeded();
			expect(
				await db
					.select()
					.from(aggregationProgress)
					.orderBy(aggregationProgress.bucketTimestamp),
			).toEqual(progress);
		});

		it("should not backfill when history is up to date", async () => {
			// Create recent history entry
			const recentMinute = new Date("2024-01-01T12:28:00.000Z");
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp: recentMinute,
				logsCount: 0,
				errorsCount: 0,
				cachedCount: 0,
				totalOutputTokens: 0,
				totalDuration: 0,
			});

			await backfillHistoryIfNeeded();

			const historyRecords = await db
				.select()
				.from(modelProviderMappingHistory);
			// Should only have the one we inserted, no backfill needed
			expect(historyRecords).toHaveLength(0);
			expect(await db.select().from(aggregationProgress)).toHaveLength(2);
		});

		it("should backfill missing periods", async () => {
			// Create old history entry from 5 minutes ago
			const oldMinute = new Date("2024-01-01T12:25:00.000Z");
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp: oldMinute,
				logsCount: 5,
				errorsCount: 1,
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: 0,
				cachedCount: 0,
				totalInputTokens: 0,
				totalOutputTokens: 500,
				totalTokens: 0,
				totalReasoningTokens: 0,
				totalCachedTokens: 0,
				totalDuration: 2000,
			});

			await backfillHistoryIfNeeded();

			const historyRecords = await db
				.select()
				.from(modelProviderMappingHistory);

			expect(historyRecords).toHaveLength(0);
			const progress = await db
				.select()
				.from(aggregationProgress)
				.orderBy(aggregationProgress.bucketTimestamp);
			expect(progress).toHaveLength(5);
			expect(progress[0].bucketTimestamp).toEqual(oldMinute);
			expect(progress[4].bucketTimestamp).toEqual(
				new Date("2024-01-01T12:29:00Z"),
			);
		});
	});

	describe("calculateHourlyHistory", () => {
		// mockDate is 12:30Z → current hour 12:00, previous hour 11:00
		const currentHour = new Date("2024-01-01T12:00:00.000Z");
		const previousHour = new Date("2024-01-01T11:00:00.000Z");

		it("stops rolling up the previous hour once it has settled", async () => {
			const minuteRow = (minute: number, count: number) => {
				const offsetMs = minute * 60_000;
				return {
					modelProviderMappingId: "mapping-1",
					modelId: "gpt-4",
					providerId: "openai",
					usedMode: "credits" as const,
					minuteTimestamp: new Date(previousHour.getTime() + offsetMs),
					logsCount: count,
				};
			};
			const previousHourCount = async () =>
				(
					await db
						.select({ logsCount: modelProviderMappingHistoryHourly.logsCount })
						.from(modelProviderMappingHistoryHourly)
						.where(
							eq(modelProviderMappingHistoryHourly.hourTimestamp, previousHour),
						)
				)[0]?.logsCount;

			// Within the settle window the closed hour still picks up changes.
			vi.setSystemTime(new Date("2024-01-01T12:02:00.000Z"));
			await db.insert(modelProviderMappingHistory).values(minuteRow(5, 3));
			await calculateHourlyHistory();
			expect(await previousHourCount()).toBe(3);
			await db.insert(modelProviderMappingHistory).values(minuteRow(59, 4));
			await calculateHourlyHistory();
			expect(await previousHourCount()).toBe(7);

			// Past the window it is rolled up one final time, then left alone.
			vi.setSystemTime(mockDate);
			await db.insert(modelProviderMappingHistory).values(minuteRow(30, 5));
			await calculateHourlyHistory();
			expect(await previousHourCount()).toBe(12);
			await db.insert(modelProviderMappingHistory).values(minuteRow(31, 6));
			await calculateHourlyHistory();
			expect(await previousHourCount()).toBe(12);
		});

		it("preserves mapping identities and billing modes across rollups", async () => {
			await db.insert(modelProviderMapping).values({
				id: "mapping-regional",
				modelId: "gpt-4",
				providerId: "openai",
				externalId: "gpt-4",
				region: "europe",
			});
			await db.insert(modelProviderMappingHistory).values(
				(
					[
						{
							mappingId: "mapping-1",
							usedMode: "credits",
							minute: 5,
							count: 3,
						},
						{
							mappingId: "mapping-1",
							usedMode: "credits",
							minute: 10,
							count: 5,
						},
						{
							mappingId: "mapping-1",
							usedMode: "api-keys",
							minute: 5,
							count: 7,
						},
						{
							mappingId: "mapping-1",
							usedMode: "unknown",
							minute: 5,
							count: 11,
						},
						{
							mappingId: "mapping-regional",
							usedMode: "credits",
							minute: 5,
							count: 13,
						},
						{
							mappingId: "mapping-2",
							usedMode: "credits",
							minute: 5,
							count: 17,
						},
					] as const
				).map(({ mappingId, usedMode, minute, count }) => {
					const offsetMs = minute * 60_000;
					return {
						modelProviderMappingId: mappingId,
						modelId: mappingId === "mapping-2" ? "claude-3-5-sonnet" : "gpt-4",
						providerId: mappingId === "mapping-2" ? "anthropic" : "openai",
						usedMode,
						minuteTimestamp: new Date(currentHour.getTime() + offsetMs),
						logsCount: count,
					};
				}),
			);
			await db
				.delete(modelProviderMapping)
				.where(eq(modelProviderMapping.id, "mapping-2"));

			await calculateHourlyHistory();
			const rows = await db
				.select({
					mappingId: modelProviderMappingHistoryHourly.modelProviderMappingId,
					modelId: modelProviderMappingHistoryHourly.modelId,
					providerId: modelProviderMappingHistoryHourly.providerId,
					usedMode: modelProviderMappingHistoryHourly.usedMode,
					logsCount: modelProviderMappingHistoryHourly.logsCount,
				})
				.from(modelProviderMappingHistoryHourly);
			expect(rows).toHaveLength(5);
			expect(rows).toEqual(
				expect.arrayContaining([
					...[
						{ mappingId: "mapping-1", usedMode: "credits", logsCount: 8 },
						{ mappingId: "mapping-1", usedMode: "api-keys", logsCount: 7 },
						{ mappingId: "mapping-1", usedMode: "unknown", logsCount: 11 },
						{
							mappingId: "mapping-regional",
							usedMode: "credits",
							logsCount: 13,
						},
					].map((row) => ({ ...row, modelId: "gpt-4", providerId: "openai" })),
					{
						mappingId: "mapping-2",
						modelId: "claude-3-5-sonnet",
						providerId: "anthropic",
						usedMode: "credits",
						logsCount: 17,
					},
				]),
			);

			await calculateAggregatedStatistics();
			const mappings = await db
				.select({
					id: modelProviderMapping.id,
					logsCount: modelProviderMapping.logsCount,
				})
				.from(modelProviderMapping)
				.orderBy(modelProviderMapping.id);
			expect(mappings).toEqual([
				// Credits only: api-keys (BYOK) and unknown rows are left out.
				{ id: "mapping-1", logsCount: 8 },
				{ id: "mapping-regional", logsCount: 13 },
			]);
			const [archivedModel] = await db
				.select()
				.from(model)
				.where(eq(model.id, "claude-3-5-sonnet"));
			expect(archivedModel.logsCount).toBe(17);
		});

		it("rolls up an hour whose latency totals exceed the int range", async () => {
			const minuteTotals = {
				logsCount: 1000,
				totalDuration: 1_500_000_000,
				totalTimeToFirstToken: 1_500_000_000,
				totalTimeToFirstReasoningToken: 1_500_000_000,
			};
			const minutes = [300_000, 600_000].map(
				(offsetMs) => new Date(currentHour.getTime() + offsetMs),
			);
			await db.insert(modelProviderMappingHistory).values(
				minutes.map((minuteTimestamp) => ({
					modelProviderMappingId: "mapping-1",
					modelId: "gpt-4",
					providerId: "openai",
					usedMode: "credits" as const,
					minuteTimestamp,
					...minuteTotals,
				})),
			);
			await db.insert(modelHistory).values(
				minutes.map((minuteTimestamp) => ({
					modelId: "gpt-4",
					usedMode: "credits" as const,
					minuteTimestamp,
					...minuteTotals,
				})),
			);

			await calculateHourlyHistory();

			const expected = {
				totalDuration: 3_000_000_000,
				totalTimeToFirstToken: 3_000_000_000,
				totalTimeToFirstReasoningToken: 3_000_000_000,
			};
			const [mappingRow] = await db
				.select()
				.from(modelProviderMappingHistoryHourly);
			expect(mappingRow).toMatchObject(expected);
			const [modelRow] = await db.select().from(modelHistoryHourly);
			expect(modelRow).toMatchObject(expected);
		});

		it("should roll up minute history into hourly summaries", async () => {
			await db.insert(modelHistory).values([
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
					logsCount: 10,
					errorsCount: 1,
					cachedCount: 2,
					totalOutputTokens: 100,
					totalDuration: 1000,
					totalInputCost: 0.2,
					totalOutputCost: 0.4,
					totalCachedInputCost: 0.05,
				},
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T12:15:00.000Z"),
					logsCount: 5,
					errorsCount: 0,
					cachedCount: 1,
					totalOutputTokens: 50,
					totalDuration: 500,
					totalInputCost: 0.1,
					totalOutputCost: 0.2,
					totalCachedInputCost: 0.025,
				},
				// Previous hour entry should roll up into the 11:00 bucket
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T11:30:00.000Z"),
					logsCount: 7,
					errorsCount: 2,
					cachedCount: 0,
					totalOutputTokens: 70,
					totalDuration: 700,
				},
			]);

			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
					logsCount: 10,
					errorsCount: 1,
					cachedCount: 2,
					totalOutputTokens: 100,
					totalDuration: 1000,
				},
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: new Date("2024-01-01T12:15:00.000Z"),
					logsCount: 5,
					errorsCount: 0,
					cachedCount: 1,
					totalOutputTokens: 50,
					totalDuration: 500,
				},
			]);

			await calculateHourlyHistory();

			const modelHourly = await db.select().from(modelHistoryHourly);
			const gptCurrent = modelHourly.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.hourTimestamp.getTime() === currentHour.getTime(),
			);
			expect(gptCurrent?.logsCount).toBe(15);
			expect(gptCurrent?.errorsCount).toBe(1);
			expect(gptCurrent?.cachedCount).toBe(3);
			expect(gptCurrent?.totalOutputTokens).toBe(150);
			expect(gptCurrent?.totalDuration).toBe(1500);
			expect(gptCurrent?.totalInputCost).toBeCloseTo(0.3);
			expect(gptCurrent?.totalOutputCost).toBeCloseTo(0.6);
			expect(gptCurrent?.totalCachedInputCost).toBeCloseTo(0.075);

			const gptPrevious = modelHourly.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.hourTimestamp.getTime() === previousHour.getTime(),
			);
			expect(gptPrevious?.logsCount).toBe(7);
			expect(gptPrevious?.errorsCount).toBe(2);

			const mappingHourly = await db
				.select()
				.from(modelProviderMappingHistoryHourly);
			const mappingCurrent = mappingHourly.find(
				(r) =>
					r.modelProviderMappingId === "mapping-1" &&
					r.hourTimestamp.getTime() === currentHour.getTime(),
			);
			expect(mappingCurrent?.modelId).toBe("gpt-4");
			expect(mappingCurrent?.providerId).toBe("openai");
			expect(mappingCurrent?.logsCount).toBe(15);
			expect(mappingCurrent?.cachedCount).toBe(3);
			expect(mappingCurrent?.totalOutputTokens).toBe(150);
		});

		it("should overwrite existing hourly rows rather than accumulate", async () => {
			// Pre-existing hourly row with stale values
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: currentHour,
				logsCount: 999,
				errorsCount: 999,
			});

			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
				logsCount: 4,
				errorsCount: 1,
			});

			await calculateHourlyHistory();

			const modelHourly = await db.select().from(modelHistoryHourly);
			const gptCurrent = modelHourly.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.hourTimestamp.getTime() === currentHour.getTime(),
			);
			// Recomputed from minute data, not added to the stale 999
			expect(gptCurrent?.logsCount).toBe(4);
			expect(gptCurrent?.errorsCount).toBe(1);
		});

		it("removes stale blended rows after per-mode rollup", async () => {
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: currentHour,
				logsCount: 999,
			});
			await db.insert(modelProviderMappingHistoryHourly).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				hourTimestamp: currentHour,
				logsCount: 999,
			});
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				usedMode: "credits",
				minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
				logsCount: 4,
			});
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				usedMode: "credits",
				minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
				logsCount: 4,
			});

			await calculateHourlyHistory();

			const modelRows = await db
				.select()
				.from(modelHistoryHourly)
				.where(eq(modelHistoryHourly.hourTimestamp, currentHour));
			expect(
				modelRows.map((row) => ({
					mode: row.usedMode,
					requests: row.logsCount,
				})),
			).toEqual([{ mode: "credits", requests: 4 }]);

			const mappingRows = await db
				.select()
				.from(modelProviderMappingHistoryHourly)
				.where(
					eq(modelProviderMappingHistoryHourly.hourTimestamp, currentHour),
				);
			expect(
				mappingRows.map((row) => ({
					mode: row.usedMode,
					requests: row.logsCount,
				})),
			).toEqual([{ mode: "credits", requests: 4 }]);
		});

		it("should roll up token totals exceeding the 32-bit integer range", async () => {
			// Each minute fits in a 32-bit int, but the hourly sum (4e9) exceeds
			// 2,147,483,647, which would throw if the rollup narrowed tokens to int.
			const minuteTokens = 2_000_000_000;
			const hourTokens = minuteTokens * 2;

			await db.insert(modelHistory).values([
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
					logsCount: 1,
					totalInputTokens: minuteTokens,
					totalOutputTokens: minuteTokens,
					totalTokens: minuteTokens,
					totalReasoningTokens: minuteTokens,
					totalCachedTokens: minuteTokens,
				},
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T12:15:00.000Z"),
					logsCount: 1,
					totalInputTokens: minuteTokens,
					totalOutputTokens: minuteTokens,
					totalTokens: minuteTokens,
					totalReasoningTokens: minuteTokens,
					totalCachedTokens: minuteTokens,
				},
			]);

			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: new Date("2024-01-01T12:05:00.000Z"),
					logsCount: 1,
					totalInputTokens: minuteTokens,
					totalOutputTokens: minuteTokens,
					totalTokens: minuteTokens,
					totalReasoningTokens: minuteTokens,
					totalCachedTokens: minuteTokens,
				},
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: new Date("2024-01-01T12:15:00.000Z"),
					logsCount: 1,
					totalInputTokens: minuteTokens,
					totalOutputTokens: minuteTokens,
					totalTokens: minuteTokens,
					totalReasoningTokens: minuteTokens,
					totalCachedTokens: minuteTokens,
				},
			]);

			await calculateHourlyHistory();

			const modelHourly = await db.select().from(modelHistoryHourly);
			const gptCurrent = modelHourly.find(
				(r) =>
					r.modelId === "gpt-4" &&
					r.hourTimestamp.getTime() === currentHour.getTime(),
			);
			expect(gptCurrent?.totalInputTokens).toBe(hourTokens);
			expect(gptCurrent?.totalOutputTokens).toBe(hourTokens);
			expect(gptCurrent?.totalTokens).toBe(hourTokens);
			expect(gptCurrent?.totalReasoningTokens).toBe(hourTokens);
			expect(gptCurrent?.totalCachedTokens).toBe(hourTokens);

			const mappingHourly = await db
				.select()
				.from(modelProviderMappingHistoryHourly);
			const mappingCurrent = mappingHourly.find(
				(r) =>
					r.modelProviderMappingId === "mapping-1" &&
					r.hourTimestamp.getTime() === currentHour.getTime(),
			);
			expect(mappingCurrent?.totalTokens).toBe(hourTokens);
			expect(mappingCurrent?.totalInputTokens).toBe(hourTokens);
		});
	});

	describe("backfillHourlyHistoryIfNeeded", () => {
		it("uses saved minute counters without rebuilding expired routing", async () => {
			vi.spyOn(logRetention, "getLogRetentionCutoff").mockReturnValue(
				new Date("2024-01-01T11:00:00Z"),
			);
			const minuteTimestamp = new Date("2024-01-01T10:30:00Z");
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp,
				logsCount: 1,
				serviceTierImplicitCount: 1,
			});
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp,
				logsCount: 1,
				serviceTierImplicitCount: 1,
			});
			await db.insert(log).values({
				id: "expired-routing-log",
				requestId: "expired-routing-request",
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				createdAt: minuteTimestamp,
				duration: 100,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				mode: "credits",
				usedMode: "credits",
				requestedServiceTier: "flex",
				routingMetadata: null,
				dataRetentionCleanedUp: true,
			});

			await backfillHourlyHistoryIfNeeded();

			for (const table of [
				modelHistoryHourly,
				modelProviderMappingHistoryHourly,
			]) {
				const rows = await db.select().from(table);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					logsCount: 1,
					serviceTierImplicitCount: 1,
					serviceTierExplicitCount: 0,
				});
			}
			expect(await db.select().from(routingElectionHourly)).toEqual([]);
		});

		it("should backfill from the earliest minute entry when hourly is empty", async () => {
			// mockDate 12:30Z → previous complete hour is 11:00; current hour 12:00
			// is in progress and must NOT be produced by backfill.
			await db.insert(modelHistory).values([
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T10:30:00.000Z"),
					logsCount: 3,
				},
				{
					modelId: "gpt-4",
					minuteTimestamp: new Date("2024-01-01T11:30:00.000Z"),
					logsCount: 7,
				},
			]);
			await db.insert(modelProviderMappingHistory).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: new Date("2024-01-01T10:30:00.000Z"),
					logsCount: 3,
				},
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: new Date("2024-01-01T11:30:00.000Z"),
					logsCount: 7,
				},
			]);

			await backfillHourlyHistoryIfNeeded();

			const modelHourly = await db.select().from(modelHistoryHourly);
			const hours = modelHourly
				.map((r) => r.hourTimestamp.getTime())
				.sort((a, b) => a - b);
			expect(new Set(hours).size).toBe(2);
			expect(hours[0]).toBe(new Date("2024-01-01T10:00:00.000Z").getTime());
			expect(hours[1]).toBe(new Date("2024-01-01T11:00:00.000Z").getTime());

			const tenHour = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T10:00:00.000Z").getTime(),
			);
			expect(tenHour?.logsCount).toBe(3);
			const elevenHour = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T11:00:00.000Z").getTime(),
			);
			expect(elevenHour?.logsCount).toBe(7);

			// Current (in-progress) hour must not be backfilled
			const currentHourRow = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T12:00:00.000Z").getTime(),
			);
			expect(currentHourRow).toBeUndefined();
		});

		it("backfills missing routing hours and preserves settled hours", async () => {
			const hours = [
				new Date("2024-01-01T10:00:00.000Z"),
				new Date("2024-01-01T11:00:00.000Z"),
			];
			for (const hourTimestamp of hours) {
				const minuteTimestamp = new Date(hourTimestamp);
				minuteTimestamp.setUTCMinutes(30);
				const mapping = {
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
				};
				await db.insert(modelHistory).values({
					modelId: mapping.modelId,
					minuteTimestamp,
					logsCount: 1,
				});
				await db.insert(modelProviderMappingHistory).values({
					...mapping,
					minuteTimestamp,
					logsCount: 1,
				});
				await db.insert(modelHistoryHourly).values({
					modelId: mapping.modelId,
					hourTimestamp,
					logsCount: 99,
				});
				await db.insert(modelProviderMappingHistoryHourly).values({
					...mapping,
					hourTimestamp,
					logsCount: 99,
				});
				await db.insert(log).values({
					requestId: `routing-backfill-${hourTimestamp.getUTCHours()}`,
					organizationId: "org-1",
					projectId: "proj-1",
					apiKeyId: "key-1",
					createdAt: minuteTimestamp,
					duration: 100,
					requestedModel: "gpt-4",
					usedModel: "openai/gpt-4",
					usedProvider: "openai",
					responseSize: 0,
					mode: "credits",
					usedMode: "credits",
				});
			}
			await db.insert(routingElectionHourly).values({
				hourTimestamp: hours[1],
				modelId: "gpt-4",
				providerId: "openai",
				selectionReason: "unknown",
				requestCount: 99,
				candidateCount: 0,
			});

			await backfillHourlyHistoryIfNeeded();

			for (const table of [
				modelHistoryHourly,
				modelProviderMappingHistoryHourly,
			]) {
				const rows = await db.select().from(table).orderBy(table.hourTimestamp);
				expect(rows.map((row) => row.logsCount)).toEqual([99, 99]);
			}
			const elections = await db
				.select()
				.from(routingElectionHourly)
				.orderBy(routingElectionHourly.hourTimestamp);
			expect(elections.map((row) => row.requestCount)).toEqual([1, 99]);
			expect(elections.map((row) => row.hourTimestamp)).toEqual(hours);
		});

		it("should resume from the shared latest hour when both tables are populated", async () => {
			// Both summary tables already finalized hour 10:00 (no minute data there,
			// so the overlap re-run must leave the row untouched).
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: new Date("2024-01-01T10:00:00.000Z"),
				logsCount: 99,
			});
			await db.insert(modelProviderMappingHistoryHourly).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				hourTimestamp: new Date("2024-01-01T10:00:00.000Z"),
				logsCount: 99,
			});

			// Minute data only in the 11:00 hour
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T11:30:00.000Z"),
				logsCount: 7,
			});

			await backfillHourlyHistoryIfNeeded();

			const modelHourly = await db.select().from(modelHistoryHourly);
			// Existing 10:00 row preserved (no minute data to recompute it from)
			const tenHour = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T10:00:00.000Z").getTime(),
			);
			expect(tenHour?.logsCount).toBe(99);
			const elevenHour = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T11:00:00.000Z").getTime(),
			);
			expect(elevenHour?.logsCount).toBe(7);
		});

		it("should fill an older gap even when a recent hour is already present", async () => {
			// Minute data spans hours 9, 10, 11 in both tables.
			for (const [minute, logsCount] of [
				[new Date("2024-01-01T09:30:00.000Z"), 2],
				[new Date("2024-01-01T10:30:00.000Z"), 3],
				[new Date("2024-01-01T11:30:00.000Z"), 7],
			] as const) {
				await db.insert(modelHistory).values({
					modelId: "gpt-4",
					minuteTimestamp: minute,
					logsCount,
				});
				await db.insert(modelProviderMappingHistory).values({
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: minute,
					logsCount,
				});
			}

			// The live minutely loop already wrote only the most recent completed
			// hour (11:00); hours 9 and 10 are an unfilled gap behind it.
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: new Date("2024-01-01T11:00:00.000Z"),
				logsCount: 999,
			});
			await db.insert(modelProviderMappingHistoryHourly).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				hourTimestamp: new Date("2024-01-01T11:00:00.000Z"),
				logsCount: 999,
			});

			await backfillHourlyHistoryIfNeeded();

			const modelHourly = await db.select().from(modelHistoryHourly);
			// The older gap (9:00, 10:00) must be filled...
			expect(
				modelHourly.find(
					(r) =>
						r.hourTimestamp.getTime() ===
						new Date("2024-01-01T09:00:00.000Z").getTime(),
				)?.logsCount,
			).toBe(2);
			expect(
				modelHourly.find(
					(r) =>
						r.hourTimestamp.getTime() ===
						new Date("2024-01-01T10:00:00.000Z").getTime(),
				)?.logsCount,
			).toBe(3);
			// ...while the already-present recent hour is left untouched.
			expect(
				modelHourly.find(
					(r) =>
						r.hourTimestamp.getTime() ===
						new Date("2024-01-01T11:00:00.000Z").getTime(),
				)?.logsCount,
			).toBe(999);
		});

		it("should heal a table left behind by a partial write", async () => {
			// Minute data exists in both tables for hours 10 and 11.
			for (const minute of [
				new Date("2024-01-01T10:30:00.000Z"),
				new Date("2024-01-01T11:30:00.000Z"),
			]) {
				const logsCount = minute.getUTCHours() === 10 ? 3 : 7;
				await db.insert(modelHistory).values({
					modelId: "gpt-4",
					minuteTimestamp: minute,
					logsCount,
				});
				await db.insert(modelProviderMappingHistory).values({
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					minuteTimestamp: minute,
					logsCount,
				});
			}

			// Simulate a crash after the mapping rollup wrote hours 10 and 11 but
			// before the model rollup got past hour 10: the model table is behind.
			await db.insert(modelProviderMappingHistoryHourly).values([
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					hourTimestamp: new Date("2024-01-01T10:00:00.000Z"),
					logsCount: 3,
				},
				{
					modelId: "gpt-4",
					providerId: "openai",
					modelProviderMappingId: "mapping-1",
					hourTimestamp: new Date("2024-01-01T11:00:00.000Z"),
					logsCount: 7,
				},
			]);
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: new Date("2024-01-01T10:00:00.000Z"),
				logsCount: 3,
			});

			await backfillHourlyHistoryIfNeeded();

			// max() would resume at 12:00 and skip the gap; min() heals it.
			const modelHourly = await db.select().from(modelHistoryHourly);
			const elevenHour = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T11:00:00.000Z").getTime(),
			);
			expect(elevenHour?.logsCount).toBe(7);
		});

		it("should ignore the live current-hour row and still backfill older history", async () => {
			// Older minute history that pre-dates the deploy (hour 10:00).
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T10:30:00.000Z"),
				logsCount: 4,
			});
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp: new Date("2024-01-01T10:30:00.000Z"),
				logsCount: 4,
			});

			// The minutely loop already wrote the in-progress current hour (12:00)
			// into both tables before this backfill runs.
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: new Date("2024-01-01T12:00:00.000Z"),
				logsCount: 1,
			});
			await db.insert(modelProviderMappingHistoryHourly).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				hourTimestamp: new Date("2024-01-01T12:00:00.000Z"),
				logsCount: 1,
			});

			await backfillHourlyHistoryIfNeeded();

			// The live 12:00 row must NOT be treated as "up to date": the 10:00
			// history has to be rolled up.
			const modelHourly = await db.select().from(modelHistoryHourly);
			const tenHour = modelHourly.find(
				(r) =>
					r.hourTimestamp.getTime() ===
					new Date("2024-01-01T10:00:00.000Z").getTime(),
			);
			expect(tenHour?.logsCount).toBe(4);
		});

		it("should not backfill when hourly history is up to date", async () => {
			// Both tables already hold the current (in-progress) hour 12:00, so the
			// previous complete hour 11:00 is covered and there is nothing to do.
			await db.insert(modelHistoryHourly).values({
				modelId: "gpt-4",
				hourTimestamp: new Date("2024-01-01T12:00:00.000Z"),
				logsCount: 5,
			});
			await db.insert(modelProviderMappingHistoryHourly).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				hourTimestamp: new Date("2024-01-01T12:00:00.000Z"),
				logsCount: 5,
			});

			await backfillHourlyHistoryIfNeeded();

			const modelHourly = await db.select().from(modelHistoryHourly);
			expect(modelHourly).toHaveLength(1);
			expect(modelHourly[0]?.logsCount).toBe(5);
		});

		it("should do nothing when no minute history exists", async () => {
			await backfillHourlyHistoryIfNeeded();

			const modelHourly = await db.select().from(modelHistoryHourly);
			const mappingHourly = await db
				.select()
				.from(modelProviderMappingHistoryHourly);
			expect(modelHourly).toHaveLength(0);
			expect(mappingHourly).toHaveLength(0);
		});
	});

	describe("calculateCurrentMinuteHistory", () => {
		type MinuteTable = typeof modelHistory | typeof modelProviderMappingHistory;
		const insertLog = (id: string, createdAt: Date) =>
			db.insert(log).values({
				id,
				requestId: `req-${id}`,
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
				usedMode: "credits",
				createdAt,
			});
		const currentMinute = new Date("2024-01-01T12:30:00.000Z");
		const readMinute = (table: MinuteTable) =>
			db
				.select({
					modelId: table.modelId,
					usedMode: table.usedMode,
					logsCount: table.logsCount,
				})
				.from(table)
				.where(eq(table.minuteTimestamp, currentMinute))
				.orderBy(table.modelId, table.usedMode);
		const tamper = (table: MinuteTable) =>
			db
				.update(table)
				.set({ logsCount: 99 })
				.where(
					and(
						eq(table.minuteTimestamp, currentMinute),
						eq(table.modelId, "gpt-4"),
						eq(table.usedMode, "api-keys"),
					),
				);
		const tamperedCount = async (table: MinuteTable) =>
			(await readMinute(table)).find(
				(row) => row.modelId === "gpt-4" && row.usedMode === "api-keys",
			)!.logsCount;

		it("skips rows unchanged since its last tick and writes the ones that moved", async () => {
			await insertLog("log-1", new Date("2024-01-01T12:30:10.000Z"));
			await insertLog("idle-mode-log", currentMinute);
			await db
				.update(log)
				.set({ usedMode: "api-keys" })
				.where(eq(log.id, "idle-mode-log"));
			await calculateCurrentMinuteHistory();
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				const rows = await readMinute(table);
				expect(rows).toHaveLength(2);
				expect(
					rows.find(
						(row) => row.modelId === "gpt-4" && row.usedMode === "credits",
					)!.logsCount,
				).toBe(1);
			}

			// A row this process already wrote is not resent while its computed
			// metrics are unchanged, so an out-of-band edit survives the next tick…
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				await tamper(table);
			}
			await calculateCurrentMinuteHistory();
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				expect(await tamperedCount(table)).toBe(99);
			}

			// …while rows whose metrics did change are written.
			await insertLog("log-2", new Date("2024-01-01T12:30:20.000Z"));
			await calculateCurrentMinuteHistory();
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				const rows = await readMinute(table);
				expect(
					rows.find(
						(row) => row.modelId === "gpt-4" && row.usedMode === "credits",
					)!.logsCount,
				).toBe(2);
				expect(await tamperedCount(table)).toBe(99);
			}

			// The once-per-minute pass bypasses the cache and restores the row.
			vi.setSystemTime(new Date("2024-01-01T12:31:00.000Z"));
			await calculateMinutelyHistory();
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				expect(await tamperedCount(table)).toBe(1);
			}
		});

		it("writes every row again after the cache is reset", async () => {
			await insertLog("idle-mode-log", currentMinute);
			await db
				.update(log)
				.set({ usedMode: "api-keys" })
				.where(eq(log.id, "idle-mode-log"));
			await calculateCurrentMinuteHistory();
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				await tamper(table);
			}
			resetMinuteWriteCache();
			await calculateCurrentMinuteHistory();
			for (const table of [modelHistory, modelProviderMappingHistory]) {
				expect(await tamperedCount(table)).toBe(1);
			}
		});
	});

	describe("current-hour diagnostics throttle", () => {
		it("re-runs the log-backed diagnostics for the in-progress hour only on the interval", async () => {
			await db.insert(log).values({
				id: "log-1",
				requestId: "req-1",
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
				usedMode: "credits",
				createdAt: new Date("2024-01-01T12:29:00.000Z"),
				routingMetadata: {
					selectionReason: "weighted-score",
					availableProviders: ["openai", "anthropic"],
				},
			});
			const elections = () => db.select().from(routingElectionHourly);

			await calculateMinutelyHistory();
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(1);

			// Within the interval the usage rollups still refresh, the diagnostics
			// do not.
			await db.delete(routingElectionHourly);
			vi.setSystemTime(new Date("2024-01-01T12:31:00.000Z"));
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(0);
			expect(
				await db.select().from(modelProviderMappingHistoryHourly),
			).not.toHaveLength(0);

			vi.setSystemTime(new Date("2024-01-01T12:35:00.000Z"));
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(1);
		});

		const insertRoutedLog = (id: string, createdAt: Date) =>
			db.insert(log).values({
				id,
				requestId: `req-${id}`,
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
				usedMode: "credits",
				createdAt,
				routingMetadata: {
					selectionReason: "weighted-score",
					availableProviders: ["openai", "anthropic"],
				},
			});

		it("honours a recent refresh persisted by another process", async () => {
			await insertRoutedLog("log-1", new Date("2024-01-01T12:29:00.000Z"));
			const currentHour = new Date("2024-01-01T12:00:00.000Z");
			const refreshedAt = new Date("2024-01-01T12:28:00.000Z");
			await db.insert(aggregationProgress).values([
				{ job: "routing", bucketTimestamp: currentHour, refreshedAt },
				{ job: "content-filter", bucketTimestamp: currentHour, refreshedAt },
			]);
			const elections = () => db.select().from(routingElectionHourly);

			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(0);

			vi.setSystemTime(new Date("2024-01-01T12:33:00.000Z"));
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(1);
		});

		it("runs the closed hour's diagnostics once, after it settles", async () => {
			const previousHour = new Date("2024-01-01T11:00:00.000Z");
			await insertRoutedLog("log-1", new Date("2024-01-01T11:50:00.000Z"));
			const elections = () =>
				db
					.select()
					.from(routingElectionHourly)
					.where(eq(routingElectionHourly.hourTimestamp, previousHour));
			const diagnosticsProgress = () =>
				db
					.select()
					.from(aggregationProgress)
					.where(
						and(
							eq(aggregationProgress.bucketTimestamp, previousHour),
							inArray(aggregationProgress.job, ["routing", "content-filter"]),
						),
					);

			vi.setSystemTime(new Date("2024-01-01T12:02:00.000Z"));
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(0);
			expect(await diagnosticsProgress()).toHaveLength(0);

			vi.setSystemTime(new Date("2024-01-01T12:05:00.000Z"));
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(1);
			const progress = await diagnosticsProgress();
			expect(progress).toHaveLength(2);
			expect(progress.every((row) => row.finalizedAt !== null)).toBe(true);

			await db.delete(routingElectionHourly);
			vi.setSystemTime(new Date("2024-01-01T12:06:00.000Z"));
			await calculateHourlyHistory();
			expect(await elections()).toHaveLength(0);
		});
	});

	describe("calculateAggregatedStatistics row churn", () => {
		const versions = async () => ({
			models: await db
				.select({ id: model.id, xmin: sql<string>`xmin::text` })
				.from(model)
				.orderBy(model.id),
			mappings: await db
				.select({ id: modelProviderMapping.id, xmin: sql<string>`xmin::text` })
				.from(modelProviderMapping)
				.orderBy(modelProviderMapping.id),
		});

		it("leaves model and mapping rows untouched while their counters are unchanged", async () => {
			await db.insert(log).values({
				id: "log-1",
				requestId: "req-1",
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
				usedMode: "credits",
				createdAt: new Date("2024-01-01T12:29:00.000Z"),
			});
			await calculateMinutelyHistory();
			await calculateAggregatedStatistics();
			const first = await versions();
			expect(
				(await db.select().from(model).where(eq(model.id, "gpt-4")))[0]!
					.logsCount,
			).toBe(1);

			await calculateAggregatedStatistics();
			expect(await versions()).toEqual(first);

			await db.insert(log).values({
				id: "log-2",
				requestId: "req-2",
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 1000,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				responseSize: 100,
				mode: "credits",
				usedMode: "credits",
				createdAt: new Date("2024-01-01T12:29:30.000Z"),
			});
			await calculateMinutelyHistory();
			await calculateAggregatedStatistics();
			const second = await versions();
			const changed = (
				rows: { id: string; xmin: string }[],
				before: { id: string; xmin: string }[],
			) =>
				rows
					.filter(
						(row) => row.xmin !== before.find((b) => b.id === row.id)!.xmin,
					)
					.map((row) => row.id);
			expect(changed(second.models, first.models)).toEqual(["gpt-4"]);
			expect(changed(second.mappings, first.mappings)).toEqual(["mapping-1"]);
		});
	});
	describe("sparse recovery", () => {
		const insertRequest = (id: string, createdAt: Date) =>
			db.insert(log).values({
				id,
				requestId: id,
				organizationId: "org-1",
				projectId: "proj-1",
				apiKeyId: "key-1",
				duration: 0,
				responseSize: 0,
				requestedModel: "gpt-4",
				usedModel: "openai/gpt-4",
				usedProvider: "openai",
				mode: "credits",
				usedMode: "credits",
				createdAt,
			});

		it("does not repeat first-write cleanup on empty incremental ticks", async () => {
			const deletes = vi.spyOn(db, "delete");
			await calculateCurrentMinuteHistory();
			const first = deletes.mock.calls.length;
			expect(first).toBeGreaterThan(0);
			await calculateCurrentMinuteHistory();
			expect(deletes.mock.calls).toHaveLength(first);
		});

		it("repairs hourly summaries after live and recovery work overlap", async () => {
			await db.insert(aggregationProgress).values({
				job: "minute-usage",
				bucketTimestamp: new Date("2024-01-01T11:59:00Z"),
			});
			await insertRequest("overlap", new Date("2024-01-01T11:59:00Z"));
			await Promise.all([backfillHistoryIfNeeded(), calculateHourlyHistory()]);
			await backfillHourlyHistoryIfNeeded();
			for (const table of [
				modelHistoryHourly,
				modelProviderMappingHistoryHourly,
			]) {
				const rows = await db.select().from(table);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					logsCount: 1,
					hourTimestamp: new Date("2024-01-01T11:00:00Z"),
				});
			}
		});

		it("repairs partial hourly writes even when one summary already exists", async () => {
			const minuteTimestamp = new Date("2024-01-01T11:30:00Z");
			await db
				.insert(modelHistory)
				.values({ modelId: "gpt-4", minuteTimestamp, logsCount: 3 });
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp,
				logsCount: 3,
			});
			await db.execute(
				sql`create function fail_hour_history() returns trigger language plpgsql as $$ begin raise exception 'test hourly write failure'; end $$`,
			);
			await db.execute(
				sql`create trigger fail_hour_history before insert on model_history_hourly for each statement execute function fail_hour_history()`,
			);
			try {
				await expect(backfillHourlyHistoryIfNeeded()).rejects.toThrow();
				expect(
					await db.select().from(modelProviderMappingHistoryHourly),
				).toHaveLength(1);
				expect((await db.select().from(aggregationProgress))[0]).toMatchObject({
					job: "hourly-usage",
					finalizedAt: null,
					refreshedAt: null,
				});
			} finally {
				await db.execute(
					sql`drop trigger fail_hour_history on model_history_hourly`,
				);
				await db.execute(sql`drop function fail_hour_history()`);
			}
			await backfillHourlyHistoryIfNeeded();
			expect((await db.select().from(modelHistoryHourly))[0].logsCount).toBe(3);
		});

		it("continues capped recovery past finalized empty buckets", async () => {
			expect(await backfillHistoryIfNeeded(2)).toBe(false);
			expect(await backfillHistoryIfNeeded(2)).toBe(false);
			expect(await backfillHistoryIfNeeded(2)).toBe(true);
			expect(
				(await db.select().from(aggregationProgress)).filter(
					(row) => row.finalizedAt,
				),
			).toHaveLength(5);
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T09:30:00Z"),
			});
			expect(await backfillHourlyHistoryIfNeeded(1)).toBe(false);
			expect(await backfillHourlyHistoryIfNeeded(1)).toBe(false);
			expect(await backfillHourlyHistoryIfNeeded(1)).toBe(true);
			expect(
				(await db.select().from(aggregationProgress)).filter(
					(row) => row.job === "hourly-usage" && row.finalizedAt,
				),
			).toHaveLength(3);
		});

		it.each(["model", "mapping"])(
			"keeps finalized %s-only totals across partial-hour retention",
			async (kind) => {
				const cutoff = getModelHistoryRetentionCutoff();
				const hour = new Date(cutoff);
				hour.setUTCMinutes(0, 0, 0);
				const minuteTimestamp = new Date(cutoff.getTime() + 60_000);
				if (kind === "model") {
					await db
						.insert(modelHistory)
						.values({ modelId: "gpt-4", minuteTimestamp, logsCount: 1 });
					await db
						.insert(modelHistoryHourly)
						.values({ modelId: "gpt-4", hourTimestamp: hour, logsCount: 100 });
				} else {
					const labels = {
						modelId: "gpt-4",
						providerId: "openai",
						modelProviderMappingId: "mapping-1",
					};
					await db
						.insert(modelProviderMappingHistory)
						.values({ ...labels, minuteTimestamp, logsCount: 1 });
					await db
						.insert(modelProviderMappingHistoryHourly)
						.values({ ...labels, hourTimestamp: hour, logsCount: 100 });
				}
				await db.insert(aggregationProgress).values({
					job: "hourly-usage",
					bucketTimestamp: hour,
					refreshedAt: mockDate,
					finalizedAt: mockDate,
				});
				const table =
					kind === "model"
						? modelHistoryHourly
						: modelProviderMappingHistoryHourly;
				for (let attempt = 0; attempt < 2; attempt++) {
					await backfillHourlyHistoryIfNeeded(1);
					expect(
						await db.select().from(table).where(eq(table.hourTimestamp, hour)),
					).toEqual([expect.objectContaining({ logsCount: 100 })]);
				}
			},
		);

		it("prioritizes missing usage over failed diagnostics within the cap", async () => {
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T10:30:00Z"),
			});
			await db.insert(aggregationProgress).values({
				job: "hourly-usage",
				bucketTimestamp: new Date("2024-01-01T10:00:00Z"),
				refreshedAt: mockDate,
				finalizedAt: mockDate,
			});
			vi.spyOn(
				routingTelemetry,
				"calculateRoutingTelemetryForHour",
			).mockRejectedValue(new Error("diagnostic failure"));

			expect(await backfillHourlyHistoryIfNeeded(1)).toBe(false);
			expect(
				(await db.select().from(aggregationProgress)).find(
					(row) =>
						row.job === "hourly-usage" &&
						row.bucketTimestamp.getTime() ===
							new Date("2024-01-01T11:00:00Z").getTime(),
				),
			).toMatchObject({ finalizedAt: mockDate });
		});

		it("removes corrected retry buckets without touching other minutes", async () => {
			const minute = new Date("2024-01-01T12:30:00Z");
			await insertRequest("failed", minute);
			await db.update(log).set({ hasError: true }).where(eq(log.id, "failed"));
			await calculateCurrentMinuteHistory();
			await insertRequest("recovered", new Date("2024-01-01T12:31:00Z"));
			await db
				.update(log)
				.set({ retried: true, retriedByLogId: "recovered" })
				.where(eq(log.id, "failed"));
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T12:28:00Z"),
				logsCount: 0,
			});
			await calculateCurrentMinuteHistory();
			expect(await db.select().from(modelProviderMappingHistory)).toEqual([]);
			const rows = await db.select().from(modelHistory);
			expect(rows).toHaveLength(1);
			expect(rows[0].minuteTimestamp).toEqual(new Date("2024-01-01T12:28:00Z"));
		});

		it("finalizes empty hours once and ignores legacy zero minutes", async () => {
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T10:30:00Z"),
			});
			await db.insert(modelProviderMappingHistory).values({
				modelId: "gpt-4",
				providerId: "openai",
				modelProviderMappingId: "mapping-1",
				minuteTimestamp: new Date("2024-01-01T10:30:00Z"),
			});
			await backfillHourlyHistoryIfNeeded();
			expect(await db.select().from(modelHistoryHourly)).toEqual([]);
			expect(await db.select().from(modelProviderMappingHistoryHourly)).toEqual(
				[],
			);
			const before = await db
				.select()
				.from(aggregationProgress)
				.orderBy(aggregationProgress.job, aggregationProgress.bucketTimestamp);
			expect(before).toHaveLength(6);
			expect(before.every((row) => row.finalizedAt !== null)).toBe(true);
			vi.setSystemTime(new Date("2024-01-01T12:31:00Z"));
			await backfillHourlyHistoryIfNeeded();
			expect(
				await db
					.select()
					.from(aggregationProgress)
					.orderBy(
						aggregationProgress.job,
						aggregationProgress.bucketTimestamp,
					),
			).toEqual(before);
		});

		it("keeps older gaps recoverable when live refresh runs first", async () => {
			await initializeMinuteRecovery();
			await insertRequest("gap-request", new Date("2024-01-01T12:26:00Z"));
			await calculateMinutelyHistory();
			await calculateCurrentMinuteHistory();
			await backfillHistoryIfNeeded();
			const rows = await db.select().from(modelHistory);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				logsCount: 1,
				minuteTimestamp: new Date("2024-01-01T12:26:00Z"),
			});
			const progress = await db
				.select()
				.from(aggregationProgress)
				.where(eq(aggregationProgress.job, "minute-usage"));
			expect(progress.filter((row) => row.finalizedAt)).toHaveLength(5);
		});

		it("repairs a partial minute write before recording success", async () => {
			await insertRequest("partial-request", new Date("2024-01-01T12:29:00Z"));
			await db.execute(
				sql`create function fail_model_history() returns trigger language plpgsql as $$ begin raise exception 'test model write failure'; end $$`,
			);
			await db.execute(
				sql`create trigger fail_model_history before insert on model_history for each statement execute function fail_model_history()`,
			);
			try {
				await expect(calculateMinutelyHistory()).rejects.toThrow();
				expect(
					await db.select().from(modelProviderMappingHistory),
				).toHaveLength(1);
				expect(await db.select().from(modelHistory)).toHaveLength(0);
				const progress = await db.select().from(aggregationProgress);
				expect(
					progress.find((row) => row.job === "minute-usage"),
				).toMatchObject({ refreshedAt: null, finalizedAt: null });
			} finally {
				await db.execute(sql`drop trigger fail_model_history on model_history`);
				await db.execute(sql`drop function fail_model_history()`);
			}
			await backfillHistoryIfNeeded();
			expect(await db.select().from(modelHistory)).toHaveLength(1);
			expect(
				(await db.select().from(aggregationProgress))[0].finalizedAt,
			).not.toBeNull();
		});

		it("retries failed diagnostics independently of empty usage", async () => {
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T11:30:00Z"),
			});
			const routing = vi
				.spyOn(routingTelemetry, "calculateRoutingTelemetryForHour")
				.mockRejectedValueOnce(new Error("diagnostic failure"));
			const content = vi.spyOn(
				contentFilterStats,
				"calculateContentFilterStatsForHour",
			);
			await backfillHourlyHistoryIfNeeded();
			const before = await db.select().from(aggregationProgress);
			expect(
				before.find((row) => row.job === "hourly-usage")?.finalizedAt,
			).not.toBeNull();
			expect(
				before.find((row) => row.job === "routing")?.finalizedAt,
			).toBeNull();
			await backfillHourlyHistoryIfNeeded();
			expect(routing).toHaveBeenCalledTimes(2);
			expect(content).toHaveBeenCalledTimes(1);
			expect(
				(await db.select().from(aggregationProgress)).every(
					(row) => row.finalizedAt !== null,
				),
			).toBe(true);
		});

		it("stops recovery when another replica holds the hour", async () => {
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T11:30:00Z"),
			});
			const guard = vi.fn(async () => false);
			expect(await backfillHourlyHistoryIfNeeded(undefined, guard)).toBe(false);
			expect(guard).toHaveBeenCalledTimes(1);
			expect(
				await db
					.select()
					.from(aggregationProgress)
					.where(eq(aggregationProgress.job, "hourly-usage")),
			).toEqual([]);
		});

		it("leaves an unsettled hour's diagnostics to the minutely pass", async () => {
			vi.setSystemTime(new Date("2024-01-01T12:02:00Z"));
			await db.insert(modelHistory).values({
				modelId: "gpt-4",
				minuteTimestamp: new Date("2024-01-01T11:30:00Z"),
			});
			const routing = vi.spyOn(
				routingTelemetry,
				"calculateRoutingTelemetryForHour",
			);
			const content = vi.spyOn(
				contentFilterStats,
				"calculateContentFilterStatsForHour",
			);
			await backfillHourlyHistoryIfNeeded();
			expect(routing).not.toHaveBeenCalled();
			expect(content).not.toHaveBeenCalled();
		});

		it("resets aged-out catalogue counters without repeating idle updates", async () => {
			await insertRequest("expiring", new Date("2024-01-01T12:29:00Z"));
			await calculateMinutelyHistory();
			await calculateAggregatedStatistics();
			vi.setSystemTime(new Date("2024-01-01T14:30:00Z"));
			await calculateAggregatedStatistics();
			for (const table of [model, modelProviderMapping, provider]) {
				const before = await db
					.select({ count: table.logsCount, xmin: sql<string>`xmin::text` })
					.from(table)
					.orderBy(table.id);
				expect(before.every((row) => row.count === 0)).toBe(true);
				await calculateAggregatedStatistics();
				expect(
					await db
						.select({ count: table.logsCount, xmin: sql<string>`xmin::text` })
						.from(table)
						.orderBy(table.id),
				).toEqual(before);
			}
		});
	});
});
