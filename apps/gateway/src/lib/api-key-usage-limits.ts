import { HTTPException } from "hono/http-exception";

import {
	getApiKeyCurrentPeriodState,
	isApiKeyPeriodLimitConfigured,
	resolveMemberBudgetPolicies,
	type ApiKey,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	API_KEY_USAGE_LIMIT_ERROR_CODE,
	MEMBER_BUDGET_EXCEEDED_ERROR_CODE,
	PROJECT_USAGE_LIMIT_ERROR_CODE,
} from "@llmgateway/shared/batch";

import {
	findOrganizationById,
	findUserOrganizationBudget,
	getMemberKeyUsage,
	getMemberPeriodSpend,
	getProjectLifetimeSpend,
	getProjectPeriodSpend,
	memberHasEffectiveProjectAccess,
} from "./cached-queries.js";
import { CodedHTTPException } from "./error-response.js";

import type { InferSelectModel, project as projectTable } from "@llmgateway/db";

export type ProjectBudget = Pick<
	InferSelectModel<typeof projectTable>,
	| "id"
	| "usageLimit"
	| "periodUsageLimit"
	| "periodUsageDurationValue"
	| "periodUsageDurationUnit"
>;

export interface UsageLimitExemption {
	/**
	 * True when the routed model costs nothing (catalog `free: true`, or a custom
	 * provider on a zero-price mapping). Such a request adds nothing to the key's
	 * usage or the member's spend, so the usage limits must not reject it.
	 */
	free?: boolean;
}

/**
 * Enforce only the key's TTL. Callers that cannot know the routed model yet
 * (chat resolves it after routing) keep this check early and defer the usage
 * limits to `assertApiKeyWithinUsageLimits` once the mapping is known.
 */
export function assertApiKeyNotExpired(
	apiKey: ApiKey,
	now: Date = new Date(),
): void {
	// Enforce the key's TTL immediately, even before the worker flips an expired
	// key to "inactive". End-user session principals carry their own session
	// expiry and are validated separately, so only guard developer keys here.
	if (
		apiKey.keyType === "user" &&
		apiKey.expiresAt &&
		apiKey.expiresAt.getTime() <= now.getTime()
	) {
		throw new HTTPException(401, {
			message:
				"Unauthorized: LLMGateway API key has expired. Set a new expiration date to reactivate it.",
		});
	}
}

export function assertApiKeyWithinUsageLimits(
	apiKey: ApiKey,
	optionsOrNow: UsageLimitExemption | Date = {},
	now: Date = new Date(),
): void {
	// Callers that predate the exemption pass the clock as the second argument.
	const options = optionsOrNow instanceof Date ? {} : optionsOrNow;
	const at = optionsOrNow instanceof Date ? optionsOrNow : now;
	assertApiKeyNotExpired(apiKey, at);

	// A zero-cost request never counts against the limit, so reaching it must not
	// block the request that would not move it.
	if (options.free) {
		return;
	}

	if (apiKey.usageLimit && Number(apiKey.usage) >= Number(apiKey.usageLimit)) {
		throw new CodedHTTPException(401, {
			message: "Unauthorized: LLMGateway API key reached its usage limit.",
			code: API_KEY_USAGE_LIMIT_ERROR_CODE,
		});
	}

	const currentPeriod = getApiKeyCurrentPeriodState(apiKey, at);

	if (
		apiKey.periodUsageLimit &&
		Number(currentPeriod.usage) >= Number(apiKey.periodUsageLimit)
	) {
		throw new CodedHTTPException(401, {
			message:
				"Unauthorized: LLMGateway API key reached its current period usage limit.",
			code: API_KEY_USAGE_LIMIT_ERROR_CODE,
		});
	}
}

/**
 * Enforce the project's hard spend budget (all-time and recurring). Spend is
 * read from the per-key aggregates through the SWR cache, so like the member
 * budget it can lag by about a minute and fails OPEN when the read fails; only
 * a confirmed over-budget read rejects. Uses the same 401 as the per-key
 * limits. End-user session traffic is wallet-funded and capped per session, so
 * it neither counts toward nor is blocked by the project budget.
 */
export async function assertProjectWithinBudget(
	project: ProjectBudget,
	apiKey: Pick<ApiKey, "keyType">,
	optionsOrNow: UsageLimitExemption | Date = {},
	now: Date = new Date(),
): Promise<void> {
	const options = optionsOrNow instanceof Date ? {} : optionsOrNow;
	const at = optionsOrNow instanceof Date ? optionsOrNow : now;
	if (options.free || apiKey.keyType === "end_user_customer") {
		return;
	}

	const hasPeriodLimit = isApiKeyPeriodLimitConfigured(project);
	if (!project.usageLimit && !hasPeriodLimit) {
		return;
	}

	try {
		if (project.usageLimit) {
			const lifetime = await getProjectLifetimeSpend(project.id);
			if (lifetime >= Number(project.usageLimit)) {
				throw new CodedHTTPException(401, {
					message: "Unauthorized: LLMGateway project reached its usage limit.",
					code: PROJECT_USAGE_LIMIT_ERROR_CODE,
				});
			}
		}

		if (isApiKeyPeriodLimitConfigured(project)) {
			const spend = await getProjectPeriodSpend(
				project.id,
				project.periodUsageDurationUnit,
				project.periodUsageDurationValue,
				at,
			);
			if (spend >= Number(project.periodUsageLimit)) {
				throw new CodedHTTPException(401, {
					message:
						"Unauthorized: LLMGateway project reached its current period usage limit.",
					code: PROJECT_USAGE_LIMIT_ERROR_CODE,
				});
			}
		}
	} catch (e) {
		if (e instanceof HTTPException) {
			throw e;
		}
		logger.error(
			"project budget check unavailable, allowing request",
			toError(e),
			{ projectId: project.id },
		);
	}
}

