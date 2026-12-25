import { Decimal } from "decimal.js";

import { redisClient } from "@llmgateway/cache";
import { db, sql } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { postDiscordWebhook } from "@llmgateway/shared";

import type { DiscordWebhookPayload } from "@llmgateway/shared";

/**
 * Alerts on unusual upstream cost per provider. Credits traffic only: that is
 * what the gateway pays providers for, BYOK spend is the customer's own. It is
 * counted before discounts, i.e. at list price: organization discounts do not
 * lower the provider's bill (promotional and carrier discounts can).
 *
 * Each minute a provider's cost over the last 60 minutes is compared with the
 * previous week. `project_hourly_model_stats` is hourly, so the window is this
 * hour so far (the worker refreshes it about every minute) plus the previous
 * hour's cost pro-rated for the minutes of the window it still covers. A burst
 * that straddles an hour boundary therefore counts as one burst instead of
 * hiding as two unremarkable halves, and cost that lands in the closed hour
 * after the boundary is still evaluated.
 *
 * A provider alerts once per hour when that cost reaches the highest of
 * - `PROVIDER_COST_ALERT_MIN_USD` (default $100),
 * - `PROVIDER_COST_ALERT_MULTIPLIER` (default 4) × its median hourly cost, and
 * - `PROVIDER_COST_ALERT_PEAK_MULTIPLIER` (default 2) × its typical daily peak
 *   (95th percentile hourly cost),
 * both taken over the previous 168 hours with idle hours counted as zero. A
 * provider's busiest hours are commonly 3-5× its median hour, so the median
 * alone would page on ordinary daily peaks; the peak term keeps the alert for
 * cost well beyond a normal busy hour. Both statistics ignore the 8 busiest
 * hours of the week, so an earlier spike does not raise the bar for the next.
 *
 * Each anomaly logs "Provider cost anomaly" once (warn), which the infra
 * repository turns into an urgent Pushover notification through a log-based
 * metric, and posts best-effort to `PROVIDER_COST_ALERTS_DISCORD_URL`, falling
 * back to the model error-rate channel (`MODEL_ERROR_RATE_DISCORD_URL`), with
 * the organizations driving the cost. `PROVIDER_COST_ALERTS_ENABLED=false`
 * turns it off.
 */

/** Log message the infra log-based metric matches; keep both in sync. */
export const PROVIDER_COST_ANOMALY_LOG = "Provider cost anomaly";

const DISCORD_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;
const BASELINE_HOURS = 7 * 24;
const BASELINE_MS = BASELINE_HOURS * HOUR_MS;
const PEAK_PERCENTILE = 0.95;
// Outlives the next hour, which checks whether this one already alerted.
const COOLDOWN_SECONDS = 2 * 60 * 60;
const MAX_LISTED_ORGS = 5;
const DISCORD_TITLE_LIMIT = 256;
const DISCORD_FIELD_NAME_LIMIT = 256;
const CRITICAL_COLOR = 0xdc2626;

export interface ProviderCostAlertConfig {
	multiplier: number;
	peakMultiplier: number;
	minUsd: number;
}

