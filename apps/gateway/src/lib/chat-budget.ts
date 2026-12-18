import { Decimal } from "decimal.js";

import {
	and,
	apiKey,
	apiKeyHourlyStats,
	chatBudgetHold,
	db,
	eq,
	getHourlyBudgetWindowStart,
	isApiKeyPeriodLimitConfigured,
	isNull,
	isValidApiKeyPeriodDuration,
	ne,
	organization,
	organizationTeam,
	project,
	resolveMemberBudgetPolicies,
	sql,
	userOrganization,
	type ApiKey,
	type LogInsertData,
	shortid,
	chatBudgetRelease,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	MEMBER_BUDGET_EXCEEDED_ERROR_CODE,
	PROJECT_USAGE_LIMIT_ERROR_CODE,
} from "@llmgateway/shared/batch";

import {
	estimateChatBudget,
	type ChatBudgetAttempt,
} from "./chat-budget-estimate.js";
import { CodedHTTPException } from "./error-response.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Principal = Pick<ApiKey, "id" | "projectId" | "createdBy"> & {
	organizationId: string;
};

function budgetColumns(
	table: typeof project | typeof userOrganization | typeof organizationTeam,
) {
	return {
		usageLimit: table.usageLimit,
		periodUsageLimit: table.periodUsageLimit,
		periodUsageDurationUnit: table.periodUsageDurationUnit,
		periodUsageDurationValue: table.periodUsageDurationValue,
	};
}

async function policies(tx: Transaction, principal: Principal) {
	const { id, projectId, createdBy, organizationId } = principal;
	const [row] = await tx
		.select({
			project: budgetColumns(project),
			member: {
				role: userOrganization.role,
				teamId: userOrganization.teamId,
				maxApiKeys: userOrganization.maxApiKeys,
				...budgetColumns(userOrganization),
			},
			team: {
				id: organizationTeam.id,
				maxApiKeys: organizationTeam.maxApiKeys,
				...budgetColumns(organizationTeam),
			},
			defaults: {
				defaultDeveloperMaxApiKeys: organization.defaultDeveloperMaxApiKeys,
				defaultDeveloperUsageLimit: organization.defaultDeveloperUsageLimit,
				defaultDeveloperPeriodUsageLimit:
					organization.defaultDeveloperPeriodUsageLimit,
				defaultDeveloperPeriodUsageDurationUnit:
					organization.defaultDeveloperPeriodUsageDurationUnit,
				defaultDeveloperPeriodUsageDurationValue:
					organization.defaultDeveloperPeriodUsageDurationValue,
			},
		})
		.from(apiKey)
		.innerJoin(project, eq(project.id, apiKey.projectId))
		.innerJoin(organization, eq(organization.id, project.organizationId))
		.innerJoin(
			userOrganization,
			and(
				eq(userOrganization.userId, apiKey.createdBy),
				eq(userOrganization.organizationId, organization.id),
			),
		)
		.leftJoin(
			organizationTeam,
			and(
				eq(organizationTeam.id, userOrganization.teamId),
				eq(organizationTeam.organizationId, organization.id),
			),
		)
		.where(
			and(
				eq(apiKey.id, id),
				eq(apiKey.createdBy, createdBy),
				eq(apiKey.projectId, projectId),
				eq(apiKey.keyType, "user"),
				eq(apiKey.status, "active"),
				eq(organization.id, organizationId),
			),
		)
		.limit(1);
	if (!row || (row.member.teamId && !row.team)) {
		throw new Error("Could not verify chat budget membership");
	}
	return [
		...resolveMemberBudgetPolicies(
			row.member.role,
			row.member,
			row.defaults,
			row.team,
		),
		{ source: "project" as const, budget: row.project },
	].filter(
		({ budget }) =>
			budget.usageLimit !== null || budget.periodUsageLimit !== null,
	);
}

