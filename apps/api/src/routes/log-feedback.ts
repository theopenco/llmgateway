import { OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	acquireLogQuerySlot,
	withLogQueryLimits,
	type LogQueryTx,
} from "@/lib/log-query-guard.js";
import { createRoute } from "@/utils/create-route.js";
import { isZeroDataRetentionEnabled } from "@/utils/zdr-settings.js";

import {
	and,
	db,
	eq,
	gt,
	gte,
	isNotNull,
	isNull,
	lte,
	or,
	RETENTION_SENSITIVE_LOG_FIELDS,
	sql,
	tables,
} from "@llmgateway/db";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";
import {
	isOrganizationAdmin,
	isProjectScopedRole,
} from "@llmgateway/shared/organization-roles";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const logFeedback = new OpenAPIHono<ServerTypes>();

logFeedback.use("/:projectId/feedback", bodyLimit({ maxSize: 4096 }));
logFeedback.use("/:projectId/feedback", async (c, next) => {
	c.header("Cache-Control", "private, no-store");
	await next();
});

const path = "/{projectId}/feedback";
const identifier = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.regex(/^[^\p{Cc}\p{Cs}]+$/u);
const params = z.object({ projectId: identifier });
const target = z.strictObject({
	logId: identifier.optional(),
	requestId: identifier.optional(),
	traceId: identifier.optional(),
});
const metadata = z
	.record(
		z
			.string()
			.regex(/^[a-zA-Z][\w.-]{0,31}$/)
			.refine((key) => key !== "constructor" && key !== "prototype"),
		z.union([
			z
				.string()
				.max(128)
				.regex(/^[^\p{Cc}\p{Cs}]*$/u),
			z.number().finite(),
			z.boolean(),
		]),
	)
	.refine(
		(entries) =>
			Object.keys(entries).length <= 16 &&
			Buffer.byteLength(JSON.stringify(entries)) <= 2048,
		"Metadata must contain at most 16 entries and fit in 2048 bytes",
	);
const input = z.strictObject({
	value: z.number().min(-1).max(1),
	weight: z.number().positive().max(1).default(1),
	metadata: metadata.default({}),
});
const feedbackSchema = input.extend({
	id: z.string(),
	userId: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
});
const logSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	requestId: z.string(),
	traceId: z.string().nullable(),
	usedModel: z.string(),
	usedProvider: z.string(),
	latencyMs: z.number(),
	cost: z.number().nullable(),
	estimatedCost: z.boolean().nullable(),
});
const errors = {
	400: {
		description:
			"Supply exactly one logId, requestId or traceId and valid feedback",
	},
	401: { description: "Session required" },
	404: { description: "Log not found" },
	409: { description: "Multiple matching logs; use logId" },
	429: { description: "Too many concurrent log searches" },
	504: { description: "Log lookup timed out" },
};
const pageSize = 50;
const { log, apiKey, organization, logFeedback: feedback } = tables;
const cursor = z
	.base64url()
	.max(4096)
	.transform((value) =>
		Buffer.from(value, "base64url").toString("utf8").split("\0"),
	)
	.pipe(z.tuple([identifier, identifier]));
const feedbackColumns = {
	id: feedback.id,
	userId: feedback.userId,
	createdAt: feedback.createdAt,
	updatedAt: feedback.updatedAt,
	value: feedback.value,
	weight: feedback.weight,
	metadata: feedback.metadata,
};

function notFound() {
	return new HTTPException(404, { message: "Log not found" });
}

async function projectAccess(userId: string, projectId: string) {
	const grant = {
		columns: { id: true },
		where: { projectId: { eq: projectId } },
		limit: 1,
	} as const;
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, status: { eq: "active" } },
		columns: { organizationId: true },
		with: {
			organization: {
				columns: {
					status: true,
					retentionLevel: true,
					providerCompliancePolicy: true,
				},
				with: {
					userOrganizations: {
						where: { userId: { eq: userId } },
						limit: 1,
						columns: { role: true, teamId: true },
						with: {
							userProjects: grant,
							team: { columns: { id: true }, with: { projects: grant } },
						},
					},
				},
			},
		},
	});
	const org = project?.organization;
	const member = org?.userOrganizations[0];
	if (
		!project ||
		!member ||
		org?.status !== "active" ||
		org.retentionLevel !== "retain" ||
		isZeroDataRetentionEnabled(org)
	) {
		throw notFound();
	}
	const granted =
		isProjectScopedRole(member.role) &&
		member.userProjects.length &&
		(member.teamId === null || member.team?.projects.length);
	if (!isOrganizationAdmin(member.role) && !granted) {
		throw notFound();
	}
	return { organizationId: project.organizationId, role: member.role };
}

