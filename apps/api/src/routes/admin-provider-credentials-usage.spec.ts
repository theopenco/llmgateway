import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";

describe("provider credential usage windows", () => {
	let cookie: string;
	const keyId = "usage-window-key";
	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: "usage-org",
			name: "Test Organization",
			billingEmail: "admin@example.com",
		});
		await db.insert(tables.project).values({
			id: "usage-project",
			name: "Test Project",
			organizationId: "usage-org",
		});
		for (const id of [keyId, "usage-empty", "usage-other"]) {
			await db.insert(tables.providerKey).values({
				id,
				provider: "openai",
				managed: true,
				usage: "100",
				usageLimit: "200",
				...encryptProviderKeyForStorage("test-token", id, null),
			});
		}
		const hour = new Date();
		hour.setUTCMinutes(0, 0, 0);
		await db.insert(tables.providerKeyHourlyStats).values(
			[
				[0, 1],
				[23, 2],
				[25, 4],
				[6 * 24, 8],
				[8 * 24, 16],
				[29 * 24, 32],
				[31 * 24, 64],
				[-2, 128],
			].map(([hoursAgo, cost]) => {
				const offsetMs = hoursAgo * 3600000;
				return {
					providerKeyId: keyId,
					projectId: "usage-project",
					hourTimestamp: new Date(hour.getTime() - offsetMs),
					cost,
					requestCount: 1,
					errorCount: 1,
					upstreamErrorCount: 1,
				};
			}),
		);
		await db.insert(tables.providerKeyHourlyStats).values({
			providerKeyId: "usage-other",
			projectId: "usage-project",
			hourTimestamp: hour,
			cost: 512,
			requestCount: 1,
		});
	});
	afterEach(async () => {
		await deleteAll();
	});
	async function list(query = "") {
		const res = await app.request(`/admin/provider-credentials${query}`, {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		return (await res.json()) as {
			credentials: {
				id: string;
				usage: string;
				usageLimit: string | null;
				windowUsage: string;
				errorSeries: {
					date: string;
					requestCount: number;
					errorCount: number;
				}[];
			}[];
		};
	}
	test.each([
		["4h", 1],
		["1d", 3],
		["7d", 15],
		["30d", 63],
	] as const)(
		"sums only %s hourly usage without changing the lifetime cap",
		async (window, expected) => {
			const { credentials } = await list(`?usageWindow=${window}`);
			const key = credentials.find(({ id }) => id === keyId)!;
			expect(Number(key.windowUsage)).toBe(expected);
			expect(key.usage).toBe("100");
			expect(key.usageLimit).toBe("200");
			expect(
				credentials.find(({ id }) => id === "usage-empty")?.windowUsage,
			).toBe("0");
		},
	);
	test.each([
		["", "15"],
		["?usageWindow=all", "100"],
	])(
		"defaults to 7d and preserves explicit all-time usage (%s)",
		async (query, expected) => {
			const { credentials } = await list(query);
			expect(credentials.find(({ id }) => id === keyId)?.windowUsage).toBe(
				expected,
			);
		},
	);
	test.each([
		["4h", 1, 1],
		["1d", 3, 2],
		["7d", 15, 4],
		["30d", 63, 6],
		["all", 100, 7],
	] as const)(
		"uses the same %s window for spend and errors",
		async (window, spend, requests) => {
			const { credentials } = await list(
				`?usageWindow=${window}&errorWindow=${window}`,
			);
			const key = credentials.find(({ id }) => id === keyId)!;
			expect(Number(key.windowUsage)).toBe(spend);
			expect(
				key.errorSeries.reduce((sum, point) => sum + point.requestCount, 0),
			).toBe(requests);
			expect(
				key.errorSeries.reduce((sum, point) => sum + point.errorCount, 0),
			).toBe(requests);
			expect(
				credentials
					.find(({ id }) => id === "usage-empty")!
					.errorSeries.every((point) => point.requestCount === 0),
			).toBe(true);
		},
	);
	describe("calls the gateway makes for itself", () => {
		const model = "omni-moderation-latest";

		beforeEach(async () => {
			const hour = new Date();
			hour.setUTCMinutes(0, 0, 0);
			await db.insert(tables.providerKeyInternalHourlyStats).values([
				{
					providerKeyId: "usage-empty",
					hourTimestamp: hour,
					model,
					requestCount: 60,
					clientErrorCount: 10,
					gatewayErrorCount: 5,
					upstreamErrorCount: 40,
				},
				{
					providerKeyId: "usage-other",
					hourTimestamp: hour,
					model,
					requestCount: 3,
				},
			]);
		});

		async function get<T>(path: string) {
			const res = await app.request(`/admin${path}`, {
				headers: { Cookie: cookie },
			});
			expect(res.status).toBe(200);
			return (await res.json()) as T;
		}

		const split = {
			requestCount: 60,
			errorCount: 55,
			clientErrorCount: 10,
			gatewayErrorCount: 5,
			upstreamErrorCount: 40,
		};
		const row = {
			usedModel: `openai/${model}`,
			usedProvider: "openai",
			internal: true,
			...split,
		};

		test("show up in a key's totals, timeline and model split", async () => {
			const spend = await get<{
				totalCost: number;
				totalRequests: number;
				totalErrors: number;
				data: (typeof split)[];
				models: unknown[];
				organizations: unknown[];
			}>("/provider-keys/usage-empty/spend?window=7d&bucket=hour");
			expect(spend).toMatchObject({
				totalCost: 0,
				totalRequests: 60,
				totalErrors: 55,
				data: [split],
				organizations: [],
			});
			expect(spend.models).toEqual([
				{
					...row,
					cost: 0,
					cacheCount: 0,
					lengthLimitCount: 0,
					contentFilterCount: 0,
					canceledCount: 0,
					totalTokens: "0",
				},
			]);
		});

		test("add up with the requests of a shared key", async () => {
			const spend = await get<{
				totalCost: number;
				totalRequests: number;
				data: unknown[];
				organizations: { requestCount: number }[];
			}>("/provider-keys/usage-other/spend?window=1d");
			expect(spend.totalRequests).toBe(4);
			expect(spend.totalCost).toBe(512);
			expect(spend.data).toHaveLength(1);
			// No organization sent the gateway's own calls.
			expect(spend.organizations.map((org) => org.requestCount)).toEqual([1]);
		});

		test("show up in the list and its model split", async () => {
			const { credentials } = await list("?errorWindow=1d");
			const key = credentials.find(({ id }) => id === "usage-empty")!;
			expect(
				key.errorSeries.reduce((sum, point) => sum + point.errorCount, 0),
			).toBe(55);
			expect(key.windowUsage).toBe("0");
			const errors = await get<{ models: unknown[] }>(
				"/provider-keys/usage-empty/model-errors",
			);
			expect(errors.models).toEqual([row]);
		});

		test("stay out of the failing list, which mirrors the alert", async () => {
			const hour = new Date();
			hour.setUTCMinutes(0, 0, 0);
			const failing = {
				hourTimestamp: hour,
				requestCount: 10_000,
				upstreamErrorCount: 10_000,
			};
			await db.insert(tables.providerKeyInternalHourlyStats).values({
				providerKeyId: "usage-empty",
				model: "other",
				...failing,
			});
			const ids = async () =>
				(
					await get<{ credentials: { id: string }[] }>(
						"/provider-credentials/failing",
					)
				).credentials.map(({ id }) => id);
			expect(await ids()).not.toContain("usage-empty");
			await db.insert(tables.providerKeyHourlyStats).values({
				providerKeyId: "usage-empty",
				projectId: "usage-project",
				...failing,
			});
			expect(await ids()).toContain("usage-empty");
		});
	});
	test("rejects unsupported windows", async () => {
		const res = await app.request(
			"/admin/provider-credentials?usageWindow=2d",
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(400);
	});
});
