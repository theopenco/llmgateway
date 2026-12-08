import { Decimal } from "decimal.js";
import { z } from "zod";

import {
	buildApiKeyLimitAuditChanges,
	createNullableLimitSchema,
	mergeApiKeyLimitConfig,
	parseApiKeyPeriodConfig,
	type ApiKeyLimitConfig,
	type PartialApiKeyLimitConfig,
} from "@/routes/keys-api.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	and,
	apiKeyPeriodDurationUnits,
	db,
	eq,
	getHourlyBudgetWindowStart,
	gte,
	inArray,
	isApiKeyPeriodLimitConfigured,
	ne,
	sql,
	tables,
	type SQL,
} from "@llmgateway/db";

type ProjectRow = typeof tables.project.$inferSelect;

/**
 * Project budget fields accepted on project updates. Same shape and validation
 * as the API key limits: omit to keep, null clears.
 */
export const projectBudgetUpdateFields = {
	usageLimit: createNullableLimitSchema("Usage limit").optional().openapi({
		description:
			"All-time spend limit for the project in USD. Null removes it; omit to leave unchanged.",
	}),
	periodUsageLimit: createNullableLimitSchema("Period usage limit")
		.optional()
		.openapi({
			description:
				"Recurring spend limit in USD per period. Requires periodUsageDurationValue and periodUsageDurationUnit. Null removes it together with its period.",
		}),
	periodUsageDurationValue: z.number().int().nullable().optional().openapi({
		description: "Length of the recurring period, in periodUsageDurationUnit.",
	}),
	periodUsageDurationUnit: z
		.enum(apiKeyPeriodDurationUnits)
		.nullable()
		.optional(),
} as const;

/** Budget config plus current spend, as returned with a project. */
export const projectBudgetResponseFields = {
	usageLimit: z.string().nullable(),
	periodUsageLimit: z.string().nullable(),
	periodUsageDurationValue: z.number().int().nullable(),
	periodUsageDurationUnit: z.enum(apiKeyPeriodDurationUnits).nullable(),
	// All-time spend counted against `usageLimit`.
	usage: z.string(),
	// Spend in the current period window; "0" without a period limit.
	currentPeriodUsage: z.string(),
	currentPeriodStartedAt: z.date().nullable(),
} as const;

export const projectBudgetResponseSchema = z.object(
	projectBudgetResponseFields,
);

export type ProjectBudgetResponse = z.infer<typeof projectBudgetResponseSchema>;

type ProjectBudgetInput = {
	[K in keyof ApiKeyLimitConfig]?: ApiKeyLimitConfig[K] | null;
};

function pickBudgetUpdate(input: ProjectBudgetInput): PartialApiKeyLimitConfig {
	const update: PartialApiKeyLimitConfig = {};
	if (input.usageLimit !== undefined) {
		update.usageLimit = input.usageLimit;
	}
	if (input.periodUsageLimit !== undefined) {
		update.periodUsageLimit = input.periodUsageLimit;
	}
	// Clearing the recurring limit clears its window too, unless the request
	// sets the window itself.
	if (input.periodUsageLimit === null) {
		update.periodUsageDurationValue = null;
		update.periodUsageDurationUnit = null;
	}
	if (input.periodUsageDurationValue !== undefined) {
		update.periodUsageDurationValue = input.periodUsageDurationValue;
	}
	if (input.periodUsageDurationUnit !== undefined) {
		update.periodUsageDurationUnit = input.periodUsageDurationUnit;
	}
	return update;
}

export function hasProjectBudgetUpdate(input: ProjectBudgetInput): boolean {
	return Object.keys(pickBudgetUpdate(input)).length > 0;
}

/**
 * Merge a partial budget update into the project's current budget and validate
 * the result like an API key's limits. Returns null when the input carries no
 * budget field.
 */
export function resolveProjectBudgetUpdate(
	project: ApiKeyLimitConfig,
	input: ProjectBudgetInput,
): {
	next: ApiKeyLimitConfig;
	changes: Record<string, { old: unknown; new: unknown }>;
} | null {
	const update = pickBudgetUpdate(input);
	if (Object.keys(update).length === 0) {
		return null;
	}
	const next = mergeApiKeyLimitConfig(project, update);
	parseApiKeyPeriodConfig(next);
	return { next, changes: buildApiKeyLimitAuditChanges(project, next) };
}

/**
 * Where-clause for a budget write: the row is updated only if its budget still
 * matches what the request read and merged into, so two concurrent edits
 * cannot silently revert each other. Callers return 409 when nothing matched.
 */
export function projectBudgetUnchanged(
	project: Pick<ProjectRow, "id"> & ApiKeyLimitConfig,
): SQL | undefined {
	return and(
		eq(tables.project.id, project.id),
		sql`${tables.project.usageLimit} IS NOT DISTINCT FROM ${project.usageLimit}::numeric`,
		sql`${tables.project.periodUsageLimit} IS NOT DISTINCT FROM ${project.periodUsageLimit}::numeric`,
		sql`${tables.project.periodUsageDurationValue} IS NOT DISTINCT FROM ${project.periodUsageDurationValue}::integer`,
		sql`${tables.project.periodUsageDurationUnit} IS NOT DISTINCT FROM ${project.periodUsageDurationUnit}::text`,
	);
}

