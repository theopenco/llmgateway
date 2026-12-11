import { redisClient } from "@llmgateway/cache";
import { db, sql } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { postDiscordWebhook } from "@llmgateway/shared";

import type { DiscordWebhookPayload } from "@llmgateway/shared";

/**
 * Alerts on unusual hourly upstream cost per provider.
 *
 * Each minute the current hour's cost so far (from `project_hourly_model_stats`,
 * which the worker refreshes within seconds) is compared with the provider's
 * median hourly cost over the previous week. A provider alerts once per hour
 * when its cost so far reaches `PROVIDER_COST_ALERT_MULTIPLIER` (default 4) ×
 * that median and at least `PROVIDER_COST_ALERT_MIN_USD` (default $100), with
 * the organizations driving it. Comparing the hour so far, not finished hours,
 * means a burst alerts within minutes of starting rather than after the hour
 * closes.
 *
 * Each anomaly logs "Provider cost anomaly" once (warn), which the
 * infra repository turns into an urgent Pushover notification through a
 * log-based metric, and posts best-effort to `PROVIDER_COST_ALERTS_DISCORD_URL`,
 * falling back to the model error-rate channel (`MODEL_ERROR_RATE_DISCORD_URL`).
 * `PROVIDER_COST_ALERTS_ENABLED=false` turns it off.
 */

/** Log message the infra log-based metric matches; keep both in sync. */
export const PROVIDER_COST_ANOMALY_LOG = "Provider cost anomaly";

const DISCORD_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;
const BASELINE_MS = 7 * 24 * HOUR_MS;
const MAX_LISTED_ORGS = 5;
const CRITICAL_COLOR = 0xdc2626;

export interface ProviderCostAlertConfig {
	multiplier: number;
	minUsd: number;
}

