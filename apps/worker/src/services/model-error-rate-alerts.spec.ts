import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import {
	db,
	eq,
	MAPPING_HISTORY_CUTOVER_SETTING_ID,
	modelProviderMappingHistory,
	systemSetting,
	tables,
} from "@llmgateway/db";
import {
	DEFAULT_MODEL_ERROR_RATE_ALERT_RULES,
	MODEL_ERROR_RATE_ALERTS_SETTING_ID,
} from "@llmgateway/shared";

import {
	buildAlertPayload,
	checkModelErrorRateAlerts,
	cooldownKey,
	findMappingsOverThreshold,
	queryMappingErrorCounts,
} from "./model-error-rate-alerts.js";

import type { MappingErrorCounts } from "./model-error-rate-alerts.js";
import type { ModelErrorRateAlertRule } from "@llmgateway/shared";

const shortRule = DEFAULT_MODEL_ERROR_RATE_ALERT_RULES[0];

const counts = {
	mappingId: "m1",
	modelId: "gpt-test",
	providerId: "openai",
	region: null,
	logsCount: 100,
	cachedCount: 0,
	clientErrorsCount: 0,
	gatewayErrorsCount: 0,
	upstreamErrorsCount: 0,
	retriedGatewayErrorsCount: 0,
	retriedUpstreamErrorsCount: 0,
};

describe("findMappingsOverThreshold", () => {
	it("makes the same alert decision without idle mappings", () => {
		const active = { ...counts, upstreamErrorsCount: 40 };
		const idle = { ...counts, mappingId: "idle", logsCount: 0 };
		expect(findMappingsOverThreshold(shortRule, [active, idle])).toEqual(
			findMappingsOverThreshold(shortRule, [active]),
		);
	});

	it("flags mappings at or above the threshold with enough traffic", () => {
		const hits = findMappingsOverThreshold(shortRule, [
			{ ...counts, mappingId: "at", upstreamErrorsCount: 30 },
			{ ...counts, mappingId: "below", upstreamErrorsCount: 29 },
			{ ...counts, mappingId: "worse", gatewayErrorsCount: 50 },
		]);
		expect(hits.map((hit) => hit.mappingId)).toEqual(["worse", "at"]);
		expect(hits[1].errorRate).toBe(30);
	});

	it("excludes client errors and skips low-traffic mappings", () => {
		const hits = findMappingsOverThreshold(shortRule, [
			// 25 non-client requests, 10 errors = 40%.
			{
				...counts,
				mappingId: "client-heavy",
				clientErrorsCount: 75,
				upstreamErrorsCount: 10,
			},
			// 19 requests is below minRequests (20).
			{ ...counts, mappingId: "tiny", logsCount: 19, upstreamErrorsCount: 19 },
		]);
		expect(hits.map((hit) => hit.mappingId)).toEqual(["client-heavy"]);
		expect(hits[0].errorRate).toBe(40);
	});

	it("drops retried attempts when the rule excludes them", () => {
		// 40 errors over 100 attempts; 30 of the errors were retried elsewhere.
		const row = {
			...counts,
			upstreamErrorsCount: 30,
			gatewayErrorsCount: 10,
			retriedUpstreamErrorsCount: 25,
			retriedGatewayErrorsCount: 5,
		};
		expect(findMappingsOverThreshold(shortRule, [row])[0]).toMatchObject({
			requestCount: 100,
			errorsCount: 40,
		});
		// 10 unretried errors over 70 remaining attempts is below 30%.
		expect(
			findMappingsOverThreshold({ ...shortRule, includeRetriedErrors: false }, [
				row,
			]),
		).toEqual([]);
		const [hit] = findMappingsOverThreshold(
			{ ...shortRule, includeRetriedErrors: false, errorRatePercent: 10 },
			[row],
		);
		expect(hit).toMatchObject({
			requestCount: 70,
			errorsCount: 10,
			upstreamErrorsCount: 5,
			gatewayErrorsCount: 5,
		});
	});
});

describe("buildAlertPayload", () => {
	it("says how many counted errors the gateway retried elsewhere", () => {
		const row = {
			...counts,
			upstreamErrorsCount: 40,
			retriedUpstreamErrorsCount: 38,
		};
		const [hit] = findMappingsOverThreshold(shortRule, [row]);
		expect(
			buildAlertPayload(shortRule, [hit], undefined).embeds?.[0]?.fields?.[0]
				?.value,
		).toContain("· 38 retried elsewhere");
		const strict = { ...shortRule, includeRetriedErrors: false };
		const [unretried] = findMappingsOverThreshold(
			{ ...strict, errorRatePercent: 1 },
			[row],
		);
		expect(
			buildAlertPayload(strict, [unretried], undefined).embeds?.[0]?.fields?.[0]
				?.value,
		).not.toContain("retried");
	});
});

