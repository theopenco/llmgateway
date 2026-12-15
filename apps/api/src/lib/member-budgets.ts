import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { logAuditEvent } from "@llmgateway/audit";
import {
	addApiKeyPeriodDuration,
	and,
	apiKeyPeriodDurationUnits,
	db,
	drizzleCache,
	eq,
	getTableName,
	gte,
	inArray,
	isValidApiKeyPeriodDuration,
	resolveEffectiveMemberBudget,
	sql,
	tables,
	type MemberBudgetFields,
	type OrgDefaultDeveloperBudget,
} from "@llmgateway/db";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";

// Budget config shared by member (user_organization) and team
// (organization_team) rows. Used by the dashboard and Master Key API routes.

export const periodDurationUnitSchema = z.enum(apiKeyPeriodDurationUnits);

export const memberBudgetSchema = z.object({
	maxApiKeys: z.number().int().nullable(),
	usageLimit: z.string().nullable(),
	periodUsageLimit: z.string().nullable(),
	periodUsageDurationValue: z.number().int().nullable(),
	periodUsageDurationUnit: periodDurationUnitSchema.nullable(),
});

export const budgetInputSchema = z.object({
	maxApiKeys: z.number().int().min(0).nullable(),
	usageLimit: z.string().nullable(),
	periodUsageLimit: z.string().nullable(),
	periodUsageDurationValue: z.number().int().positive().nullable(),
	periodUsageDurationUnit: periodDurationUnitSchema.nullable(),
});

// Partial update: an omitted field is kept, null clears it.
export const budgetPatchSchema = budgetInputSchema
	.partial()
	.refine((v) => Object.keys(v).length > 0, {
		message: "At least one field must be provided",
	});

export const memberSpendSchema = z.object({
	lifetime: z.number(),
	currentPeriods: z.array(
		z.object({
			durationValue: z.number().int(),
			durationUnit: periodDurationUnitSchema,
			usage: z.number(),
		}),
	),
	activeApiKeys: z.number(),
});

export type BudgetConfig = z.infer<typeof memberBudgetSchema>;
export type MemberSpend = z.infer<typeof memberSpendSchema>;
type MemberRole = "owner" | "admin" | "project_admin" | "developer";

export function budgetFromRow(row: MemberBudgetFields): BudgetConfig {
	return {
		maxApiKeys: row.maxApiKeys,
		usageLimit: row.usageLimit,
		periodUsageLimit: row.periodUsageLimit,
		periodUsageDurationValue: row.periodUsageDurationValue,
		periodUsageDurationUnit: row.periodUsageDurationUnit,
	};
}

function normalizeLimit(value: string | null): string | null {
	if (value === null || value.trim() === "") {
		return null;
	}
	const trimmed = value.trim();
	// Validate as a non-negative decimal string WITHOUT coercing through Number:
	// the column is a Postgres numeric, and Number() would round very large or
	// high-precision values, or accept forms ("0x10", "1e3") the column rejects.
	if (!/^\d+(\.\d+)?$/.test(trimmed)) {
		throw new HTTPException(400, {
			message: "Spend limits must be non-negative numbers.",
		});
	}
	return trimmed;
}

/** Validate and normalize a full budget config; throws 400 on invalid input. */
export function normalizeBudgetInput(body: BudgetConfig): BudgetConfig {
	const usageLimit = normalizeLimit(body.usageLimit);
	const periodUsageLimit = normalizeLimit(body.periodUsageLimit);

	// Period config is all-or-nothing: a limit needs a duration and vice versa.
	const hasPeriodParts =
		periodUsageLimit !== null ||
		body.periodUsageDurationValue !== null ||
		body.periodUsageDurationUnit !== null;

	if (hasPeriodParts) {
		if (
			periodUsageLimit === null ||
			body.periodUsageDurationValue === null ||
			body.periodUsageDurationUnit === null
		) {
			throw new HTTPException(400, {
				message:
					"A period spend limit requires both a duration value and unit.",
			});
		}
		if (
			!isValidApiKeyPeriodDuration(
				body.periodUsageDurationValue,
				body.periodUsageDurationUnit,
			)
		) {
			throw new HTTPException(400, {
				message: "Invalid period duration.",
			});
		}
	}

	return {
		maxApiKeys: body.maxApiKeys,
		usageLimit,
		periodUsageLimit,
		periodUsageDurationValue: hasPeriodParts
			? body.periodUsageDurationValue
			: null,
		periodUsageDurationUnit: hasPeriodParts
			? body.periodUsageDurationUnit
			: null,
	};
}