function envNumber(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function getProviderCostAlertConfig(): ProviderCostAlertConfig {
	return {
		multiplier: envNumber("PROVIDER_COST_ALERT_MULTIPLIER", 4),
		minUsd: envNumber("PROVIDER_COST_ALERT_MIN_USD", 100),
	};
}

export interface ProviderCost {
	providerId: string;
	costUsd: number;
}

export interface ProviderCostAnomaly {
	providerId: string;
	hourCostUsd: number;
	/** Median hourly cost over the previous week; 0 for a new provider. */
	baselineUsd: number;
	thresholdUsd: number;
}

export interface ProviderCostOrg {
	organizationId: string;
	name: string;
	createdAt: Date;
	costUsd: number;
	requestCount: number;
}

/** Providers whose cost this hour reached their alert threshold. */
export function findProviderCostAnomalies(
	current: ProviderCost[],
	baselines: Map<string, number>,
	config: ProviderCostAlertConfig,
): ProviderCostAnomaly[] {
	const anomalies: ProviderCostAnomaly[] = [];
	for (const { providerId, costUsd } of current) {
		const baselineUsd = baselines.get(providerId) ?? 0;
		const thresholdUsd = Math.max(
			config.minUsd,
			baselineUsd * config.multiplier,
		);
		if (costUsd >= thresholdUsd) {
			anomalies.push({
				providerId,
				hourCostUsd: costUsd,
				baselineUsd,
				thresholdUsd,
			});
		}
	}
	return anomalies.sort((a, b) => b.hourCostUsd - a.hourCostUsd);
}

function usd(value: number): string {
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

function accountAge(createdAt: Date, now: Date): string {
	const hours = (now.getTime() - createdAt.getTime()) / HOUR_MS;
	return hours < 48
		? `${Math.max(0, Math.round(hours))}h old`
		: `${Math.round(hours / 24)}d old`;
}

export function buildProviderCostAlertPayload(
	anomaly: ProviderCostAnomaly,
	topOrgs: ProviderCostOrg[],
	hourStart: Date,
	adminUrl: string | undefined,
	now = new Date(),
): DiscordWebhookPayload {
	const base = adminUrl?.replace(/\/$/, "");
	const ratio =
		anomaly.baselineUsd > 0
			? `${(anomaly.hourCostUsd / anomaly.baselineUsd).toFixed(1)}× the weekly median of ${usd(anomaly.baselineUsd)}/h`
			: "no spend in the previous week";
	return {
		embeds: [
			{
				title: `Unusual upstream cost: ${anomaly.providerId}`,
				...(base ? { url: `${base}/provider-credentials` } : {}),
				description: `${usd(anomaly.hourCostUsd)} so far in the hour from ${hourStart.toISOString().slice(11, 16)} UTC, ${ratio} (alert threshold ${usd(anomaly.thresholdUsd)}).`,
				color: CRITICAL_COLOR,
				fields: topOrgs.slice(0, MAX_LISTED_ORGS).map((org) => ({
					name: `${org.name} · ${accountAge(org.createdAt, now)}`.slice(0, 256),
					value: `**${usd(org.costUsd)}** · ${org.requestCount} requests${
						base
							? ` · [open](${base}/organizations/${encodeURIComponent(org.organizationId)})`
							: ` · ${org.organizationId}`
					}`,
				})),
				timestamp: now.toISOString(),
			},
		],
	};
}

function hourStartOf(now: Date): Date {
	return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

// Timestamps go in as UTC ISO text cast to `timestamp`, as elsewhere in the
// worker: the columns have no time zone, so a bound Date would be shifted by
// the session time zone.
async function queryCurrentHourCosts(hourStart: Date): Promise<ProviderCost[]> {
	const result = await db.execute<{ provider: string; cost: string }>(sql`
		SELECT used_provider AS provider,
			SUM(CAST(cost AS DOUBLE PRECISION)) AS cost
		FROM project_hourly_model_stats
		WHERE hour_timestamp = ${hourStart.toISOString()}::timestamp
		GROUP BY used_provider
	`);
	return result.rows.map((row) => ({
		providerId: row.provider,
		costUsd: Number(row.cost) || 0,
	}));
}

let baselineCache: { hour: number; baselines: Map<string, number> } | undefined;

/** Median hourly cost per provider over the week before `hourStart`. */
async function queryBaselines(hourStart: Date): Promise<Map<string, number>> {
	if (baselineCache?.hour === hourStart.getTime()) {
		return baselineCache.baselines;
	}
	const since = new Date(hourStart.getTime() - BASELINE_MS);
	const result = await db.execute<{ provider: string; median: string }>(sql`
		SELECT provider,
			percentile_cont(0.5) WITHIN GROUP (ORDER BY cost) AS median
		FROM (
			SELECT used_provider AS provider, hour_timestamp,
				SUM(CAST(cost AS DOUBLE PRECISION)) AS cost
			FROM project_hourly_model_stats
			WHERE hour_timestamp >= ${since.toISOString()}::timestamp
				AND hour_timestamp < ${hourStart.toISOString()}::timestamp
			GROUP BY used_provider, hour_timestamp
		) hourly
		GROUP BY provider
	`);
	const baselines = new Map(
		result.rows.map((row) => [row.provider, Number(row.median) || 0]),
	);
	baselineCache = { hour: hourStart.getTime(), baselines };
	return baselines;
}

async function queryTopOrgs(
	providerId: string,
	hourStart: Date,
): Promise<ProviderCostOrg[]> {
	const result = await db.execute<{
		id: string;
		name: string;
		created_at: string | Date;
		cost: string;
		requests: string;
	}>(sql`
		SELECT o.id, o.name, o.created_at,
			SUM(CAST(s.cost AS DOUBLE PRECISION)) AS cost,
			SUM(s.request_count) AS requests
		FROM project_hourly_model_stats s
		JOIN project p ON p.id = s.project_id
		JOIN organization o ON o.id = p.organization_id
		WHERE s.hour_timestamp = ${hourStart.toISOString()}::timestamp
			AND s.used_provider = ${providerId}
		GROUP BY o.id, o.name, o.created_at
		ORDER BY cost DESC
		LIMIT ${MAX_LISTED_ORGS}
	`);
	return result.rows.map((row) => ({
		organizationId: row.id,
		name: row.name,
		createdAt: new Date(row.created_at),
		costUsd: Number(row.cost) || 0,
		requestCount: Number(row.requests) || 0,
	}));
}

export function providerCostCooldownKey(
	providerId: string,
	hourStart: Date,
): string {
	return `provider_cost_alert:${providerId}:${hourStart.toISOString()}`;
}

/**
 * Reports each provider whose cost this hour is anomalous, once per provider
 * and hour: a warn log (the Pushover trigger) and a Discord post.
 */
export async function checkProviderCostAlerts(now = new Date()): Promise<void> {
	if (process.env.PROVIDER_COST_ALERTS_ENABLED === "false") {
		return;
	}
	const webhookUrl =
		process.env.PROVIDER_COST_ALERTS_DISCORD_URL ??
		process.env.MODEL_ERROR_RATE_DISCORD_URL;

	const hourStart = hourStartOf(now);
	const anomalies = findProviderCostAnomalies(
		await queryCurrentHourCosts(hourStart),
		await queryBaselines(hourStart),
		getProviderCostAlertConfig(),
	);

	for (const anomaly of anomalies) {
		const key = providerCostCooldownKey(anomaly.providerId, hourStart);
		const reserved = await redisClient.set(key, "1", "EX", 2 * 60 * 60, "NX");
		if (reserved !== "OK") {
			continue;
		}
		const topOrgs = await queryTopOrgs(anomaly.providerId, hourStart).catch(
			(error: unknown) => {
				logger.error(
					"Provider cost alert org lookup failed",
					error instanceof Error ? error : new Error(String(error)),
				);
				return [];
			},
		);
		// Logged before the Discord post and exactly once per provider and
		// hour, so a Discord failure can neither drop nor repeat the page.
		logger.warn(PROVIDER_COST_ANOMALY_LOG, {
			provider: anomaly.providerId,
			hourStart: hourStart.toISOString(),
			hourCostUsd: Math.round(anomaly.hourCostUsd * 100) / 100,
			baselineUsd: Math.round(anomaly.baselineUsd * 100) / 100,
			thresholdUsd: Math.round(anomaly.thresholdUsd * 100) / 100,
			topOrganizationIds: topOrgs.map((org) => org.organizationId),
		});
		if (!webhookUrl) {
			continue;
		}
		try {
			await postDiscordWebhook(
				webhookUrl,
				buildProviderCostAlertPayload(
					anomaly,
					topOrgs,
					hourStart,
					process.env.ADMIN_URL,
					now,
				),
				{ timeoutMs: DISCORD_TIMEOUT_MS },
			);
		} catch (error) {
			logger.error(
				"Provider cost alert Discord delivery failed",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}

/** Test hook: drop the cached weekly baselines. */
export function resetProviderCostBaselinesForTests(): void {
	baselineCache = undefined;
}
