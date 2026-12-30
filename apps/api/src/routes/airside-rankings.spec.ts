import { afterEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { invalidatePublicResponse } from "@/lib/public-response-cache.js";
import { rankingCacheKey, settledRankingTime } from "@/lib/ranking-history.js";
import { createTestUser } from "@/testing.js";

import {
	db,
	eq,
	inArray,
	sql,
	MAPPING_HISTORY_CUTOVER_SETTING_ID,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

const companyId = "rankings-spec-carrier";
const secondCompanyId = "rankings-spec-second-carrier";
const modelId = "deepseek-v3.2";
const hiddenModel = "gpt-oss-120b";
const providers = [
	"rankings-spec-own",
	"rankings-spec-other",
	"rankings-spec-hidden",
	"rankings-spec-pending",
];
const mappingIds = [
	"rank-own",
	"rank-own-region",
	"rank-other",
	"rank-hidden",
	"rank-pending",
];
const hour = new Date("2026-12-29T23:00:00Z");
const exactHour = new Date("2026-12-30T00:00:00Z");
const path = `/airside/rankings?providerCompanyId=${companyId}&window=60d`;

afterEach(async () => {
	await Promise.all(
		(["24h", "60d", "7d"] as const).map((window) =>
			invalidatePublicResponse(
				rankingCacheKey(
					"airside-rankings:v4",
					window,
					settledRankingTime(new Date()),
				),
			),
		),
	);
	await db
		.delete(tables.aggregationProgress)
		.where(eq(tables.aggregationProgress.job, "hourly-usage"));
	await db
		.delete(tables.modelProviderMappingHistoryHourly)
		.where(
			inArray(
				tables.modelProviderMappingHistoryHourly.modelProviderMappingId,
				mappingIds,
			),
		);
	await db
		.delete(tables.modelHistoryHourly)
		.where(
			inArray(tables.modelHistoryHourly.modelId, [
				modelId,
				hiddenModel,
				"rank-private",
				"auto",
			]),
		);
	await db
		.delete(tables.modelProviderMapping)
		.where(inArray(tables.modelProviderMapping.id, mappingIds));
	await db
		.delete(tables.provider)
		.where(inArray(tables.provider.id, providers));
	await db
		.delete(tables.providerCompany)
		.where(inArray(tables.providerCompany.id, [companyId, secondCompanyId]));
	await db
		.delete(tables.systemSetting)
		.where(eq(tables.systemSetting.id, MAPPING_HISTORY_CUTOVER_SETTING_ID));
	await db
		.update(tables.model)
		.set({ status: "active" })
		.where(eq(tables.model.id, hiddenModel));
	vi.useRealTimers();
});

test("authorizes carrier members and returns only model totals and public provider percentages", async () => {
	vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
	const cookie = await createTestUser();
	await db.insert(tables.providerCompany).values([
		{ id: companyId, name: "Rankings Carrier" },
		{ id: secondCompanyId, name: "Another carrier" },
	]);
	const request = () => app.request(path, { headers: { cookie } });
	expect((await app.request(path)).status).toBe(401);
	expect((await request()).status).toBe(404);
	await db.insert(tables.providerCompanyMember).values({
		providerCompanyId: companyId,
		userId: "test-user-id",
		role: "member",
	});
	const [own, other, hidden, pending] = providers;
	const [claim] = await db
		.insert(tables.providerClaim)
		.values({
			providerCompanyId: companyId,
			providerId: own,
			status: "pending",
			matchedDomain: "example.com",
		})
		.returning();
	expect((await request()).status).toBe(403);
	await db
		.update(tables.providerClaim)
		.set({ status: "active" })
		.where(eq(tables.providerClaim.id, claim.id));
	await db.insert(tables.providerClaim).values([
		{
			providerCompanyId: secondCompanyId,
			providerId: other,
			status: "active",
			matchedDomain: "example.com",
		},
		{
			providerCompanyId: secondCompanyId,
			providerId: pending,
			status: "pending",
			matchedDomain: "example.com",
		},
	]);
	await db
		.insert(tables.provider)
		.values(
			providers.map((id) => ({ id, name: id, description: "Test provider" })),
		);
	await db
		.insert(tables.model)
		.values([
			{ id: modelId, family: "deepseek" },
			{ id: hiddenModel, family: "openai" },
		])
		.onConflictDoNothing();
	await db
		.update(tables.model)
		.set({ status: "inactive" })
		.where(eq(tables.model.id, hiddenModel));
	const [rootId, regionId, otherId, hiddenId, pendingId] = mappingIds;
	await db.insert(tables.modelProviderMapping).values(
		[
			{ id: rootId, providerId: own, region: null, status: "active" },
			{ id: regionId, providerId: own, region: "example", status: "active" },
			{ id: otherId, providerId: other, region: null, status: "active" },
			{ id: hiddenId, providerId: hidden, region: null, status: "inactive" },
			{ id: pendingId, providerId: pending, region: null, status: "active" },
		].map((row) => ({
			...row,
			status: row.status as "active" | "inactive",
			modelId,
			source: "airside" as const,
			externalId: modelId,
		})),
	);
	await db
		.insert(tables.systemSetting)
		.values({
			id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
			enabled: true,
			value: exactHour.toISOString(),
		})
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { value: exactHour.toISOString() },
		});
	await db.insert(tables.modelHistoryHourly).values(
		[modelId, hiddenModel, "rank-private", "auto"].map((id) => ({
			modelId: id,
			hourTimestamp: hour,
			logsCount: 3,
			totalTokens: 1000,
			totalCost: 9,
		})),
	);
	await db.insert(tables.modelProviderMappingHistoryHourly).values(
		[
			{
				modelProviderMappingId: rootId,
				providerId: own,
				totalTokens: 40,
				hourTimestamp: hour,
			},
			{
				modelProviderMappingId: regionId,
				providerId: own,
				totalTokens: 30,
				hourTimestamp: hour,
			},
			{
				modelProviderMappingId: regionId,
				providerId: own,
				totalTokens: 20,
				hourTimestamp: exactHour,
			},
			{
				modelProviderMappingId: otherId,
				providerId: other,
				totalTokens: 30,
				hourTimestamp: hour,
			},
			{
				modelProviderMappingId: hiddenId,
				providerId: hidden,
				totalTokens: 1000,
				hourTimestamp: hour,
			},
			{
				modelProviderMappingId: pendingId,
				providerId: pending,
				totalTokens: 1000,
				hourTimestamp: hour,
			},
		].map((row) => ({ ...row, modelId, logsCount: 3, totalCost: 9 })),
	);
	const response = await request();
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	const data = await response.json();
	expect(data).toEqual({
		window: "60d",
		coverage: { startsAt: hour.toISOString(), startsLate: true, partial: true },
		providerCoverage: {
			startsAt: hour.toISOString(),
			startsLate: true,
			partial: true,
		},
		models: [
			{
				modelId,
				name: expect.any(String),
				totalTokens: 1000,
				offeredByCompany: true,
				providers: [
					{
						providerId: own,
						name: own,
						sharePercent: 67,
						isCompanyProvider: true,
					},
					{
						providerId: other,
						name: other,
						sharePercent: 33,
						isCompanyProvider: false,
					},
				],
			},
		],
	});
	const start = new Date("2026-12-29T12:00:00Z");
	const gap = new Date("2026-12-29T15:00:00Z");
	await db.insert(tables.modelHistoryHourly).values([
		{ modelId, hourTimestamp: start },
		{ modelId, hourTimestamp: gap },
	]);
	await db.insert(tables.modelProviderMappingHistoryHourly).values({
		modelId,
		providerId: own,
		modelProviderMappingId: rootId,
		hourTimestamp: start,
	});
	await db.execute(sql`
		INSERT INTO ${tables.aggregationProgress} (job, bucket_timestamp, finalized_at)
		SELECT 'hourly-usage', hour, hour + interval '1 hour'
		FROM generate_series(${start.toISOString()}::timestamp, '2026-12-30 11:00'::timestamp, interval '1 hour') hours(hour)
		WHERE hour <> ${gap.toISOString()}::timestamp
	`);
	const split = await app.request(path.replace("60d", "24h"), {
		headers: { cookie },
	});
	expect(split.status).toBe(200);
	expect(await split.json()).toMatchObject({
		coverage: {
			startsAt: start.toISOString(),
			startsLate: false,
			partial: false,
		},
		providerCoverage: {
			startsAt: start.toISOString(),
			startsLate: false,
			partial: true,
		},
	});

	await db
		.update(tables.modelProviderMapping)
		.set({ status: "inactive" })
		.where(eq(tables.modelProviderMapping.id, otherId));
	const afterDelist = await (await request()).json();
	expect(afterDelist.models[0].providers).toEqual([
		{ providerId: own, name: own, sharePercent: 100, isCompanyProvider: true },
	]);
	vi.setSystemTime(new Date("2026-12-30T14:05:00Z"));
	const weekly = () =>
		app.request(path.replace("60d", "7d"), { headers: { cookie } });
	const warm = await weekly();
	expect(warm.status).toBe(200);
	const cached = await warm.json();
	expect(cached.models[0]).toMatchObject({ modelId, totalTokens: 1000 });
	const key = rankingCacheKey(
		"airside-rankings:v4",
		"7d",
		settledRankingTime(new Date()),
	);
	const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
	await db.execute(
		sql`ALTER TABLE ${tables.modelProviderMappingHistoryHourly} RENAME TO rankings_outage_mapping_history`,
	);
	try {
		for (const time of ["14:09:59", "14:10:01"]) {
			vi.setSystemTime(new Date(`2026-12-30T${time}Z`));
			const stale = await weekly();
			expect(stale.status).toBe(200);
			expect(await stale.json()).toEqual(cached);
		}
		await vi.waitFor(() =>
			expect(logError).toHaveBeenCalledWith(
				"Public response cache refresh failed",
				expect.any(Error),
				{ key },
			),
		);
	} finally {
		logError.mockRestore();
		await db.execute(
			sql`ALTER TABLE rankings_outage_mapping_history RENAME TO model_provider_mapping_history_hourly`,
		);
	}

	await db
		.update(tables.providerClaim)
		.set({ status: "pending" })
		.where(eq(tables.providerClaim.id, claim.id));
	expect((await request()).status).toBe(403);
});