describe("checkModelErrorRateAlerts", () => {
	const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
	const originalUrl = process.env.MODEL_ERROR_RATE_DISCORD_URL;
	const mappingId = "mer-alert-mapping";
	const providerId = "mer-alert-provider";
	const modelId = "mer-alert-model";

	async function saveSetting(
		enabled: boolean,
		rules: ModelErrorRateAlertRule[] = [shortRule],
	) {
		await db
			.insert(systemSetting)
			.values({
				id: MODEL_ERROR_RATE_ALERTS_SETTING_ID,
				enabled,
				value: JSON.stringify({ enabled, rules }),
			})
			.onConflictDoUpdate({
				target: systemSetting.id,
				set: { enabled, value: JSON.stringify({ enabled, rules }) },
			});
	}

	beforeEach(async () => {
		vi.stubGlobal("fetch", fetchMock);
		process.env.MODEL_ERROR_RATE_DISCORD_URL = "https://discord.test/webhook";
		await db.delete(systemSetting);
		await db.delete(modelProviderMappingHistory);
		await redisClient.del(cooldownKey(shortRule.id, mappingId));
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Alert Provider", description: "Test" })
			.onConflictDoNothing();
		await db
			.insert(tables.model)
			.values({ id: modelId, name: "Alert Model", family: "test" })
			.onConflictDoNothing();
		await db
			.insert(tables.modelProviderMapping)
			.values({ id: mappingId, modelId, providerId, externalId: modelId })
			.onConflictDoNothing();
		const now = new Date();
		now.setSeconds(0, 0);
		await db.insert(modelProviderMappingHistory).values([
			{
				modelId,
				providerId,
				modelProviderMappingId: mappingId,
				usedMode: "credits",
				minuteTimestamp: now,
				logsCount: 40,
				upstreamErrorsCount: 20,
			},
			// BYOK traffic never counts.
			{
				modelId,
				providerId,
				modelProviderMappingId: mappingId,
				usedMode: "api-keys",
				minuteTimestamp: now,
				logsCount: 1000,
			},
		]);
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		fetchMock.mockClear();
		if (originalUrl === undefined) {
			delete process.env.MODEL_ERROR_RATE_DISCORD_URL;
		} else {
			process.env.MODEL_ERROR_RATE_DISCORD_URL = originalUrl;
		}
		await db.delete(systemSetting);
		await db.delete(modelProviderMappingHistory);
		await redisClient.del(cooldownKey(shortRule.id, mappingId));
		await db.delete(tables.model).where(eq(tables.model.id, modelId));
		await db.delete(tables.provider).where(eq(tables.provider.id, providerId));
	});

	it("does nothing until enabled", async () => {
		await checkModelErrorRateAlerts();
		await saveSetting(false);
		await checkModelErrorRateAlerts();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does nothing without a webhook", async () => {
		delete process.env.MODEL_ERROR_RATE_DISCORD_URL;
		await saveSetting(true);
		await checkModelErrorRateAlerts();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("alerts once per cooldown", async () => {
		await saveSetting(true);
		await checkModelErrorRateAlerts();
		await checkModelErrorRateAlerts();

		expect(fetchMock).toHaveBeenCalledOnce();
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://discord.test/webhook");
		const body = JSON.parse(String(init.body));
		expect(body.embeds[0].title).toBe(`High error rate: ${shortRule.label}`);
		expect(body.embeds[0].fields[0]).toMatchObject({
			name: `${modelId} / ${providerId}`,
		});
		expect(body.embeds[0].fields[0].value).toContain("**50.0%** · 20/40");
	});

	it("subtracts requests on excluded credentials from both sides of the rate", async () => {
		const exclude = async (counts: Record<string, number>) =>
			await db
				.update(modelProviderMappingHistory)
				.set(counts)
				.where(eq(modelProviderMappingHistory.usedMode, "credits"));
		await saveSetting(true);
		// 5 of 25 are left: below the 30% threshold.
		await exclude({
			alertExcludedLogsCount: 15,
			alertExcludedUpstreamErrorsCount: 15,
		});
		await checkModelErrorRateAlerts();
		expect(fetchMock).not.toHaveBeenCalled();

		// A healthy excluded credential does not dilute the rate either: 20 of 25.
		await exclude({
			alertExcludedLogsCount: 15,
			alertExcludedUpstreamErrorsCount: 0,
		});
		await checkModelErrorRateAlerts();
		const [, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(JSON.parse(String(init.body)).embeds[0].fields[0].value).toContain(
			"**80.0%** · 20/25",
		);
		// Carrier and customer alerts read the full counts.
		expect(
			(await queryMappingErrorCounts(5)).find(
				(row) => row.mappingId === mappingId,
			),
		).toMatchObject({ logsCount: 40, upstreamErrorsCount: 20 });
	});

	it("sums regional mappings onto their region-less root", async () => {
		const regionalId = "mer-alert-mapping-eu";
		// Deactivated inside the window: its traffic still belongs to the root.
		await db.insert(tables.modelProviderMapping).values({
			id: regionalId,
			modelId,
			providerId,
			externalId: modelId,
			region: "eu",
			status: "inactive",
		});
		try {
			const now = new Date();
			now.setSeconds(0, 0);
			// Exact layout: the root row holds only its own 40 requests.
			await db.insert(systemSetting).values({
				id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
				enabled: true,
				value: new Date(now.getTime() - 3_600_000).toISOString(),
			});
			await db.insert(modelProviderMappingHistory).values({
				modelId,
				providerId,
				modelProviderMappingId: regionalId,
				usedMode: "credits",
				minuteTimestamp: now,
				logsCount: 60,
				upstreamErrorsCount: 40,
			});
			await saveSetting(true);
			await checkModelErrorRateAlerts();

			expect(fetchMock).toHaveBeenCalledOnce();
			const [, init] = fetchMock.mock.calls[0] as unknown as [
				string,
				RequestInit,
			];
			const { fields } = JSON.parse(String(init.body)).embeds[0];
			expect(fields).toHaveLength(1);
			expect(fields[0].value).toContain("**60.0%** · 60/100");
		} finally {
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.id, regionalId));
		}
	});

	it("releases the cooldown when delivery fails", async () => {
		await saveSetting(true);
		fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }));
		await checkModelErrorRateAlerts();
		expect(await redisClient.exists(cooldownKey(shortRule.id, mappingId))).toBe(
			0,
		);

		await checkModelErrorRateAlerts();
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ status: "inactive" as const, deactivatedAt: null },
		{ status: "active" as const, deactivatedAt: new Date(Date.now() - 60_000) },
	])(
		"skips mappings taken out of service ($status)",
		async ({ status, deactivatedAt }) => {
			await db
				.update(tables.modelProviderMapping)
				.set({ status, deactivatedAt })
				.where(eq(tables.modelProviderMapping.id, mappingId));
			await saveSetting(true);
			await checkModelErrorRateAlerts();
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);

	it("skips disabled rules and rules whose threshold is not met", async () => {
		await saveSetting(true, [
			{ ...shortRule, enabled: false },
			{ ...shortRule, id: "strict", errorRatePercent: 60 },
		]);
		await checkModelErrorRateAlerts();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("queryMappingErrorCounts across the layout cutover", () => {
	const modelId = "mer-layout-model";
	const providerId = "mer-layout-provider";
	const rootId = "mer-layout-root";
	const regionalId = "mer-layout-eu";

	beforeEach(async () => {
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Layout Provider", description: "Test" })
			.onConflictDoNothing();
		await db
			.insert(tables.model)
			.values({ id: modelId, name: "Layout Model", family: "test" })
			.onConflictDoNothing();
		await db.insert(tables.modelProviderMapping).values([
			{ id: rootId, modelId, providerId, externalId: modelId },
			{
				id: regionalId,
				modelId,
				providerId,
				externalId: modelId,
				region: "eu",
			},
		]);
	});

	afterEach(async () => {
		await db.delete(systemSetting);
		await db
			.delete(modelProviderMappingHistory)
			.where(eq(modelProviderMappingHistory.modelId, modelId));
		await db.delete(tables.model).where(eq(tables.model.id, modelId));
		await db.delete(tables.provider).where(eq(tables.provider.id, providerId));
	});

	it.each([{ regionInService: true }, { regionInService: false }])(
		"counts each request once across the cutover (region in service: $regionInService)",
		async ({ regionInService }) => {
			const now = new Date();
			now.setSeconds(0, 0);
			const before = new Date(now.getTime() - 120_000);
			await db.insert(systemSetting).values({
				id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
				enabled: true,
				value: now.toISOString(),
			});
			if (!regionInService) {
				// Out of service: its legacy traffic still leaves the root's count.
				await db
					.update(tables.modelProviderMapping)
					.set({ status: "inactive" })
					.where(eq(tables.modelProviderMapping.id, regionalId));
			}
			const row = (
				mappingId: string,
				minuteTimestamp: Date,
				logsCount: number,
				upstreamErrorsCount: number,
			) => ({
				modelId,
				providerId,
				modelProviderMappingId: mappingId,
				usedMode: "credits" as const,
				minuteTimestamp,
				logsCount,
				upstreamErrorsCount,
			});
			await db.insert(modelProviderMappingHistory).values([
				// Legacy: the root also holds the 60 regional requests.
				row(rootId, before, 100, 40),
				row(regionalId, before, 60, 40),
				// Exact: each request on one row.
				row(rootId, now, 10, 0),
				row(regionalId, now, 10, 10),
			]);

			const pick = (rows: MappingErrorCounts[], id: string) =>
				rows.find((counted) => counted.mappingId === id);
			const rolledUp = await queryMappingErrorCounts(5, { now });
			expect(pick(rolledUp, rootId)).toMatchObject({
				logsCount: 120,
				upstreamErrorsCount: 50,
			});
			const perMapping = await queryMappingErrorCounts(5, {
				now,
				rollUpRegions: false,
			});
			expect(pick(perMapping, rootId)).toMatchObject({
				logsCount: 50,
				upstreamErrorsCount: 0,
			});
			expect(pick(perMapping, regionalId)).toEqual(
				regionInService
					? expect.objectContaining({ logsCount: 70, upstreamErrorsCount: 50 })
					: undefined,
			);
		},
	);
});
