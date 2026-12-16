import { and, eq, inArray, sql } from "drizzle-orm";

import { getApiKeyCurrentPeriodState } from "./api-key-period-limit.js";
import { db } from "./db.js";
import { type apiKey, scopedBudget } from "./schema.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type BudgetKey = Pick<typeof apiKey.$inferSelect, "id" | "budgetScopes">;
export type ScopedBudget = typeof scopedBudget.$inferSelect;
export const MAX_MODEL_BUDGETS = 16;

export function withScopedBudgetLock<T>(
	organizationId: string,
	work: (tx: Transaction) => Promise<T>,
) {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`scoped-budget:${organizationId}`}))`,
		);
		return await work(tx);
	});
}

export async function readScopedBudgets(
	organizationId: string,
	key: BudgetKey,
	client: Transaction | typeof db = db,
) {
	const scopes = key.budgetScopes;
	if (!scopes) {
		return [];
	}
	const rows = await client.query.scopedBudget.findMany({
		where: {
			organizationId: { eq: organizationId },
			OR: [
				{ apiKeyId: { eq: key.id } },
				...(scopes.tag
					? [{ apiKeyId: { isNull: true as const }, name: { eq: scopes.tag } }]
					: []),
			],
		},
		limit: MAX_MODEL_BUDGETS + 2,
	});
	const models = rows.filter((row) => row.apiKeyId === key.id);
	if (
		!rows.length ||
		models.length !== scopes.models.length ||
		models.some((row) => !scopes.models.includes(row.name)) ||
		(scopes.tag && !rows.some((row) => row.apiKeyId === null))
	) {
		throw new Error("Incomplete API key budget configuration");
	}
	return rows;
}

export function scopedBudgetWindow(row: ScopedBudget, now: Date) {
	if (!row.period) {
		return {
			usage: row.usage,
			startedAt: null,
			resetAt: null,
			isExpired: false,
		};
	}
	return getApiKeyCurrentPeriodState(
		{
			periodUsageLimit: row.usageLimit,
			periodUsageDurationUnit: row.period,
			periodUsageDurationValue: 1,
			currentPeriodUsage: row.usage,
			currentPeriodStartedAt: row.periodStartedAt,
		},
		now,
	);
}

export interface ScopedBudgetSettlement {
	ids: string[];
	amount: string;
}

export async function settleScopedBudget(
	organizationId: string,
	logId: string,
	{ ids, amount }: ScopedBudgetSettlement,
) {
	// Gateway and queue consumer can both finish the same reservation. Only
	// rows still held by this log in the original window can be charged.
	await db
		.update(scopedBudget)
		.set({
			usage: sql`${scopedBudget.usage} + ${amount}`,
			reservationId: null,
			reservedAt: null,
		})
		.where(
			and(
				eq(scopedBudget.organizationId, organizationId),
				inArray(scopedBudget.id, ids),
				eq(scopedBudget.reservationId, logId),
			),
		);
}
