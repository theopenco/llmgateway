import { Decimal } from "decimal.js";

import {
	and,
	eq,
	isNull,
	readScopedBudgets,
	scopedBudgetWindow,
	type ScopedBudgetSettlement,
	tables,
	withScopedBudgetLock,
	type BudgetKey,
	type LogInsertData,
	type ScopedBudget,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";

import { CodedHTTPException } from "./error-response.js";

function exhausted(row: ScopedBudget, now: Date) {
	return new Decimal(scopedBudgetWindow(row, now).usage).gte(row.usageLimit);
}

export function scopedBudgetUnsupported(): never {
	throw new CodedHTTPException(403, {
		code: "scoped_budget_unsupported",
		message: "This key requires a fixed chat model without gateway tools.",
	});
}

function unavailable(error: unknown): never {
	logger.error("Scoped budget check failed", toError(error));
	throw new CodedHTTPException(503, {
		code: "scoped_budget_unavailable",
		message: "Could not confirm scoped budget availability.",
	});
}

export async function prepareScopedBudget(
	organizationId: string,
	key: BudgetKey,
	requested: string,
	optIn: string | undefined,
) {
	const rows = await readScopedBudgets(organizationId, key).catch(unavailable);
	const primary = rows.find(
		(row) => row.apiKeyId === key.id && row.name === requested,
	);
	const backupModel =
		optIn && primary?.backupModel === optIn && exhausted(primary, new Date())
			? optIn
			: undefined;

	function applicable(budgets: ScopedBudget[], model: string, now: Date) {
		const tag = budgets.find((row) => row.apiKeyId === null);
		if (tag && exhausted(tag, now)) {
			throw new CodedHTTPException(401, {
				code: "tag_budget_exceeded",
				message: "The shared tag budget is exhausted.",
			});
		}
		const allowance = budgets.find(
			(row) => row.apiKeyId === key.id && row.name === model,
		);
		if (key.budgetScopes?.models.length && !allowance) {
			throw new CodedHTTPException(403, {
				code: "model_not_budgeted",
				message: "This model has no allowance on this key.",
			});
		}
		if (backupModel) {
			const source = budgets.find(
				(row) => row.apiKeyId === key.id && row.name === requested,
			);
			if (
				!source ||
				source.backupModel !== model ||
				backupModel !== model ||
				!allowance ||
				allowance.backupModel ||
				!exhausted(source, now)
			) {
				throw new CodedHTTPException(409, {
					code: "model_budget_changed",
					message: "Model budget changed. Retry the original request.",
				});
			}
		}
		if (allowance && exhausted(allowance, now)) {
			throw new CodedHTTPException(401, {
				code: "model_budget_exceeded",
				message: "The model budget for this key is exhausted.",
			});
		}
		const selected = [tag, allowance].filter(
			(row): row is ScopedBudget => !!row,
		);
		if (
			selected.some(
				(row) =>
					row.reservationId !== null && !scopedBudgetWindow(row, now).isExpired,
			)
		) {
			throw new CodedHTTPException(429, {
				code: "scoped_budget_busy",
				message:
					"Another request is using this budget. Retry after it finishes.",
			});
		}
		return selected;
	}

	return {
		backupModel,
		check(model: string) {
			applicable(rows, model, new Date());
		},
		async reserve(model: string, logId: string) {
			// Reserve the entire remainder until final usage is known. Never hold
			// a transaction across the upstream call or a streaming response.
			const ids = await withScopedBudgetLock(organizationId, async (tx) => {
				const current = await readScopedBudgets(organizationId, key, tx);
				const now = new Date();
				const selected = applicable(current, model, now);
				for (const row of selected) {
					const window = scopedBudgetWindow(row, now);
					const [held] = await tx
						.update(tables.scopedBudget)
						.set({
							usage: window.usage,
							periodStartedAt: row.period ? (window.startedAt ?? now) : null,
							reservationId: logId,
							reservedAt: now,
						})
						.where(
							and(
								eq(tables.scopedBudget.organizationId, organizationId),
								eq(tables.scopedBudget.id, row.id),
								row.reservationId === null
									? isNull(tables.scopedBudget.reservationId)
									: eq(tables.scopedBudget.reservationId, row.reservationId),
							),
						)
						.returning({ id: tables.scopedBudget.id });
					if (!held) {
						throw new Error("Scoped budget reservation lost");
					}
				}
				return selected.map((row) => row.id);
			}).catch((error: unknown) => {
				if (error instanceof CodedHTTPException) {
					throw error;
				}
				return unavailable(error);
			});
			let total = new Decimal(0);
			let finalized = false;
			return (entry: LogInsertData): ScopedBudgetSettlement | undefined => {
				if (finalized || (!entry.retried && entry.id !== logId)) {
					return undefined;
				}
				const cost = new Decimal(entry.billingCost ?? entry.cost ?? 0);
				if (!entry.cached && cost.gt(0)) {
					total = total.plus(cost);
				}
				if (entry.retried) {
					return undefined;
				}
				finalized = true;
				return { ids, amount: total.toFixed() };
			};
		},
	};
}

export async function checkScopedBudget<T>(
	work: () => T | Promise<T>,
	reject: (error: {
		statusCode: number;
		statusText: string;
		message: string;
		cause: string;
	}) => Promise<void>,
) {
	try {
		return await work();
	} catch (error) {
		if (error instanceof CodedHTTPException) {
			await reject({
				statusCode: error.status,
				statusText: "Scoped budget rejected",
				message: error.message,
				cause: error.code,
			});
		}
		throw error;
	}
}
