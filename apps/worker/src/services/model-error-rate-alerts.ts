import { redisClient } from "@llmgateway/cache";
import {
	aliasedTable,
	and,
	countMappingHistoryOnce,
	db,
	eq,
	gt,
	gte,
	isNull,
	not,
	modelProviderMapping,
	modelProviderMappingHistory,
	or,
	sql,
	type SQL,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	deriveStabilityMetrics,
	MODEL_ERROR_RATE_ALERTS_SETTING_ID,
	parseModelErrorRateAlertsSettings,
	postDiscordWebhook,
} from "@llmgateway/shared";
import { formatAlertWindow } from "@llmgateway/shared/provider-issue-alerts";

import {
	readMutedCredentials,
	withoutMutedCredentials,
} from "./muted-credentials.js";

import type { MutedCredential, MutedCredentials } from "./muted-credentials.js";
import type {
	DiscordWebhookPayload,
	ModelErrorRateAlertRule,
} from "@llmgateway/shared";

const DISCORD_TIMEOUT_MS = 5_000;
const MAX_LISTED_MAPPINGS = 10;
const WARNING_COLOR = 0xf59e0b;
const MINUTE_MS = 60_000;

export interface MappingErrorCounts {
	mappingId: string;
	modelId: string;
	providerId: string;
	region: string | null;
	logsCount: number;
	cachedCount: number;
	clientErrorsCount: number;
	gatewayErrorsCount: number;
	upstreamErrorsCount: number;
	retriedGatewayErrorsCount: number;
	retriedUpstreamErrorsCount: number;
}

export interface MappingErrorRateHit extends MappingErrorCounts {
	requestCount: number;
	errorsCount: number;
	errorRate: number;
}

type ThresholdRule = Pick<
	ModelErrorRateAlertRule,
	"errorRatePercent" | "minRequests" | "includeRetriedErrors"
>;

/** Drops retried attempts from both sides of the ratio when the rule ignores them. */
function countsForRule(
	rule: Pick<ModelErrorRateAlertRule, "includeRetriedErrors">,
	row: MappingErrorCounts,
): MappingErrorCounts {
	if (rule.includeRetriedErrors) {
		return row;
	}
	return {
		...row,
		logsCount:
			row.logsCount -
			row.retriedGatewayErrorsCount -
			row.retriedUpstreamErrorsCount,
		gatewayErrorsCount: row.gatewayErrorsCount - row.retriedGatewayErrorsCount,
		upstreamErrorsCount:
			row.upstreamErrorsCount - row.retriedUpstreamErrorsCount,
	};
}

/** Mappings at or above the rule's error rate with enough traffic to judge. */
export function findMappingsOverThreshold(
	rule: ThresholdRule,
	rows: MappingErrorCounts[],
): MappingErrorRateHit[] {
	const hits: MappingErrorRateHit[] = [];
	for (const rawRow of rows) {
		const row = countsForRule(rule, rawRow);
		const { requestCount, errorsCount, errorRate } =
			deriveStabilityMetrics(row);
		if (
			errorRate !== null &&
			requestCount >= rule.minRequests &&
			errorRate >= rule.errorRatePercent
		) {
			hits.push({ ...row, requestCount, errorsCount, errorRate });
		}
	}
	return hits.sort(
		(a, b) => b.errorRate - a.errorRate || b.errorsCount - a.errorsCount,
	);
}

export function buildAlertPayload(
	rule: ModelErrorRateAlertRule,
	hits: MappingErrorRateHit[],
	adminUrl: string | undefined,
	exclusionsCurrent = true,
): DiscordWebhookPayload {
	const listed = hits.slice(0, MAX_LISTED_MAPPINGS);
	const lines = [
		`${hits.length} model ${hits.length === 1 ? "mapping is" : "mappings are"} at or above ${rule.errorRatePercent}% errors over the last ${formatAlertWindow(rule.windowMinutes)} (min ${rule.minRequests} requests, credit traffic only${rule.includeRetriedErrors ? "" : ", retried errors excluded"}).`,
	];
	if (hits.length > listed.length) {
		lines.push(`+${hits.length - listed.length} more not listed.`);
	}
	if (!exclusionsCurrent) {
		lines.push(
			"Which credentials are excluded from alerts could not be read, so this may count one that is.",
		);
	}
	return {
		embeds: [
			{
				title: `High error rate: ${rule.label}`,
				...(adminUrl
					? { url: `${adminUrl.replace(/\/$/, "")}/unstable-mappings` }
					: {}),
				description: lines.join("\n"),
				color: WARNING_COLOR,
				fields: listed.map((hit) => {
					const retried =
						hit.retriedUpstreamErrorsCount + hit.retriedGatewayErrorsCount;
					return {
						name: `${hit.modelId} / ${hit.providerId}`,
						value: `**${hit.errorRate.toFixed(1)}%** · ${hit.errorsCount}/${hit.requestCount} requests · upstream ${hit.upstreamErrorsCount}, gateway ${hit.gatewayErrorsCount}${rule.includeRetriedErrors && retried > 0 ? ` · ${retried} retried elsewhere` : ""}`,
					};
				}),
				timestamp: new Date().toISOString(),
			},
		],
	};
}

