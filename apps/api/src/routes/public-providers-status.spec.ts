import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { resetLocalPublicResponseCache } from "@/lib/public-response-cache.js";
import { deleteAll } from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import {
	db,
	eq,
	MAPPING_HISTORY_CUTOVER_SETTING_ID,
	tables,
} from "@llmgateway/db";
import { isStealthProvider, providers } from "@llmgateway/models";

import { STATUS_HISTORY_DAYS } from "./public-providers-status.js";

const PROVIDER_ID = "anthropic";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let seq = 0;

async function seedAt(
	hourTimestamp: Date,
	stats: { logsCount: number; upstreamErrorsCount?: number },
	modelProviderMappingId?: string,
) {
	seq += 1;
	await db.insert(tables.modelProviderMappingHistoryHourly).values({
		modelId: "claude-test",
		providerId: PROVIDER_ID,
		modelProviderMappingId: modelProviderMappingId ?? `status-test-${seq}`,
		usedMode: "credits",
		hourTimestamp,
		...stats,
	});
}

async function seedHour(
	hoursAgo: number,
	stats: {
		logsCount: number;
		clientErrorsCount?: number;
		gatewayErrorsCount?: number;
		upstreamErrorsCount?: number;
	},
	options: { usedMode?: "credits" | "api-keys"; providerId?: string } = {},
) {
	const ageMs = hoursAgo * HOUR_MS;
	const hourTimestamp = new Date(
		Math.floor((Date.now() - ageMs) / HOUR_MS) * HOUR_MS,
	);
	seq += 1;
	await db.insert(tables.modelProviderMappingHistoryHourly).values({
		modelId: "claude-test",
		providerId: options.providerId ?? PROVIDER_ID,
		modelProviderMappingId: `status-test-${seq}`,
		usedMode: options.usedMode ?? "credits",
		hourTimestamp,
		...stats,
	});
}

function summaryResponse(indicator: string) {
	return new Response(
		JSON.stringify({
			status: { indicator, description: `Status ${indicator}` },
			components: [{ name: "Claude API", status: "operational" }],
		}),
		{ headers: { "content-type": "application/json" } },
	);
}

const incidentsResponse = () =>
	new Response(
		JSON.stringify({
			incidents: [
				{
					id: "inc-1",
					name: "Elevated errors on Claude API",
					status: "resolved",
					impact: "minor",
					created_at: new Date(Date.now() - DAY_MS).toISOString(),
					resolved_at: new Date(Date.now() - DAY_MS + HOUR_MS).toISOString(),
					shortlink: "https://stspg.io/inc-1",
				},
			],
		}),
		{ headers: { "content-type": "application/json" } },
	);

async function statusPageHandler(input: string | URL | Request) {
	const url = String(input instanceof Request ? input.url : input);
	if (url.startsWith("https://status.claude.com/api/v2/summary.json")) {
		return summaryResponse("minor");
	}
	if (url.startsWith("https://status.claude.com/api/v2/incidents.json")) {
		return incidentsResponse();
	}
	return new Response("not found", { status: 404 });
}

const fetchMock = vi.fn(statusPageHandler);

