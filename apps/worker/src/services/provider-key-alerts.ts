import { redisClient } from "@llmgateway/cache";
import {
	and,
	db,
	eq,
	gte,
	inArray,
	log,
	lt,
	ne,
	providerKey,
	providerKeyHourlyStats,
	sql,
	isNull,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getProviderDefinition } from "@llmgateway/models";
import { deriveStabilityMetrics } from "@llmgateway/shared";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import { providerKeyAlertSettingsSchema } from "@llmgateway/shared/provider-key-alerts";

import { emitOrgAlert } from "./compliance-alerts.js";

import type { OrgAlertDelivery } from "./compliance-alerts.js";
import type { organization } from "@llmgateway/db";
import type {
	ProviderKeyAlertRule,
	ProviderKeyAlertSource,
} from "@llmgateway/shared/provider-key-alerts";

// Pseudo-provider of requests the gateway rejected before routing them; they
// never reached a credential.
const GATEWAY_PROVIDER_ID = "llmgateway";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_LISTED_MODELS = 5;

type Organization = typeof organization.$inferSelect;
type ProviderKey = typeof providerKey.$inferSelect;

export interface ErrorCounts {
	requestCount: number;
	clientErrorCount: number;
	gatewayErrorCount: number;
	upstreamErrorCount: number;
	retriedGatewayErrorCount: number;
	retriedUpstreamErrorCount: number;
}

/**
 * One thing a rule judges: an organization's own key, or the platform's
 * credentials for one provider as used by this organization's credit traffic.
 * Platform credentials are grouped per provider: the organization cannot see
 * or act on individual managed keys, and rotation would otherwise split one
 * incident into several alerts.
 */
export type AlertTarget =
	| { kind: "byok"; id: string; key: ProviderKey }
	| { kind: "platform"; id: string; providerId: string };

export interface TargetErrorCounts extends ErrorCounts {
	targetId: string;
}

export interface TargetErrorRateHit extends TargetErrorCounts {
	/** Requests the rule counted after its switches were applied. */
	judgedCount: number;
	errorsCount: number;
	errorRate: number;
}

interface ModelErrorCounts extends ErrorCounts {
	usedModel: string;
}

type Delivery = Omit<OrgAlertDelivery, "recipientAudience">;

export function platformTargetId(providerId: string): string {
	return `platform:${providerId}`;
}

/**
 * Drops attempts the gateway retried elsewhere from both sides of the ratio
 * when the rule ignores them: a key that fails but falls back cleanly stays
 * quiet.
 */
export function countsForRule<T extends ErrorCounts>(
	rule: ProviderKeyAlertRule,
	row: T,
): T {
	if (rule.includeRetriedErrors) {
		return row;
	}
	return {
		...row,
		requestCount:
			row.requestCount -
			row.retriedGatewayErrorCount -
			row.retriedUpstreamErrorCount,
		gatewayErrorCount: row.gatewayErrorCount - row.retriedGatewayErrorCount,
		upstreamErrorCount: row.upstreamErrorCount - row.retriedUpstreamErrorCount,
		retriedGatewayErrorCount: 0,
		retriedUpstreamErrorCount: 0,
	};
}

/**
 * Error rate under the rule's switches. With client errors included, every
 * error counts over every request; without, it is the stability ratio
 * (gateway + upstream errors over non-client requests) used elsewhere.
 */
export function metricsForRule(
	rule: ProviderKeyAlertRule,
	raw: ErrorCounts,
): { requestCount: number; errorsCount: number; errorRate: number | null } {
	const row = countsForRule(rule, raw);
	if (!rule.includeClientErrors) {
		return deriveStabilityMetrics({
			logsCount: row.requestCount,
			clientErrorsCount: row.clientErrorCount,
			gatewayErrorsCount: row.gatewayErrorCount,
			upstreamErrorsCount: row.upstreamErrorCount,
		});
	}
	const requestCount = Math.max(row.requestCount, 0);
	const errorsCount = Math.min(
		Math.max(row.clientErrorCount, 0) +
			Math.max(row.gatewayErrorCount, 0) +
			Math.max(row.upstreamErrorCount, 0),
		requestCount,
	);
	return {
		requestCount,
		errorsCount,
		errorRate: requestCount === 0 ? null : (errorsCount / requestCount) * 100,
	};
}