type CountField = Exclude<
	keyof MappingErrorCounts,
	"mappingId" | "modelId" | "providerId" | "region"
>;

type CountRow = Pick<
	MappingErrorCounts,
	"mappingId" | "modelId" | "providerId" | "region"
> &
	Record<CountField, string> & {
		/** Legacy regional traffic its root row also holds. */
		legacy?: Record<CountField, number>;
	};

const COUNT_FIELDS: readonly CountField[] = [
	"logsCount",
	"cachedCount",
	"clientErrorsCount",
	"gatewayErrorsCount",
	"upstreamErrorsCount",
	"retriedGatewayErrorsCount",
	"retriedUpstreamErrorsCount",
];

/**
 * On a minute boundary, so the bucket holding the window's first requests is
 * included rather than dropped.
 */
function alertWindowStart(windowMinutes: number, now: Date): Date {
	const windowMs = windowMinutes * MINUTE_MS;
	const start = now.getTime() - windowMs;
	return new Date(start - (start % MINUTE_MS));
}

/**
 * Credit-traffic error counts over the last `windowMinutes`, per active
 * mapping, or per provider and model when `rollUpRegions` is set. Each
 * request is counted once, in either history layout.
 */
export async function queryMappingErrorCounts(
	windowMinutes: number,
	{
		now = new Date(),
		rollUpRegions = true,
	}: { now?: Date; rollUpRegions?: boolean } = {},
): Promise<MappingErrorCounts[]> {
	const mph = modelProviderMappingHistory;
	const rootMapping = aliasedTable(modelProviderMapping, "root_mapping");
	// None already taken out of service: the window can still hold the
	// failures that led to the deactivation.
	const inService = (mapping: typeof modelProviderMapping) =>
		and(
			eq(mapping.status, "active"),
			or(isNull(mapping.deactivatedAt), gt(mapping.deactivatedAt, now)),
		);
	const windowStart = alertWindowStart(windowMinutes, now);
	const countSums = (only?: SQL) => {
		const sums = {} as Record<CountField, SQL<string>>;
		for (const field of COUNT_FIELDS) {
			const value = only
				? sql`case when ${only} then ${mph[field]} else 0 end`
				: sql`${mph[field]}`;
			sums[field] = sql<string>`coalesce(sum(${value}), 0)::bigint`;
		}
		return sums;
	};
	const counts = countSums();
	const inWindow = and(
		gte(mph.minuteTimestamp, windowStart),
		// BYOK failures are usually the customer's key, not an incident.
		eq(mph.usedMode, "credits"),
	);
	const countedOnce = countMappingHistoryOnce(mph, mph.minuteTimestamp);
	// One statement, so a root and its regions come from one snapshot. Legacy
	// root rows also hold their regions' traffic, which is subtracted again,
	// including regions taken out of service since.
	const queryPerMapping = async () => {
		const legacySums = countSums(not(countedOnce));
		const legacyFields = Object.fromEntries(
			COUNT_FIELDS.map((field) => [`legacy_${field}`, legacySums[field]]),
		) as Record<`legacy_${CountField}`, SQL<string>>;
		const grouped = await db
			.select({
				mappingId: mph.modelProviderMappingId,
				modelId: mph.modelId,
				providerId: mph.providerId,
				region: modelProviderMapping.region,
				inService: sql<boolean>`coalesce(bool_or(${inService(modelProviderMapping)}), false)`,
				...counts,
				...legacyFields,
			})
			.from(mph)
			.leftJoin(
				modelProviderMapping,
				eq(modelProviderMapping.id, mph.modelProviderMappingId),
			)
			.where(inWindow)
			.groupBy(
				mph.modelProviderMappingId,
				mph.modelId,
				mph.providerId,
				modelProviderMapping.region,
			);
		const legacyByProvider = new Map<string, Record<CountField, number>>();
		for (const row of grouped) {
			const key = `${row.modelId}|${row.providerId}`;
			const legacy =
				legacyByProvider.get(key) ??
				(Object.fromEntries(COUNT_FIELDS.map((field) => [field, 0])) as Record<
					CountField,
					number
				>);
			for (const field of COUNT_FIELDS) {
				legacy[field] += Number(row[`legacy_${field}`]);
			}
			legacyByProvider.set(key, legacy);
		}
		return grouped
			.filter((row) => row.inService)
			.map((row) => ({
				...row,
				legacy: legacyByProvider.get(`${row.modelId}|${row.providerId}`),
			}));
	};
	const rows = rollUpRegions
		? // A provider's rows are summed onto its region-less root, counting
			// each request once.
			await db
				.select({
					mappingId: rootMapping.id,
					modelId: mph.modelId,
					providerId: mph.providerId,
					region: sql<string | null>`null`,
					...counts,
				})
				.from(mph)
				// Matched on the row's own model and provider, so a region removed
				// or deactivated inside the window still counts toward its root.
				.innerJoin(
					rootMapping,
					and(
						eq(rootMapping.modelId, mph.modelId),
						eq(rootMapping.providerId, mph.providerId),
						isNull(rootMapping.region),
						inService(rootMapping),
					),
				)
				.where(and(inWindow, countedOnce))
				.groupBy(rootMapping.id, mph.modelId, mph.providerId)
		: await queryPerMapping();

	return rows.map((row: CountRow) => {
		const legacy = row.region ? undefined : row.legacy;
		const count = (field: CountField) =>
			Math.max(Number(row[field]) - (legacy?.[field] ?? 0), 0);
		return {
			mappingId: row.mappingId,
			modelId: row.modelId,
			providerId: row.providerId,
			region: row.region,
			logsCount: count("logsCount"),
			cachedCount: count("cachedCount"),
			clientErrorsCount: count("clientErrorsCount"),
			gatewayErrorsCount: count("gatewayErrorsCount"),
			upstreamErrorsCount: count("upstreamErrorsCount"),
			retriedGatewayErrorsCount: count("retriedGatewayErrorsCount"),
			retriedUpstreamErrorsCount: count("retriedUpstreamErrorsCount"),
		};
	});
}

