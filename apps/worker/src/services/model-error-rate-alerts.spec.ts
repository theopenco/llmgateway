import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import {
	db,
	eq,
	inArray,
	MAPPING_HISTORY_CUTOVER_SETTING_ID,
	modelProviderMappingHistory,
	pool,
	readUntil,
	sql,
	systemSetting,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	DEFAULT_MODEL_ERROR_RATE_ALERT_RULES,
	MODEL_ERROR_RATE_ALERTS_SETTING_ID,
} from "@llmgateway/shared";

import {
	buildAlertPayload,
	checkModelErrorRateAlerts,
	cooldownKey,
	findMappingsOverThreshold,
	queryAdminAlertCounts,
	queryMappingErrorCounts,
} from "./model-error-rate-alerts.js";
import {
	readMutedCredentials,
	resetLastKnownMutedCredentials,
} from "./muted-credentials.js";
import {
	calculateCurrentMinuteHistory,
	calculateMinutelyHistory,
	resetMinuteWriteCache,
} from "./stats-calculator.js";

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

describe("credentials excluded from error alerts", () => {
	const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
	const modelId = "mer-muted-model";
	const providerId = "mer-muted-provider";
	const otherProviderId = "mer-muted-other";
	const mapping = { modelId, providerId, id: "mer-muted-root" };
	const other = {
		modelId,
		providerId: otherProviderId,
		id: "mer-muted-other-root",
	};
	const rule = {
		...shortRule,
		id: "muted",
		windowMinutes: 5,
		errorRatePercent: 20,
		minRequests: 20,
	};
	const cooldowns = [rule.id, "muted-slow"].flatMap((ruleId) =>
		[mapping.id, other.id].map((id) => cooldownKey(ruleId, id)),
	);
	let logs = 0;

	async function cleanup() {
		await redisClient.del(...cooldowns);
		await db
			.delete(tables.log)
			.where(eq(tables.log.organizationId, "mer-muted"));
		await db
			.delete(modelProviderMappingHistory)
			.where(eq(modelProviderMappingHistory.modelId, modelId));
		await db.delete(systemSetting);
		await db.delete(tables.model).where(eq(tables.model.id, modelId));
		await db
			.delete(tables.provider)
			.where(inArray(tables.provider.id, [providerId, otherProviderId]));
		await db
			.delete(tables.providerKey)
			.where(
				inArray(tables.providerKey.id, ["mer-muted-key", "mer-plain-key"]),
			);
		resetMinuteWriteCache();
		resetLastKnownMutedCredentials();
	}

	beforeEach(async () => {
		await cleanup();
		vi.stubGlobal("fetch", fetchMock);
		vi.stubEnv("MODEL_ERROR_RATE_DISCORD_URL", "https://discord.test/webhook");
		await db.insert(systemSetting).values({
			id: MODEL_ERROR_RATE_ALERTS_SETTING_ID,
			enabled: true,
			value: JSON.stringify({ enabled: true, rules: [rule] }),
		});
		await db.insert(tables.provider).values(
			[providerId, otherProviderId].map((id) => ({
				id,
				name: id,
				description: "Test",
			})),
		);
		await db
			.insert(tables.model)
			.values({ id: modelId, name: modelId, family: "test" });
		await db.insert(tables.modelProviderMapping).values([
			{ ...mapping, externalId: modelId },
			{ ...mapping, id: "mer-muted-eu", externalId: modelId, region: "eu" },
			{ ...other, externalId: modelId },
		]);
		await db.insert(tables.providerKey).values(
			["mer-muted-key", "mer-plain-key"].map((id) => ({
				id,
				provider: providerId,
				managed: true,
				tokenCiphertext: "test",
				tokenMasked: "test",
				tokenHash: id,
			})),
		);
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		fetchMock.mockClear();
		await cleanup();
	});

	async function mute(excludeFromErrorAlerts: boolean) {
		await db
			.update(tables.providerKey)
			.set({ excludeFromErrorAlerts })
			.where(eq(tables.providerKey.id, "mer-muted-key"));
	}

	async function serve(
		providerKeyId: string | null,
		successes: number,
		errors: number,
		fields: Partial<typeof tables.log.$inferInsert> = {},
	) {
		const usedProvider = fields.usedProvider ?? providerId;
		await db.insert(tables.log).values(
			Array.from({ length: successes + errors }, (_, index) => ({
				id: `mer-muted-${logs++}`,
				requestId: "mer-muted",
				organizationId: "mer-muted",
				projectId: "mer-muted",
				apiKeyId: "mer-muted",
				providerKeyId,
				duration: 1,
				requestedModel: modelId,
				usedModel: `${usedProvider}/${modelId}`,
				usedProvider,
				responseSize: 0,
				hasError: index >= successes,
				unifiedFinishReason:
					index >= successes ? "upstream_error" : "completed",
				mode: "credits" as const,
				usedMode: "credits" as const,
				...fields,
			})),
		);
	}
	/** Both minutes the test can span. */
	async function rollUp() {
		await calculateMinutelyHistory();
		await calculateCurrentMinuteHistory();
	}
	const countsOf = (rows: MappingErrorCounts[], id = mapping.id) => {
		const row = rows.find(({ mappingId }) => mappingId === id);
		return row && [row.logsCount, row.upstreamErrorsCount];
	};
	const adminCounts = async (leftMs = 20_000) =>
		await queryAdminAlertCounts(5, (await readMutedCredentials()).credentials, {
			leftMs,
			rulesLeft: 1,
		});
	const alertCounts = async () => countsOf(await adminCounts());
	async function alerted(countBudgetMs?: number) {
		fetchMock.mockClear();
		await redisClient.del(...cooldowns);
		await checkModelErrorRateAlerts(countBudgetMs);
		const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
		return calls.flatMap(([, init]) =>
			JSON.parse(String(init.body)).embeds[0].fields.map(
				(field: { name: string; value: string }) =>
					`${field.name.split(" / ")[1]} ${field.value.split(" · ")[1]}`,
			),
		);
	}

	it("counts every credential until one is excluded", async () => {
		await serve("mer-plain-key", 17, 3);
		await serve("mer-muted-key", 0, 10);
		await rollUp();
		const connect = vi.spyOn(pool, "connect");
		const reads = () => connect.mock.calls.filter((args) => !args.length);
		expect(await adminCounts()).toEqual(await queryMappingErrorCounts(5));
		// Nothing but the look at the setting is added.
		expect(reads()).toHaveLength(1);
		connect.mockRestore();
		expect(await alerted()).toEqual([`${providerId} 13/30 requests`]);
	});

	it("applies to the whole window at once, in both directions", async () => {
		// 3 of 20 are left: below 20%.
		await serve("mer-plain-key", 17, 3);
		await serve("mer-muted-key", 0, 10);
		await rollUp();
		expect(await alerted()).toEqual([`${providerId} 13/30 requests`]);
		await mute(true);
		expect(await alerted()).toEqual([]);
		expect(await alertCounts()).toEqual([20, 3]);

		// Failures while excluded count as well once it is included again.
		await serve("mer-muted-key", 0, 10);
		await rollUp();
		expect(await alerted()).toEqual([]);
		await mute(false);
		expect(await alerted()).toEqual([`${providerId} 23/40 requests`]);
	});

	it("does not let excluded successes hide failures at the threshold", async () => {
		// Exactly the rate and the minimum: 4 of 20.
		await serve("mer-plain-key", 16, 4);
		await serve("mer-muted-key", 100, 0);
		await rollUp();
		expect(await alerted()).toEqual([]);
		await mute(true);
		expect(await alerted()).toEqual([`${providerId} 4/20 requests`]);
	});

	it("needs the minimum of requests that are left", async () => {
		await mute(true);
		await serve("mer-plain-key", 0, 19);
		await serve("mer-muted-key", 0, 50);
		await rollUp();
		expect(await alerted()).toEqual([]);
		await serve("mer-plain-key", 0, 1);
		expect(await alerted()).toEqual([`${providerId} 20/20 requests`]);
	});

	it("stays exact while the rollup is behind", async () => {
		await mute(true);
		await serve("mer-plain-key", 17, 3);
		await serve("mer-muted-key", 1, 0);
		await rollUp();
		await serve("mer-muted-key", 10, 0);
		expect(await alertCounts()).toEqual([20, 3]);
		await serve("mer-muted-key", 0, 10);
		expect(await alertCounts()).toEqual([20, 3]);
	});

	it("leaves nothing of a mapping only excluded credentials served", async () => {
		await mute(true);
		await serve("mer-muted-key", 0, 50);
		await rollUp();
		expect(await alertCounts()).toBeUndefined();
		expect(countsOf(await queryMappingErrorCounts(5))).toEqual([50, 50]);
		expect(await alerted()).toEqual([]);
	});

	it("keeps regions, recovered retries and logs without a credential like the history", async () => {
		await mute(true);
		await serve("mer-muted-key", 0, 5);
		await serve("mer-muted-key", 0, 2, { realtimeSessionId: "session" });
		await serve(null, 1, 1);
		await serve("mer-plain-key", 4, 0, {
			usedModel: `${providerId}/${modelId}:eu`,
		});
		await serve("mer-plain-key", 1, 0, { id: "mer-muted-final" });
		// Recovered on the same mapping: counts on neither side.
		await serve("mer-plain-key", 0, 1, {
			retried: true,
			retriedByLogId: "mer-muted-final",
		});
		await serve("mer-plain-key", 0, 1, {
			retried: true,
			retriedByLogId: "elsewhere",
		});
		await rollUp();
		expect(countsOf(await queryMappingErrorCounts(5))).toEqual([15, 9]);
		expect(await alertCounts()).toEqual([8, 2]);
		// A region dropped from the catalogue keeps its requests.
		await db
			.delete(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.id, "mer-muted-eu"));
		expect(await alertCounts()).toEqual([8, 2]);
	});

	it("holds back only affected mappings when they cannot be counted", async () => {
		await mute(true);
		await serve("mer-plain-key", 0, 30);
		await serve("mer-muted-key", 0, 1);
		await serve(null, 0, 25, { usedProvider: otherProviderId });
		await rollUp();
		const both = [
			`${providerId} 30/30 requests`,
			`${otherProviderId} 25/25 requests`,
		];
		expect((await alerted()).sort()).toEqual(both.sort());

		// `log` cannot be read in time; the history can.
		const startedAt = Date.now();
		const rows = await db.transaction(async (tx) => {
			await tx.execute(sql`lock table ${tables.log} in access exclusive mode`);
			return await adminCounts(500);
		});
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(countsOf(rows)).toBeUndefined();
		expect(countsOf(rows, other.id)).toEqual([25, 25]);

		// The same through the check, whose time is used up.
		expect(await alerted(0)).toEqual([`${otherProviderId} 25/25 requests`]);
		expect((await alerted()).sort()).toEqual(both.sort());
	});

	it(
		"judges every provider while the excluded credentials cannot be read",
		{ timeout: 20_000 },
		async () => {
			await mute(true);
			await serve("mer-plain-key", 17, 3);
			await serve("mer-muted-key", 0, 10);
			await serve(null, 0, 25, { usedProvider: otherProviderId });
			await rollUp();
			const unrelated = `${otherProviderId} 25/25 requests`;
			const alertedWhileLocked = async () =>
				await db.transaction(async (tx) => {
					await tx.execute(
						sql`lock table ${tables.providerKey} in access exclusive mode`,
					);
					const startedAt = Date.now();
					const result = await alerted();
					expect(Date.now() - startedAt).toBeLessThan(6_000);
					return result;
				});

			// Nothing read yet: none is excluded.
			expect((await alertedWhileLocked()).sort()).toEqual(
				[`${providerId} 13/30 requests`, unrelated].sort(),
			);
			const note = "could not be read, so this may count one that is";
			const bodies = () => JSON.stringify(fetchMock.mock.calls);
			expect(bodies()).toContain(note);
			// The last known ones stay excluded.
			expect(await alerted()).toEqual([unrelated]);
			expect(bodies()).not.toContain(note);
			expect(await alertedWhileLocked()).toEqual([unrelated]);
			// The current setting applies again once it can be read.
			await mute(false);
			expect((await alerted()).sort()).toEqual(
				[`${providerId} 13/30 requests`, unrelated].sort(),
			);
		},
	);

	/** Takes every pool connection but `spare`; returns how to give them back. */
	async function exhaustPool(spare = 0) {
		const clients = await Promise.all(
			Array.from({ length: pool.options.max - spare }, () => pool.connect()),
		);
		return {
			clients,
			release: () => clients.splice(0).forEach((client) => client.release()),
		};
	}

	it("ends a read on time without a pool connection and never starts it later", async () => {
		const held = await exhaustPool();
		const read = vi.fn(async () => 1);
		try {
			const startedAt = Date.now();
			await expect(readUntil(startedAt + 300, read)).rejects.toThrow(
				"ran out of time",
			);
			expect(Date.now() - startedAt).toBeLessThan(1_000);
		} finally {
			held.release();
		}
		// The late connection went back to the pool, unused.
		await vi.waitFor(() => {
			expect(pool.waitingCount).toBe(0);
			expect(pool.idleCount).toBe(pool.totalCount);
		});
		expect(read).not.toHaveBeenCalled();
		expect(await readUntil(Date.now() + 5_000, read)).toBe(1);
	});

	it("closes a connection whose read is still running at the deadline", async () => {
		const startedAt = Date.now();
		const later = vi.fn();
		await expect(
			readUntil(startedAt + 300, async (tx) => {
				// As if Postgres never cancelled it.
				await tx.execute(sql`set local statement_timeout = 0`);
				await tx.execute(sql`select pg_sleep(2)`);
				later();
			}),
		).rejects.toThrow("ran out of time");
		expect(Date.now() - startedAt).toBeLessThan(1_000);
		await vi.waitFor(() => expect(pool.idleCount).toBe(pool.totalCount));
		expect(later).not.toHaveBeenCalled();
	});

	it(
		"falls back on time when the lookup gets no pool connection",
		{ timeout: 20_000 },
		async () => {
			await mute(true);
			await serve("mer-plain-key", 17, 3);
			await serve("mer-muted-key", 0, 10);
			await serve(null, 0, 25, { usedProvider: otherProviderId });
			await rollUp();
			const muted = [{ id: "mer-muted-key", provider: providerId }];
			const whileExhausted = async () => {
				const held = await exhaustPool();
				const startedAt = Date.now();
				try {
					return await readMutedCredentials();
				} finally {
					held.release();
					expect(Date.now() - startedAt).toBeLessThan(3_000);
				}
			};
			expect(await whileExhausted()).toEqual({
				credentials: [],
				current: false,
			});
			expect(await readMutedCredentials()).toEqual({
				credentials: muted,
				current: true,
			});
			expect(await whileExhausted()).toEqual({
				credentials: muted,
				current: false,
			});
			// The last list is not used for longer than 10 minutes.
			const readAt = Date.now();
			const clock = vi
				.spyOn(Date, "now")
				.mockImplementation(() => readAt + 660_000);
			const held = await exhaustPool();
			try {
				expect(await readMutedCredentials()).toEqual({
					credentials: [],
					current: false,
				});
			} finally {
				held.release();
				clock.mockRestore();
			}
		},
	);

	it("charges a rule the time it waited for a pool connection", async () => {
		await mute(true);
		await serve("mer-plain-key", 0, 30);
		await serve("mer-muted-key", 0, 1);
		await serve(null, 0, 25, { usedProvider: otherProviderId });
		await rollUp();
		const { credentials } = await readMutedCredentials();
		const budget = { leftMs: 4_000, rulesLeft: 2 };

		// The history gets the last connection; the count then finds none.
		const held = await exhaustPool(1);
		pool.once("release", () => {
			void pool.connect().then((client) => held.clients.push(client));
		});
		let rows: MappingErrorCounts[];
		const startedAt = Date.now();
		try {
			rows = await queryAdminAlertCounts(5, credentials, budget);
		} finally {
			held.release();
		}
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		expect(countsOf(rows)).toBeUndefined();
		expect(countsOf(rows, other.id)).toEqual([25, 25]);
		expect(budget.leftMs).toBeLessThanOrEqual(2_001);
		expect(budget.leftMs).toBeGreaterThan(1_500);

		// The next rule still has its share.
		rows = await queryAdminAlertCounts(5, credentials, budget);
		expect(countsOf(rows)).toEqual([30, 30]);
		expect(countsOf(rows, other.id)).toEqual([25, 25]);

		// Overspent time is not made up: nothing is read, unrelated ones stay.
		const connect = vi.spyOn(pool, "connect");
		rows = await queryAdminAlertCounts(5, credentials, {
			leftMs: -50,
			rulesLeft: 1,
		});
		expect(connect.mock.calls.filter((args) => !args.length)).toEqual([]);
		connect.mockRestore();
		expect(countsOf(rows)).toBeUndefined();
		expect(countsOf(rows, other.id)).toEqual([25, 25]);
	});

	it(
		"leaves later rules their time when an early one runs out of it",
		{ timeout: 20_000 },
		async () => {
			await db.update(systemSetting).set({
				value: JSON.stringify({
					enabled: true,
					rules: [{ ...rule, id: "muted-slow", windowMinutes: 1440 }, rule],
				}),
			});
			await mute(true);
			await serve("mer-plain-key", 0, 30);
			await serve("mer-muted-key", 0, 1);
			await serve(null, 0, 25, { usedProvider: otherProviderId });
			await rollUp();

			// The first rule cannot read `log` until its time is up.
			let releaseLog = () => {};
			const slowRuleDone = new Promise<void>((resolve) => {
				releaseLog = resolve;
			});
			let lock: Promise<void> | undefined;
			await new Promise<void>((resolve, reject) => {
				lock = db.transaction(async (tx) => {
					await tx.execute(
						sql`lock table ${tables.log} in access exclusive mode`,
					);
					resolve();
					await slowRuleDone;
				});
				lock.catch(reject);
			});
			const logged = vi
				.spyOn(logger, "error")
				.mockImplementation(() => releaseLog());
			try {
				const alerts = await alerted(4_000);
				expect(logged).toHaveBeenCalledTimes(1);
				expect(alerts[0]).toBe(`${otherProviderId} 25/25 requests`);
				expect(alerts.slice(1).sort()).toEqual(
					[
						`${providerId} 30/30 requests`,
						`${otherProviderId} 25/25 requests`,
					].sort(),
				);
			} finally {
				releaseLog();
				logged.mockRestore();
				await lock;
			}
		},
	);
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