async function withFeedbackLog<T>(
	c: Context<ServerTypes>,
	projectId: string,
	{ logId, requestId, traceId }: z.infer<typeof target>,
	run: (tx: LogQueryTx, id: string, userId: string) => Promise<T>,
) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	if ([logId, requestId, traceId].filter(Boolean).length !== 1) {
		throw new HTTPException(400, { message: errors[400].description });
	}
	const { organizationId, role } = await projectAccess(user.id, projectId);
	const release = await acquireLogQuerySlot({
		userId: user.id,
		organizationIds: [organizationId],
	});
	const write = c.req.method === "PUT";
	try {
		return await withLogQueryLimits(
			async (tx) => {
				const now = new Date();
				const lookup = tx
					.select({
						log: {
							id: log.id,
							projectId: log.projectId,
							requestId: log.requestId,
							traceId: log.traceId,
							usedModel: log.usedModel,
							usedProvider: log.usedProvider,
							latencyMs: log.duration,
							cost: log.cost,
							estimatedCost: log.estimatedCost,
						},
					})
					.from(log)
					.innerJoin(organization, eq(organization.id, log.organizationId))
					.innerJoin(
						apiKey,
						and(eq(apiKey.id, log.apiKeyId), eq(apiKey.projectId, projectId)),
					)
					.where(
						and(
							eq(log.organizationId, organizationId),
							eq(organization.status, "active"),
							eq(organization.retentionLevel, "retain"),
							eq(log.projectId, projectId),
							role === "developer" ? eq(apiKey.createdBy, user.id) : undefined,
							logId ? eq(log.id, logId) : undefined,
							requestId ? eq(log.requestId, requestId) : undefined,
							traceId ? eq(log.traceId, traceId) : undefined,
							gte(log.createdAt, getLogRetentionCutoff(now)),
							lte(log.createdAt, now),
							eq(log.dataRetentionCleanedUp, false),
							isNull(log.gatewayRegion),
							or(
								...RETENTION_SENSITIVE_LOG_FIELDS.map((field) =>
									isNotNull(log[field]),
								),
							),
							...[organization, apiKey].map(
								({ providerCompliancePolicy }) =>
									sql`(${providerCompliancePolicy}::jsonb @> '{"enabled":true,"zeroDataRetention":true}') is not true`,
							),
						),
					)
					.limit(2);
				const [match, duplicate] = await (write ? lookup.for("share") : lookup);
				if (duplicate) {
					throw new HTTPException(409, { message: errors[409].description });
				}
				if (!match) {
					throw notFound();
				}
				return { log: match.log, ...(await run(tx, match.log.id, user.id)) };
			},
			write ? "read write" : "read only",
		);
	} finally {
		await release();
	}
}

logFeedback.openapi(
	createRoute({
		method: "put",
		path,
		summary: "Set your feedback on one request in this project",
		request: {
			params,
			query: target,
			body: {
				required: true,
				content: { "application/json": { schema: input } },
			},
		},
		responses: {
			...errors,
			413: { description: "Body exceeds 4096 bytes" },
			200: {
				description: "Saved feedback and request metrics",
				content: {
					"application/json": {
						schema: z.object({ log: logSchema, feedback: feedbackSchema }),
					},
				},
			},
		},
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		const data = c.req.valid("json");
		const result = await withFeedbackLog(
			c,
			projectId,
			c.req.valid("query"),
			async (tx, logId, userId) => {
				const [saved] = await tx
					.insert(feedback)
					.values({ projectId, logId, userId, ...data })
					.onConflictDoUpdate({
						target: [feedback.logId, feedback.userId],
						set: data,
					})
					.returning(feedbackColumns);
				return { feedback: saved };
			},
		);
		return c.json(result, 200);
	},
);

logFeedback.openapi(
	createRoute({
		method: "get",
		path,
		summary: "Read feedback and metrics for one request in this project",
		request: {
			params,
			query: target.extend({ cursor: cursor.optional() }),
		},
		responses: {
			...errors,
			200: {
				description: "Up to 50 votes in user ID order and request metrics",
				content: {
					"application/json": {
						schema: z.object({
							log: logSchema,
							feedback: z.array(feedbackSchema),
							nextCursor: z.string().nullable(),
						}),
					},
				},
			},
		},
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		const query = c.req.valid("query");
		const result = await withFeedbackLog(
			c,
			projectId,
			query,
			async (tx, logId) => {
				if (query.cursor && query.cursor[0] !== logId) {
					throw notFound();
				}
				const rows = await tx
					.select(feedbackColumns)
					.from(feedback)
					.where(
						and(
							eq(feedback.projectId, projectId),
							eq(feedback.logId, logId),
							query.cursor ? gt(feedback.userId, query.cursor[1]) : undefined,
						),
					)
					.orderBy(feedback.userId)
					.limit(pageSize + 1);
				return {
					feedback: rows.slice(0, pageSize),
					nextCursor:
						rows.length > pageSize
							? Buffer.from(`${logId}\0${rows[pageSize - 1].userId}`).toString(
									"base64url",
								)
							: null,
				};
			},
		);
		return c.json(result, 200);
	},
);