/**
 * Apply a partial update (omitted = keep, null = clear) to a stored budget.
 * Clearing `periodUsageLimit` while leaving the duration fields omitted or null
 * clears the whole rolling-period cap, since its parts only travel together.
 */
export function mergeBudgetPatch(
	current: BudgetConfig,
	patch: Partial<BudgetConfig>,
): BudgetConfig {
	const merged: BudgetConfig = {
		maxApiKeys:
			patch.maxApiKeys !== undefined ? patch.maxApiKeys : current.maxApiKeys,
		usageLimit:
			patch.usageLimit !== undefined ? patch.usageLimit : current.usageLimit,
		periodUsageLimit:
			patch.periodUsageLimit !== undefined
				? patch.periodUsageLimit
				: current.periodUsageLimit,
		periodUsageDurationValue:
			patch.periodUsageDurationValue !== undefined
				? patch.periodUsageDurationValue
				: current.periodUsageDurationValue,
		periodUsageDurationUnit:
			patch.periodUsageDurationUnit !== undefined
				? patch.periodUsageDurationUnit
				: current.periodUsageDurationUnit,
	};
	if (
		patch.periodUsageLimit === null &&
		(patch.periodUsageDurationValue ?? null) === null &&
		(patch.periodUsageDurationUnit ?? null) === null
	) {
		merged.periodUsageDurationValue = null;
		merged.periodUsageDurationUnit = null;
	}
	return merged;
}

export async function getMemberTeamPolicy(teamId: string | null) {
	if (!teamId) {
		return null;
	}
	const team = await db.query.organizationTeam.findFirst({
		where: { id: { eq: teamId } },
		with: { projects: { with: { project: { columns: { status: true } } } } },
	});
	return team
		? {
				identity: { id: team.id, name: team.name },
				budget: budgetFromRow(team),
				projectIds: new Set(
					team.projects
						.filter((grant) => grant.project?.status !== "deleted")
						.map((grant) => grant.projectId),
				),
			}
		: null;
}

export function orgDefaultsFrom(
	org: Partial<OrgDefaultDeveloperBudget> | null | undefined,
): OrgDefaultDeveloperBudget {
	return {
		defaultDeveloperMaxApiKeys: org?.defaultDeveloperMaxApiKeys ?? null,
		defaultDeveloperUsageLimit: org?.defaultDeveloperUsageLimit ?? null,
		defaultDeveloperPeriodUsageLimit:
			org?.defaultDeveloperPeriodUsageLimit ?? null,
		defaultDeveloperPeriodUsageDurationValue:
			org?.defaultDeveloperPeriodUsageDurationValue ?? null,
		defaultDeveloperPeriodUsageDurationUnit:
			org?.defaultDeveloperPeriodUsageDurationUnit ?? null,
	};
}

export function effectiveBudgetFrom(
	row: MemberBudgetFields & { role: MemberRole },
	defaults: OrgDefaultDeveloperBudget,
): BudgetConfig {
	return resolveEffectiveMemberBudget(row.role, budgetFromRow(row), defaults);
}

export const EMPTY_SPEND: MemberSpend = {
	lifetime: 0,
	currentPeriods: [],
	activeApiKeys: 0,
};

interface MemberSpendInput {
	userId: string;
	budgets: Array<BudgetConfig | null>;
}

/**
 * Compute live per-member spend/key display values from the durable per-key
 * sources (apiKey.usage + apiKeyHourlyStats.cost) — the same SUM queries the
 * gateway uses, but off the hot path here. Returns a map keyed by userId.
 */