async function checkSpend(
	tx: Transaction,
	principal: Principal,
	projectBudget: boolean,
	limit: string,
	estimate: Decimal,
	start?: Date,
) {
	// Each aggregate and its unreported holds must come from ONE statement
	// snapshot: the worker removes holds in the transaction writing that total.
	const usage = start
		? sql`coalesce((select sum(${apiKeyHourlyStats.cost}::double precision::numeric)
		from ${apiKeyHourlyStats} where ${apiKeyHourlyStats.apiKeyId} = ${apiKey.id}
		and ${apiKeyHourlyStats.hourTimestamp} >= ${start}), 0)`
		: sql`${apiKey.usage}`;
	// Only the worker knows the log hour. In-flight and queued costs can still
	// land in this window even when the reservation started in an earlier one.
	const window = start
		? sql`and (${chatBudgetHold.settledAt} is null or ${chatBudgetHold.settledAt} >= ${start})`
		: sql``;
	const pending = sql`coalesce((select sum(${chatBudgetHold.amount}) from ${chatBudgetHold}
		where ${chatBudgetHold.apiKeyId} = ${apiKey.id} and ${chatBudgetHold.scope} = ${start ? "period" : "lifetime"} ${window}), 0)`;
	const [row] = await tx
		.select({ spend: sql<string>`sum(${usage} + ${pending})` })
		.from(apiKey)
		.innerJoin(project, eq(project.id, apiKey.projectId))
		.where(
			and(
				eq(project.organizationId, principal.organizationId),
				projectBudget
					? and(
							eq(apiKey.projectId, principal.projectId),
							ne(apiKey.keyType, "end_user_customer"),
						)
					: eq(apiKey.createdBy, principal.createdBy),
			),
		);
	const spent = new Decimal(row.spend);
	const cap = new Decimal(limit);
	if (
		!spent.isFinite() ||
		spent.isNegative() ||
		!cap.isFinite() ||
		cap.isNegative()
	) {
		throw new Error("Invalid chat budget counter");
	}
	if (spent.plus(estimate).gt(cap)) {
		throw new CodedHTTPException(projectBudget ? 401 : 403, {
			code: projectBudget
				? PROJECT_USAGE_LIMIT_ERROR_CODE
				: MEMBER_BUDGET_EXCEEDED_ERROR_CODE,
			message: `Estimated request cost exceeds the remaining ${projectBudget ? "project" : "member"} ${start ? "period" : "total"} budget.`,
		});
	}
}

