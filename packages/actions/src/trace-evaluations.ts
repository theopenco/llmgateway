import { Decimal } from "decimal.js";

import {
	and,
	db,
	eq,
	gte,
	inArray,
	isNull,
	lte,
	sql,
	tables,
	gt,
	or,
} from "@llmgateway/db";
import {
	getLogRetentionCutoff,
	isZeroDataRetentionEnabled,
	LOG_RETENTION_DAYS,
} from "@llmgateway/shared/log-retention";
import { canManageProject } from "@llmgateway/shared/organization-roles";

import { isEuGatewayMode } from "./eu-residency.js";

import type { EvaluationObservation } from "@llmgateway/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Dataset = typeof tables.evaluationDataset.$inferSelect;
type Experiment = typeof tables.evaluationExperiment.$inferSelect;

export const MAX_EVALUATION_CASES = 16;
export const MAX_PRODUCTION_SAMPLES = 50;
const MAX_EXPERIMENT_LOGS = MAX_EVALUATION_CASES * 3;
const RETENTION_MS = LOG_RETENTION_DAYS * 86_400_000;

export async function getEvaluationAccess(
	userId: string,
	projectId: string,
	client: Tx | typeof db = db,
) {
	const { project, organization, userOrganization, userProject, user } = tables;
	const [access] = await client
		.select({
			organizationId: organization.id,
			retentionLevel: organization.retentionLevel,
			providerCompliancePolicy: organization.providerCompliancePolicy,
			role: userOrganization.role,
			grant: userProject.id,
		})
		.from(project)
		.innerJoin(organization, eq(organization.id, project.organizationId))
		.innerJoin(
			userOrganization,
			and(
				eq(userOrganization.organizationId, organization.id),
				eq(userOrganization.userId, userId),
			),
		)
		.innerJoin(user, eq(user.id, userOrganization.userId))
		.leftJoin(
			userProject,
			and(
				eq(userProject.userOrganizationId, userOrganization.id),
				eq(userProject.projectId, project.id),
			),
		)
		.where(
			and(
				eq(project.id, projectId),
				eq(project.status, "active"),
				eq(organization.status, "active"),
				eq(user.status, "active"),
			),
		)
		.limit(1);
	if (
		!access ||
		!canManageProject(access.role) ||
		(access.role === "project_admin" && !access.grant)
	) {
		return null;
	}
	return {
		userId,
		projectId,
		organizationId: access.organizationId,
		retained:
			access.retentionLevel === "retain" &&
			!isZeroDataRetentionEnabled(access) &&
			!isEuGatewayMode(),
	};
}

type Access = NonNullable<Awaited<ReturnType<typeof getEvaluationAccess>>>;

export function experimentLogIds(experiment: Experiment) {
	return experiment.results.flatMap(
		({ referenceLogId, baseline, candidate }) => [
			referenceLogId,
			baseline.logId,
			candidate.logId,
		],
	);
}