export function cooldownKey(ruleId: string, mappingId: string): string {
	return `model_error_rate_alert:${ruleId}:${mappingId}`;
}

// Time one check may spend on counting without excluded credentials, all rules
// together.
const MUTED_COUNT_BUDGET_MS = 20_000;

/** What is left of that time, and the rules it is still for. */
interface CountBudget {
	leftMs: number;
	rulesLeft: number;
}

/**
 * The admin alerts' counts: without the requests of the `muted` credentials.
 * Carriers and customers still hear about those. A rule gets an equal share of
 * the time left and passes on what it does not use, so a slow one cannot take
 * the share of those after it.
 */
export async function queryAdminAlertCounts(
	windowMinutes: number,
	muted: MutedCredential[],
	budget: CountBudget,
): Promise<MappingErrorCounts[]> {
	const shareMs = budget.leftMs / budget.rulesLeft;
	budget.rulesLeft--;
	const now = new Date();
	const rows = await queryMappingErrorCounts(windowMinutes, { now });
	const startedAt = Date.now();
	try {
		return await withoutMutedCredentials(
			rows,
			alertWindowStart(windowMinutes, now),
			startedAt + shareMs,
			muted,
		);
	} finally {
		budget.leftMs -= Date.now() - startedAt;
	}
}

async function alertRule(
	rule: ModelErrorRateAlertRule,
	webhookUrl: string,
	muted: MutedCredentials,
	budget: CountBudget,
): Promise<void> {
	const hits = findMappingsOverThreshold(
		rule,
		await queryAdminAlertCounts(rule.windowMinutes, muted.credentials, budget),
	);
	if (hits.length === 0) {
		return;
	}

	const fresh: MappingErrorRateHit[] = [];
	for (const hit of hits) {
		const reserved = await redisClient.set(
			cooldownKey(rule.id, hit.mappingId),
			"1",
			"EX",
			rule.cooldownMinutes * 60,
			"NX",
		);
		if (reserved === "OK") {
			fresh.push(hit);
		}
	}
	if (fresh.length === 0) {
		return;
	}

	try {
		await postDiscordWebhook(
			webhookUrl,
			buildAlertPayload(rule, fresh, process.env.ADMIN_URL, muted.current),
			{ timeoutMs: DISCORD_TIMEOUT_MS },
		);
	} catch (error) {
		// Release the cooldowns so the next tick retries the delivery.
		await redisClient.del(
			...fresh.map((hit) => cooldownKey(rule.id, hit.mappingId)),
		);
		throw error;
	}
	logger.info("Sent model error-rate alert", {
		ruleId: rule.id,
		mappings: fresh.length,
	});
}

/** Evaluates every enabled rule and posts new breaches to Discord. */
export async function checkModelErrorRateAlerts(
	countBudgetMs = MUTED_COUNT_BUDGET_MS,
): Promise<void> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: MODEL_ERROR_RATE_ALERTS_SETTING_ID },
	});
	if (!setting?.enabled) {
		return;
	}
	const webhookUrl = process.env.MODEL_ERROR_RATE_DISCORD_URL;
	if (!webhookUrl) {
		logger.warn(
			"Model error-rate alerts are enabled but MODEL_ERROR_RATE_DISCORD_URL is not set",
		);
		return;
	}

	const settings = parseModelErrorRateAlertsSettings(setting.value);
	const rules = settings.rules.filter((rule) => rule.enabled);
	if (rules.length === 0) {
		return;
	}
	const muted = await readMutedCredentials();
	const budget = { leftMs: countBudgetMs, rulesLeft: rules.length };
	for (const rule of rules) {
		try {
			await alertRule(rule, webhookUrl, muted, budget);
		} catch (error) {
			logger.error(
				`Model error-rate alert rule ${rule.id} failed`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}
