import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, inArray, tables } from "@llmgateway/db";

const MODEL = "openai/global-stats-model";
// Separate model id so the bulk precision fixture cannot collide with the
// per-bucket rows above on (day, model, provider, mode, kind).
const BULK_MODEL = "openai/global-stats-bulk-model";
const SOURCE = "global-stats-source";
const PROVIDER_KEY_ID = "global-stats-provider-key";
const OTHER_PROVIDER_KEY_ID = "global-stats-provider-key-2";
// A second provider so the provider filter has something to exclude.
const OTHER_PROVIDER = "global-stats-provider";
const OTHER_MODEL = `${OTHER_PROVIDER}/global-stats-model`;

const DAY = new Date();
DAY.setUTCHours(0, 0, 0, 0);
const DATE = DAY.toISOString().split("T")[0];

interface Bucket {
	usedMode: "credits" | "api-keys" | "unknown";
	orgKind: "default" | "devpass" | "chat" | "unknown";
	requestCount: number;
	clientErrorCount?: number;
	cost: number;
	tokens: number;
}

// One row per (mode, kind) tuple — the shape the aggregator now writes. The
// "unknown/unknown" bucket stands in for rows aggregated before the dimensions
// existed.
const BUCKETS: Bucket[] = [
	{
		usedMode: "credits",
		orgKind: "default",
		requestCount: 10,
		clientErrorCount: 1,
		cost: 1,
		tokens: 100,
	},
	{
		usedMode: "api-keys",
		orgKind: "default",
		requestCount: 5,
		cost: 0.5,
		tokens: 50,
	},
	{
		usedMode: "credits",
		orgKind: "devpass",
		requestCount: 2,
		cost: 0.25,
		tokens: 20,
	},
	{
		usedMode: "unknown",
		orgKind: "unknown",
		requestCount: 1,
		cost: 0.1,
		tokens: 10,
	},
];

// The per-bucket fixture above also lands in the window every query covers.
const BASE_FIXTURE_COST = BUCKETS.reduce(
	(sum, bucket) => sum + Math.fround(bucket.cost),
	0,
);

interface GlobalStatsResponse {
	start: string;
	end: string;
	granularity: "hour" | "day";
	timeZone: string;
	totals: {
		requestCount: number;
		cost: number;
		totalTokens: number;
		inputTokens: number;
		errorCount: number;
		reasoningTokens: number;
		imageOutputCost: number;
	};
	composition: {
		byMode: {
			key: string;
			label: string;
			requestCount: number;
			cost: number;
		}[];
		byKind: {
			key: string;
			label: string;
			requestCount: number;
			cost: number;
		}[];
	};
	breakdown: {
		key: string;
		label: string;
		canonicalKey?: string;
		requestCount: number;
		cost: number;
	}[];
	timeseries: { date: string; requestCount: number; cost: number }[];
	timeseriesBreakdown: {
		date: string;
		key: string;
		requestCount: number;
		cost: number;
	}[];
	groupBy: string;
	providerKeyIds: string[];
	provider: string | null;
}

async function fetchStats(
	cookie: string,
	query: Record<string, string> = {},
): Promise<GlobalStatsResponse> {
	const params = new URLSearchParams({
		...(query.range ? {} : { from: DATE, to: DATE }),
		...query,
	});
	const res = await app.request(`/admin/global-stats?${params.toString()}`, {
		headers: { Cookie: cookie },
	});
	expect(res.status).toBe(200);
	return (await res.json()) as GlobalStatsResponse;
}

