import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

vi.mock("@/lib/arena-benchmarks.js", () => ({
	getArenaBenchmarks: vi.fn(async () => ({ text: [], code: [] })),
	findArenaMatch: vi.fn(() => null),
}));

const PROVIDER_ID = "model-stats-test-carrier";
const MODEL_ID = "model-stats-test-model";

const HOUR_MS = 60 * 60_000;

interface SeedStats {
	logsCount: number;
	gatewayErrorsCount: number;
	totalTokens: number;
}

async function seedMinute(usedMode: "credits" | "api-keys", stats: SeedStats) {
	const minuteMs = 60_000;
	const previousMinute = Math.floor(Date.now() / minuteMs) - 1;
	await db.insert(tables.modelProviderMappingHistory).values({
		modelId: MODEL_ID,
		providerId: PROVIDER_ID,
		modelProviderMappingId: `${MODEL_ID}::${PROVIDER_ID}`,
		minuteTimestamp: new Date(previousMinute * minuteMs),
		usedMode,
		errorsCount: stats.gatewayErrorsCount,
		...stats,
	});
}

// The uptime page reads the hourly rollup, which the worker refreshes every
// minute for the in-progress hour.
async function seedHour(
	usedMode: "credits" | "api-keys",
	hourTimestamp: Date,
	stats: SeedStats &
		Partial<typeof tables.modelProviderMappingHistoryHourly.$inferInsert>,
) {
	await db.insert(tables.modelProviderMappingHistoryHourly).values({
		modelId: MODEL_ID,
		providerId: PROVIDER_ID,
		modelProviderMappingId: `${MODEL_ID}::${PROVIDER_ID}`,
		hourTimestamp,
		usedMode,
		errorsCount: stats.gatewayErrorsCount,
		...stats,
	});
}