/** Targets at or above the rule's error rate with enough traffic to judge. */
export function findTargetsOverThreshold(
	rule: ProviderKeyAlertRule,
	rows: TargetErrorCounts[],
): TargetErrorRateHit[] {
	const hits: TargetErrorRateHit[] = [];
	for (const raw of rows) {
		const row = countsForRule(rule, raw);
		const { requestCount, errorsCount, errorRate } = metricsForRule(rule, raw);
		if (
			errorRate !== null &&
			requestCount >= rule.minRequests &&
			errorRate >= rule.errorRatePercent
		) {
			hits.push({ ...row, judgedCount: requestCount, errorsCount, errorRate });
		}
	}
	return hits.sort((a, b) => b.errorRate - a.errorRate);
}

/**
 * Start of the hourly rollup range covering the rule window: the window
 * widens to the start of the hour it begins in.
 */
export function windowBucketStart(rule: ProviderKeyAlertRule, now: Date): Date {
	const windowMs = rule.windowMinutes * MINUTE_MS;
	const start = now.getTime() - windowMs;
	return new Date(Math.floor(start / HOUR_MS) * HOUR_MS);
}

function formatWindow(minutes: number): string {
	return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/**
 * Event key for an alert raised in one cooldown slot. `reserveCooldown` pins
 * it for the lifetime of the incident, so retries after a failed fan-out keep
 * deduplicating against the same alert.
 */
export function alertEventKey(
	rule: ProviderKeyAlertRule,
	targetId: string,
	now: Date,
): string {
	const slot = Math.floor(now.getTime() / (rule.cooldownMinutes * MINUTE_MS));
	return `provider_key_errors:${targetId}:${rule.id}:${slot}`;
}

export function cooldownKey(
	organizationId: string,
	ruleId: string,
	targetId: string,
): string {
	return `provider_key_alert:${organizationId}:${ruleId}:${targetId}`;
}

const COOLDOWN_PENDING_PREFIX = "pending:";
const COOLDOWN_SENT = "sent";

/**
 * Reserves the cooldown for one alert and returns its event key, or `null`
 * while a delivered alert's cooldown is still running. The key holds the
 * event key until the fan-out completes: a pass that failed midway is resumed
 * under the same key by the next pass, so event-key deduplication finishes
 * the earlier alert even after the cooldown slot has rolled over.
 */
export async function reserveCooldown(
	cooldown: string,
	rule: ProviderKeyAlertRule,
	targetId: string,
	now: Date,
): Promise<string | null> {
	const eventKey = alertEventKey(rule, targetId, now);
	const reserved = await redisClient.set(
		cooldown,
		`${COOLDOWN_PENDING_PREFIX}${eventKey}`,
		"EX",
		rule.cooldownMinutes * 60,
		"NX",
	);
	if (reserved === "OK") {
		return eventKey;
	}
	const current = await redisClient.get(cooldown);
	return current?.startsWith(COOLDOWN_PENDING_PREFIX)
		? current.slice(COOLDOWN_PENDING_PREFIX.length)
		: null;
}

/**
 * Marks a reserved cooldown as delivered, keeping its TTL. `XX` skips a marker
 * that expired during the fan-out: without it Redis would create a `sent` key
 * with no expiry and silence the rule for that target for good.
 */
export async function markCooldownSent(cooldown: string): Promise<void> {
	await redisClient.set(cooldown, COOLDOWN_SENT, "KEEPTTL", "XX");
}

const errorCountColumns = {
	requestCount: sql<string>`coalesce(sum(${providerKeyHourlyStats.requestCount}), 0)::bigint`,
	clientErrorCount: sql<string>`coalesce(sum(${providerKeyHourlyStats.clientErrorCount}), 0)::bigint`,
	gatewayErrorCount: sql<string>`coalesce(sum(${providerKeyHourlyStats.gatewayErrorCount}), 0)::bigint`,
	upstreamErrorCount: sql<string>`coalesce(sum(${providerKeyHourlyStats.upstreamErrorCount}), 0)::bigint`,
	retriedGatewayErrorCount: sql<string>`coalesce(sum(${providerKeyHourlyStats.retriedGatewayErrorCount}), 0)::bigint`,
	retriedUpstreamErrorCount: sql<string>`coalesce(sum(${providerKeyHourlyStats.retriedUpstreamErrorCount}), 0)::bigint`,
};

function toCounts(
	row: Record<keyof typeof errorCountColumns, string>,
): ErrorCounts {
	return {
		requestCount: Number(row.requestCount),
		clientErrorCount: Number(row.clientErrorCount),
		gatewayErrorCount: Number(row.gatewayErrorCount),
		upstreamErrorCount: Number(row.upstreamErrorCount),
		retriedGatewayErrorCount: Number(row.retriedGatewayErrorCount),
		retriedUpstreamErrorCount: Number(row.retriedUpstreamErrorCount),
	};
}

const logErrorCountColumns = {
	requestCount: sql<string>`count(*)::bigint`,
	clientErrorCount: sql<string>`count(*) filter (where ${log.unifiedFinishReason} = 'client_error')::bigint`,
	gatewayErrorCount: sql<string>`count(*) filter (where ${log.unifiedFinishReason} = 'gateway_error')::bigint`,
	upstreamErrorCount: sql<string>`count(*) filter (where ${log.unifiedFinishReason} = 'upstream_error')::bigint`,
	retriedGatewayErrorCount: sql<string>`count(*) filter (where ${log.retried} = true and ${log.unifiedFinishReason} = 'gateway_error')::bigint`,
	retriedUpstreamErrorCount: sql<string>`count(*) filter (where ${log.retried} = true and ${log.unifiedFinishReason} = 'upstream_error')::bigint`,
};

async function queryByokErrorCounts(
	keyIds: string[],
	since: Date,
): Promise<TargetErrorCounts[]> {
	const s = providerKeyHourlyStats;
	const rows = await db
		.select({ targetId: s.providerKeyId, ...errorCountColumns })
		.from(s)
		.where(and(inArray(s.providerKeyId, keyIds), gte(s.hourTimestamp, since)))
		.groupBy(s.providerKeyId);
	return rows.map((row) => ({ targetId: row.targetId, ...toCounts(row) }));
}

// An hour this long past its end is settled: its log rows have been written,
// so its counts are cached instead of re-read from `log` on every pass.
const ENV_COUNTS_SETTLE_MS = 15 * MINUTE_MS;
// Outlives the longest rule window (24h) plus its widening to the hour.
const ENV_COUNTS_CACHE_TTL_SECONDS = 26 * 60 * 60;

type ProviderErrorCounts = Record<string, ErrorCounts>;

export function envCountsCacheKey(organizationId: string, hour: Date): string {
	return `provider_key_alert_env:${organizationId}:${hour.toISOString()}`;
}

async function readEnvCountsByHour(
	projectIds: string[],
	from: Date,
	to: Date,
): Promise<Map<number, ProviderErrorCounts>> {
	const hourEpoch = sql<string>`extract(epoch from date_trunc('hour', ${log.createdAt}))::bigint`;
	const rows = await db
		.select({
			hour: hourEpoch,
			providerId: log.usedProvider,
			...logErrorCountColumns,
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				isNull(log.providerKeyId),
				eq(log.usedMode, "credits"),
				ne(log.usedProvider, GATEWAY_PROVIDER_ID),
				gte(log.createdAt, from),
				lt(log.createdAt, to),
			),
		)
		.groupBy(hourEpoch, log.usedProvider);
	const byHour = new Map<number, ProviderErrorCounts>();
	for (const row of rows) {
		if (!row.providerId) {
			continue;
		}
		const hour = Number(row.hour) * 1000;
		const counts = byHour.get(hour) ?? {};
		counts[row.providerId] = toCounts(row);
		byHour.set(hour, counts);
	}
	return byHour;
}

/**
 * Credit traffic on credentials configured through environment variables, per
 * hour and provider. Those have no `provider_key` row, so their traffic is
 * logged with a null key id and never reaches the hourly rollup; it is read
 * from `log`, bounded by `log_project_id_created_at_idx`, keyed by hour start.
 * Settled hours come from Redis, so a pass reads `log` only for the last hour
 * or two.
 */
async function queryEnvCredentialCounts(
	organizationId: string,
	projectIds: string[],
	since: Date,
	now: Date,
): Promise<Map<number, ProviderErrorCounts>> {
	const settledEnd =
		Math.floor((now.getTime() - ENV_COUNTS_SETTLE_MS) / HOUR_MS) * HOUR_MS;
	const hours = new Map<number, ProviderErrorCounts>();
	const settled: number[] = [];
	for (let hour = since.getTime(); hour < settledEnd; hour += HOUR_MS) {
		settled.push(hour);
	}
	if (settled.length) {
		const cached = await redisClient.mget(
			...settled.map((hour) =>
				envCountsCacheKey(organizationId, new Date(hour)),
			),
		);
		const firstMissing = cached.indexOf(null);
		const hits = firstMissing === -1 ? cached.length : firstMissing;
		for (let i = 0; i < hits; i++) {
			hours.set(settled[i], JSON.parse(cached[i]!) as ProviderErrorCounts);
		}
		if (firstMissing !== -1) {
			const read = await readEnvCountsByHour(
				projectIds,
				new Date(settled[firstMissing]),
				new Date(settledEnd),
			);
			const writes = redisClient.pipeline();
			for (const hour of settled.slice(firstMissing)) {
				const counts = read.get(hour) ?? {};
				hours.set(hour, counts);
				writes.set(
					envCountsCacheKey(organizationId, new Date(hour)),
					JSON.stringify(counts),
					"EX",
					ENV_COUNTS_CACHE_TTL_SECONDS,
				);
			}
			await writes.exec();
		}
	}
	const freshFrom = Math.max(since.getTime(), settledEnd);
	if (freshFrom < now.getTime()) {
		for (const [hour, counts] of await readEnvCountsByHour(
			projectIds,
			new Date(freshFrom),
			now,
		)) {
			hours.set(hour, counts);
		}
	}
	return hours;
}

async function queryPlatformErrorCounts(
	projectIds: string[],
	since: Date,
	envHours: Map<number, ProviderErrorCounts>,
): Promise<(TargetErrorCounts & { providerId: string })[]> {
	const s = providerKeyHourlyStats;
	const byProvider = new Map<string, ErrorCounts>();
	const add = (providerId: string, counts: ErrorCounts) => {
		const current = byProvider.get(providerId);
		if (!current) {
			byProvider.set(providerId, { ...counts });
			return;
		}
		for (const key of Object.keys(counts) as (keyof ErrorCounts)[]) {
			current[key] += counts[key];
		}
	};
	const managedRows = await db
		.select({ providerId: providerKey.provider, ...errorCountColumns })
		.from(s)
		.innerJoin(providerKey, eq(providerKey.id, s.providerKeyId))
		.where(
			and(
				inArray(s.projectId, projectIds),
				gte(s.hourTimestamp, since),
				eq(providerKey.managed, true),
			),
		)
		.groupBy(providerKey.provider);
	for (const row of managedRows) {
		add(row.providerId, toCounts(row));
	}
	for (const [hour, providers] of envHours) {
		if (hour < since.getTime()) {
			continue;
		}
		for (const [providerId, counts] of Object.entries(providers)) {
			add(providerId, counts);
		}
	}
	return [...byProvider.entries()].map(([providerId, counts]) => ({
		targetId: platformTargetId(providerId),
		providerId,
		...counts,
	}));
}

async function queryModelBreakdown(
	target: AlertTarget,
	projectIds: string[],
	since: Date,
	now: Date,
): Promise<ModelErrorCounts[]> {
	const rows = await db
		.select({
			usedModel: sql<string>`coalesce(${log.usedModel}, 'unknown')`,
			...logErrorCountColumns,
		})
		.from(log)
		.where(
			and(
				target.kind === "byok"
					? eq(log.providerKeyId, target.key.id)
					: and(
							inArray(log.projectId, projectIds),
							eq(log.usedProvider, target.providerId),
							eq(log.usedMode, "credits"),
						),
				gte(log.createdAt, since),
				lt(log.createdAt, now),
			),
		)
		.groupBy(log.usedModel);
	return rows.map((row) => ({ usedModel: row.usedModel, ...toCounts(row) }));
}

function providerName(providerId: string): string {
	return getProviderDefinition(providerId)?.name ?? providerId;
}

export function targetLabel(target: AlertTarget): string {
	if (target.kind === "platform") {
		return `LLM Gateway's ${providerName(target.providerId)} credentials`;
	}
	const key = target.key;
	const provider =
		key.provider === "custom" && key.name
			? key.name
			: providerName(key.provider);
	const detail = key.description ?? key.tokenMasked;
	return `${provider} key ${detail}`;
}

export function buildAlertMessage(
	rule: ProviderKeyAlertRule,
	target: Pick<AlertTarget, "kind">,
	hit: TargetErrorRateHit,
	models: ModelErrorCounts[],
): string {
	const failing = models
		.map((model) => ({
			model: model.usedModel,
			...metricsForRule(rule, model),
		}))
		.filter((model) => model.errorRate !== null && model.errorsCount > 0)
		.sort(
			(a, b) =>
				(b.errorRate ?? 0) - (a.errorRate ?? 0) ||
				b.errorsCount - a.errorsCount,
		)
		.slice(0, MAX_LISTED_MODELS)
		.map(
			(model) =>
				`${model.model} ${model.errorRate!.toFixed(0)}% (${model.errorsCount}/${model.requestCount})`,
		);
	const scope = [
		rule.includeRetriedErrors ? "" : "retried attempts excluded",
		rule.includeClientErrors ? "" : "client errors excluded",
	]
		.filter(Boolean)
		.join(", ");
	const parts = [
		`${hit.errorRate.toFixed(1)}% of ${hit.judgedCount} ${target.kind === "platform" ? "credit " : ""}requests failed in the last ${formatWindow(rule.windowMinutes)} (${hit.upstreamErrorCount} rejected by the provider, ${hit.gatewayErrorCount} failed before reaching it${rule.includeClientErrors ? `, ${hit.clientErrorCount} rejected as invalid requests` : ""}${scope ? `; ${scope}` : ""}); the "${rule.label}" rule alerts at ${rule.errorRatePercent}%.`,
	];
	if (failing.length) {
		parts.push(`Models affected: ${failing.join(", ")}.`);
	}
	parts.push(
		target.kind === "platform"
			? "Routing falls back to other providers where the model allows it. Check the provider's status page; no action is needed on your keys."
			: "Check that the key is valid, funded and allowed to use these models. Requests fall back to another provider or your credits where routing allows it.",
	);
	return parts.join(" ");
}

function targetHref(org: Organization, target: AlertTarget): string {
	return target.kind === "platform"
		? `/providers/${target.providerId}`
		: `/dashboard/${org.id}/org/provider-keys`;
}

async function alertRule(
	org: Organization,
	delivery: Delivery,
	rule: ProviderKeyAlertRule,
	source: ProviderKeyAlertSource,
	keys: ProviderKey[],
	projectIds: string[],
	envHours: () => Promise<Map<number, ProviderErrorCounts>>,
	now: Date,
): Promise<void> {
	const since = windowBucketStart(rule, now);
	const targets = new Map<string, AlertTarget>();
	const counts: TargetErrorCounts[] = [];
	if (source !== "platform" && keys.length) {
		for (const key of keys) {
			targets.set(key.id, { kind: "byok", id: key.id, key });
		}
		counts.push(
			...(await queryByokErrorCounts(
				keys.map((key) => key.id),
				since,
			)),
		);
	}
	if (source !== "byok" && projectIds.length) {
		for (const row of await queryPlatformErrorCounts(
			projectIds,
			since,
			await envHours(),
		)) {
			targets.set(row.targetId, {
				kind: "platform",
				id: row.targetId,
				providerId: row.providerId,
			});
			counts.push(row);
		}
	}
	for (const hit of findTargetsOverThreshold(rule, counts)) {
		const target = targets.get(hit.targetId);
		if (!target) {
			continue;
		}
		const cooldown = cooldownKey(org.id, rule.id, target.id);
		const eventKey = await reserveCooldown(cooldown, rule, target.id, now);
		if (!eventKey) {
			continue;
		}
		// A failed fan-out leaves the pending marker in place, so the next pass
		// resumes this alert under the same event key instead of raising a new
		// one when the cooldown slot has moved on.
		const models = await queryModelBreakdown(target, projectIds, since, now);
		await emitOrgAlert(
			org,
			{ ...delivery, recipientAudience: "admin" },
			{
				type: "provider_key_errors",
				eventKey,
				title: `${targetLabel(target)} ${target.kind === "platform" ? "are" : "is"} failing your requests`,
				message: buildAlertMessage(rule, target, hit, models),
				href: targetHref(org, target),
			},
		);
		await markCooldownSent(cooldown);
		logger.info("Sent provider key error-rate alert", {
			organizationId: org.id,
			targetId: target.id,
			ruleId: rule.id,
			errorRate: hit.errorRate,
		});
	}
}

/**
 * Alerts organizations whose provider keys — their own, the platform's
 * credentials serving their credit traffic, or both, per `keySource` — fail at
 * a rate above one of their rules. Only organizations that enabled the alerts
 * are evaluated.
 */
export async function processProviderKeyAlerts(
	now = new Date(),
): Promise<void> {
	const orgs = await db.query.organization.findMany({
		where: {
			status: "active",
			providerKeyAlertSettings: { isNotNull: true },
		},
	});
	for (const org of orgs) {
		const parsed = providerKeyAlertSettingsSchema.safeParse(
			org.providerKeyAlertSettings,
		);
		if (!parsed.success) {
			logger.warn("Ignoring invalid provider key alert settings", {
				organizationId: org.id,
			});
			continue;
		}
		const settings = parsed.data;
		if (!settings.enabled) {
			continue;
		}
		const keys =
			settings.keySource === "platform"
				? []
				: await db.query.providerKey.findMany({
						where: { organizationId: org.id, status: "active", managed: false },
					});
		const projectIds =
			settings.keySource === "byok"
				? []
				: (
						await db.query.project.findMany({
							columns: { id: true },
							where: { organizationId: org.id },
						})
					).map((p) => p.id);
		if (!keys.length && !projectIds.length) {
			continue;
		}
		// The Slack channel belongs to the enterprise compliance feature: an org
		// without it keeps its channel row but stops receiving posts.
		const delivery: Delivery = {
			inApp: settings.inApp,
			email: settings.email,
			channels: hasOrganizationEnterpriseFeature(org, "compliance", now)
				? settings.channels
				: [],
		};
		const rules = settings.rules.filter((rule) => rule.enabled);
		// One `log` read per organization and pass, over its widest rule window.
		let envHours: Promise<Map<number, ProviderErrorCounts>> | undefined;
		const loadEnvHours = () =>
			(envHours ??= queryEnvCredentialCounts(
				org.id,
				projectIds,
				new Date(
					Math.min(
						...rules.map((rule) => windowBucketStart(rule, now).getTime()),
					),
				),
				now,
			));
		for (const rule of rules) {
			try {
				await alertRule(
					org,
					delivery,
					rule,
					settings.keySource,
					keys,
					projectIds,
					loadEnvHours,
					now,
				);
			} catch (error) {
				logger.error(
					`Provider key alert rule ${rule.id} failed`,
					error instanceof Error ? error : new Error(String(error)),
					{ organizationId: org.id },
				);
			}
		}
	}
}
