import { OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	acquireLogQuerySlot,
	withLogQueryLimits,
} from "@/lib/log-query-guard.js";
import { analyzeModelFit, modelFitReportSchema } from "@/lib/model-fit.js";
import { createRoute } from "@/utils/create-route.js";
import { tryConsumeRateLimit } from "@/utils/public-rate-limit.js";
import { isZeroDataRetentionEnabled } from "@/utils/zdr-settings.js";

import { isEuGatewayMode } from "@llmgateway/actions";
import {
	and,
	db,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	sql,
	tables,
} from "@llmgateway/db";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";
import { canManageProject } from "@llmgateway/shared/organization-roles";

import type { ServerTypes } from "@/vars.js";

export const modelFit = new OpenAPIHono<ServerTypes>();
modelFit.use("/:id/model-fit", bodyLimit({ maxSize: 1024 }));

const optionsSchema = z.strictObject({
	analyzeRetainedMessages: z.literal(true),
	hours: z.number().int().min(1).max(168).default(24),
	limit: z.number().int().min(1).max(100).default(50),
});
const maxMessageBytes = 32_768;

async function requireRetentionAccess(userId: string, projectId: string) {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, status: { eq: "active" } },
		columns: { organizationId: true },
	});
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: project.organizationId },
		},
		columns: { role: true },
		with: {
			userProjects: {
				where: { projectId: { eq: projectId } },
				columns: { projectId: true },
				limit: 1,
			},
			organization: {
				columns: {
					id: true,
					kind: true,
					status: true,
					plan: true,
					enterpriseFeatures: true,
					retentionLevel: true,
					providerCompliancePolicy: true,
				},
			},
		},
	});
	const org = membership?.organization;
	if (
		!membership ||
		!canManageProject(membership.role) ||
		(membership.role === "project_admin" && !membership.userProjects.length) ||
		org?.status !== "active"
	) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	if (
		org.kind !== "default" ||
		org.retentionLevel !== "retain" ||
		isZeroDataRetentionEnabled(org) ||
		isEuGatewayMode() ||
		(process.env.HOSTED === "true" &&
			!hasOrganizationEnterpriseFeature(org, "data_retention"))
	) {
		throw new HTTPException(403, {
			message:
				"Model fit requires active payload retention without zero data retention.",
		});
	}
	return org.id;
}

async function retainingKeys(projectId: string, ids: string[]) {
	if (!ids.length) {
		return [];
	}
	const keys = await db.query.apiKey.findMany({
		where: {
			projectId: { eq: projectId },
			id: { in: ids },
			status: { eq: "active" },
			keyType: { eq: "user" },
		},
		columns: { id: true, providerCompliancePolicy: true },
	});
	return keys
		.filter((key) => !isZeroDataRetentionEnabled(key))
		.map((key) => key.id);
}

async function checkReportQuota(scope: string, max: number) {
	const state = await tryConsumeRateLimit(`model-fit:${scope}`, max, 60);
	if (state === "unavailable") {
		throw new HTTPException(503, {
			message: "Model fit is temporarily unavailable.",
		});
	}
	if (state === "limited") {
		throw new HTTPException(429, {
			message: "Too many model fit requests. Try again in a minute.",
		});
	}
}

function checkCanceled(signal: AbortSignal) {
	if (signal.aborted) {
		throw new HTTPException(408, { message: "Model fit request canceled." });
	}
}