export async function computeMemberSpend(
	organizationId: string,
	members: MemberSpendInput[],
): Promise<Map<string, MemberSpend>> {
	const spendByUser = new Map<string, MemberSpend>();
	if (members.length === 0) {
		return spendByUser;
	}

	const orgProjects = await db.query.project.findMany({
		where: { organizationId: { eq: organizationId } },
		columns: { id: true },
	});
	const orgProjectIds = orgProjects.map((p) => p.id);

	const orgKeys = orgProjectIds.length
		? await db.query.apiKey.findMany({
				where: { projectId: { in: orgProjectIds } },
				columns: {
					id: true,
					createdBy: true,
					usage: true,
					status: true,
					keyType: true,
					kind: true,
				},
			})
		: [];

	const keysByUser = new Map<
		string,
		{ keyIds: string[]; lifetime: Decimal; activeApiKeys: number }
	>();
	for (const key of orgKeys) {
		const entry = keysByUser.get(key.createdBy) ?? {
			keyIds: [],
			lifetime: new Decimal(0),
			activeApiKeys: 0,
		};
		entry.keyIds.push(key.id);
		entry.lifetime = entry.lifetime.plus(new Decimal(key.usage ?? 0));
		if (
			key.status === "active" &&
			key.keyType === "user" &&
			key.kind !== "playground"
		) {
			entry.activeApiKeys += 1;
		}
		keysByUser.set(key.createdBy, entry);
	}

	interface SpendPeriod {
		durationValue: number;
		durationUnit: (typeof apiKeyPeriodDurationUnits)[number];
	}
	const periodsByUser = new Map<string, Map<string, SpendPeriod>>();
	const keyIdsByPeriod = new Map<
		string,
		{ period: SpendPeriod; keyIds: string[] }
	>();
	for (const member of members) {
		const uniquePeriods = new Map<string, SpendPeriod>();
		for (const budget of member.budgets) {
			if (
				budget &&
				budget.periodUsageLimit !== null &&
				budget.periodUsageDurationValue !== null &&
				budget.periodUsageDurationUnit !== null
			) {
				uniquePeriods.set(
					`${budget.periodUsageDurationValue}:${budget.periodUsageDurationUnit}`,
					{
						durationValue: budget.periodUsageDurationValue,
						durationUnit: budget.periodUsageDurationUnit,
					},
				);
			}
		}
		periodsByUser.set(member.userId, uniquePeriods);

		const keyIds = keysByUser.get(member.userId)?.keyIds ?? [];
		if (keyIds.length === 0) {
			continue;
		}
		for (const [periodKey, period] of uniquePeriods) {
			const entry = keyIdsByPeriod.get(periodKey) ?? { period, keyIds: [] };
			entry.keyIds.push(...keyIds);
			keyIdsByPeriod.set(periodKey, entry);
		}
	}

	const flooredHour = new Date();
	flooredHour.setMinutes(0, 0, 0);
	const usageByPeriod = new Map<string, Map<string, string>>();
	await Promise.all(
		[...keyIdsByPeriod].map(async ([periodKey, { period, keyIds }]) => {
			const windowStart = addApiKeyPeriodDuration(
				flooredHour,
				-period.durationValue,
				period.durationUnit,
			);
			// Match the gateway's getMemberPeriodSpend window: exactly the
			// period's worth of hourly buckets ending at the current hour.
			windowStart.setHours(windowStart.getHours() + 1);
			const rows = await db
				// cost is float4; SUM(real) accumulates in float4 too, so cast first.
				.select({
					apiKeyId: tables.apiKeyHourlyStats.apiKeyId,
					total: sql<string>`coalesce(sum(cast(${tables.apiKeyHourlyStats.cost} as double precision)), 0)`,
				})
				.from(tables.apiKeyHourlyStats)
				.where(
					and(
						inArray(tables.apiKeyHourlyStats.apiKeyId, keyIds),
						gte(tables.apiKeyHourlyStats.hourTimestamp, windowStart),
					),
				)
				.groupBy(tables.apiKeyHourlyStats.apiKeyId);
			usageByPeriod.set(
				periodKey,
				new Map(rows.map((row) => [row.apiKeyId, row.total])),
			);
		}),
	);

	for (const member of members) {
		const keys = keysByUser.get(member.userId);
		const currentPeriods: MemberSpend["currentPeriods"] = [];
		for (const [periodKey, period] of periodsByUser.get(member.userId) ?? []) {
			const totals = usageByPeriod.get(periodKey);
			const usage = (keys?.keyIds ?? []).reduce(
				(sum, keyId) => sum.plus(new Decimal(totals?.get(keyId) ?? 0)),
				new Decimal(0),
			);
			currentPeriods.push({ ...period, usage: usage.toNumber() });
		}
		spendByUser.set(member.userId, {
			lifetime: keys?.lifetime.toNumber() ?? 0,
			currentPeriods,
			activeApiKeys: keys?.activeApiKeys ?? 0,
		});
	}

	return spendByUser;
}

