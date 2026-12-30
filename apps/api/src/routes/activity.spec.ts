import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import {
	createTestUser,
	deleteAll,
	aggregateLogsForTesting,
} from "@/testing.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("activity endpoint", () => {
	let token: string;
	beforeEach(async () => {
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
		});

		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId: "test-org-id",
		});

		await db.insert(tables.project).values([
			{
				id: "test-project-id",
				name: "Test Project",
				organizationId: "test-org-id",
			},
			{
				id: "test-project-id-2",
				name: "Test Project 2",
				organizationId: "test-org-id",
			},
		]);

		await db.insert(tables.apiKey).values([
			{
				id: "test-api-key-id",
				...hashApiKeyForStorage("test-token"),
				projectId: "test-project-id",
				description: "Test API Key",
				createdBy: "test-user-id",
			},
			{
				id: "test-api-key-id-2",
				...hashApiKeyForStorage("test-token-2"),
				projectId: "test-project-id-2",
				description: "Test API Key 2",
				createdBy: "test-user-id",
			},
		]);

		await db.insert(tables.providerKey).values({
			id: "test-provider-key-id",
			...encryptProviderKeyForStorage(
				"test-provider-token",
				"test-provider-key-id",
				"test-org-id",
			),
			provider: "openai",
			organizationId: "test-org-id",
		});

		// Insert some log entries with different dates
		const today = new Date();
		const yesterday = new Date(today);
		yesterday.setDate(yesterday.getDate() - 1);
		const twoDaysAgo = new Date(today);
		twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);

		await db.insert(tables.log).values([
			{
				id: "log-1",
				requestId: "log-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				messages: JSON.stringify([{ role: "user", content: "Hello" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "log-2",
				requestId: "log-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 200,
				requestedModel: "gpt-3.5-turbo",
				requestedProvider: "openai",
				usedModel: "gpt-3.5-turbo",
				usedProvider: "openai",
				responseSize: 800,
				promptTokens: "5",
				completionTokens: "15",
				totalTokens: "20",
				messages: JSON.stringify([{ role: "user", content: "Hi" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "log-3",
				requestId: "log-3",
				createdAt: yesterday,
				updatedAt: yesterday,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 150,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1200,
				promptTokens: "15",
				completionTokens: "25",
				totalTokens: "40",
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "log-4",
				requestId: "log-4",
				createdAt: twoDaysAgo,
				updatedAt: twoDaysAgo,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 180,
				requestedModel: "gpt-3.5-turbo",
				requestedProvider: "openai",
				usedModel: "gpt-3.5-turbo",
				usedProvider: "openai",
				responseSize: 900,
				promptTokens: "8",
				completionTokens: "18",
				totalTokens: "26",
				messages: JSON.stringify([{ role: "user", content: "Query" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "log-5",
				requestId: "log-5",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id-2",
				apiKeyId: "test-api-key-id-2",
				duration: 50,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 500,
				promptTokens: "4",
				completionTokens: "6",
				totalTokens: "10",
				messages: JSON.stringify([{ role: "user", content: "Another" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		// Aggregate logs into the hourly stats tables for the activity endpoint
		await aggregateLogsForTesting();
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("provider deletion preserves logs and usage after log retention", async () => {
		const providerId = "deleted-usage-provider";
		const modelId = "shared-usage-model";
		const mappingId = "deleted-usage-mapping";
		try {
			await db.insert(tables.provider).values({
				id: providerId,
				name: "Retired provider",
				description: "Test provider",
			});
			await db.insert(tables.model).values({ id: modelId, family: "test" });
			await db
				.insert(tables.modelProviderMapping)
				.values({ id: mappingId, providerId, modelId, externalId: modelId });
			await db
				.update(tables.providerKey)
				.set({ provider: providerId })
				.where(eq(tables.providerKey.id, "test-provider-key-id"));
			await db
				.update(tables.log)
				.set({
					usedModel: `${providerId}/${modelId}`,
					usedProvider: providerId,
					usedModelMapping: mappingId,
					cost: 0.25,
				})
				.where(eq(tables.log.id, "log-1"));
			await aggregateLogsForTesting();
			const logBefore = await db.query.log.findFirst({
				where: { id: { eq: "log-1" } },
			});
			const headers = { Cookie: token };
			const paths = [
				"/activity?projectId=test-project-id&days=7",
				"/activity?apiKeyId=test-api-key-id&days=7",
			];
			const before = [];
			for (const path of paths) {
				const response = await app.request(path, { headers });
				expect(response.status).toBe(200);
				before.push(await response.json());
			}

			await db
				.delete(tables.provider)
				.where(eq(tables.provider.id, providerId));

			expect(
				await db.query.modelProviderMapping.findFirst({
					where: { id: { eq: mappingId } },
				}),
			).toBeUndefined();
			expect(
				await db.query.model.findFirst({ where: { id: { eq: modelId } } }),
			).toBeDefined();
			expect(
				await db.query.providerKey.findFirst({
					where: { id: { eq: "test-provider-key-id" } },
				}),
			).toMatchObject({ provider: providerId });
			expect(
				await db.query.log.findFirst({ where: { id: { eq: "log-1" } } }),
			).toEqual(logBefore);
			const logs = await app.request(
				`/logs?projectId=test-project-id&provider=${providerId}`,
				{ headers },
			);
			expect(logs.status).toBe(200);
			expect((await logs.json()).logs).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id: "log-1",
						usedProvider: providerId,
						cost: 0.25,
					}),
				]),
			);

			// Retention can prune the request without removing aggregated usage.
			await db.delete(tables.log).where(eq(tables.log.id, "log-1"));
			for (const [index, path] of paths.entries()) {
				const response = await app.request(path, { headers });
				expect(response.status).toBe(200);
				const after = await response.json();
				expect(after).toEqual(before[index]);
				expect(after.activity).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							modelBreakdown: expect.arrayContaining([
								expect.objectContaining({
									id: `${providerId}/${modelId}`,
									provider: providerId,
									requestCount: 1,
									totalTokens: 30,
									cost: 0.25,
								}),
							]),
						}),
					]),
				);
			}
		} finally {
			await db
				.delete(tables.provider)
				.where(eq(tables.provider.id, providerId));
			await db.delete(tables.model).where(eq(tables.model.id, modelId));
		}
	});

	test("GET /activity should return activity data grouped by day", async () => {
		// Mock authentication
		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data).toHaveProperty("activity");
		expect(Array.isArray(data.activity)).toBe(true);
		expect(data.activity.length).toBe(3); // Today, yesterday, and two days ago

		// Check structure of the response
		const firstDay = data.activity[0];
		expect(firstDay).toHaveProperty("date");
		expect(firstDay).toHaveProperty("requestCount");
		expect(firstDay).toHaveProperty("inputTokens");
		expect(firstDay).toHaveProperty("outputTokens");
		expect(firstDay).toHaveProperty("totalTokens");
		expect(firstDay).toHaveProperty("cost");
		expect(firstDay).toHaveProperty("modelBreakdown");
		expect(Array.isArray(firstDay.modelBreakdown)).toBe(true);

		// Check model breakdown
		const modelData = firstDay.modelBreakdown[0];
		expect(modelData).toHaveProperty("id");
		expect(modelData).toHaveProperty("provider");
		expect(modelData).toHaveProperty("requestCount");
		expect(modelData).toHaveProperty("inputTokens");
		expect(modelData).toHaveProperty("outputTokens");
		expect(modelData).toHaveProperty("totalTokens");
		expect(modelData).toHaveProperty("cost");
	});

	test("GET /activity splits cache tokens and costs per model", async () => {
		await db.delete(tables.log);

		const today = new Date();
		await db.insert(tables.log).values([
			{
				id: "model-cache-1",
				requestId: "model-cache-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "1000",
				completionTokens: "200",
				cachedTokens: "600",
				cacheWriteTokens: "100",
				totalTokens: "1200",
				cost: 0.5,
				inputCost: 0.1,
				outputCost: 0.2,
				cachedInputCost: 0.06,
				cacheWriteInputCost: 0.14,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "model-cache-2",
				requestId: "model-cache-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "claude-3-sonnet",
				requestedProvider: "anthropic",
				usedModel: "claude-3-sonnet",
				usedProvider: "anthropic",
				responseSize: 1000,
				promptTokens: "300",
				completionTokens: "50",
				totalTokens: "350",
				cost: 0.2,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();
		const models = data.activity[0].modelBreakdown;

		expect(models.find((m: any) => m.id === "gpt-4")).toMatchObject({
			inputTokens: 1000,
			cachedTokens: 600,
			cacheWriteTokens: 100,
			inputCost: expect.closeTo(0.1, 6),
			outputCost: expect.closeTo(0.2, 6),
			cachedInputCost: expect.closeTo(0.06, 6),
			cacheWriteInputCost: expect.closeTo(0.14, 6),
		});
		expect(models.find((m: any) => m.id === "claude-3-sonnet")).toMatchObject({
			inputTokens: 300,
			cachedTokens: 0,
			cacheWriteTokens: 0,
		});
	});

	test("GET /activity should zero-fill missing days for from/to range", async () => {
		const today = new Date();
		const fiveDaysAgo = new Date(today);
		fiveDaysAgo.setUTCDate(fiveDaysAgo.getUTCDate() - 5);
		const fromStr = fiveDaysAgo.toISOString().slice(0, 10);
		const toStr = today.toISOString().slice(0, 10);

		const params = new URLSearchParams({
			from: fromStr,
			to: toStr,
			timezone: "UTC",
		});
		const res = await app.request("/activity?" + params, {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();
		expect(Array.isArray(data.activity)).toBe(true);
		// Six contiguous days (fromStr..toStr inclusive), even though only three
		// of them have logged activity — the rest must be zero-filled.
		expect(data.activity.length).toBe(6);
		expect(data.activity.map((d: { date: string }) => d.date)).toEqual([
			...Array.from({ length: 6 }, (_, i) => {
				const d = new Date(fiveDaysAgo);
				d.setUTCDate(d.getUTCDate() + i);
				return d.toISOString().slice(0, 10);
			}),
		]);

		// The oldest day in the window has no activity and must be a zero row.
		const emptyDay = data.activity[0];
		expect(emptyDay.requestCount).toBe(0);
		expect(emptyDay.cost).toBe(0);
		expect(emptyDay.totalTokens).toBe(0);
		expect(emptyDay.modelBreakdown).toEqual([]);
	});

	test("GET /activity covers the dashboard's all-time range day by day", async () => {
		const res = await app.request(
			"/activity?from=2020-01-01&to=2026-12-31&timezone=Europe/Berlin",
			{ headers: { Cookie: token } },
		);

		expect(res.status).toBe(200);
		const { activity } = (await res.json()) as {
			activity: { date: string }[];
		};
		const dates = activity.map((day) => day.date);
		expect(dates[0]).toBe("2020-01-01");
		expect(dates.at(-1)).toBe("2026-12-31");
		// Seven years with two leap days.
		expect(new Set(dates).size).toBe(2557);
		expect(dates).toHaveLength(2557);
	});

	test("GET /activity leaves out a day the time zone skipped", async () => {
		const res = await app.request(
			"/activity?from=2011-12-28&to=2012-01-01&timezone=Pacific/Apia",
			{ headers: { Cookie: token } },
		);

		const { activity } = (await res.json()) as {
			activity: { date: string }[];
		};
		expect(activity.map((day) => day.date)).toEqual([
			"2011-12-28",
			"2011-12-29",
			"2011-12-31",
			"2012-01-01",
		]);
	});

	test("GET /activity keeps covering the all-time range after ten years", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2031-06-30T12:00:00Z"),
		});
		try {
			await deleteAll();
			const cookie = await createTestUser();
			const res = await app.request(
				"/activity?from=2020-01-01&to=2031-07-01&timezone=Pacific/Kiritimati",
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			const tooLong = await app.request(
				"/activity?from=2019-12-31&to=2031-07-01",
				{ headers: { Cookie: cookie } },
			);
			expect(tooLong.status).toBe(400);
		} finally {
			vi.useRealTimers();
		}
	});

	test.each([
		["a range over ten years", "from=2000-01-01&to=2020-01-01"],
		["a day count over ten years", "days=3661"],
		[
			"a from date that is not a calendar date",
			"from=2024-02-31&to=2024-03-01",
		],
		["dates before 1970", "from=0999-01-01&to=0999-01-02"],
		["dates after 2999", "from=9999-12-30&to=9999-12-31"],
		["a to date in another format", "from=2024-01-01&to=01/02/2024"],
	])("GET /activity answers 400 for %s", async (_case, query) => {
		const res = await app.request(`/activity?${query}`, {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(400);
	});

	test("GET /activity should filter by projectId", async () => {
		const params = new URLSearchParams({
			days: "7",
			projectId: "test-project-id-2",
		});
		const res = await app.request("/activity?" + params, {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();
		expect(Array.isArray(data.activity)).toBe(true);
		expect(data.activity.length).toBe(1);
	});

	test("GET /activity should default to 7 days when no date params provided", async () => {
		const res = await app.request("/activity", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();
		expect(Array.isArray(data.activity)).toBe(true);
	});

	test("GET /activity should include end-user customer keys in api key breakdown", async () => {
		const today = new Date();

		await db.insert(tables.endCustomer).values({
			id: "test-end-customer-id",
			organizationId: "test-org-id",
			projectId: "test-project-id",
			externalId: "customer-a",
		});

		await db.insert(tables.wallet).values({
			id: "test-wallet-id",
			endCustomerId: "test-end-customer-id",
			projectId: "test-project-id",
			organizationId: "test-org-id",
		});

		await db.insert(tables.apiKey).values({
			id: "test-end-user-customer-key-id",
			...hashApiKeyForStorage("euck_test-token"),
			projectId: "test-project-id",
			description: "Embedded end-user: customer-a",
			keyType: "end_user_customer",
			endCustomerWalletId: "test-wallet-id",
			createdBy: "test-user-id",
		});

		await db.insert(tables.log).values({
			id: "end-user-customer-log",
			requestId: "end-user-customer-log",
			createdAt: today,
			updatedAt: today,
			organizationId: "test-org-id",
			projectId: "test-project-id",
			apiKeyId: "test-end-user-customer-key-id",
			endCustomerWalletId: "test-wallet-id",
			endCustomerId: "test-end-customer-id",
			duration: 100,
			requestedModel: "gpt-4",
			requestedProvider: "openai",
			usedModel: "gpt-4",
			usedProvider: "openai",
			responseSize: 1000,
			promptTokens: "11",
			completionTokens: "22",
			totalTokens: "33",
			cost: 0.12,
			messages: JSON.stringify([{ role: "user", content: "Hello" }]),
			mode: "credits",
			usedMode: "credits",
		});

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7&groupBy=apiKey", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();
		const breakdowns = data.activity.flatMap(
			(row: { apiKeyBreakdown: Array<{ id: string; description: string }> }) =>
				row.apiKeyBreakdown,
		);

		expect(breakdowns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "test-end-user-customer-key-id",
					description: "Embedded end-user: customer-a",
				}),
			]),
		);
	});

	test("GET /activity reports the stable playground key", async () => {
		const today = new Date();

		await db.insert(tables.apiKey).values({
			id: "playground-key",
			...hashApiKeyForStorage("playground-token"),
			projectId: "test-project-id",
			description: "Playground",
			kind: "playground",
			createdBy: "test-user-id",
		});

		await db.insert(tables.log).values(
			[0, 1].map((index) => ({
				id: `playground-log-${index + 1}`,
				requestId: `playground-log-${index + 1}`,
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "playground-key",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cost: index === 0 ? 0.2 : 0.3,
				messages: JSON.stringify([{ role: "user", content: "Hello" }]),
				mode: "credits" as const,
				usedMode: "credits" as const,
			})),
		);

		await aggregateLogsForTesting();

		const res = await app.request(
			"/activity?days=7&projectId=test-project-id&groupBy=apiKey",
			{ headers: { Cookie: token } },
		);
		expect(res.status).toBe(200);
		const data = await res.json();
		const playgroundEntries = data.activity
			.flatMap(
				(row: {
					apiKeyBreakdown: Array<{
						id: string;
						description: string;
						requestCount: number;
						cost: number;
					}>;
				}) => row.apiKeyBreakdown,
			)
			.filter((entry: { id: string }) => entry.id === "playground-key");

		expect(playgroundEntries).toHaveLength(1);
		expect(playgroundEntries[0]).toMatchObject({
			id: "playground-key",
			description: "Playground",
			requestCount: 2,
		});
		expect(playgroundEntries[0].cost).toBeCloseTo(0.5, 5);

		const filteredResponse = await app.request(
			"/activity?days=7&projectId=test-project-id&groupBy=apiKey&apiKeyId=playground-key",
			{ headers: { Cookie: token } },
		);
		expect(filteredResponse.status).toBe(200);
		const filteredData = await filteredResponse.json();
		const filteredEntries = filteredData.activity.flatMap(
			(row: {
				apiKeyBreakdown: Array<{
					id: string;
					requestCount: number;
					cost: number;
				}>;
			}) => row.apiKeyBreakdown,
		);
		expect(filteredEntries).toHaveLength(1);
		expect(filteredEntries[0]).toMatchObject({
			id: "playground-key",
			requestCount: 2,
		});
		expect(filteredEntries[0].cost).toBeCloseTo(0.5, 5);
	});

	test("GET /activity should require authentication", async () => {
		const res = await app.request("/activity?days=7");
		expect(res.status).toBe(401);
	});

	test("GET /activity should bucket dates in the requested timezone", async () => {
		await db.delete(tables.log);

		// Late evening UTC yesterday is already the next day in Athens (UTC+2/+3)
		const lateUtc = new Date();
		lateUtc.setUTCDate(lateUtc.getUTCDate() - 1);
		lateUtc.setUTCHours(23, 30, 0, 0);

		await db.insert(tables.log).values({
			id: "tz-test-1",
			requestId: "tz-test-1",
			createdAt: lateUtc,
			updatedAt: lateUtc,
			organizationId: "test-org-id",
			projectId: "test-project-id",
			apiKeyId: "test-api-key-id",
			duration: 100,
			requestedModel: "gpt-4",
			requestedProvider: "openai",
			usedModel: "gpt-4",
			usedProvider: "openai",
			responseSize: 1000,
			promptTokens: "10",
			completionTokens: "20",
			totalTokens: "30",
			messages: JSON.stringify([{ role: "user", content: "Test" }]),
			mode: "api-keys",
			usedMode: "api-keys",
		});

		await aggregateLogsForTesting();

		const utcRes = await app.request("/activity?days=7&timezone=UTC", {
			headers: {
				Cookie: token,
			},
		});
		expect(utcRes.status).toBe(200);
		const utcData = await utcRes.json();
		expect(utcData.activity.length).toBe(1);
		expect(utcData.activity[0].date).toBe(lateUtc.toISOString().slice(0, 10));

		const athensRes = await app.request(
			"/activity?days=7&timezone=Europe/Athens",
			{
				headers: {
					Cookie: token,
				},
			},
		);
		expect(athensRes.status).toBe(200);
		const athensData = await athensRes.json();
		expect(athensData.activity.length).toBe(1);
		const expectedAthensDate = new Intl.DateTimeFormat("en-CA", {
			timeZone: "Europe/Athens",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).format(lateUtc);
		expect(athensData.activity[0].date).toBe(expectedAthensDate);
		expect(athensData.activity[0].date).not.toBe(utcData.activity[0].date);
	});

	test("GET /activity hourly buckets should align with the requested timezone", async () => {
		const res = await app.request(
			"/activity?timeRange=24h&timezone=Asia/Kolkata",
			{
				headers: {
					Cookie: token,
				},
			},
		);

		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.granularity).toBe("hourly");
		expect(data.activity.length).toBeGreaterThan(0);

		// Kolkata is UTC+5:30, so UTC hour buckets land on half-hour wall times
		for (const row of data.activity) {
			expect(row.date).toMatch(/T\d{2}:30:00$/);
		}

		// The logs inserted "now" in beforeEach must land in a padded slot
		const totalRequests = data.activity.reduce(
			(sum: number, row: { requestCount: number }) => sum + row.requestCount,
			0,
		);
		expect(totalRequests).toBeGreaterThan(0);
	});

	test("GET /activity should reject an invalid timezone", async () => {
		const res = await app.request("/activity?days=7&timezone=not/a-zone", {
			headers: {
				Cookie: token,
			},
		});
		expect(res.status).toBe(400);
	});

	test("GET /activity should correctly aggregate token counts", async () => {
		// Clear existing logs and insert test data with known values
		await db.delete(tables.log);

		const today = new Date();
		const yesterday = new Date(today);
		yesterday.setDate(yesterday.getDate() - 1);

		await db.insert(tables.log).values([
			{
				id: "token-test-1",
				requestId: "token-test-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 1000,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "200",
				totalTokens: "300",
				cost: 0.1,
				inputCost: 0.05,
				outputCost: 0.05,
				requestCost: 0,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "token-test-2",
				requestId: "token-test-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 1500,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1500,
				promptTokens: "150",
				completionTokens: "250",
				totalTokens: "400",
				cost: 0.15,
				inputCost: 0.07,
				outputCost: 0.08,
				requestCost: 0,
				messages: JSON.stringify([{ role: "user", content: "Test2" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "token-test-3",
				requestId: "token-test-3",
				createdAt: yesterday,
				updatedAt: yesterday,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 2000,
				requestedModel: "claude-3-sonnet",
				requestedProvider: "anthropic",
				usedModel: "claude-3-sonnet",
				usedProvider: "anthropic",
				responseSize: 2000,
				promptTokens: "300",
				completionTokens: "500",
				totalTokens: "800",
				cost: 0.25,
				inputCost: 0.1,
				outputCost: 0.15,
				requestCost: 0,
				messages: JSON.stringify([{ role: "user", content: "Test3" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		// Verify the response structure
		expect(Array.isArray(data.activity)).toBe(true);
		expect(data.activity.length).toBeGreaterThan(0);

		// Calculate totals from the response
		const totalRequests = data.activity.reduce(
			(sum: number, day: any) => sum + day.requestCount,
			0,
		);
		const totalTokens = data.activity.reduce(
			(sum: number, day: any) => sum + day.totalTokens,
			0,
		);
		const totalInputTokens = data.activity.reduce(
			(sum: number, day: any) => sum + day.inputTokens,
			0,
		);
		const totalOutputTokens = data.activity.reduce(
			(sum: number, day: any) => sum + day.outputTokens,
			0,
		);
		const totalCost = data.activity.reduce(
			(sum: number, day: any) => sum + day.cost,
			0,
		);

		// Verify correct aggregation
		expect(totalRequests).toBe(3);
		expect(totalTokens).toBe(1500); // 300 + 400 + 800
		expect(totalInputTokens).toBe(550); // 100 + 150 + 300
		expect(totalOutputTokens).toBe(950); // 200 + 250 + 500
		expect(totalCost).toBeCloseTo(0.5, 2); // 0.10 + 0.15 + 0.25

		// Verify individual days
		const todayData = data.activity.find((day: any) => day.requestCount === 2);
		const yesterdayData = data.activity.find(
			(day: any) => day.requestCount === 1,
		);

		expect(todayData).toBeDefined();
		expect(todayData.totalTokens).toBe(700); // 300 + 400
		expect(todayData.inputTokens).toBe(250); // 100 + 150
		expect(todayData.outputTokens).toBe(450); // 200 + 250

		expect(yesterdayData).toBeDefined();
		expect(yesterdayData.totalTokens).toBe(800);
		expect(yesterdayData.inputTokens).toBe(300);
		expect(yesterdayData.outputTokens).toBe(500);
	});

	test("GET /activity should correctly calculate error rate", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert 5 logs: 2 with errors, 3 without errors
		await db.insert(tables.log).values([
			{
				id: "error-test-1",
				requestId: "error-test-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				hasError: true,
				unifiedFinishReason: "upstream_error",
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "error-test-2",
				requestId: "error-test-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				hasError: true,
				unifiedFinishReason: "client_error",
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "error-test-3",
				requestId: "error-test-3",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				hasError: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "error-test-4",
				requestId: "error-test-4",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				hasError: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "error-test-5",
				requestId: "error-test-5",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				hasError: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		expect(todayData.requestCount).toBe(5);
		expect(todayData.errorCount).toBe(1);
		expect(todayData.clientErrorCount).toBe(1);
		// Client errors are excluded from both sides: 1/4 = 25%.
		expect(todayData.errorRate).toBeCloseTo(25, 2);
	});

	test("GET /activity should correctly calculate cache rate", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert 4 logs: 1 cached, 3 not cached
		await db.insert(tables.log).values([
			{
				id: "cache-test-1",
				requestId: "cache-test-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "cache-test-2",
				requestId: "cache-test-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "cache-test-3",
				requestId: "cache-test-3",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "cache-test-4",
				requestId: "cache-test-4",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		expect(todayData.requestCount).toBe(4);
		expect(todayData.cacheCount).toBe(1);
		// Cache rate = (1/4) * 100 = 25%
		expect(todayData.cacheRate).toBeCloseTo(25, 2);
	});

	test("GET /activity should correctly calculate discount savings", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert logs with discounts
		// If discounted cost = cost and discount = 0.2, then:
		// original_cost = cost / (1 - discount) = cost / 0.8
		// savings = original_cost - cost = cost / 0.8 - cost = cost * 0.2 / 0.8 = cost * discount / (1 - discount)
		await db.insert(tables.log).values([
			{
				id: "discount-test-1",
				requestId: "discount-test-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cost: 0.8, // After 20% discount, original was 1.0
				discount: 0.2, // 20% discount
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "discount-test-2",
				requestId: "discount-test-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cost: 0.5, // After 50% discount, original was 1.0
				discount: 0.5, // 50% discount
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "discount-test-3",
				requestId: "discount-test-3",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cost: 1.0, // No discount
				discount: 0, // No discount
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		// Savings calculation:
		// Log 1: cost=0.8, discount=0.2, savings = 0.8 * 0.2 / (1 - 0.2) = 0.8 * 0.2 / 0.8 = 0.2
		// Log 2: cost=0.5, discount=0.5, savings = 0.5 * 0.5 / (1 - 0.5) = 0.5 * 0.5 / 0.5 = 0.5
		// Log 3: cost=1.0, discount=0, savings = 0 (no discount)
		// Total savings = 0.2 + 0.5 + 0 = 0.7
		expect(todayData.discountSavings).toBeCloseTo(0.7, 2);
	});

	test("GET /activity should correctly aggregate cost breakdown (inputCost, outputCost, requestCost)", async () => {
		await db.delete(tables.log);

		const today = new Date();

		await db.insert(tables.log).values([
			{
				id: "cost-test-1",
				requestId: "cost-test-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "200",
				totalTokens: "300",
				cost: 0.35,
				inputCost: 0.1,
				outputCost: 0.2,
				requestCost: 0.05,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "cost-test-2",
				requestId: "cost-test-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "150",
				completionTokens: "250",
				totalTokens: "400",
				cost: 0.45,
				inputCost: 0.15,
				outputCost: 0.25,
				requestCost: 0.05,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "cost-test-3",
				requestId: "cost-test-3",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "200",
				completionTokens: "300",
				totalTokens: "500",
				cost: 0.6,
				inputCost: 0.2,
				outputCost: 0.3,
				requestCost: 0.1,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		expect(todayData.requestCount).toBe(3);
		// Total cost = 0.35 + 0.45 + 0.6 = 1.4
		expect(todayData.cost).toBeCloseTo(1.4, 2);
		// Input cost = 0.1 + 0.15 + 0.2 = 0.45
		expect(todayData.inputCost).toBeCloseTo(0.45, 2);
		// Output cost = 0.2 + 0.25 + 0.3 = 0.75
		expect(todayData.outputCost).toBeCloseTo(0.75, 2);
		// Request cost = 0.05 + 0.05 + 0.1 = 0.2
		expect(todayData.requestCost).toBeCloseTo(0.2, 2);
	});

	test("GET /activity should return zero error rate and cache rate when no requests", async () => {
		await db.delete(tables.log);
		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		// When there are no logs, the activity array should be empty
		expect(data.activity.length).toBe(0);
	});

	test("GET /activity should correctly calculate model breakdown aggregations", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert multiple logs for different models on the same day
		await db.insert(tables.log).values([
			{
				id: "model-breakdown-1",
				requestId: "model-breakdown-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "200",
				totalTokens: "300",
				cost: 0.5,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "model-breakdown-2",
				requestId: "model-breakdown-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "150",
				completionTokens: "250",
				totalTokens: "400",
				cost: 0.7,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "model-breakdown-3",
				requestId: "model-breakdown-3",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "claude-3-sonnet",
				requestedProvider: "anthropic",
				usedModel: "claude-3-sonnet",
				usedProvider: "anthropic",
				responseSize: 1000,
				promptTokens: "200",
				completionTokens: "300",
				totalTokens: "500",
				cost: 0.8,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		// Should have 2 models in breakdown
		expect(todayData.modelBreakdown.length).toBe(2);

		// Find gpt-4 model data
		const gpt4Data = todayData.modelBreakdown.find(
			(m: any) => m.id === "gpt-4",
		);
		expect(gpt4Data).toBeDefined();
		expect(gpt4Data.provider).toBe("openai");
		expect(gpt4Data.requestCount).toBe(2);
		expect(gpt4Data.inputTokens).toBe(250); // 100 + 150
		expect(gpt4Data.outputTokens).toBe(450); // 200 + 250
		expect(gpt4Data.totalTokens).toBe(700); // 300 + 400
		expect(gpt4Data.cost).toBeCloseTo(1.2, 2); // 0.5 + 0.7

		// Find claude model data
		const claudeData = todayData.modelBreakdown.find(
			(m: any) => m.id === "claude-3-sonnet",
		);
		expect(claudeData).toBeDefined();
		expect(claudeData.provider).toBe("anthropic");
		expect(claudeData.requestCount).toBe(1);
		expect(claudeData.inputTokens).toBe(200);
		expect(claudeData.outputTokens).toBe(300);
		expect(claudeData.totalTokens).toBe(500);
		expect(claudeData.cost).toBeCloseTo(0.8, 2);
	});

	test("GET /activity should handle 100% error rate correctly", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert only error logs
		await db.insert(tables.log).values([
			{
				id: "all-errors-1",
				requestId: "all-errors-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				promptTokens: "10",
				completionTokens: "0",
				totalTokens: "10",
				hasError: true,
				unifiedFinishReason: "upstream_error",
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "all-errors-2",
				requestId: "all-errors-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				promptTokens: "10",
				completionTokens: "0",
				totalTokens: "10",
				hasError: true,
				unifiedFinishReason: "upstream_error",
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		expect(todayData.requestCount).toBe(2);
		expect(todayData.errorCount).toBe(2);
		expect(todayData.errorRate).toBeCloseTo(100, 2);
	});

	test("GET /activity should handle 100% cache rate correctly", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert only cached logs
		await db.insert(tables.log).values([
			{
				id: "all-cached-1",
				requestId: "all-cached-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 5,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "all-cached-2",
				requestId: "all-cached-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 5,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "all-cached-3",
				requestId: "all-cached-3",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 5,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		expect(todayData.requestCount).toBe(3);
		expect(todayData.cacheCount).toBe(3);
		expect(todayData.cacheRate).toBeCloseTo(100, 2);
	});

	test("GET /activity should handle edge case with discount = 1 (invalid, should be excluded)", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// The SQL formula excludes discount >= 1 or discount <= 0
		// discount = 1 would cause division by zero, so it's excluded
		await db.insert(tables.log).values([
			{
				id: "edge-discount-1",
				requestId: "edge-discount-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cost: 0.5,
				discount: 1, // Invalid discount (would cause division by zero)
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "edge-discount-2",
				requestId: "edge-discount-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "20",
				totalTokens: "30",
				cost: 0.8,
				discount: 0.2, // Valid discount
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		// Only the valid discount should contribute to savings
		// savings = 0.8 * 0.2 / (1 - 0.2) = 0.8 * 0.2 / 0.8 = 0.2
		expect(todayData.discountSavings).toBeCloseTo(0.2, 2);
	});

	test("GET /activity should handle null/undefined cost values correctly", async () => {
		await db.delete(tables.log);

		const today = new Date();

		// Insert logs with null/undefined cost values
		await db.insert(tables.log).values([
			{
				id: "null-cost-1",
				requestId: "null-cost-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "200",
				totalTokens: "300",
				// cost, inputCost, outputCost, requestCost all null/undefined
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "null-cost-2",
				requestId: "null-cost-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "200",
				totalTokens: "300",
				cost: 0.5,
				inputCost: 0.2,
				outputCost: 0.25,
				requestCost: 0.05,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(1);
		const todayData = data.activity[0];

		// COALESCE should treat nulls as 0
		expect(todayData.cost).toBeCloseTo(0.5, 2);
		expect(todayData.inputCost).toBeCloseTo(0.2, 2);
		expect(todayData.outputCost).toBeCloseTo(0.25, 2);
		expect(todayData.requestCost).toBeCloseTo(0.05, 2);
	});

	test("GET /activity should correctly aggregate across multiple days", async () => {
		await db.delete(tables.log);

		const today = new Date();
		const yesterday = new Date(today);
		yesterday.setDate(yesterday.getDate() - 1);
		const twoDaysAgo = new Date(today);
		twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);

		await db.insert(tables.log).values([
			// Today: 2 requests, 1 error, 1 cached
			{
				id: "multi-day-1",
				requestId: "multi-day-1",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "200",
				totalTokens: "300",
				cost: 0.5,
				hasError: true,
				unifiedFinishReason: "upstream_error",
				cached: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "multi-day-2",
				requestId: "multi-day-2",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "50",
				completionTokens: "100",
				totalTokens: "150",
				cost: 0.3,
				hasError: false,
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			// Yesterday: 3 requests, 0 errors, 2 cached
			{
				id: "multi-day-3",
				requestId: "multi-day-3",
				createdAt: yesterday,
				updatedAt: yesterday,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "200",
				completionTokens: "300",
				totalTokens: "500",
				cost: 0.7,
				hasError: false,
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "multi-day-4",
				requestId: "multi-day-4",
				createdAt: yesterday,
				updatedAt: yesterday,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "150",
				completionTokens: "250",
				totalTokens: "400",
				cost: 0.6,
				hasError: false,
				cached: true,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			{
				id: "multi-day-5",
				requestId: "multi-day-5",
				createdAt: yesterday,
				updatedAt: yesterday,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "100",
				completionTokens: "100",
				totalTokens: "200",
				cost: 0.4,
				hasError: false,
				cached: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
			// Two days ago: 1 request, 1 error, 0 cached
			{
				id: "multi-day-6",
				requestId: "multi-day-6",
				createdAt: twoDaysAgo,
				updatedAt: twoDaysAgo,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 0,
				promptTokens: "50",
				completionTokens: "0",
				totalTokens: "50",
				cost: 0.1,
				hasError: true,
				unifiedFinishReason: "upstream_error",
				cached: false,
				messages: JSON.stringify([{ role: "user", content: "Test" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			},
		]);

		await aggregateLogsForTesting();

		const res = await app.request("/activity?days=7", {
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const data = await res.json();

		expect(data.activity.length).toBe(3);

		// Find each day's data
		const todayData = data.activity.find(
			(d: any) => d.requestCount === 2 && d.errorCount === 1,
		);
		const yesterdayData = data.activity.find(
			(d: any) => d.requestCount === 3 && d.cacheCount === 2,
		);
		const twoDaysAgoData = data.activity.find(
			(d: any) => d.requestCount === 1 && d.errorCount === 1,
		);

		// Today: 2 requests, 1 error (50%), 1 cached (50%)
		expect(todayData).toBeDefined();
		expect(todayData.errorRate).toBeCloseTo(50, 2);
		expect(todayData.cacheRate).toBeCloseTo(50, 2);
		expect(todayData.totalTokens).toBe(450); // 300 + 150
		expect(todayData.cost).toBeCloseTo(0.8, 2); // 0.5 + 0.3

		// Yesterday: 3 requests, 0 errors (0%), 2 cached (66.67%)
		expect(yesterdayData).toBeDefined();
		expect(yesterdayData.errorRate).toBeCloseTo(0, 2);
		expect(yesterdayData.cacheRate).toBeCloseTo(66.67, 1);
		expect(yesterdayData.totalTokens).toBe(1100); // 500 + 400 + 200
		expect(yesterdayData.cost).toBeCloseTo(1.7, 2); // 0.7 + 0.6 + 0.4

		// Two days ago: 1 request, 1 error (100%), 0 cached (0%)
		expect(twoDaysAgoData).toBeDefined();
		expect(twoDaysAgoData.errorRate).toBeCloseTo(100, 2);
		expect(twoDaysAgoData.cacheRate).toBeCloseTo(0, 2);
		expect(twoDaysAgoData.totalTokens).toBe(50);
		expect(twoDaysAgoData.cost).toBeCloseTo(0.1, 2);
	});

	// A developer may only ever see traffic from the api keys they created, even
	// inside a project they were granted. Project access is not key access.
	describe("GET /activity/routing-savings", () => {
		test("sums routed spend against the baseline per route and day", async () => {
			const hour = new Date();
			hour.setUTCMinutes(0, 0, 0);
			await db.insert(tables.projectHourlyRoutingStats).values([
				{
					projectId: "test-project-id",
					hourTimestamp: hour,
					routeKey: "auto",
					requestCount: 3,
					cost: 0.25,
					baselineCost: 1,
				},
				{
					projectId: "test-project-id",
					hourTimestamp: hour,
					routeKey: "dynamic/support",
					requestCount: 1,
					cost: 0.5,
					baselineCost: 0.5,
				},
				{
					projectId: "test-project-id-2",
					hourTimestamp: hour,
					routeKey: "auto",
					requestCount: 9,
					cost: 9,
					baselineCost: 90,
				},
			]);

			const res = await app.request(
				"/activity/routing-savings?projectId=test-project-id",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.totals).toEqual({
				requestCount: 4,
				cost: 0.75,
				baselineCost: 1.5,
				savings: 0.75,
			});
			expect(
				body.routes.map((route: { routeKey: string; savings: number }) => [
					route.routeKey,
					route.savings,
				]),
			).toEqual([
				["auto", 0.75],
				["dynamic/support", 0],
			]);
			expect(body.daily).toHaveLength(8);
			expect(
				body.daily.reduce(
					(sum: number, day: { baselineCost: number }) =>
						sum + day.baselineCost,
					0,
				),
			).toBeCloseTo(1.5);
		});

		test("rejects a project the user cannot access", async () => {
			await db.insert(tables.organization).values({
				id: "other-org-id",
				name: "Other Organization",
				billingEmail: "other@example.com",
			});
			await db.insert(tables.project).values({
				id: "other-project-id",
				name: "Other Project",
				organizationId: "other-org-id",
			});

			const res = await app.request(
				"/activity/routing-savings?projectId=other-project-id",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(403);
		});
	});

	describe("developer key scoping", () => {
		const OTHER_KEY = "teammate-key";

		beforeEach(async () => {
			await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.id, "test-user-org-id"));

			await db.insert(tables.userProject).values({
				id: "test-user-project-id",
				userOrganizationId: "test-user-org-id",
				projectId: "test-project-id",
			});

			// A teammate's key in the same project, with traffic of its own. The
			// base fixture's test-api-key-id belongs to the caller.
			await db.insert(tables.user).values({
				id: "teammate-id",
				name: "Teammate",
				email: "teammate@example.com",
				emailVerified: true,
			});

			await db.insert(tables.apiKey).values({
				id: OTHER_KEY,
				...hashApiKeyForStorage("teammate-token"),
				projectId: "test-project-id",
				description: "Teammate Key",
				createdBy: "teammate-id",
			});

			const today = new Date();
			await db.insert(tables.log).values({
				id: "teammate-log",
				requestId: "teammate-log",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: OTHER_KEY,
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "secret-teammate-model",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "1000",
				completionTokens: "1000",
				totalTokens: "2000",
				cost: 9.99,
				messages: JSON.stringify([{ role: "user", content: "confidential" }]),
				mode: "api-keys",
				usedMode: "api-keys",
			});

			await aggregateLogsForTesting();
		});

		async function activity(qs: string) {
			const res = await app.request(`/activity?${qs}`, {
				headers: { Cookie: token },
			});
			return { status: res.status, body: await res.json() };
		}

		test("totals exclude a teammate's traffic", async () => {
			const { status, body } = await activity(
				"days=7&projectId=test-project-id",
			);
			expect(status).toBe(200);

			const cost = body.activity.reduce(
				(sum: number, row: { cost: number }) => sum + row.cost,
				0,
			);
			const tokens = body.activity.reduce(
				(sum: number, row: { totalTokens: number }) => sum + row.totalTokens,
				0,
			);
			// The teammate's log is 9.99 and 2000 tokens; only the caller's own
			// fixture logs (116 tokens, no cost) should be counted.
			expect(cost).toBeCloseTo(0, 4);
			expect(tokens).toBe(116);
		});

		test("model breakdown excludes a teammate's models", async () => {
			const { body } = await activity(
				"days=7&projectId=test-project-id&groupBy=model",
			);
			const models = body.activity.flatMap(
				(row: { modelBreakdown: { id: string }[] }) =>
					row.modelBreakdown.map((entry) => entry.id),
			);
			expect(models).not.toContain("secret-teammate-model");
			expect(models).toContain("gpt-4");
		});

		test("api key breakdown lists only the caller's own keys", async () => {
			const { body } = await activity(
				"days=7&projectId=test-project-id&groupBy=apiKey",
			);
			const ids = body.activity.flatMap(
				(row: { apiKeyBreakdown: { id: string }[] }) =>
					row.apiKeyBreakdown.map((entry) => entry.id),
			);
			expect(ids).not.toContain(OTHER_KEY);
			expect(ids).toContain("test-api-key-id");
		});

		test("rejects filtering by a teammate's api key", async () => {
			const { status } = await activity(
				`days=7&projectId=test-project-id&apiKeyId=${OTHER_KEY}`,
			);
			expect(status).toBe(403);
		});

		test("still allows filtering by the caller's own api key", async () => {
			const { status } = await activity(
				"days=7&projectId=test-project-id&apiKeyId=test-api-key-id",
			);
			expect(status).toBe(200);
		});

		test("rejects the project sources breakdown", async () => {
			const res = await app.request(
				"/activity/sources?projectId=test-project-id",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(403);
		});

		test("rejects the project routing savings", async () => {
			const res = await app.request(
				"/activity/routing-savings?projectId=test-project-id",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(403);
		});

		test("owners still see the whole project", async () => {
			await db
				.update(tables.userOrganization)
				.set({ role: "owner" })
				.where(eq(tables.userOrganization.id, "test-user-org-id"));

			const { body } = await activity(
				"days=7&projectId=test-project-id&groupBy=apiKey",
			);
			const ids = body.activity.flatMap(
				(row: { apiKeyBreakdown: { id: string }[] }) =>
					row.apiKeyBreakdown.map((entry) => entry.id),
			);
			expect(ids).toContain(OTHER_KEY);
			expect(ids).toContain("test-api-key-id");
		});
	});

	describe("GET /activity?groupBy=user", () => {
		const MEMBER_ID = "member-2-id";

		beforeEach(async () => {
			// The per-member breakdown is gated on enterprise + owner/admin. The base
			// fixture user is already an owner (schema default), so only the plan
			// needs raising.
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "test-org-id"));

			// A second member with no display name, to exercise the email fallback.
			await db.insert(tables.user).values({
				id: MEMBER_ID,
				email: "member2@example.com",
				emailVerified: true,
			});

			await db.insert(tables.userOrganization).values({
				id: "test-user-org-id-2",
				userId: MEMBER_ID,
				organizationId: "test-org-id",
				role: "developer",
			});

			// Two more keys in the same project: a second key for the owner (so the
			// per-member totals must sum across keys) and one for the member.
			await db.insert(tables.apiKey).values([
				{
					id: "owner-key-2",
					...hashApiKeyForStorage("owner-token-2"),
					projectId: "test-project-id",
					description: "Owner Key 2",
					createdBy: "test-user-id",
				},
				{
					id: "member-key",
					...hashApiKeyForStorage("member-token"),
					projectId: "test-project-id",
					description: "Member Key",
					createdBy: MEMBER_ID,
				},
			]);

			const today = new Date();
			await db.insert(tables.log).values([
				{
					id: "owner-key-2-log",
					requestId: "owner-key-2-log",
					createdAt: today,
					updatedAt: today,
					organizationId: "test-org-id",
					projectId: "test-project-id",
					apiKeyId: "owner-key-2",
					duration: 100,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "gpt-4",
					usedProvider: "openai",
					responseSize: 1000,
					promptTokens: "100",
					completionTokens: "100",
					totalTokens: "200",
					cost: 0.25,
					messages: JSON.stringify([{ role: "user", content: "Hello" }]),
					mode: "api-keys",
					usedMode: "api-keys",
				},
				{
					id: "member-key-log",
					requestId: "member-key-log",
					createdAt: today,
					updatedAt: today,
					organizationId: "test-org-id",
					projectId: "test-project-id",
					apiKeyId: "member-key",
					duration: 100,
					requestedModel: "gpt-4",
					requestedProvider: "openai",
					usedModel: "gpt-4",
					usedProvider: "openai",
					responseSize: 1000,
					promptTokens: "300",
					completionTokens: "200",
					totalTokens: "500",
					cost: 0.75,
					messages: JSON.stringify([{ role: "user", content: "Hello" }]),
					mode: "api-keys",
					usedMode: "api-keys",
				},
			]);

			await aggregateLogsForTesting();
		});

		async function fetchUserBreakdown(query: string) {
			const res = await app.request(query, { headers: { Cookie: token } });
			expect(res.status).toBe(200);
			const data = await res.json();
			const totals = new Map<
				string,
				{ id: string; name: string; cost: number; totalTokens: number }
			>();
			for (const row of data.activity as {
				userBreakdown: {
					id: string;
					name: string;
					cost: number;
					totalTokens: number;
				}[];
			}[]) {
				for (const entry of row.userBreakdown) {
					const existing = totals.get(entry.id);
					if (existing) {
						existing.cost += entry.cost;
						existing.totalTokens += entry.totalTokens;
					} else {
						totals.set(entry.id, { ...entry });
					}
				}
			}
			return { data, totals };
		}

		test("attributes usage to the member who created the api key", async () => {
			const { totals } = await fetchUserBreakdown(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
			);

			expect(totals.size).toBe(2);

			// Owner spend sums across both of their keys: the base fixture logs on
			// test-api-key-id (no cost) plus owner-key-2.
			const owner = totals.get("test-user-id")!;
			expect(owner.name).toBe("Test User");
			expect(owner.cost).toBeCloseTo(0.25, 4);
			expect(owner.totalTokens).toBe(30 + 20 + 40 + 26 + 200);

			const member = totals.get(MEMBER_ID)!;
			expect(member.cost).toBeCloseTo(0.75, 4);
			expect(member.totalTokens).toBe(500);
		});

		test("falls back to the email when the member has no name", async () => {
			const { totals } = await fetchUserBreakdown(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
			);

			expect(totals.get(MEMBER_ID)!.name).toBe("member2@example.com");
		});

		test("does not count usage from other projects in the org", async () => {
			const { totals } = await fetchUserBreakdown(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
			);

			// test-project-id-2 holds a further 10-token log on a key the owner also
			// created, which must not leak into this project's totals.
			expect(totals.get("test-user-id")!.totalTokens).toBe(316);
		});

		test("includes end-user customer keys", async () => {
			const today = new Date();

			await db.insert(tables.endCustomer).values({
				id: "user-breakdown-customer-id",
				organizationId: "test-org-id",
				projectId: "test-project-id",
				externalId: "customer-b",
			});

			await db.insert(tables.wallet).values({
				id: "user-breakdown-wallet-id",
				endCustomerId: "user-breakdown-customer-id",
				projectId: "test-project-id",
				organizationId: "test-org-id",
			});

			await db.insert(tables.apiKey).values({
				id: "user-breakdown-euc-key",
				...hashApiKeyForStorage("euck_user-breakdown-token"),
				projectId: "test-project-id",
				description: "Embedded end-user: customer-b",
				keyType: "end_user_customer",
				endCustomerWalletId: "user-breakdown-wallet-id",
				createdBy: MEMBER_ID,
			});

			await db.insert(tables.log).values({
				id: "user-breakdown-euc-log",
				requestId: "user-breakdown-euc-log",
				createdAt: today,
				updatedAt: today,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "user-breakdown-euc-key",
				endCustomerWalletId: "user-breakdown-wallet-id",
				endCustomerId: "user-breakdown-customer-id",
				duration: 100,
				requestedModel: "gpt-4",
				requestedProvider: "openai",
				usedModel: "gpt-4",
				usedProvider: "openai",
				responseSize: 1000,
				promptTokens: "10",
				completionTokens: "10",
				totalTokens: "20",
				cost: 0.05,
				messages: JSON.stringify([{ role: "user", content: "Hello" }]),
				mode: "credits",
				usedMode: "credits",
			});

			await aggregateLogsForTesting();

			const { totals } = await fetchUserBreakdown(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
			);

			// Rolled into the member who provisioned the platform key.
			expect(totals.get(MEMBER_ID)!.cost).toBeCloseTo(0.8, 4);
			expect(totals.get(MEMBER_ID)!.totalTokens).toBe(520);
		});

		test("leaves the other breakdowns empty", async () => {
			const { data } = await fetchUserBreakdown(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
			);

			for (const row of data.activity) {
				expect(row.modelBreakdown).toEqual([]);
				expect(row.apiKeyBreakdown).toEqual([]);
			}
		});

		test("leaves userBreakdown empty for the other dimensions", async () => {
			for (const groupBy of ["model", "apiKey"]) {
				const res = await app.request(
					`/activity?days=7&projectId=test-project-id&groupBy=${groupBy}`,
					{ headers: { Cookie: token } },
				);
				expect(res.status).toBe(200);
				const data = await res.json();
				for (const row of data.activity) {
					expect(row.userBreakdown).toEqual([]);
				}
			}
		});

		test("requires a projectId", async () => {
			const res = await app.request("/activity?days=7&groupBy=user", {
				headers: { Cookie: token },
			});
			expect(res.status).toBe(400);
		});

		test("rejects developer-role members", async () => {
			await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.id, "test-user-org-id"));

			// Grant the project explicitly so the request clears the RBAC project
			// check and actually reaches the enterprise-admin gate.
			await db.insert(tables.userProject).values({
				id: "test-user-project-id",
				userOrganizationId: "test-user-org-id",
				projectId: "test-project-id",
			});

			const res = await app.request(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(403);
		});

		test("rejects organizations that are not on the enterprise plan", async () => {
			await db
				.update(tables.organization)
				.set({ plan: "pro" })
				.where(eq(tables.organization.id, "test-org-id"));

			const res = await app.request(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(403);
		});

		test("requires authentication", async () => {
			const res = await app.request(
				"/activity?days=7&projectId=test-project-id&groupBy=user",
			);
			expect(res.status).toBe(401);
		});
	});

	describe("GET /activity/sources", () => {
		beforeEach(async () => {
			const hoursAgo = (hours: number) => {
				const ms = hours * 60 * 60 * 1000;
				return new Date(Date.now() - ms);
			};

			// One opencode row per time bucket so each wider range picks up
			// exactly one more row: 1h -> 1, 4h -> 2, 24h -> 3, 7d -> 4, 30d -> 5.
			await db.insert(tables.projectHourlySourceStats).values([
				...[0, 2, 12, 72, 360].map((hours) => ({
					projectId: "test-project-id",
					hourTimestamp: hoursAgo(hours),
					source: "opencode",
					requestCount: 1,
					inputTokens: "10",
					outputTokens: "20",
					totalTokens: "30",
					cost: 0.5,
				})),
				{
					projectId: "test-project-id",
					hourTimestamp: hoursAgo(0),
					source: "cursor",
					requestCount: 2,
					inputTokens: "100",
					outputTokens: "200",
					totalTokens: "300",
					cost: 5,
				},
			]);
		});

		test.each([
			["1h", 1],
			["4h", 2],
			["24h", 3],
			["7d", 4],
			["30d", 5],
		])(
			"timeRange=%s aggregates the matching hour buckets",
			async (timeRange, expectedRequests) => {
				const res = await app.request(
					`/activity/sources?projectId=test-project-id&timeRange=${timeRange}`,
					{
						headers: {
							Cookie: token,
						},
					},
				);

				expect(res.status).toBe(200);
				const data = await res.json();
				const opencode = data.sources.find(
					(s: { source: string }) => s.source === "opencode",
				);
				expect(opencode).toBeDefined();
				expect(opencode.requestCount).toBe(expectedRequests);
				expect(opencode.totalTokens).toBe(expectedRequests * 30);
				expect(opencode.cost).toBeCloseTo(expectedRequests * 0.5, 5);
			},
		);

		test("should default to 7d when no timeRange is provided", async () => {
			const res = await app.request(
				"/activity/sources?projectId=test-project-id",
				{
					headers: {
						Cookie: token,
					},
				},
			);

			expect(res.status).toBe(200);
			const data = await res.json();
			const opencode = data.sources.find(
				(s: { source: string }) => s.source === "opencode",
			);
			expect(opencode.requestCount).toBe(4);
		});

		test("should group by source and order by cost descending", async () => {
			const res = await app.request(
				"/activity/sources?projectId=test-project-id&timeRange=1h",
				{
					headers: {
						Cookie: token,
					},
				},
			);

			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.sources.map((s: { source: string }) => s.source)).toEqual([
				"cursor",
				"opencode",
			]);

			const cursor = data.sources[0];
			expect(cursor.requestCount).toBe(2);
			expect(cursor.inputTokens).toBe(100);
			expect(cursor.outputTokens).toBe(200);
			expect(cursor.totalTokens).toBe(300);
			expect(cursor.cost).toBeCloseTo(5, 5);
			expect(typeof cursor.lastUsedAt).toBe("string");
		});

		test("should break sources down by root model", async () => {
			const now = new Date();
			const twoDaysMs = 48 * 60 * 60 * 1000;
			await db.insert(tables.projectHourlySourceModelStats).values([
				{
					projectId: "test-project-id",
					hourTimestamp: now,
					source: "opencode",
					usedModel: "anthropic/claude-sonnet-4-5",
					usedProvider: "anthropic",
					requestCount: 2,
					totalTokens: "20",
					cost: 1,
					creditsRequestCount: 2,
					creditsCost: 1,
				},
				{
					projectId: "test-project-id",
					hourTimestamp: now,
					source: "opencode",
					usedModel: "aws-bedrock/claude-sonnet-4-5:us-east-1",
					usedProvider: "aws-bedrock",
					requestCount: 3,
					totalTokens: "30",
					cost: 2,
					apiKeysRequestCount: 3,
					apiKeysCost: 2,
				},
				{
					projectId: "test-project-id",
					hourTimestamp: now,
					source: "opencode",
					usedModel: "openai/gpt-4o",
					usedProvider: "openai",
					requestCount: 1,
					totalTokens: "5",
					cost: 0.5,
				},
				{
					projectId: "test-project-id",
					hourTimestamp: now,
					source: "cursor",
					usedModel: "custom/meta-llama/llama-4:eu",
					usedProvider: "custom",
					requestCount: 1,
					totalTokens: "1",
					cost: 0.1,
				},
				{
					projectId: "test-project-id",
					hourTimestamp: new Date(now.getTime() - twoDaysMs),
					source: "opencode",
					usedModel: "openai/gpt-4o",
					usedProvider: "openai",
					requestCount: 100,
					cost: 100,
				},
			]);

			const res = await app.request(
				"/activity/sources?projectId=test-project-id&timeRange=24h",
				{
					headers: {
						Cookie: token,
					},
				},
			);

			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.sourceModels).toEqual([
				{
					source: "opencode",
					model: "claude-sonnet-4-5",
					requestCount: 5,
					inputTokens: 0,
					outputTokens: 0,
					totalTokens: 50,
					cost: 3,
					creditsRequestCount: 2,
					apiKeysRequestCount: 3,
					creditsCost: 1,
					apiKeysCost: 2,
				},
				{
					source: "opencode",
					model: "gpt-4o",
					requestCount: 1,
					inputTokens: 0,
					outputTokens: 0,
					totalTokens: 5,
					cost: 0.5,
					creditsRequestCount: 0,
					apiKeysRequestCount: 0,
					creditsCost: 0,
					apiKeysCost: 0,
				},
				{
					source: "cursor",
					model: "meta-llama/llama-4",
					requestCount: 1,
					inputTokens: 0,
					outputTokens: 0,
					totalTokens: 1,
					cost: expect.closeTo(0.1, 5),
					creditsRequestCount: 0,
					apiKeysRequestCount: 0,
					creditsCost: 0,
					apiKeysCost: 0,
				},
			]);
		});

		test("should reject an invalid timeRange", async () => {
			const res = await app.request(
				"/activity/sources?projectId=test-project-id&timeRange=365d",
				{
					headers: {
						Cookie: token,
					},
				},
			);

			expect(res.status).toBe(400);
		});

		test("should require authentication", async () => {
			const res = await app.request(
				"/activity/sources?projectId=test-project-id",
			);

			expect(res.status).toBe(401);
		});

		test("should reject projects the user cannot access", async () => {
			const res = await app.request(
				"/activity/sources?projectId=some-other-project-id",
				{
					headers: {
						Cookie: token,
					},
				},
			);

			expect(res.status).toBe(403);
		});
	});

	describe("from and to on the project routes", () => {
		const paths = ["sources", "routing-savings", "prompt-cache"] as const;
		type Path = (typeof paths)[number];
		const everyRoute = (cases: [string, string][]) =>
			paths.flatMap((path) =>
				cases.map(([name, query]) => [path, name, query] as const),
			);

		// Request counts are distinct powers of ten, so a sum names its rows.
		const rows: [string, number][] = [
			["2020-01-01T00:00:00Z", 100_000],
			["2025-01-01T12:00:00Z", 10_000],
			["2026-03-09T23:00:00Z", 1_000],
			["2026-03-10T00:00:00Z", 100],
			["2026-03-10T23:00:00Z", 10],
			["2026-03-11T00:00:00Z", 1],
		];

		beforeEach(async () => {
			// /activity/sources reads the days in the server's own time zone.
			vi.stubEnv("TZ", "UTC");
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "test-org-id"));
			const base = rows.map(([hour, requestCount]) => ({
				projectId: "test-project-id",
				hourTimestamp: new Date(hour),
				requestCount,
			}));
			await db
				.insert(tables.projectHourlySourceStats)
				.values(base.map((row) => ({ ...row, source: "opencode" })));
			await db
				.insert(tables.projectHourlyRoutingStats)
				.values(base.map((row) => ({ ...row, routeKey: "auto" })));
			await db.delete(tables.projectHourlyModelStats);
			await db.insert(tables.projectHourlyModelStats).values(
				base.map((row) => ({
					...row,
					usedModel: "openai/gpt-4o",
					usedProvider: "openai",
				})),
			);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		const get = (path: Path, query: string) =>
			app.request(`/activity/${path}?projectId=test-project-id&${query}`, {
				headers: { Cookie: token },
			});

		async function at(now: string, run: () => Promise<void>) {
			vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
			try {
				await run();
			} finally {
				vi.useRealTimers();
			}
		}

		async function requestCount(path: Path, query: string): Promise<number> {
			const res = await get(path, query);
			expect(res.status).toBe(200);
			const body = await res.json();
			if (path === "routing-savings") {
				return body.totals.requestCount;
			}
			const counts: { requestCount: number }[] =
				path === "sources"
					? body.sources
					: body.timeseries.points.map(
							(point: { totals: { requestCount: number } }) => point.totals,
						);
			return counts.reduce((sum, row) => sum + row.requestCount, 0);
		}

		test.each(
			everyRoute([
				["a malformed from", "from=abc&to=2026-03-10"],
				["a malformed to", "from=2026-03-10&to=abc"],
				["an impossible day", "from=2026-02-31&to=2026-03-10"],
				["an impossible month", "from=2026-13-01&to=2026-03-10"],
				["empty values", "from=&to="],
				["one empty value", "from=2026-03-10&to="],
				[
					"full timestamps",
					"from=2026-03-10T00:00:00.000Z&to=2026-03-10T23:59:59.999Z",
				],
				["a month without a day", "from=2026-03&to=2026-03-10"],
				["a year the database rejects", "from=0000-01-01&to=0000-01-02"],
				["dates before 1970", "from=0001-01-01&to=0001-01-02"],
				["a malformed from on its own", "from=abc"],
				["a malformed to on its own", "to=abc"],
			]),
		)("GET /activity/%s answers 400 for %s", async (path, _case, query) => {
			const res = await get(path, query);
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				success: false,
				error: { name: "ZodError" },
			});
		});

		test.each(paths)(
			"GET /activity/%s sums the whole days of a valid range",
			async (path) => {
				expect(await requestCount(path, "from=2026-03-10&to=2026-03-10")).toBe(
					110,
				);
				expect(await requestCount(path, "from=2026-03-09&to=2026-03-11")).toBe(
					1_111,
				);
			},
		);

		// The Analytics page and the cache-rate chart send day keys with the
		// display time zone; the chart adds groupBy, modelView and bucket.
		test.each([
			["UTC", 110],
			["America/Los_Angeles", 11],
			["Asia/Tokyo", 1_100],
		])("the dashboard's day keys follow the %s day", async (zone, expected) => {
			const query = `from=2026-03-10&to=2026-03-10&timezone=${zone}`;
			expect(await requestCount("routing-savings", query)).toBe(expected);
			expect(
				await requestCount(
					"prompt-cache",
					`${query}&groupBy=model&modelView=canonical&bucket=hour`,
				),
			).toBe(expected);
		});

		test("the dashboard's longest calendar-year preset still answers", async () => {
			const query = "from=2025-01-01&to=2025-12-31&timezone=Europe/Berlin";
			expect(await requestCount("routing-savings", query)).toBe(10_000);
			expect(await requestCount("prompt-cache", `${query}&bucket=day`)).toBe(
				10_000,
			);
		});

		test.each([
			["1h", "hour", 10],
			["4h", "hour", 10],
			["24h", "hour", 110],
			["7d", "hour", 1_110],
			["30d", "hour", 1_110],
			["365d", "day", 1_110],
		])(
			"the dashboard's cache-rate timeRange=%s still answers",
			async (timeRange, bucket, expected) => {
				await at("2026-03-10T23:30:00Z", async () => {
					expect(
						await requestCount(
							"prompt-cache",
							`timeRange=${timeRange}&bucket=${bucket}&timezone=Asia/Tokyo`,
						),
					).toBe(expected);
				});
			},
		);

		test("sources covers the all-time range", async () => {
			expect(
				await requestCount("sources", "from=2020-01-01&to=2026-12-31"),
			).toBe(111_111);
			expect(
				await requestCount("sources", "from=1970-01-01&to=2999-12-31"),
			).toBe(111_111);
		});

		// Both answer day by day and stop at 366 days, "All time" included.
		test.each(["routing-savings", "prompt-cache"] as const)(
			"%s refuses more than 366 days with its own message",
			async (path) => {
				const res = await get(path, "from=2020-01-01&to=2026-12-31");
				expect(res.status).toBe(400);
				expect((await res.json()).message).toContain("max 366 days");
			},
		);

		test("from after to is an empty range, refused by prompt-cache", async () => {
			const query = "from=2026-03-11&to=2026-03-09";
			expect(await requestCount("sources", query)).toBe(0);
			expect(await requestCount("routing-savings", query)).toBe(0);
			const res = await get("prompt-cache", query);
			expect(res.status).toBe(400);
			expect((await res.json()).message).toContain("Invalid time range");
		});

		test.each(
			everyRoute([
				["only from", "from=2026-03-10"],
				["only to", "to=2026-03-10"],
			]),
		)(
			"GET /activity/%s with %s falls back to the last 7 days",
			async (path, _case, query) => {
				await at("2026-03-12T12:00:00Z", async () => {
					expect(await requestCount(path, query)).toBe(1_111);
				});
			},
		);

		test("sources with one bound uses timeRange", async () => {
			await at("2026-03-11T12:00:00Z", async () => {
				expect(
					await requestCount("sources", "from=2020-01-01&timeRange=24h"),
				).toBe(11);
			});
		});
	});

	describe("credits vs BYOK mode split", () => {
		beforeEach(async () => {
			const now = new Date();
			await db.insert(tables.log).values([
				{
					id: "mode-log-credits",
					requestId: "mode-log-credits",
					createdAt: now,
					updatedAt: now,
					organizationId: "test-org-id",
					projectId: "test-project-id",
					apiKeyId: "test-api-key-id",
					duration: 100,
					requestedModel: "mode-model",
					requestedProvider: "openai",
					usedModel: "mode-model",
					usedProvider: "openai",
					responseSize: 100,
					promptTokens: "10",
					completionTokens: "10",
					totalTokens: "20",
					messages: JSON.stringify([{ role: "user", content: "credits" }]),
					mode: "hybrid",
					usedMode: "credits",
					cost: 1.5,
					source: "test-agent",
				},
				{
					id: "mode-log-byok",
					requestId: "mode-log-byok",
					createdAt: now,
					updatedAt: now,
					organizationId: "test-org-id",
					projectId: "test-project-id",
					apiKeyId: "test-api-key-id",
					duration: 100,
					requestedModel: "mode-model",
					requestedProvider: "openai",
					usedModel: "mode-model",
					usedProvider: "openai",
					responseSize: 100,
					promptTokens: "10",
					completionTokens: "10",
					totalTokens: "20",
					messages: JSON.stringify([{ role: "user", content: "byok" }]),
					mode: "hybrid",
					usedMode: "api-keys",
					cost: 2.5,
					source: "test-agent",
				},
			]);
			await aggregateLogsForTesting();
		});

		test("splits day totals and model breakdown by usedMode", async () => {
			const res = await app.request(
				"/activity?days=7&projectId=test-project-id",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(200);
			const data = await res.json();

			const day = data.activity.find(
				(d: { creditsCost: number }) => d.creditsCost > 0,
			);
			expect(day).toBeDefined();
			expect(day.creditsCost).toBeCloseTo(1.5, 5);
			expect(day.apiKeysCost).toBeCloseTo(2.5, 5);
			expect(day.creditsRequestCount).toBe(1);
			// The two seeded api-keys logs from the outer beforeEach plus the BYOK
			// log above.
			expect(day.apiKeysRequestCount).toBe(3);
			expect(day.cost).toBeCloseTo(4, 5);

			const model = day.modelBreakdown.find(
				(m: { id: string }) => m.id === "mode-model",
			);
			expect(model).toBeDefined();
			expect(model.creditsCost).toBeCloseTo(1.5, 5);
			expect(model.apiKeysCost).toBeCloseTo(2.5, 5);
			expect(model.creditsRequestCount).toBe(1);
			expect(model.apiKeysRequestCount).toBe(1);
		});

		test("splits the api key breakdown by usedMode", async () => {
			const res = await app.request(
				"/activity?days=7&projectId=test-project-id&groupBy=apiKey",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(200);
			const data = await res.json();

			const entries = data.activity.flatMap(
				(d: { apiKeyBreakdown: { id: string; creditsCost: number }[] }) =>
					d.apiKeyBreakdown,
			);
			const entry = entries.find(
				(e: { id: string; creditsCost: number }) =>
					e.id === "test-api-key-id" && e.creditsCost > 0,
			);
			expect(entry).toBeDefined();
			expect(entry.creditsCost).toBeCloseTo(1.5, 5);
			expect(entry.apiKeysCost).toBeCloseTo(2.5, 5);
			expect(entry.creditsRequestCount).toBe(1);
			expect(entry.apiKeysRequestCount).toBe(3);
		});

		test("splits the source aggregation by usedMode", async () => {
			// aggregateLogsForTesting does not cover the source rollup, so seed it
			// directly like the other /activity/sources tests do.
			await db.insert(tables.projectHourlySourceStats).values({
				projectId: "test-project-id",
				hourTimestamp: new Date(),
				source: "test-agent",
				requestCount: 2,
				inputTokens: "20",
				outputTokens: "20",
				totalTokens: "40",
				cost: 4,
				creditsRequestCount: 1,
				apiKeysRequestCount: 1,
				creditsCost: 1.5,
				apiKeysCost: 2.5,
			});

			const res = await app.request(
				"/activity/sources?projectId=test-project-id",
				{ headers: { Cookie: token } },
			);
			expect(res.status).toBe(200);
			const data = await res.json();

			const source = data.sources.find(
				(s: { source: string }) => s.source === "test-agent",
			);
			expect(source).toBeDefined();
			expect(source.creditsCost).toBeCloseTo(1.5, 5);
			expect(source.apiKeysCost).toBeCloseTo(2.5, 5);
			expect(source.creditsRequestCount).toBe(1);
			expect(source.apiKeysRequestCount).toBe(1);
		});
	});
});