// `deleteAll()` does not cover the global stats tables, so this suite owns its
// own cleanup — scoped to its MODEL/SOURCE so it can never take out rows another
// suite inserted. Also runs before inserting, so a crashed run's leftovers do
// not collide with the unique key.
const clearFixtures = async () => {
	await db
		.delete(tables.globalHourlyModelStats)
		.where(eq(tables.globalHourlyModelStats.usedModel, MODEL));
	await db
		.delete(tables.globalHourlySourceStats)
		.where(eq(tables.globalHourlySourceStats.source, SOURCE));
	await db
		.delete(tables.globalHourlyProviderKeyModelStats)
		.where(eq(tables.globalHourlyProviderKeyModelStats.usedModel, MODEL));
	await db
		.delete(tables.globalModelStats)
		.where(eq(tables.globalModelStats.usedModel, MODEL));
	await db
		.delete(tables.globalModelStats)
		.where(eq(tables.globalModelStats.usedModel, BULK_MODEL));
	await db
		.delete(tables.globalModelStats)
		.where(eq(tables.globalModelStats.usedModel, OTHER_MODEL));
	await db
		.delete(tables.globalSourceStats)
		.where(eq(tables.globalSourceStats.source, SOURCE));
	await db
		.delete(tables.globalProviderKeyModelStats)
		.where(
			inArray(tables.globalProviderKeyModelStats.providerKeyId, [
				PROVIDER_KEY_ID,
				OTHER_PROVIDER_KEY_ID,
			]),
		);
};