// Only the original log has the reviewed answer and input. Check its continued
// availability even for reads of previously scored results.
export async function loadEvaluationLogs(
	tx: Tx,
	access: Access,
	logIds: string[],
	payloads: boolean,
) {
	const { log, apiKey } = tables;
	const ids = [...new Set(logIds)];
	if (
		!access.retained ||
		!ids.length ||
		ids.length > MAX_EXPERIMENT_LOGS + MAX_PRODUCTION_SAMPLES
	) {
		return new Map<string, EvaluationLog>();
	}
	const now = new Date();
	const eligible = and(
		eq(log.projectId, access.projectId),
		eq(log.organizationId, access.organizationId),
		gte(log.createdAt, getLogRetentionCutoff(now)),
		lte(log.createdAt, now),
		eq(log.dataRetentionCleanedUp, false),
		isNull(log.gatewayRegion),
		eq(log.hasError, false),
		eq(log.canceled, false),
		eq(log.retried, false),
		sql`octet_length(${log.content}) between 1 and 32768`,
		sql`octet_length(${log.messages}::text) between 1 and 65536`,
	);
	const rows = await tx
		.select({
			id: log.id,
			apiKeyId: log.apiKeyId,
			createdAt: log.createdAt,
			promptId: log.promptId,
			promptVersion: log.promptVersion,
			promptLabel: log.promptLabel,
			durationMs: log.duration,
			billingCost: log.billingCost,
			cost: log.cost,
			estimatedCost: log.estimatedCost,
			totalTokens: log.totalTokens,
		})
		.from(log)
		.where(and(inArray(log.id, ids), eligible))
		.limit(ids.length);
	const keys = await tx
		.select({
			id: apiKey.id,
			providerCompliancePolicy: apiKey.providerCompliancePolicy,
		})
		.from(apiKey)
		.where(
			and(
				eq(apiKey.projectId, access.projectId),
				eq(apiKey.status, "active"),
				eq(apiKey.keyType, "user"),
				or(isNull(apiKey.expiresAt), gt(apiKey.expiresAt, now)),
				inArray(apiKey.id, [...new Set(rows.map((row) => row.apiKeyId))]),
			),
		);
	const permitted = new Set(
		keys.filter((key) => !isZeroDataRetentionEnabled(key)).map((key) => key.id),
	);
	const authorizedIds = rows
		.filter((row) => permitted.has(row.apiKeyId))
		.map((row) => row.id);
	const bodies =
		payloads && authorizedIds.length
			? await tx
					.select({ id: log.id, content: log.content, messages: log.messages })
					.from(log)
					.where(
						and(
							inArray(log.id, authorizedIds),
							inArray(log.apiKeyId, [...permitted]),
							eligible,
						),
					)
					.limit(authorizedIds.length)
			: [];
	const byId = new Map(bodies.map((body) => [body.id, body]));
	const logs = new Map<string, EvaluationLog>();
	for (const row of rows) {
		if (!permitted.has(row.apiKeyId)) {
			continue;
		}
		const body = byId.get(row.id);
		const input = singleTurnInput(body?.messages);
		if (payloads && (!input || !body?.content?.trim())) {
			continue;
		}
		logs.set(row.id, {
			logId: row.id,
			input,
			content: body?.content ?? null,
			promptId: row.promptId,
			promptVersion: row.promptVersion,
			promptLabel: row.promptLabel,
			expiresAt: new Date(row.createdAt.getTime() + RETENTION_MS),
			durationMs: row.durationMs,
			totalTokens: row.totalTokens,
			estimatedCost: row.estimatedCost,
			cost:
				row.billingCost ??
				(row.cost === null ? null : new Decimal(row.cost).toString()),
		});
	}
	return logs;
}

interface EvaluationLog extends Omit<EvaluationObservation, "score"> {
	input: string | null;
	content: string | null;
	promptId: string | null;
	promptVersion: number | null;
	promptLabel: string | null;
	expiresAt: Date;
}

function singleTurnInput(messages: unknown): string | null {
	if (typeof messages === "string") {
		try {
			messages = JSON.parse(messages);
		} catch (error) {
			if (error instanceof SyntaxError) {
				return null;
			}
			throw error;
		}
	}
	if (!Array.isArray(messages) || !messages.length || messages.length > 100) {
		return null;
	}
	for (const [index, message] of messages.entries()) {
		if (typeof message?.content !== "string" || !message.content.trim()) {
			return null;
		}
		if (index === messages.length - 1) {
			return message.role === "user" ? message.content : null;
		}
		if (message.role !== "system" && message.role !== "developer") {
			return null;
		}
	}
	return null;
}

function tokenF1(reference: string, answer: string) {
	const expected = reference.trim().toLowerCase().split(/\s+/);
	const actual = answer.trim().toLowerCase().split(/\s+/);
	const remaining = new Map<string, number>();
	for (const token of expected) {
		remaining.set(token, (remaining.get(token) ?? 0) + 1);
	}
	let matches = 0;
	for (const token of actual) {
		const count = remaining.get(token) ?? 0;
		if (count > 0) {
			matches++;
			remaining.set(token, count - 1);
		}
	}
	return (2 * matches) / (expected.length + actual.length);
}

export function scoreEvaluationLog(
	dataset: Dataset,
	reference: EvaluationLog,
	observed: EvaluationLog,
	version: number,
): EvaluationObservation | null {
	if (
		!reference.content ||
		!observed.content ||
		!reference.input ||
		reference.input !== observed.input ||
		observed.promptId !== dataset.promptId ||
		observed.promptVersion !== version
	) {
		return null;
	}
	return {
		logId: observed.logId,
		score:
			dataset.scorer === "exact_v1"
				? Number(reference.content === observed.content)
				: tokenF1(reference.content, observed.content),
		cost: observed.cost,
		estimatedCost: observed.estimatedCost,
		totalTokens: observed.totalTokens,
		durationMs: observed.durationMs,
	};
}