/**
 * Lock the member's row, resolve the next budget from its current value, write
 * it and record `team_member.budget_update`. The row lock keeps concurrent
 * partial updates from overwriting each other's fields. Evicts the gateway's
 * cached member budget (`findUserOrganizationBudget`) after commit.
 */
export async function saveMemberBudget(params: {
	organizationId: string;
	actorUserId: string;
	memberId: string;
	targetUserEmail?: string;
	/** Runs under the row lock; may throw to reject based on the locked row. */
	resolve: (
		current: BudgetConfig,
		row: typeof tables.userOrganization.$inferSelect,
	) => BudgetConfig;
}) {
	const { organizationId, actorUserId, memberId, resolve } = params;
	const { previous, updated } = await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(tables.userOrganization)
			.where(
				and(
					eq(tables.userOrganization.id, memberId),
					eq(tables.userOrganization.organizationId, organizationId),
				),
			)
			.for("update");
		if (!current) {
			throw new HTTPException(404, { message: "Member not found" });
		}
		const [row] = await tx
			.update(tables.userOrganization)
			.set(resolve(budgetFromRow(current), current))
			.where(eq(tables.userOrganization.id, memberId))
			.returning();
		return { previous: current, updated: row };
	});

	await drizzleCache.onMutate({
		tables: [getTableName(tables.userOrganization)],
	});

	await logAuditEvent({
		organizationId,
		userId: actorUserId,
		action: "team_member.budget_update",
		resourceType: "team_member",
		resourceId: memberId,
		metadata: {
			targetUserId: updated.userId,
			targetUserEmail: params.targetUserEmail,
			changes: {
				budget: {
					old: budgetFromRow(previous),
					new: budgetFromRow(updated),
				},
			},
		},
	});

	return updated;
}

/** Organization teams (and their budgets) are an Enterprise access-control feature. */
export function requireOrganizationTeamsFeature(
	organizationId: string,
	organization: Parameters<typeof hasOrganizationEnterpriseFeature>[0],
): void {
	if (
		!hasOrganizationEnterpriseFeature(
			organization && { ...organization, id: organizationId },
			"access_control",
		)
	) {
		throw new HTTPException(403, {
			message: "Organization teams are not included in your enterprise plan",
		});
	}
}

/**
 * Lock the team's row, resolve the next budget from its current value, write it
 * and record `organization_team.budget_update`. Evicts the gateway's cached
 * team budget after commit.
 */
export async function saveTeamBudget(params: {
	organizationId: string;
	actorUserId: string;
	teamId: string;
	resolve: (current: BudgetConfig) => BudgetConfig;
}) {
	const { organizationId, actorUserId, teamId, resolve } = params;
	const { previous, updated } = await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(tables.organizationTeam)
			.where(
				and(
					eq(tables.organizationTeam.id, teamId),
					eq(tables.organizationTeam.organizationId, organizationId),
				),
			)
			.for("update");
		if (!current) {
			throw new HTTPException(404, { message: "Team not found" });
		}
		const [row] = await tx
			.update(tables.organizationTeam)
			.set(resolve(budgetFromRow(current)))
			.where(eq(tables.organizationTeam.id, teamId))
			.returning();
		return { previous: current, updated: row };
	});

	await drizzleCache.onMutate({
		tables: [getTableName(tables.organizationTeam)],
	});

	await logAuditEvent({
		organizationId,
		userId: actorUserId,
		action: "organization_team.budget_update",
		resourceType: "organization_team",
		resourceId: teamId,
		metadata: {
			changes: {
				budget: { old: budgetFromRow(previous), new: budgetFromRow(updated) },
			},
		},
	});

	return updated;
}