async function reserve(
	principal: Principal,
	attemptId: string,
	attempt: ChatBudgetAttempt | null,
) {
	return await db.transaction(async (tx) => {
		await tx.execute(sql`set local statement_timeout = '2s'`);
		// Always lock in member, project order. A caller can use different keys
		// or projects and two members can spend from the same project.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext('chat-member'), hashtext(${`${principal.organizationId}:${principal.createdBy}`}))`,
		);
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext('chat-project'), hashtext(${principal.projectId}))`,
		);
		const limits = await policies(tx, principal);
		if (!limits.length) {
			return false;
		}
		const estimate = estimateChatBudget(attempt);
		if (estimate.isZero()) {
			return false;
		}
		const scopes = ["lifetime", "period"] as const;
		const now = new Date();
		for (const { source, budget } of limits) {
			if (budget.usageLimit !== null) {
				await checkSpend(
					tx,
					principal,
					source === "project",
					budget.usageLimit,
					estimate,
				);
			}
			if (budget.periodUsageLimit !== null) {
				if (
					!isApiKeyPeriodLimitConfigured(budget) ||
					!isValidApiKeyPeriodDuration(
						budget.periodUsageDurationValue,
						budget.periodUsageDurationUnit,
					)
				) {
					throw new Error("Invalid chat budget period");
				}
				const start = getHourlyBudgetWindowStart(
					budget.periodUsageDurationValue,
					budget.periodUsageDurationUnit,
					now,
				);
				await checkSpend(
					tx,
					principal,
					source === "project",
					budget.periodUsageLimit,
					estimate,
					start,
				);
			}
		}
		await tx.insert(chatBudgetHold).values(
			scopes.map((scope) => ({
				attemptId,
				apiKeyId: principal.id,
				scope,
				amount: estimate.toString(),
			})),
		);
		return true;
	});
}

export function createChatBudget(
	key: ApiKey,
	organizationId: string,
	logRejection: (error: {
		message: string;
		statusCode: number;
		statusText: string;
		cause: string;
	}) => Promise<void>,
) {
	if (key.keyType !== "user" || process.env.STRICT_CHAT_BUDGETS !== "true") {
		return undefined;
	}
	const principal = {
		id: key.id,
		createdBy: key.createdBy,
		projectId: key.projectId,
		organizationId,
	};
	let active:
		| { readonly id: string; state: "reserved" | "unknown" | "rejected" }
		| undefined;
	function pending(id: string) {
		return and(
			eq(chatBudgetHold.attemptId, id),
			eq(chatBudgetHold.apiKeyId, key.id),
			isNull(chatBudgetHold.settledAt),
		);
	}
	async function writeHold(write: (tx: Transaction) => Promise<void>) {
		await db.transaction(async (tx) => {
			await tx.execute(sql`set local statement_timeout = '500ms'`);
			await write(tx);
		});
	}
	async function release(id: string) {
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				await writeHold(async (tx) => {
					await tx.delete(chatBudgetHold).where(pending(id));
				});
				return;
			} catch (error) {
				logger.error("Failed to release chat budget hold", toError(error), {
					organizationId,
					attemptId: id,
					attempt,
				});
			}
		}
		try {
			await writeHold(async (tx) => {
				await tx
					.insert(chatBudgetRelease)
					.values({ attemptId: id, apiKeyId: key.id })
					.onConflictDoNothing();
			});
		} catch (error) {
			logger.error("Failed to queue chat budget release", toError(error), {
				organizationId,
				attemptId: id,
			});
		}
	}
	return {
		async reserve(attempt: ChatBudgetAttempt | null) {
			const attemptId = shortid();
			try {
				if (active) {
					throw new Error("Previous chat budget hold unresolved");
				}
				if (await reserve(principal, attemptId, attempt)) {
					active = { id: attemptId, state: "reserved" };
				}
			} catch (error) {
				if (!(error instanceof CodedHTTPException)) {
					logger.error("Strict chat budget unavailable", toError(error), {
						organizationId,
						attemptId,
					});
				}
				const rejection =
					error instanceof CodedHTTPException
						? error
						: new CodedHTTPException(503, {
								code: "chat_budget_unavailable",
								message: "Could not verify the chat budget. Please retry.",
							});
				await logRejection({
					message: rejection.message,
					statusCode: rejection.status,
					statusText: "Chat budget",
					cause: rejection.code,
				});
				throw rejection;
			}
		},
		markDispatched() {
			if (active) {
				active.state = "unknown";
			}
		},
		markRejected(status: number) {
			if (active && status >= 400 && status !== 408 && status !== 504) {
				active.state = "rejected";
			}
		},
		async settle(log: LogInsertData) {
			if (!active) {
				return;
			}
			const { id, state } = active;
			active = undefined;
			log.chatBudgetAttemptId = id;
			try {
				const cost = log.billingCost ?? log.cost;
				const amount =
					cost === null || cost === undefined ? null : new Decimal(cost);
				if (amount && (!amount.isFinite() || amount.isNegative())) {
					throw new Error("Invalid chat cost");
				}
				if (log.cached || !amount || amount.isZero()) {
					const unbilled =
						state !== "unknown" ||
						log.cached ||
						log.canceled ||
						log.finishReason === "content_filter" ||
						(!log.hasError && amount?.isZero());
					if (unbilled) {
						await release(id);
					}
					return;
				}
				await writeHold(async (tx) => {
					await tx
						.update(chatBudgetHold)
						.set({
							amount: amount.toString(),
							settledAt: sql`case when ${chatBudgetHold.scope} = 'lifetime' then now() end`,
						})
						.where(pending(id));
				});
			} catch (error) {
				logger.error(
					"Chat cost could not be settled; retaining estimate",
					toError(error),
					{ organizationId, attemptId: id },
				);
			}
		},
		async [Symbol.asyncDispose]() {
			if (active?.state === "reserved") {
				await release(active.id);
				active = undefined;
			}
		},
	};
}