describe("public providers status", () => {
	beforeEach(async () => {
		await deleteAll();
		await db.delete(tables.modelProviderMappingHistoryHourly);
		await redisClient.flushdb();
		resetLocalPublicResponseCache();
		fetchMock.mockReset();
		fetchMock.mockImplementation(statusPageHandler);
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await db.delete(tables.modelProviderMappingHistoryHourly);
		await deleteAll();
	});

	test("returns official status and measured history", async () => {
		await seedHour(1, {
			logsCount: 100,
			clientErrorsCount: 10,
			upstreamErrorsCount: 9,
		});
		await seedHour(30, { logsCount: 50, gatewayErrorsCount: 5 });
		await seedHour(
			1,
			{ logsCount: 1000, upstreamErrorsCount: 1000 },
			{
				usedMode: "api-keys",
			},
		);
		await seedHour(
			1,
			{ logsCount: 70, upstreamErrorsCount: 70 },
			{
				providerId: "openai",
			},
		);
		await seedHour((STATUS_HISTORY_DAYS + 2) * 24, {
			logsCount: 40,
			upstreamErrorsCount: 40,
		});

		const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
		expect(res.status).toBe(200);
		const body = await res.json();

		expect(body.providerId).toBe(PROVIDER_ID);
		expect(body.statusPageUrl).toBe("https://status.claude.com");
		expect(body.officialState).toBe("ok");
		expect(body.official).toMatchObject({
			indicator: "minor",
			components: [{ name: "Claude API", status: "operational" }],
			incidents: [
				{ id: "inc-1", impact: "minor", url: "https://stspg.io/inc-1" },
			],
		});

		expect(body.measured.days).toHaveLength(STATUS_HISTORY_DAYS);
		const today = new Date().toISOString().slice(0, 10);
		expect(body.measured.days.at(-1).date).toBe(today);
		expect(body.measured.last24h).toEqual({
			requestCount: 90,
			errorsCount: 9,
			uptime: 90,
		});
		expect(body.measured.last90d.requestCount).toBe(140);
		expect(body.measured.last90d.errorsCount).toBe(14);
		expect(
			body.measured.days.reduce(
				(sum: number, day: { requestCount: number }) => sum + day.requestCount,
				0,
			),
		).toBe(140);
		const idleDays = body.measured.days.filter(
			(day: { uptime: number | null }) => day.uptime === null,
		);
		expect(idleDays.length).toBeGreaterThanOrEqual(STATUS_HISTORY_DAYS - 3);
	});

	test("lists official status for public providers", async () => {
		await seedHour(2, { logsCount: 200, upstreamErrorsCount: 2 });
		await seedHour(30, { logsCount: 500, upstreamErrorsCount: 500 });
		const res = await app.request("/public/providers/status");
		expect(res.status).toBe(200);
		const body = await res.json();
		const ids = body.providers.map((p: { providerId: string }) => p.providerId);

		expect(ids).toContain(PROVIDER_ID);
		expect(ids).not.toContain("llmgateway");
		expect(ids).not.toContain("custom");
		for (const stealth of providers.filter((p) => isStealthProvider(p))) {
			expect(ids).not.toContain(stealth.id);
		}
		expect(
			body.providers.find(
				(p: { providerId: string }) => p.providerId === PROVIDER_ID,
			).official,
		).toEqual({ indicator: "minor", description: "Status minor" });
		expect(
			body.providers.find(
				(p: { providerId: string }) => p.providerId === PROVIDER_ID,
			).last24h,
		).toEqual({ requestCount: 200, errorsCount: 2, uptime: 99 });
		expect(
			body.providers.find(
				(p: { providerId: string }) => p.providerId === "openai",
			).last24h,
		).toEqual({ requestCount: 0, errorsCount: 0, uptime: null });
		const openai = body.providers.find(
			(p: { providerId: string }) => p.providerId === "openai",
		);
		expect(openai.official).toBeNull();
		expect(openai.officialState).toBe("unsupported");
	});

	test("caches official status between requests", async () => {
		await app.request(`/public/providers/status/${PROVIDER_ID}`);
		await app.request(`/public/providers/status/${PROVIDER_ID}`);

		expect(
			fetchMock.mock.calls.filter(([input]) =>
				String(input).endsWith("/summary.json"),
			),
		).toHaveLength(1);
	});

	test("still serves measured uptime when the status page is down", async () => {
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		await seedHour(1, { logsCount: 10 });

		const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
		expect(res.status).toBe(200);
		const body = await res.json();

		expect(body.official).toBeNull();
		expect(body.officialState).toBe("unavailable");
		expect(body.measured.last24h.requestCount).toBe(10);
	});

	test("caches a failing status page instead of refetching it", async () => {
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});

		await app.request(`/public/providers/status/${PROVIDER_ID}`);
		await app.request(`/public/providers/status/${PROVIDER_ID}`);

		expect(
			fetchMock.mock.calls.filter(([input]) =>
				String(input).endsWith("/summary.json"),
			),
		).toHaveLength(1);
	});

	test("keeps the last good status through a transient failure", async () => {
		await app.request(`/public/providers/status/${PROVIDER_ID}`);
		expect(
			await redisClient.get(
				"provider-official-status:last-good:https://status.claude.com",
			),
		).toContain('"state":"ok"');
		const responseKeys = await redisClient.keys("public-response:*");
		await redisClient.del(...responseKeys);
		resetLocalPublicResponseCache();
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});

		const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
		const body = await res.json();

		expect(body.officialState).toBe("ok");
		expect(body.official.indicator).toBe("minor");
	});

	test("ignores a corrupt last good status", async () => {
		await redisClient.set(
			"provider-official-status:last-good:https://status.claude.com",
			"not json",
		);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});

		const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
		expect(res.status).toBe(200);
		expect((await res.json()).officialState).toBe("unavailable");
	});

	test.each([
		[503, "unavailable", null],
		[404, "ok", 0],
	] as const)(
		"incidents feed answering %i reports %s",
		async (status, officialState, incidentCount) => {
			fetchMock.mockImplementation(async (input) => {
				const url = String(input);
				return url.endsWith("/incidents.json")
					? new Response("{}", {
							status,
							headers: { "content-type": "application/json" },
						})
					: await statusPageHandler(input);
			});

			const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
			const body = await res.json();

			expect(body.officialState).toBe(officialState);
			expect(body.official?.incidents.length ?? null).toBe(incidentCount);
		},
	);

	test("buckets traffic by UTC day", async () => {
		const today = new Date();
		const midnight = Date.UTC(
			today.getUTCFullYear(),
			today.getUTCMonth(),
			today.getUTCDate() - 2,
		);
		await seedAt(new Date(midnight - HOUR_MS), { logsCount: 300 });
		await seedAt(new Date(midnight), {
			logsCount: 200,
			upstreamErrorsCount: 50,
		});

		const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
		const { measured } = await res.json();
		const byDate = new Map(
			measured.days.map((day: { date: string }) => [day.date, day]),
		);

		expect(
			byDate.get(new Date(midnight - HOUR_MS).toISOString().slice(0, 10)),
		).toMatchObject({ requestCount: 300, uptime: 100 });
		expect(
			byDate.get(new Date(midnight).toISOString().slice(0, 10)),
		).toMatchObject({ requestCount: 200, errorsCount: 50, uptime: 75 });
	});

	test("does not double count regional mapping rows", async () => {
		await db
			.insert(tables.provider)
			.values({ id: PROVIDER_ID, name: "Anthropic", description: "test" })
			.onConflictDoNothing();
		await db.insert(tables.model).values({
			id: "status-test-model",
			name: "Status test model",
			family: "test",
		});
		await db.insert(tables.modelProviderMapping).values({
			id: "status-test-regional",
			modelId: "status-test-model",
			providerId: PROVIDER_ID,
			externalId: "status-test-model",
			region: "eu",
		});
		try {
			await seedHour(1, { logsCount: 100 }, {});
			await seedAt(
				new Date((Math.floor(Date.now() / HOUR_MS) - 1) * HOUR_MS),
				{ logsCount: 100 },
				"status-test-regional",
			);

			const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
			const { measured } = await res.json();

			expect(measured.last24h.requestCount).toBe(100);
		} finally {
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.id, "status-test-regional"));
			await db
				.delete(tables.model)
				.where(eq(tables.model.id, "status-test-model"));
		}
	});

	test("counts each request once across the history layout cutover", async () => {
		await db
			.insert(tables.provider)
			.values({ id: PROVIDER_ID, name: "Anthropic", description: "test" })
			.onConflictDoNothing();
		await db.insert(tables.model).values({
			id: "status-test-model",
			name: "Status test model",
			family: "test",
		});
		await db.insert(tables.modelProviderMapping).values({
			id: "status-test-regional",
			modelId: "status-test-model",
			providerId: PROVIDER_ID,
			externalId: "status-test-model",
			region: "eu",
		});
		const cutover = new Date((Math.floor(Date.now() / HOUR_MS) - 1) * HOUR_MS);
		const legacyHour = new Date(cutover.getTime() - HOUR_MS);
		await db.insert(tables.systemSetting).values({
			id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
			enabled: true,
			value: cutover.toISOString(),
		});
		try {
			// Before the cutover the root row also holds the 40 regional requests.
			await seedAt(legacyHour, { logsCount: 100 }, "status-test-root");
			await seedAt(legacyHour, { logsCount: 40 }, "status-test-regional");
			await seedAt(cutover, { logsCount: 60 }, "status-test-root");
			await seedAt(cutover, { logsCount: 40 }, "status-test-regional");

			const res = await app.request(`/public/providers/status/${PROVIDER_ID}`);
			const { measured } = await res.json();

			expect(measured.last24h.requestCount).toBe(200);
		} finally {
			await db
				.delete(tables.systemSetting)
				.where(eq(tables.systemSetting.id, MAPPING_HISTORY_CUTOVER_SETTING_ID));
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.id, "status-test-regional"));
			await db
				.delete(tables.model)
				.where(eq(tables.model.id, "status-test-model"));
		}
	});

	test.each([
		"unknown-provider",
		"llmgateway",
		"custom",
		...providers.filter((p) => isStealthProvider(p)).map((p) => p.id),
	])("returns 404 for %s", async (providerId) => {
		const res = await app.request(`/public/providers/status/${providerId}`);
		expect(res.status).toBe(404);
	});
});