export const projectBudgetConflictMessage =
	"The project budget was changed by another request. Reload and try again.";

/**
 * Record a `project.budget_update` audit event when the budget changed. The
 * caller writes the budget through `cdb`, which evicts the gateway's cached
 * project row (Drizzle cache and SWR mirror) so the new limit applies at once.
 */
export async function logProjectBudgetUpdate(
	project: Pick<ProjectRow, "id" | "name" | "organizationId">,
	changes: Record<string, { old: unknown; new: unknown }>,
	userId: string,
): Promise<void> {
	if (Object.keys(changes).length === 0) {
		return;
	}
	await logAuditEvent({
		organizationId: project.organizationId,
		userId,
		action: "project.budget_update",
		resourceType: "project",
		resourceId: project.id,
		metadata: { changes, resourceName: project.name },
	});
}

/**
 * Current spend of each project against its budget, from the same per-key
 * aggregates the gateway enforces with: SUM(api_key.usage) for all-time spend
 * and api_key_hourly_stats over the hour-aligned period window. End-user
 * aggregate keys are excluded on both sides.
 */
export async function getProjectBudgetUsage(
	projects: ProjectRow[],
	now: Date = new Date(),
): Promise<Map<string, ProjectBudgetResponse>> {
	const result = new Map<string, ProjectBudgetResponse>();
	if (projects.length === 0) {
		return result;
	}

	const lifetimeRows = await db
		.select({
			projectId: tables.apiKey.projectId,
			total: sql<string>`coalesce(sum(${tables.apiKey.usage}), 0)`,
		})
		.from(tables.apiKey)
		.where(
			and(
				inArray(
					tables.apiKey.projectId,
					projects.map((project) => project.id),
				),
				ne(tables.apiKey.keyType, "end_user_customer"),
			),
		)
		.groupBy(tables.apiKey.projectId);
	const lifetimeByProject = new Map(
		lifetimeRows.map((row) => [row.projectId, row.total]),
	);

	const periodByProject = new Map<string, { usage: string; startedAt: Date }>();
	await Promise.all(
		projects.map(async (project) => {
			if (!isApiKeyPeriodLimitConfigured(project)) {
				return;
			}
			const startedAt = getHourlyBudgetWindowStart(
				project.periodUsageDurationValue,
				project.periodUsageDurationUnit,
				now,
			);
			const [row] = await db
				// cost is float4; SUM(real) accumulates in float4 too, so cast first.
				.select({
					total: sql<string>`coalesce(sum(cast(${tables.apiKeyHourlyStats.cost} as double precision)), 0)`,
				})
				.from(tables.apiKeyHourlyStats)
				.innerJoin(
					tables.apiKey,
					eq(tables.apiKey.id, tables.apiKeyHourlyStats.apiKeyId),
				)
				.where(
					and(
						eq(tables.apiKeyHourlyStats.projectId, project.id),
						gte(tables.apiKeyHourlyStats.hourTimestamp, startedAt),
						ne(tables.apiKey.keyType, "end_user_customer"),
					),
				);
			periodByProject.set(project.id, {
				usage: new Decimal(row?.total ?? 0).toString(),
				startedAt,
			});
		}),
	);

	for (const project of projects) {
		const period = periodByProject.get(project.id);
		result.set(project.id, {
			usageLimit: project.usageLimit,
			periodUsageLimit: project.periodUsageLimit,
			periodUsageDurationValue: project.periodUsageDurationValue,
			periodUsageDurationUnit: project.periodUsageDurationUnit,
			usage: new Decimal(lifetimeByProject.get(project.id) ?? 0).toString(),
			currentPeriodUsage: period?.usage ?? "0",
			currentPeriodStartedAt: period?.startedAt ?? null,
		});
	}

	return result;
}

export async function withProjectBudget<T extends ProjectRow>(
	project: T,
): Promise<T & ProjectBudgetResponse> {
	const budget = (await getProjectBudgetUsage([project])).get(project.id);
	if (!budget) {
		throw new Error(`Missing budget usage for project ${project.id}`);
	}
	return { ...project, ...budget };
}

/** Budget fields for a project that has no API keys yet, so no spend to read. */
export function withEmptyProjectBudget<T extends ProjectRow>(
	project: T,
	now: Date = new Date(),
): T & ProjectBudgetResponse {
	return {
		...project,
		usage: "0",
		currentPeriodUsage: "0",
		currentPeriodStartedAt: isApiKeyPeriodLimitConfigured(project)
			? getHourlyBudgetWindowStart(
					project.periodUsageDurationValue,
					project.periodUsageDurationUnit,
					now,
				)
			: null,
	};
}