describe("admin — global stats mode/kind dimensions", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await clearFixtures();

		await db.insert(tables.globalModelStats).values(
			BUCKETS.map((bucket) => ({
				dayTimestamp: DAY,
				usedModel: MODEL,
				usedProvider: "openai",
				usedMode: bucket.usedMode,
				orgKind: bucket.orgKind,
				requestCount: bucket.requestCount,
				errorCount: 1,
				clientErrorCount: bucket.clientErrorCount ?? 0,
				cost: bucket.cost,
				totalTokens: String(bucket.tokens),
				inputTokens: String(bucket.tokens / 2),
				outputTokens: String(bucket.tokens / 2),
			})),
		);
		await db.insert(tables.globalSourceStats).values(
			BUCKETS.map((bucket) => ({
				dayTimestamp: DAY,
				source: SOURCE,
				usedMode: bucket.usedMode,
				orgKind: bucket.orgKind,
				requestCount: bucket.requestCount,
				errorCount: 1,
				clientErrorCount: bucket.clientErrorCount ?? 0,
				cost: bucket.cost,
				totalTokens: String(bucket.tokens),
				inputTokens: String(bucket.tokens / 2),
				outputTokens: String(bucket.tokens / 2),
			})),
		);
	});

	afterEach(async () => {
		vi.useRealTimers();
		await clearFixtures();
		await deleteAll();
	});

	test("last 24 hours uses complete hourly buckets for every slice", async () => {
		const elapsedMs = 37 * 60_000;
		const now = new Date(DAY.getTime() + elapsedMs);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(now);
		const hourMs = 60 * 60 * 1000;
		const dayMs = 24 * hourMs;
		const start = new Date(DAY.getTime() - dayMs);
		for (const offset of [-1, 0, 12, 23, 24]) {
			const offsetMs = offset * hourMs;
			for (const bucket of BUCKETS) {
				const values = {
					hourTimestamp: new Date(start.getTime() + offsetMs),
					usedMode: bucket.usedMode,
					orgKind: bucket.orgKind,
					requestCount: bucket.requestCount,
					cost: bucket.cost,
					totalTokens: String(bucket.tokens),
				};
				await db
					.insert(tables.globalHourlyModelStats)
					.values({ ...values, usedModel: MODEL, usedProvider: "openai" });
				await db
					.insert(tables.globalHourlySourceStats)
					.values({ ...values, source: SOURCE });
				await db.insert(tables.globalHourlyProviderKeyModelStats).values({
					...values,
					usedModel: MODEL,
					usedProvider: "openai",
					providerKeyId: PROVIDER_KEY_ID,
				});
			}
		}
		for (const groupBy of ["model", "source", "mode", "kind"]) {
			const body = await fetchStats(cookie, { range: "24h", groupBy });
			expect(body.granularity).toBe("hour");
			expect(body.timeZone).toBe("UTC");
			expect(body.start).toBe(start.toISOString());
			expect(body.end).toBe(DAY.toISOString());
			expect(body.timeseries).toHaveLength(24);
			expect(body.timeseries[0].requestCount).toBe(18);
			expect(body.timeseries[1].requestCount).toBe(0);
			expect(body.timeseries[23].requestCount).toBe(18);
			expect(body.totals.requestCount).toBe(54);
			expect(body.totals.totalTokens).toBe(540);
			expect(
				body.breakdown.reduce((sum, row) => sum + row.requestCount, 0),
			).toBe(54);
			expect(
				body.timeseriesBreakdown.reduce(
					(sum, row) => sum + row.requestCount,
					0,
				),
			).toBe(54);
		}
		const filters: Record<string, string>[] = [
			{},
			{ provider: "openai" },
			{ providerKeyId: PROVIDER_KEY_ID },
		];
		for (const filter of filters) {
			const body = await fetchStats(cookie, {
				range: "24h",
				mode: "credits",
				kind: "devpass",
				...filter,
			});
			expect(body.totals.requestCount).toBe(6);
			expect(body.totals.cost).toBeCloseTo(0.75);
			expect(
				body.composition.byMode.reduce((sum, row) => sum + row.requestCount, 0),
			).toBe(6);
		}
		await db.insert(tables.providerKey).values({
			id: PROVIDER_KEY_ID,
			...encryptProviderKeyForStorage("test-token", PROVIDER_KEY_ID, null),
			provider: "openai",
			managed: true,
		});
		const keys = await app.request(
			"/admin/global-stats/provider-keys?range=24h&mode=credits&kind=devpass&provider=openai",
			{ headers: { Cookie: cookie } },
		);
		expect(keys.status).toBe(200);
		expect((await keys.json()).providerKeys).toMatchObject([
			{ id: PROVIDER_KEY_ID, requestCount: 6, cost: 0.75 },
		]);
		const providers = await app.request(
			"/admin/global-stats/providers?range=24h&mode=credits&kind=devpass",
			{ headers: { Cookie: cookie } },
		);
		expect(providers.status).toBe(200);
		expect((await providers.json()).providers).toEqual([
			{ provider: "openai", requestCount: 6, cost: 0.75 },
		]);
	});

	describe("provider key filter", () => {
		beforeEach(async () => {
			// Only the credits/default bucket was served by the credential.
			await db.insert(tables.globalProviderKeyModelStats).values({
				dayTimestamp: DAY,
				providerKeyId: PROVIDER_KEY_ID,
				usedModel: MODEL,
				usedProvider: "openai",
				usedMode: "credits",
				orgKind: "default",
				requestCount: 4,
				cost: 0.4,
				totalTokens: "40",
				inputTokens: "20",
				outputTokens: "20",
			});
		});

		test("narrows every section to the credential", async () => {
			const body = await fetchStats(cookie, { providerKeyId: PROVIDER_KEY_ID });
			expect(body.providerKeyIds).toEqual([PROVIDER_KEY_ID]);
			expect(body.totals.requestCount).toBe(4);
			expect(body.totals.cost).toBeCloseTo(0.4, 6);
			expect(body.totals.totalTokens).toBe(40);
			expect(body.breakdown).toEqual([
				expect.objectContaining({ key: MODEL, requestCount: 4 }),
			]);
			expect(body.composition.byMode).toEqual([
				expect.objectContaining({ key: "credits", requestCount: 4 }),
			]);
		});

		test("sums several credentials", async () => {
			await db.insert(tables.globalProviderKeyModelStats).values({
				dayTimestamp: DAY,
				providerKeyId: OTHER_PROVIDER_KEY_ID,
				usedModel: MODEL,
				usedProvider: "openai",
				usedMode: "api-keys",
				orgKind: "default",
				requestCount: 3,
				cost: 0.3,
				totalTokens: "30",
				inputTokens: "15",
				outputTokens: "15",
			});
			const body = await fetchStats(cookie, {
				providerKeyId: `${PROVIDER_KEY_ID},${OTHER_PROVIDER_KEY_ID}`,
			});
			expect(body.providerKeyIds).toEqual([
				PROVIDER_KEY_ID,
				OTHER_PROVIDER_KEY_ID,
			]);
			expect(body.totals.requestCount).toBe(7);
			expect(body.totals.cost).toBeCloseTo(0.7, 6);
			expect(body.breakdown).toEqual([
				expect.objectContaining({ key: MODEL, requestCount: 7 }),
			]);
		});

		test("supports the provider view and the mode/kind groupings", async () => {
			const byProvider = await fetchStats(cookie, {
				providerKeyId: PROVIDER_KEY_ID,
				modelView: "provider",
			});
			expect(byProvider.breakdown).toEqual([
				expect.objectContaining({ key: "openai", requestCount: 4 }),
			]);
			const byKind = await fetchStats(cookie, {
				providerKeyId: PROVIDER_KEY_ID,
				groupBy: "kind",
			});
			expect(byKind.breakdown).toEqual([
				expect.objectContaining({ key: "default", requestCount: 4 }),
			]);
		});

		test("groups by credential with a row for unattributed traffic", async () => {
			const body = await fetchStats(cookie, { groupBy: "providerKey" });
			expect(body.groupBy).toBe("providerKey");
			expect(body.totals.requestCount).toBe(18);
			expect(body.breakdown).toEqual([
				expect.objectContaining({
					key: "none",
					label: "No provider key (env-var credentials)",
					requestCount: 14,
				}),
				expect.objectContaining({ key: PROVIDER_KEY_ID, requestCount: 4 }),
			]);
			expect(
				body.breakdown.reduce((sum, row) => sum + row.cost, 0),
			).toBeCloseTo(body.totals.cost, 6);
			expect(
				body.timeseriesBreakdown.reduce(
					(sum, row) => sum + row.requestCount,
					0,
				),
			).toBe(18);

			const byMode = await fetchStats(cookie, {
				groupBy: "providerKey",
				mode: "api-keys",
			});
			expect(byMode.breakdown).toEqual([
				expect.objectContaining({ key: "none", requestCount: 5 }),
			]);

			const filtered = await fetchStats(cookie, {
				groupBy: "providerKey",
				providerKeyId: PROVIDER_KEY_ID,
			});
			expect(filtered.breakdown).toEqual([
				expect.objectContaining({ key: PROVIDER_KEY_ID, requestCount: 4 }),
			]);
			expect(filtered.timeseriesBreakdown).toEqual([
				expect.objectContaining({ key: PROVIDER_KEY_ID, requestCount: 4 }),
			]);
		});

		test("falls back to the model grouping for x-source", async () => {
			const body = await fetchStats(cookie, {
				providerKeyId: PROVIDER_KEY_ID,
				groupBy: "source",
			});
			expect(body.groupBy).toBe("model");
			expect(body.breakdown[0]?.key).toBe(MODEL);
		});

		test("composes with the provider filter", async () => {
			const match = await fetchStats(cookie, {
				providerKeyId: PROVIDER_KEY_ID,
				provider: "openai",
			});
			expect(match.totals.requestCount).toBe(4);
			const miss = await fetchStats(cookie, {
				providerKeyId: PROVIDER_KEY_ID,
				provider: OTHER_PROVIDER,
			});
			expect(miss.totals.requestCount).toBe(0);
		});

		test("composes with mode and kind filters", async () => {
			const body = await fetchStats(cookie, {
				providerKeyId: PROVIDER_KEY_ID,
				mode: "api-keys",
			});
			expect(body.totals.requestCount).toBe(0);
		});

		test("lists credentials with traffic in the range", async () => {
			await db.insert(tables.providerKey).values({
				id: PROVIDER_KEY_ID,
				...encryptProviderKeyForStorage(
					"sk-global-stats",
					PROVIDER_KEY_ID,
					null,
				),
				provider: "openai",
				managed: true,
				comment: "Global stats fixture",
			});
			const res = await app.request(
				`/admin/global-stats/provider-keys?from=${DATE}&to=${DATE}`,
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				providerKeys: {
					id: string;
					comment: string | null;
					requestCount: number;
					cost: number;
				}[];
			};
			const key = body.providerKeys.find((k) => k.id === PROVIDER_KEY_ID);
			expect(key).toMatchObject({
				comment: "Global stats fixture",
				requestCount: 4,
			});
			expect(key?.cost).toBeCloseTo(0.4, 6);

			const filtered = await app.request(
				`/admin/global-stats/provider-keys?from=${DATE}&to=${DATE}&mode=api-keys`,
				{ headers: { Cookie: cookie } },
			);
			expect(
				((await filtered.json()) as { providerKeys: { id: string }[] })
					.providerKeys,
			).toEqual([]);

			const otherProvider = await app.request(
				`/admin/global-stats/provider-keys?from=${DATE}&to=${DATE}&provider=${OTHER_PROVIDER}`,
				{ headers: { Cookie: cookie } },
			);
			expect(
				((await otherProvider.json()) as { providerKeys: { id: string }[] })
					.providerKeys,
			).toEqual([]);
		});
	});

	describe("provider filter", () => {
		beforeEach(async () => {
			await db.insert(tables.globalModelStats).values({
				dayTimestamp: DAY,
				usedModel: OTHER_MODEL,
				usedProvider: OTHER_PROVIDER,
				usedMode: "api-keys",
				orgKind: "default",
				requestCount: 3,
				cost: 0.3,
				imageOutputCost: 0.2,
				reasoningTokens: "7",
				totalTokens: "30",
			});
		});

		test("narrows every section to the provider", async () => {
			const body = await fetchStats(cookie, { provider: OTHER_PROVIDER });
			expect(body.provider).toBe(OTHER_PROVIDER);
			expect(body.totals).toMatchObject({
				requestCount: 3,
				totalTokens: 30,
				reasoningTokens: 7,
			});
			expect(body.totals.imageOutputCost).toBeCloseTo(0.2, 6);
			expect(body.breakdown).toEqual([
				expect.objectContaining({ key: OTHER_MODEL, requestCount: 3 }),
			]);
			expect(body.composition.byMode).toEqual([
				expect.objectContaining({ key: "api-keys", requestCount: 3 }),
			]);

			const openai = await fetchStats(cookie, { provider: "openai" });
			expect(openai.totals.requestCount).toBe(18);
		});

		test("falls back to the model grouping for x-source", async () => {
			const body = await fetchStats(cookie, {
				provider: OTHER_PROVIDER,
				groupBy: "source",
			});
			expect(body.groupBy).toBe("model");
			expect(body.breakdown[0]?.key).toBe(OTHER_MODEL);
		});

		test("supports the mode grouping", async () => {
			const body = await fetchStats(cookie, {
				provider: "openai",
				groupBy: "mode",
			});
			expect(
				body.breakdown.map((item) => `${item.key}:${item.requestCount}`).sort(),
			).toEqual(["api-keys:5", "credits:12", "unknown:1"]);
		});

		test("lists providers with traffic in the range", async () => {
			const res = await app.request(
				`/admin/global-stats/providers?from=${DATE}&to=${DATE}`,
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				providers: { provider: string; requestCount: number }[];
			};
			expect(body.providers).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ provider: "openai", requestCount: 18 }),
					expect.objectContaining({
						provider: OTHER_PROVIDER,
						requestCount: 3,
					}),
				]),
			);
		});
	});

	test("daily and dimension totals reconcile across days and gaps", async () => {
		const earlier = new Date(DAY);
		earlier.setUTCDate(earlier.getUTCDate() - 2);
		const fixture = {
			dayTimestamp: earlier,
			usedMode: "credits" as const,
			orgKind: "default" as const,
			requestCount: 3,
			cost: 2,
		};
		await db.insert(tables.globalModelStats).values({
			...fixture,
			usedModel: MODEL,
			usedProvider: "openai",
		});
		await db
			.insert(tables.globalSourceStats)
			.values({ ...fixture, source: SOURCE });

		for (const groupBy of ["model", "source", "mode", "kind"]) {
			const body = await fetchStats(cookie, {
				from: earlier.toISOString().split("T")[0],
				to: DATE,
				groupBy,
			});
			expect(body.totals.requestCount).toBe(21);
			expect(body.timeseries.map((point) => point.requestCount)).toEqual([
				3, 0, 18,
			]);
			expect(
				body.breakdown.reduce((sum, row) => sum + row.requestCount, 0),
			).toBe(21);
			for (const point of body.timeseries) {
				const rows = body.timeseriesBreakdown.filter(
					(row) => row.date === point.date,
				);
				expect(rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(
					point.requestCount,
				);
				expect(rows.reduce((sum, row) => sum + row.cost, 0)).toBeCloseTo(
					point.cost,
					8,
				);
			}
		}
	});

	test("coarser model views combine regional mappings and preserve daily totals", async () => {
		const models = [
			"first/coarse-model:east",
			"first/coarse-model:west",
			"second/coarse-model",
			"coarse-model",
		];
		try {
			await db.insert(tables.globalModelStats).values(
				models.map((usedModel, i) => ({
					dayTimestamp: DAY,
					usedModel,
					usedProvider: i < 2 ? "first" : "second",
					usedMode: "credits" as const,
					orgKind: "default" as const,
					requestCount: i + 1,
					cost: (i + 1) / 8,
				})),
			);
			const canonical = await fetchStats(cookie, { modelView: "canonical" });
			expect(
				canonical.breakdown.find((row) => row.key === "coarse-model"),
			).toMatchObject({ requestCount: 10, cost: 1.25 });
			expect(
				canonical.timeseriesBreakdown.filter(
					(row) => row.key === "coarse-model",
				),
			).toEqual([
				expect.objectContaining({ date: DATE, requestCount: 10, cost: 1.25 }),
			]);
			const provider = await fetchStats(cookie, { modelView: "provider" });
			expect(
				provider.breakdown.find((row) => row.key === "first"),
			).toMatchObject({ requestCount: 3, cost: 0.375 });
			expect(
				provider.breakdown.find((row) => row.key === "second"),
			).toMatchObject({ requestCount: 7, cost: 0.875 });
			const mapping = await fetchStats(cookie, { modelView: "mapping" });
			expect(
				mapping.breakdown.find((row) => row.key === "second/coarse-model"),
			).toMatchObject({ requestCount: 7, cost: 0.875 });
			expect(mapping.totals).toEqual(canonical.totals);
			expect(provider.totals).toEqual(canonical.totals);
		} finally {
			await db
				.delete(tables.globalModelStats)
				.where(inArray(tables.globalModelStats.usedModel, models));
		}
	});

	test("mapping rows name their canonical model by the stored provider", async () => {
		const models = [
			"ollama/colon-model:8b",
			"ollama/colon-model:70b",
			"acme-carrier/colon-model:au",
		];
		try {
			await db.insert(tables.globalModelStats).values(
				models.map((usedModel) => ({
					dayTimestamp: DAY,
					usedModel,
					usedProvider: usedModel.startsWith("ollama/")
						? "custom"
						: "acme-carrier",
					usedMode: "credits" as const,
					orgKind: "default" as const,
					requestCount: 1,
				})),
			);
			const load = async (modelView: string) =>
				(await fetchStats(cookie, { modelView })).breakdown.filter((row) =>
					row.key.includes("colon-model"),
				);
			const mapping = await load("mapping");
			expect(
				Object.fromEntries(mapping.map((row) => [row.key, row.canonicalKey])),
			).toEqual({
				"ollama/colon-model:8b": "colon-model:8b",
				"ollama/colon-model:70b": "colon-model:70b",
				"acme-carrier/colon-model:au": "colon-model",
			});
			// The same names the canonical view groups by, which needs no hint.
			const canonical = await load("canonical");
			expect(canonical.map((row) => row.key).sort()).toEqual(
				mapping.map((row) => row.canonicalKey).sort(),
			);
			expect(canonical[0].canonicalKey).toBeUndefined();
		} finally {
			await db
				.delete(tables.globalModelStats)
				.where(inArray(tables.globalModelStats.usedModel, models));
		}
	});

	test("each composition panel ignores only its own active filter", async () => {
		const body = await fetchStats(cookie, {
			mode: "api-keys",
			kind: "devpass",
		});
		expect(body.totals.requestCount).toBe(0);
		expect(body.breakdown).toEqual([]);
		expect(body.composition.byMode).toEqual([
			expect.objectContaining({ key: "credits", requestCount: 2 }),
		]);
		expect(body.composition.byKind).toEqual([
			expect.objectContaining({ key: "default", requestCount: 5 }),
		]);
	});

	test("can omit daily breakdowns without changing totals or model costs", async () => {
		const full = await fetchStats(cookie);
		const summary = await fetchStats(cookie, {
			includeTimeseriesBreakdown: "false",
		});
		expect(full.timeseriesBreakdown.length).toBeGreaterThan(0);
		expect(summary).toEqual({ ...full, timeseriesBreakdown: [] });
	});

	test("an empty range has no dimension subtotal rows", async () => {
		const body = await fetchStats(cookie, {
			from: "2000-01-01",
			to: "2000-01-02",
		});
		expect(body.totals.requestCount).toBe(0);
		expect(body.breakdown).toEqual([]);
		expect(body.timeseriesBreakdown).toEqual([]);
		expect(body.timeseries.map((point) => point.requestCount)).toEqual([0, 0]);
	});

	test("blends every bucket when unfiltered", async () => {
		const body = await fetchStats(cookie);
		expect(body.totals.requestCount).toBe(18);
		expect(body.totals.cost).toBeCloseTo(1.85, 6);
		expect(body.totals.totalTokens).toBe(180);
	});

	test("narrows every metric to the selected mode, not just spend", async () => {
		const body = await fetchStats(cookie, { mode: "credits" });
		expect(body.totals.requestCount).toBe(12);
		expect(body.totals.cost).toBeCloseTo(1.25, 6);
		// Tokens and errors are scoped too — this is what the denormalized
		// per-mode column pairs could never do.
		expect(body.totals.totalTokens).toBe(120);
		expect(body.totals.inputTokens).toBe(60);
		expect(body.totals.errorCount).toBe(1);
	});

	test("narrows to the selected organization kind", async () => {
		const body = await fetchStats(cookie, { kind: "devpass" });
		expect(body.totals.requestCount).toBe(2);
		expect(body.totals.cost).toBeCloseTo(0.25, 6);
		expect(body.totals.totalTokens).toBe(20);
	});

	test("mode and kind filters compose", async () => {
		const body = await fetchStats(cookie, {
			mode: "credits",
			kind: "default",
		});
		expect(body.totals.requestCount).toBe(10);
		expect(body.totals.cost).toBeCloseTo(1, 6);
	});

	test("the modes partition the blended total exactly", async () => {
		const all = await fetchStats(cookie);
		const credits = await fetchStats(cookie, { mode: "credits" });
		const byok = await fetchStats(cookie, { mode: "api-keys" });
		const unknown = await fetchStats(cookie, { mode: "unknown" });
		expect(
			credits.totals.requestCount +
				byok.totals.requestCount +
				unknown.totals.requestCount,
		).toBe(all.totals.requestCount);
		expect(
			credits.totals.cost + byok.totals.cost + unknown.totals.cost,
		).toBeCloseTo(all.totals.cost, 6);
		expect(
			credits.totals.totalTokens +
				byok.totals.totalTokens +
				unknown.totals.totalTokens,
		).toBe(all.totals.totalTokens);
	});

	test("composition reconciles with the totals and honours the other filter", async () => {
		const body = await fetchStats(cookie);
		expect(
			body.composition.byMode.reduce((sum, item) => sum + item.requestCount, 0),
		).toBe(18);
		expect(
			body.composition.byKind.reduce((sum, item) => sum + item.requestCount, 0),
		).toBe(18);
		expect(
			body.composition.byKind.find((item) => item.key === "devpass")?.label,
		).toBe("DevPass");
		expect(
			body.composition.byKind.find((item) => item.key === "default")?.label,
		).toBe("PAYG");

		// byKind is scoped by the mode filter, so BYOK leaves only the PAYG org.
		const byok = await fetchStats(cookie, { mode: "api-keys" });
		expect(
			byok.composition.byKind.filter((item) => item.requestCount > 0),
		).toHaveLength(1);
		expect(
			byok.composition.byKind.find((item) => item.requestCount > 0)?.key,
		).toBe("default");
	});

	// Costs are stored in float4 columns. Summing them *as* float4 (Postgres'
	// default for SUM(real)) runs out of significant digits well before the
	// all-time totals this page shows, and the error depends on how the rows were
	// grouped — so the headline stopped matching the slices underneath it. A
	// handful of rows never showed it; the drift only appears at production
	// magnitude, hence the bulk fixture.
	test("large all-time sums stay exact and grouping-independent", async () => {
		const DAYS = 700;
		const PER_ROW_COST = 4321.1234;
		const days = Array.from(
			{ length: DAYS },
			(_, i) => new Date(DAY.getTime() - i * 24 * 60 * 60 * 1000), // eslint-disable-line no-mixed-operators
		);

		await db.insert(tables.globalModelStats).values(
			days.flatMap((day) =>
				BUCKETS.map((bucket) => ({
					dayTimestamp: day,
					usedModel: BULK_MODEL,
					usedProvider: "openai",
					usedMode: bucket.usedMode,
					orgKind: bucket.orgKind,
					requestCount: bucket.requestCount,
					cost: PER_ROW_COST,
				})),
			),
		);

		const from = days[days.length - 1].toISOString().split("T")[0];
		const body = await fetchStats(cookie, { from, to: DATE });

		// The reported symptom: the headline and the slices under it are the same
		// rows grouped two ways, so they have to agree to the cent.
		const byMode = body.composition.byMode.reduce(
			(sum, item) => sum + item.cost,
			0,
		);
		const byKind = body.composition.byKind.reduce(
			(sum, item) => sum + item.cost,
			0,
		);
		const timeseriesTotal = body.timeseries.reduce(
			(sum, point) => sum + point.cost,
			0,
		);
		expect(byMode).toBeCloseTo(body.totals.cost, 2);
		expect(byKind).toBeCloseTo(body.totals.cost, 2);
		expect(timeseriesTotal).toBeCloseTo(body.totals.cost, 2);

		// float4 rounds PER_ROW_COST on the way in, so compare against the value
		// the column actually holds rather than the literal above.
		const stored = Math.fround(PER_ROW_COST);
		expect(body.totals.cost).toBeCloseTo(
			stored * DAYS * BUCKETS.length + BASE_FIXTURE_COST, // eslint-disable-line no-mixed-operators
			2,
		);
	});

	test("groups the breakdown by billing mode and organization kind", async () => {
		const byMode = await fetchStats(cookie, { groupBy: "mode" });
		expect(
			byMode.breakdown.map((item) => `${item.key}:${item.requestCount}`).sort(),
		).toEqual(["api-keys:5", "credits:12", "unknown:1"]);
		expect(
			byMode.breakdown.find((item) => item.key === "api-keys")?.label,
		).toBe("BYOK");

		const byKind = await fetchStats(cookie, { groupBy: "kind" });
		expect(
			byKind.breakdown.map((item) => `${item.key}:${item.requestCount}`).sort(),
		).toEqual(["default:15", "devpass:2", "unknown:1"]);
	});
});