/**
 * Refuse a normal user key whose creator no longer has project access. While
 * Postgres is unavailable the last known answer counts, as it does for the key
 * itself, and revoking access evicts it. With no answer at all the request is
 * refused as retryable: unlike the budgets, this decides who may call.
 */
export async function assertMemberProjectAccess(
	apiKey: ApiKey,
	organizationId: string,
): Promise<void> {
	if (apiKey.keyType !== "user") {
		return;
	}
	let allowed: boolean;
	try {
		allowed = await memberHasEffectiveProjectAccess(
			apiKey.createdBy,
			organizationId,
			apiKey.projectId,
		);
	} catch (e) {
		logger.error(
			"member project access check unavailable, refusing request",
			toError(e),
			{
				userId: apiKey.createdBy,
				organizationId,
				projectId: apiKey.projectId,
			},
		);
		throw new HTTPException(503, {
			message:
				"Unable to verify this API key's project access. Please retry shortly.",
			cause: e,
		});
	}
	if (!allowed) {
		throw new HTTPException(403, {
			message:
				"This API key's creator no longer has access to the key's project.",
		});
	}
}

/**
 * Enforce the per-member budget set on the Teams page. Reads spend from the
 * durable per-key sources (apiKey.usage + apiKeyHourlyStats.cost) through the
 * SWR cache, so it fails OPEN: a cold cache during a Postgres outage must not
 * block traffic. Only a confirmed over-budget read (an HTTPException) rejects.
 *
 * Budgets are soft caps — served through a short-lived cache and computed from
 * worker-maintained/hourly-rolled data — so a small overspend is possible, the
 * same semantics as the per-key limits above. Uses HTTP 403 (distinct from the
 * per-key 401 and the org-credit 402).
 */
export async function assertMemberWithinBudget(
	userId: string,
	organizationId: string,
	optionsOrNow: UsageLimitExemption | Date = {},
	now: Date = new Date(),
): Promise<void> {
	// Callers that predate the exemption pass the clock as the third argument.
	const options = optionsOrNow instanceof Date ? {} : optionsOrNow;
	const at = optionsOrNow instanceof Date ? optionsOrNow : now;
	// A zero-cost route never adds to the member's spend, so an exhausted
	// budget must not refuse it either.
	if (options.free) {
		return;
	}
	try {
		const memberBudget = await findUserOrganizationBudget(
			userId,
			organizationId,
		);
		if (!memberBudget) {
			return;
		}

		// The org-wide default developer budget is the fallback; the member's own
		// values override it field by field.
		const org = await findOrganizationById(organizationId);
		const policies = resolveMemberBudgetPolicies(
			memberBudget.role,
			memberBudget,
			{
				defaultDeveloperMaxApiKeys: org?.defaultDeveloperMaxApiKeys ?? null,
				defaultDeveloperUsageLimit: org?.defaultDeveloperUsageLimit ?? null,
				defaultDeveloperPeriodUsageLimit:
					org?.defaultDeveloperPeriodUsageLimit ?? null,
				defaultDeveloperPeriodUsageDurationValue:
					org?.defaultDeveloperPeriodUsageDurationValue ?? null,
				defaultDeveloperPeriodUsageDurationUnit:
					org?.defaultDeveloperPeriodUsageDurationUnit ?? null,
			},
			memberBudget.teamBudget,
		);

		if (
			policies.every(
				({ budget }) => !budget.usageLimit && !budget.periodUsageLimit,
			)
		) {
			return;
		}

		const { keyIds, lifetimeUsage } = await getMemberKeyUsage(
			userId,
			organizationId,
		);

		for (const { source, budget } of policies) {
			if (budget.usageLimit && lifetimeUsage >= Number(budget.usageLimit)) {
				throw new CodedHTTPException(403, {
					message: `Member has reached their ${source} total spend budget.`,
					code: MEMBER_BUDGET_EXCEEDED_ERROR_CODE,
				});
			}

			if (isApiKeyPeriodLimitConfigured(budget) && keyIds.length) {
				const spend = await getMemberPeriodSpend(
					organizationId,
					userId,
					keyIds,
					budget.periodUsageDurationUnit,
					budget.periodUsageDurationValue,
					at,
				);
				if (spend >= Number(budget.periodUsageLimit)) {
					throw new CodedHTTPException(403, {
						message: `Member has reached their ${source} period spend budget.`,
						code: MEMBER_BUDGET_EXCEEDED_ERROR_CODE,
					});
				}
			}
		}
	} catch (e) {
		if (e instanceof HTTPException) {
			throw e;
		}
		// Fail open, but log the underlying error so a genuine bug here (vs. an
		// expected transient DB/cache outage) is diagnosable rather than silent.
		logger.error(
			"member budget check unavailable, allowing request",
			toError(e),
			{
				userId,
				organizationId,
			},
		);
	}
}