describe("public model stats", () => {
	beforeEach(async () => {
		await deleteAll();
		await db.delete(tables.modelProviderMappingHistory);
		await db.delete(tables.modelProviderMappingHistoryHourly);
		await db.insert(tables.provider).values({
			id: PROVIDER_ID,
			name: "Test carrier",
			description: "Database-only carrier",
		});
		const credits = { logsCount: 10, gatewayErrorsCount: 1, totalTokens: 4000 };
		// A customer's broken key must not count against the provider.
		const byok = { logsCount: 50, gatewayErrorsCount: 50, totalTokens: 9000 };
		await seedMinute("credits", credits);
		await seedMinute("api-keys", byok);
		const currentHour = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS);
		await seedHour("credits", currentHour, {
			...credits,
			performanceRequestCount: 10,
			performanceGatewayErrors: 1,
		});
		await seedHour("api-keys", currentHour, byok);
		// Just outside the 24h window: must not be counted.
		const dayMs = 24 * HOUR_MS;
		await seedHour("credits", new Date(currentHour.getTime() - dayMs), {
			logsCount: 500,
			gatewayErrorsCount: 0,
			totalTokens: 1_000_000,
		});
	});

	afterEach(async () => {
		await db.delete(tables.modelProviderMappingHistory);
		await db.delete(tables.modelProviderMappingHistoryHourly);
		await db.delete(tables.provider).where(eq(tables.provider.id, PROVIDER_ID));
		await deleteAll();
	});

	test("uptime excludes bring-your-own-key traffic", async () => {
		const res = await app.request(`/internal/models/${MODEL_ID}/uptime`);
		expect(res.status).toBe(200);
		const body = await res.json();
		const provider = body.providers.find(
			(p: { providerId: string }) => p.providerId === PROVIDER_ID,
		);
		expect(provider.logsCount).toBe(10);
		expect(provider.errorsCount).toBe(1);
		expect(provider.uptime).toBe(90);
		expect(provider.totalTokens).toBe(4000);
	});

	test("uptime returns 24 zero-filled hourly buckets", async () => {
		const res = await app.request(`/internal/models/${MODEL_ID}/uptime`);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.windowMinutes).toBe(24 * 60);
		expect(body.bucketMinutes).toBe(60);
		const provider = body.providers.find(
			(p: { providerId: string }) => p.providerId === PROVIDER_ID,
		);
		const points: {
			timestamp: string;
			logsCount: number;
			totalTokens: number;
		}[] = provider.points;
		expect(points).toHaveLength(24);
		for (const [i, point] of points.entries()) {
			expect(new Date(point.timestamp).getTime() % HOUR_MS).toBe(0);
			if (i > 0) {
				expect(
					new Date(point.timestamp).getTime() -
						new Date(points[i - 1].timestamp).getTime(),
				).toBe(HOUR_MS);
			}
		}
		const busy = points.filter((p) => p.logsCount > 0);
		expect(busy).toHaveLength(1);
		expect(busy[0].totalTokens).toBe(4000);
	});

	test("benchmarks and uptime use the same weighted samples and valid attempts", async () => {
		const now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
		await db.delete(tables.modelProviderMappingHistoryHourly);
		await seedHour("credits", new Date(now - HOUR_MS), {
			logsCount: 2000,
			gatewayErrorsCount: 1,
			totalTokens: 150_000,
			clientErrorsCount: 100,
			cachedCount: 800,
			canceledCount: 100,
			performanceRequestCount: 1000,
			performanceGatewayErrors: 1,
			effectiveTtftMs: 400,
			effectiveTtftCount: 1,
			responseDurationMs: 6000,
			responseCount: 3,
			throughputOutputTokens: 1,
			throughputDurationMs: 3000,
		});
		await seedHour("credits", new Date(now), {
			logsCount: 1500,
			gatewayErrorsCount: 0,
			totalTokens: 75_000,
			upstreamErrorsCount: 1,
			performanceRequestCount: 1500,
			performanceUpstreamErrors: 1,
			effectiveTtftMs: 300,
			effectiveTtftCount: 3,
			responseDurationMs: 4000,
			responseCount: 5,
			throughputOutputTokens: 2,
			throughputDurationMs: 3000,
		});
		await seedHour("credits", new Date(now + HOUR_MS), {
			logsCount: 800,
			gatewayErrorsCount: 800,
			totalTokens: 1000,
		});
		for (const endpoint of ["benchmarks", "uptime"]) {
			const res = await app.request(`/internal/models/${MODEL_ID}/${endpoint}`);
			expect(res.status).toBe(200);
			const [provider] = (await res.json()).providers;
			expect(provider).toMatchObject({
				logsCount: 2500,
				totalRequests: 3500,
				requestCount: 2500,
				errorsCount: 2,
				uptime: 99.92,
				errorRate: 0.08,
				ttftCount: 4,
				tokensPerSecond: 0.5,
			});
			if (endpoint === "benchmarks") {
				expect(provider.avgTimeToFirstToken).toBe(175);
			} else {
				expect(provider).toMatchObject({
					clientErrorsCount: 0,
					totalClientErrors: 100,
					avgTtft: 175,
					avgDuration: 1250,
					totalTokens: 225_000,
				});
				expect(provider.points.at(-2)).toMatchObject({
					clientErrorsCount: 100,
					avgTtft: 400,
					avgDuration: 2000,
					cachedCount: 800,
				});
				expect(provider.points.at(-1)).toMatchObject({
					avgTtft: 100,
					avgDuration: 800,
				});
			}
		}
	});

	test("legacy hours do not inflate the performance sample size", async () => {
		const now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
		await seedHour("credits", new Date(now - HOUR_MS), {
			logsCount: 2000,
			gatewayErrorsCount: 150,
			clientErrorsCount: 1500,
			totalTokens: 10_000,
			totalDuration: 30_000,
			totalOutputTokens: 1200,
		});
		for (const endpoint of ["benchmarks", "uptime"]) {
			const res = await app.request(`/internal/models/${MODEL_ID}/${endpoint}`);
			const [provider] = (await res.json()).providers;
			expect(provider).toMatchObject({
				logsCount: 10,
				totalRequests: 2010,
				requestCount: 10,
				errorsCount: 1,
				uptime: 90,
				tokensPerSecond: null,
			});
		}
	});

	test("keeps offset history in the same UTC bucket as its totals", async () => {
		const now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
		const halfHour = HOUR_MS / 2;
		await seedHour("credits", new Date(now - halfHour), {
			logsCount: 4,
			gatewayErrorsCount: 0,
			totalTokens: 300,
		});
		const res = await app.request(`/internal/models/${MODEL_ID}/uptime`);
		const [provider] = (await res.json()).providers;
		expect(provider.totalRequests).toBe(14);
		expect(provider.points.at(-2)).toMatchObject({
			logsCount: 4,
			totalTokens: 300,
		});
	});

	test("marks unmeasured uptime, latency and speed unavailable", async () => {
		await db.update(tables.modelProviderMappingHistoryHourly).set({
			clientErrorsCount: 10,
			performanceRequestCount: 0,
			performanceGatewayErrors: 0,
			gatewayErrorsCount: 0,
			totalDuration: 100,
			totalOutputTokens: 100,
			totalTimeToFirstToken: 500,
			timeToFirstTokenCount: 1,
		});
		for (const endpoint of ["benchmarks", "uptime"]) {
			const res = await app.request(`/internal/models/${MODEL_ID}/${endpoint}`);
			const [provider] = (await res.json()).providers;
			expect(provider).toMatchObject({
				requestCount: 0,
				uptime: null,
				errorRate: endpoint === "benchmarks" ? 0 : null,
				tokensPerSecond: null,
				ttftCount: 0,
			});
			expect(
				endpoint === "benchmarks"
					? provider.avgTimeToFirstToken
					: provider.avgTtft,
			).toBeNull();
		}
	});

	test("benchmarks exclude bring-your-own-key traffic", async () => {
		const res = await app.request(`/internal/models/${MODEL_ID}/benchmarks`);
		expect(res.status).toBe(200);
		const body = await res.json();
		const provider = body.providers.find(
			(p: { providerId: string }) => p.providerId === PROVIDER_ID,
		);
		expect(provider.logsCount).toBe(10);
		expect(provider.errorsCount).toBe(1);
		expect(provider.uptime).toBe(90);
	});
	test("benchmarks and uptime keep eligible providers with no history", async () => {
		await db.insert(tables.model).values({ id: MODEL_ID, family: "test" });
		await db.insert(tables.modelProviderMapping).values({
			id: `${MODEL_ID}::${PROVIDER_ID}`,
			modelId: MODEL_ID,
			providerId: PROVIDER_ID,
			externalId: MODEL_ID,
		});
		try {
			await db.delete(tables.modelProviderMappingHistoryHourly);
			for (const endpoint of ["benchmarks", "uptime"]) {
				const res = await app.request(
					`/internal/models/${MODEL_ID}/${endpoint}`,
				);
				expect(res.status).toBe(200);
				const body = await res.json();
				expect(
					body.providers.find(
						(row: { providerId: string }) => row.providerId === PROVIDER_ID,
					),
				).toMatchObject({ logsCount: 0, errorsCount: 0, uptime: null });
			}
		} finally {
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.modelId, MODEL_ID));
			await db.delete(tables.model).where(eq(tables.model.id, MODEL_ID));
		}
	});
	test.each(["inactive", "deactivated", "future"])(
		"benchmarks apply %s eligibility only to idle providers",
		async (eligibility) => {
			await db.insert(tables.model).values({ id: MODEL_ID, family: "test" });
			await db.insert(tables.modelProviderMapping).values({
				id: `${MODEL_ID}::${PROVIDER_ID}`,
				modelId: MODEL_ID,
				providerId: PROVIDER_ID,
				externalId: MODEL_ID,
				deactivatedAt:
					eligibility === "inactive"
						? null
						: new Date(
								Date.now() + (eligibility === "future" ? HOUR_MS : -HOUR_MS),
							),
			});
			try {
				if (eligibility === "inactive") {
					await db
						.update(tables.provider)
						.set({ status: "inactive" })
						.where(eq(tables.provider.id, PROVIDER_ID));
				}
				await db.delete(tables.modelProviderMappingHistoryHourly);
				const res = await app.request(
					`/internal/models/${MODEL_ID}/benchmarks`,
				);
				expect(res.status).toBe(200);
				const body = await res.json();
				expect(
					body.providers.some(
						(row: { providerId: string }) => row.providerId === PROVIDER_ID,
					),
				).toBe(eligibility === "future");
				await seedHour(
					"credits",
					new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS),
					{
						logsCount: 1,
						performanceRequestCount: 1,
						gatewayErrorsCount: 0,
						totalTokens: 10,
					},
				);
				const historical = await app.request(
					`/internal/models/${MODEL_ID}/benchmarks`,
				);
				expect(
					(await historical.json()).providers.find(
						(row: { providerId: string }) => row.providerId === PROVIDER_ID,
					),
				).toMatchObject({ logsCount: 1 });
			} finally {
				await db
					.delete(tables.modelProviderMapping)
					.where(eq(tables.modelProviderMapping.modelId, MODEL_ID));
				await db.delete(tables.model).where(eq(tables.model.id, MODEL_ID));
			}
		},
	);
});