function envNumber(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function getProviderCostAlertConfig(): ProviderCostAlertConfig {
	return {
		multiplier: envNumber("PROVIDER_COST_ALERT_MULTIPLIER", 4),
		peakMultiplier: envNumber("PROVIDER_COST_ALERT_PEAK_MULTIPLIER", 2),
		minUsd: envNumber("PROVIDER_COST_ALERT_MIN_USD", 100),
	};
}

export interface ProviderCost {
	providerId: string;
	/** Cost so far in the current hour. */
	hourCostUsd: number;
	/** Cost of the hour before it. */
	previousHourCostUsd: number;
}

export interface ProviderCostBaseline {
	/** Median hourly cost over the previous week, idle hours included. */
	medianUsd: number;
	/** 95th percentile hourly cost over the previous week. */
	peakUsd: number;
}

export interface ProviderCostAnomaly {
	providerId: string;
	hourCostUsd: number;
	/** Estimated cost of the last 60 minutes, the figure that is compared. */
	windowCostUsd: number;
	/** Median hourly cost over the previous week; 0 for a mostly idle provider. */
	baselineUsd: number;
	peakUsd: number;
	thresholdUsd: number;
	/** The current hour reaches the threshold without the previous hour. */
	hourAloneAnomalous: boolean;
}

export interface ProviderCostOrg {
	organizationId: string;
	name: string;
	createdAt: Date;
	costUsd: number;
	requestCount: number;
}

/**
 * Percentile (linear interpolation, as `percentile_cont`) of `ascending`
 * padded with leading zeros to `size` values.
 */
function zeroPaddedPercentile(
	ascending: number[],
	size: number,
	fraction: number,
): Decimal {
	const padding = size - ascending.length;
	const paddedIndex = (size - 1) * fraction;
	const index = paddedIndex - padding;
	const lower = Math.floor(index);
	const at = (position: number) =>
		new Decimal(
			position < 0
				? 0
				: (ascending[Math.min(position, ascending.length - 1)] ?? 0),
		);
	return at(lower).plus(
		at(lower + 1)
			.minus(at(lower))
			.mul(index - lower),
	);
}

/**
 * Median and typical peak of a provider's hourly costs over `hours` hours.
 * `costs` holds only the hours that have a stats row; the aggregator writes
 * none for an hour without requests, so the missing ones count as zero.
 */
export function summarizeHourlyCosts(
	costs: number[],
	hours = BASELINE_HOURS,
): ProviderCostBaseline {
	const ascending = [...costs].sort((a, b) => a - b);
	const size = Math.max(hours, ascending.length);
	return {
		medianUsd: zeroPaddedPercentile(ascending, size, 0.5).toNumber(),
		peakUsd: zeroPaddedPercentile(ascending, size, PEAK_PERCENTILE).toNumber(),
	};
}

const NO_BASELINE: ProviderCostBaseline = { medianUsd: 0, peakUsd: 0 };

/**
 * Providers whose cost over the last 60 minutes reached their alert
 * threshold. `elapsedFraction` is how far the current hour has progressed
 * (0 to 1); the previous hour contributes the rest of the window.
 */
export function findProviderCostAnomalies(
	current: ProviderCost[],
	baselines: Map<string, ProviderCostBaseline>,
	config: ProviderCostAlertConfig,
	elapsedFraction: number,
): ProviderCostAnomaly[] {
	const previousShare = Decimal.max(
		0,
		new Decimal(1).minus(Decimal.max(0, elapsedFraction)),
	);
	const anomalies: ProviderCostAnomaly[] = [];
	for (const { providerId, hourCostUsd, previousHourCostUsd } of current) {
		const baseline = baselines.get(providerId) ?? NO_BASELINE;
		const threshold = Decimal.max(
			config.minUsd,
			new Decimal(baseline.medianUsd).mul(config.multiplier),
			new Decimal(baseline.peakUsd).mul(config.peakMultiplier),
		);
		const hourCost = new Decimal(hourCostUsd);
		const windowCost = hourCost.plus(
			new Decimal(previousHourCostUsd).mul(previousShare),
		);
		if (windowCost.gte(threshold)) {
			anomalies.push({
				providerId,
				hourCostUsd,
				windowCostUsd: windowCost.toNumber(),
				baselineUsd: baseline.medianUsd,
				peakUsd: baseline.peakUsd,
				thresholdUsd: threshold.toNumber(),
				hourAloneAnomalous: hourCost.gte(threshold),
			});
		}
	}
	return anomalies.sort((a, b) => b.windowCostUsd - a.windowCostUsd);
}

function cents(value: number): number {
	return new Decimal(value).toDecimalPlaces(2).toNumber();
}

function usd(value: number): string {
	return `$${cents(value).toLocaleString("en-US", {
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

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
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
			? `${new Decimal(anomaly.windowCostUsd).div(anomaly.baselineUsd).toFixed(1)}× the weekly median of ${usd(anomaly.baselineUsd)}/h`
			: "idle for most of the previous week";
	return {
		embeds: [
			{
				title: truncate(
					`Unusual upstream cost: ${anomaly.providerId}`,
					DISCORD_TITLE_LIMIT,
				),
				...(base ? { url: `${base}/provider-credentials?dedicated=1` } : {}),
				description: `${usd(anomaly.windowCostUsd)} over the last 60 minutes (${usd(anomaly.hourCostUsd)} since ${hourStart.toISOString().slice(11, 16)} UTC), ${ratio}. A typical daily peak is ${usd(anomaly.peakUsd)}/h; the alert threshold is ${usd(anomaly.thresholdUsd)}.`,
				color: CRITICAL_COLOR,
				// Discord rejects the whole post over an empty or oversized field.
				fields: topOrgs.slice(0, MAX_LISTED_ORGS).map((org) => {
					const age = accountAge(org.createdAt, now);
					return {
						name: `${truncate(
							org.name.trim() || org.organizationId,
							DISCORD_FIELD_NAME_LIMIT - age.length - 3,
						)} · ${age}`,
						value: `**${usd(org.costUsd)}** · ${org.requestCount} requests${
							base
								? ` · [open](${base}/organizations/${encodeURIComponent(org.organizationId)})`
								: ` · ${org.organizationId}`
						}`,
					};
				}),
				timestamp: now.toISOString(),
			},
		],
	};
}

function hourStartOf(now: Date): Date {
	return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

// What the traffic costs upstream, per stats row `s`: `credits_cost` is what
// customers were charged, so the discount they got is added back
// (`discount_savings` covers the row's whole cost, hence its credits share).
// Requests discounted 100% carry no cost in the stats and stay invisible.
const UPSTREAM_COST = sql`CAST(s.credits_cost AS DOUBLE PRECISION) * (1 + CASE
	WHEN s.cost > 0 THEN CAST(s.discount_savings AS DOUBLE PRECISION) / s.cost
	ELSE 0 END)`;

// Timestamps go in as UTC ISO text cast to `timestamp`, as elsewhere in the
// worker: the columns have no time zone, so a bound Date would be shifted by
// the session time zone. The cast ignores the trailing "Z".
async function queryRecentCosts(
	hourStart: Date,
	previousHourStart: Date,
): Promise<ProviderCost[]> {
	const hour = hourStart.toISOString();
	const previousHour = previousHourStart.toISOString();
	const result = await db.execute<{
		provider: string;
		cost: string | null;
		previous_cost: string | null;
	}>(sql`
		SELECT s.used_provider AS provider,
			SUM(${UPSTREAM_COST})
				FILTER (WHERE s.hour_timestamp = ${hour}::timestamp) AS cost,
			SUM(${UPSTREAM_COST})
				FILTER (WHERE s.hour_timestamp = ${previousHour}::timestamp) AS previous_cost
		FROM project_hourly_model_stats s
		WHERE s.hour_timestamp IN (${previousHour}::timestamp, ${hour}::timestamp)
		GROUP BY s.used_provider
	`);
	return result.rows.map((row) => ({
		providerId: row.provider,
		hourCostUsd: Number(row.cost) || 0,
		previousHourCostUsd: Number(row.previous_cost) || 0,
	}));
}

let baselineCache:
	{ hour: number; baselines: Map<string, ProviderCostBaseline> } | undefined;

/** Hourly cost statistics per provider over the week before `hourStart`. */
async function queryBaselines(
	hourStart: Date,
): Promise<Map<string, ProviderCostBaseline>> {
	if (baselineCache?.hour === hourStart.getTime()) {
		return baselineCache.baselines;
	}
	const since = new Date(hourStart.getTime() - BASELINE_MS);
	const result = await db.execute<{ provider: string; cost: string }>(sql`
		SELECT s.used_provider AS provider, SUM(${UPSTREAM_COST}) AS cost
		FROM project_hourly_model_stats s
		WHERE s.hour_timestamp >= ${since.toISOString()}::timestamp
			AND s.hour_timestamp < ${hourStart.toISOString()}::timestamp
		GROUP BY s.used_provider, s.hour_timestamp
	`);
	const hourlyCosts = new Map<string, number[]>();
	for (const row of result.rows) {
		const costs = hourlyCosts.get(row.provider) ?? [];
		costs.push(Number(row.cost) || 0);
		hourlyCosts.set(row.provider, costs);
	}
	const baselines = new Map(
		[...hourlyCosts].map(([provider, costs]) => [
			provider,
			summarizeHourlyCosts(costs),
		]),
	);
	baselineCache = { hour: hourStart.getTime(), baselines };
	return baselines;
}

/** Organizations with the most cost on a provider over the last 60 minutes. */
async function queryTopOrgs(
	providerId: string,
	hourStart: Date,
	previousHourStart: Date,
	previousShare: number,
): Promise<ProviderCostOrg[]> {
	const hour = hourStart.toISOString();
	const previousHour = previousHourStart.toISOString();
	// The same weighting as the anomaly's 60-minute cost.
	const weight = sql`CASE WHEN s.hour_timestamp = ${previousHour}::timestamp
		THEN ${previousShare}::double precision ELSE 1 END`;
	const result = await db.execute<{
		id: string;
		name: string;
		created_at: string | Date;
		org_cost: string;
		requests: string;
	}>(sql`
		SELECT o.id, o.name, o.created_at,
			SUM(${UPSTREAM_COST} * ${weight}) AS org_cost,
			ROUND(SUM(s.credits_request_count * ${weight})) AS requests
		FROM project_hourly_model_stats s
		JOIN project p ON p.id = s.project_id
		JOIN organization o ON o.id = p.organization_id
		WHERE s.hour_timestamp IN (${previousHour}::timestamp, ${hour}::timestamp)
			AND s.used_provider = ${providerId}
		GROUP BY o.id, o.name, o.created_at
		HAVING SUM(s.credits_request_count) > 0
		ORDER BY org_cost DESC
		LIMIT ${MAX_LISTED_ORGS}
	`);
	return result.rows.map((row) => ({
		organizationId: row.id,
		name: row.name,
		createdAt: new Date(row.created_at),
		costUsd: Number(row.org_cost) || 0,
		requestCount: Number(row.requests) || 0,
	}));
}

export function providerCostCooldownKey(
	providerId: string,
	hourStart: Date,
): string {
	return `provider_cost_alert:${providerId}:${hourStart.toISOString()}`;
}

// Alerts this process raised, by cooldown key (value: the hour). Redis holds
// the cooldown across replicas and restarts; this copy keeps a Redis outage
// from either silencing a cost spike or repeating its page every minute.
const alertedLocally = new Map<string, number>();

function cooldownUnavailable(error: unknown): void {
	logger.error(
		"Provider cost alert cooldown unavailable",
		error instanceof Error ? error : new Error(String(error)),
	);
}

const REDIS_TIMEOUT_MS = 2_000;
// Keeps a pass well inside the alerts loop's 5-minute lock even when Redis
// and Discord both stall; deferred anomalies are reported on the next pass.
const PASS_BUDGET_MS = 60_000;

/**
 * Rejects when Redis has not answered in time: the shared client has no
 * command timeout, and a hung connection must reach the local cooldown
 * instead of stalling the alerts loop.
 */
async function withRedisTimeout<T>(command: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			command,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("Redis command timed out")),
					REDIS_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function wasAlerted(key: string): Promise<boolean> {
	if (alertedLocally.has(key)) {
		return true;
	}
	try {
		return (await withRedisTimeout(redisClient.exists(key))) > 0;
	} catch (error) {
		cooldownUnavailable(error);
		return false;
	}
}

/** Takes the once-per-provider-and-hour slot; false when it is already taken. */
async function reserveAlert(key: string, hourStart: Date): Promise<boolean> {
	if (alertedLocally.has(key)) {
		return false;
	}
	try {
		const reserved = await withRedisTimeout(
			redisClient.set(key, "1", "EX", COOLDOWN_SECONDS, "NX"),
		);
		if (reserved !== "OK") {
			return false;
		}
	} catch (error) {
		// Alert anyway: paging once per worker beats missing the spike. A SET
		// that still lands after the timeout only makes the other workers skip
		// the hour this one is about to report.
		cooldownUnavailable(error);
	}
	alertedLocally.set(key, hourStart.getTime());
	return true;
}

/**
 * Reports each provider whose cost over the last 60 minutes is anomalous,
 * once per provider and hour: a warn log (the Pushover trigger) and a
 * Discord post.
 */
export async function checkProviderCostAlerts(now = new Date()): Promise<void> {
	if (process.env.PROVIDER_COST_ALERTS_ENABLED === "false") {
		return;
	}
	const webhookUrl =
		process.env.PROVIDER_COST_ALERTS_DISCORD_URL ||
		process.env.MODEL_ERROR_RATE_DISCORD_URL;

	const hourStart = hourStartOf(now);
	const previousHourStart = new Date(hourStart.getTime() - HOUR_MS);
	const elapsedFraction = (now.getTime() - hourStart.getTime()) / HOUR_MS;
	const anomalies = findProviderCostAnomalies(
		await queryRecentCosts(hourStart, previousHourStart),
		await queryBaselines(hourStart),
		getProviderCostAlertConfig(),
		elapsedFraction,
	);

	for (const [key, hour] of alertedLocally) {
		if (hour < previousHourStart.getTime()) {
			alertedLocally.delete(key);
		}
	}

	const deadline = Date.now() + PASS_BUDGET_MS;
	for (const [index, anomaly] of anomalies.entries()) {
		if (Date.now() >= deadline) {
			logger.warn("Provider cost alerts deferred to the next pass", {
				deferred: anomalies.length - index,
			});
			break;
		}
		const key = providerCostCooldownKey(anomaly.providerId, hourStart);
		if (await wasAlerted(key)) {
			continue;
		}
		// The previous hour's part of the window was reported with that hour;
		// alert again only once this hour is anomalous by itself.
		if (
			!anomaly.hourAloneAnomalous &&
			(await wasAlerted(
				providerCostCooldownKey(anomaly.providerId, previousHourStart),
			))
		) {
			continue;
		}
		const topOrgs = await queryTopOrgs(
			anomaly.providerId,
			hourStart,
			previousHourStart,
			Math.max(0, 1 - elapsedFraction),
		).catch((error: unknown) => {
			logger.error(
				"Provider cost alert org lookup failed",
				error instanceof Error ? error : new Error(String(error)),
			);
			return [];
		});
		// Reserved right before the log line, so a crash in between cannot
		// take the hour's only page with it.
		if (!(await reserveAlert(key, hourStart))) {
			continue;
		}
		// Logged before the Discord post and once per provider and hour, so a
		// Discord failure can neither drop nor repeat the page.
		logger.warn(PROVIDER_COST_ANOMALY_LOG, {
			provider: anomaly.providerId,
			hourStart: hourStart.toISOString(),
			hourCostUsd: cents(anomaly.hourCostUsd),
			windowCostUsd: cents(anomaly.windowCostUsd),
			baselineUsd: cents(anomaly.baselineUsd),
			peakUsd: cents(anomaly.peakUsd),
			thresholdUsd: cents(anomaly.thresholdUsd),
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

/** Test hook: drop the cached weekly baselines and the local cooldowns. */
export function resetProviderCostAlertsForTests(): void {
	baselineCache = undefined;
	alertedLocally.clear();
}