async function sampleTraffic(
	signal: AbortSignal,
	userId: string,
	projectId: string,
	organizationId: string,
	{ hours, limit }: z.infer<typeof optionsSchema>,
) {
	const to = new Date();
	const windowMs = hours * 3_600_000;
	const from = new Date(
		Math.max(to.getTime() - windowMs, getLogRetentionCutoff(to).getTime()),
	);
	const { log } = tables;
	const scope = and(
		eq(log.projectId, projectId),
		eq(log.organizationId, organizationId),
		gte(log.createdAt, from),
		lt(log.createdAt, to),
	);
	// Hourly rollups have no task evidence. Cap the index walk before filtering
	// or touching payloads, and check only the keys in that sample.
	checkCanceled(signal);
	const recent = await withLogQueryLimits(async (tx) => {
		checkCanceled(signal);
		return await tx
			.select({ id: log.id, apiKeyId: log.apiKeyId })
			.from(log)
			.where(scope)
			.orderBy(desc(log.createdAt))
			.limit(limit + 1);
	});
	checkCanceled(signal);
	const sample = recent.slice(0, limit);
	const keys = await retainingKeys(projectId, [
		...new Set(sample.map((row) => row.apiKeyId)),
	]);
	checkCanceled(signal);
	const rows = keys.length
		? await withLogQueryLimits(async (tx) => {
				checkCanceled(signal);
				return await tx
					.select({
						id: log.id,
						apiKeyId: log.apiKeyId,
						usedModel: log.usedModel,
						usedProvider: log.usedProvider,
						requestedModel: log.requestedModel,
						messages: log.messages,
						promptTokens: log.promptTokens,
						unifiedFinishReason: log.unifiedFinishReason,
						cost: log.cost,
						billingCost: log.billingCost,
					})
					.from(log)
					.where(
						and(
							scope,
							inArray(
								log.id,
								sample.map((row) => row.id),
							),
							inArray(log.apiKeyId, keys),
							isNull(log.gatewayRegion),
							eq(log.dataRetentionCleanedUp, false),
							sql`octet_length(${log.messages}::text) <= ${maxMessageBytes}`,
							sql`octet_length(${log.requestedModel}) <= 512 AND octet_length(${log.usedModel}) <= 512 AND octet_length(${log.usedProvider}) <= 256`,
							inArray(log.apiOrigin, [
								"chat-completions",
								"messages",
								"responses",
								"ai-sdk",
							]),
							inArray(log.unifiedFinishReason, ["completed", "tool_calls"]),
							eq(log.hasError, false),
							eq(log.retried, false),
							eq(log.canceled, false),
							eq(log.cached, false),
							eq(log.estimatedCost, false),
							gt(log.promptTokens, "0"),
						),
					)
					.limit(limit);
			})
		: [];
	checkCanceled(signal);
	const [currentOrg, currentKeys] = await Promise.all([
		requireRetentionAccess(userId, projectId),
		retainingKeys(projectId, keys),
	]);
	if (currentOrg !== organizationId) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	checkCanceled(signal);
	const report = analyzeModelFit(
		rows.filter((row) => currentKeys.includes(row.apiKeyId)),
	);
	return {
		sample: {
			from: from.toISOString(),
			to: to.toISOString(),
			limit,
			scanned: sample.length,
			skipped: sample.length - report.totals.requestCount,
			truncated: recent.length > limit,
		},
		...report,
	};
}

modelFit.openapi(
	createRoute({
		method: "post",
		path: "/{id}/model-fit",
		summary: "Analyze a sample of retained project requests once, locally",
		request: {
			params: z.object({ id: z.string().min(1).max(128) }),
			body: {
				required: true,
				content: { "application/json": { schema: optionsSchema } },
			},
		},
		responses: {
			200: {
				content: { "application/json": { schema: modelFitReportSchema } },
				description: "Task and model fit for the sample, without message text",
			},
		},
	}),
	async (c) => {
		c.header("Cache-Control", "private, no-store");
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const projectId = c.req.valid("param").id;
		const organizationId = await requireRetentionAccess(user.id, projectId);
		const signal = c.req.raw.signal;
		checkCanceled(signal);
		await checkReportQuota(`user:${user.id}`, 5);
		await checkReportQuota(`org:${organizationId}`, 20);
		const release = await acquireLogQuerySlot({
			userId: user.id,
			organizationIds: [organizationId],
		});
		try {
			return c.json(
				await sampleTraffic(
					signal,
					user.id,
					projectId,
					organizationId,
					c.req.valid("json"),
				),
			);
		} finally {
			await release();
		}
	},
);
