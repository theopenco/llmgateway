import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, like, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	checkProviderCostAlerts,
	PROVIDER_COST_ANOMALY_LOG,
	providerCostCooldownKey,
	resetProviderCostAlertsForTests,
} from "./provider-cost-alerts.js";

// Runs the real queries against the test database; the sibling spec covers
// the alert logic with a mocked database.
const NOW = new Date("2026-03-10T17:12:00Z");
const HOUR = new Date("2026-03-10T17:00:00Z");
const PREVIOUS_HOUR = new Date("2026-03-10T16:00:00Z");
const HOUR_MS = 3_600_000;
const ORG = "pca-org";
const OTHER_ORG = "pca-org-2";

function hoursBefore(hours: number): Date {
	const offset = hours * HOUR_MS;
	return new Date(HOUR.getTime() - offset);
}

async function addStats(
	projectId: string,
	usedProvider: string,
	hourTimestamp: Date,
	costs: {
		creditsCost?: number;
		apiKeysCost?: number;
		discountSavings?: number;
	},
) {
	const creditsCost = costs.creditsCost ?? 0;
	const apiKeysCost = costs.apiKeysCost ?? 0;
	await db.insert(tables.projectHourlyModelStats).values({
		projectId,
		hourTimestamp,
		usedModel: "pca-model",
		usedProvider,
		requestCount: 10,
		creditsRequestCount: creditsCost > 0 ? 10 : 0,
		apiKeysRequestCount: apiKeysCost > 0 ? 10 : 0,
		cost: creditsCost + apiKeysCost,
		creditsCost,
		apiKeysCost,
		discountSavings: costs.discountSavings ?? 0,
	});
}

function anomalyLogs() {
	return vi
		.mocked(logger.warn)
		.mock.calls.filter(([message]) => message === PROVIDER_COST_ANOMALY_LOG)
		.map(([, meta]) => meta as Record<string, unknown>);
}

beforeEach(async () => {
	resetProviderCostAlertsForTests();
	vi.spyOn(logger, "warn");
	vi.stubEnv("PROVIDER_COST_ALERTS_DISCORD_URL", "");
	vi.stubEnv("MODEL_ERROR_RATE_DISCORD_URL", "");
	await db
		.delete(tables.projectHourlyModelStats)
		.where(like(tables.projectHourlyModelStats.usedProvider, "pca-%"));
	for (const provider of ["pca-spike", "pca-byok", "pca-busy"]) {
		await redisClient.del(
			providerCostCooldownKey(provider, HOUR),
			providerCostCooldownKey(provider, PREVIOUS_HOUR),
		);
	}
	await db
		.insert(tables.organization)
		.values([
			{ id: ORG, name: "Cost Org", billingEmail: "cost@example.com" },
			{ id: OTHER_ORG, name: "Other Org", billingEmail: "other@example.com" },
		])
		.onConflictDoNothing();
	await db
		.insert(tables.project)
		.values([
			{ id: "pca-project", organizationId: ORG, name: "Cost Project" },
			{ id: "pca-project-2", organizationId: OTHER_ORG, name: "Other Project" },
		])
		.onConflictDoNothing();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("checkProviderCostAlerts queries", () => {
	it("counts credits cost before discounts over the last 60 minutes", async () => {
		// 150 charged after a 50 discount on a 200 row: 187.5 upstream.
		await addStats("pca-project", "pca-spike", HOUR, {
			creditsCost: 150,
			apiKeysCost: 50,
			discountSavings: 50,
		});
		// 48 of the previous hour's 60 minutes are in the window.
		await addStats("pca-project-2", "pca-spike", PREVIOUS_HOUR, {
			creditsCost: 300,
		});
		await addStats("pca-project", "pca-spike", PREVIOUS_HOUR, {
			creditsCost: 100,
		});
		// Outside the window, and BYOK traffic the gateway does not pay for.
		await addStats("pca-project", "pca-spike", hoursBefore(2), {
			creditsCost: 5,
		});
		await addStats("pca-project", "pca-byok", HOUR, { apiKeysCost: 1_000 });

		await checkProviderCostAlerts(NOW);

		expect(anomalyLogs()).toEqual([
			expect.objectContaining({
				provider: "pca-spike",
				hourStart: HOUR.toISOString(),
				hourCostUsd: 187.5,
				windowCostUsd: 507.5,
				baselineUsd: 0,
				thresholdUsd: 100,
				// Ranked by 60-minute cost: 187.5 + 100 × 0.8 = 267.5 over 300 × 0.8.
				topOrganizationIds: [ORG, OTHER_ORG],
			}),
		]);
	});

	it("ranks organizations over the weighted window", async () => {
		await addStats("pca-project", "pca-spike", HOUR, { creditsCost: 150 });
		await addStats("pca-project-2", "pca-spike", PREVIOUS_HOUR, {
			creditsCost: 300,
		});

		await checkProviderCostAlerts(NOW);

		expect(anomalyLogs()).toEqual([
			expect.objectContaining({ topOrganizationIds: [OTHER_ORG, ORG] }),
		]);
	});

	it("takes the baseline from the previous 168 hours only", async () => {
		// 9 busy hours in the week: the 95th percentile lands at 650.
		for (let hours = 1; hours <= 9; hours++) {
			await addStats("pca-project", "pca-busy", hoursBefore(hours * 10), {
				creditsCost: 1_000,
			});
		}
		// Older than a week: ignored.
		await addStats("pca-project", "pca-busy", hoursBefore(169), {
			creditsCost: 100_000,
		});
		await addStats("pca-project", "pca-busy", HOUR, { creditsCost: 1_400 });

		await checkProviderCostAlerts(NOW);

		expect(anomalyLogs()).toEqual([
			expect.objectContaining({
				provider: "pca-busy",
				windowCostUsd: 1_400,
				baselineUsd: 0,
				peakUsd: 650,
				thresholdUsd: 1_300,
			}),
		]);
	});
});
