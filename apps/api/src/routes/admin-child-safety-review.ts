import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware, getAdminRole } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import {
	and,
	ChildSafetyReviewCaseError,
	childSafetyReviewCaseStatuses,
	count,
	db,
	decideChildSafetyReviewCase,
	desc,
	eq,
	inArray,
	tables,
} from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/**
 * Child-safety review queue: cases the gateway opened for organizations with
 * high-confidence child-safety hits. Full-access admins only (the admin
 * middleware refuses support and viewer here). Every decision writes a
 * platform audit entry.
 */
export const adminChildSafetyReview = new OpenAPIHono<ServerTypes>();

adminChildSafetyReview.use("/*", adminMiddleware);

const reviewCase = tables.childSafetyReviewCase;
const hit = tables.childSafetyReviewHit;

function requireFullAccessAdmin(c: Context<ServerTypes>) {
	const user = c.get("user");
	if (!user || getAdminRole(user) !== "admin") {
		throw new HTTPException(403, {
			message: "Child-safety review requires full admin access",
		});
	}
	return user;
}

const caseSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	organizationId: z.string(),
	organizationName: z.string().nullable(),
	organizationStatus: z.string().nullable(),
	organizationCreatedAt: z.string().nullable(),
	status: z.enum(childSafetyReviewCaseStatuses),
	hitCount: z.number(),
	firstSeenAt: z.string(),
	lastSeenAt: z.string(),
	maxScore: z.number().nullable(),
	topRequestId: z.string().nullable(),
	autoSuspended: z.boolean(),
	suspendedAt: z.string().nullable(),
	reviewersAlertedAt: z.string().nullable(),
	ownersNotifiedAt: z.string().nullable(),
	resolvedAt: z.string().nullable(),
	resolvedByUserId: z.string().nullable(),
	resolutionNote: z.string().nullable(),
});

const hitSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	source: z.string(),
	trigger: z.string(),
	requestId: z.string(),
	projectId: z.string().nullable(),
	apiKeyId: z.string().nullable(),
	endpoint: z.string().nullable(),
	provider: z.string().nullable(),
	model: z.string().nullable(),
	score: z.number().nullable(),
	details: z.record(z.string(), z.unknown()).nullable(),
	// Preserved payloads of the same request, if any.
	flaggedPayloadIds: z.array(z.string()),
});

const caseColumns = {
	id: reviewCase.id,
	createdAt: reviewCase.createdAt,
	organizationId: reviewCase.organizationId,
	organizationName: tables.organization.name,
	organizationStatus: tables.organization.status,
	organizationCreatedAt: tables.organization.createdAt,
	status: reviewCase.status,
	hitCount: reviewCase.hitCount,
	firstSeenAt: reviewCase.firstSeenAt,
	lastSeenAt: reviewCase.lastSeenAt,
	maxScore: reviewCase.maxScore,
	topRequestId: reviewCase.topRequestId,
	autoSuspended: reviewCase.autoSuspended,
	suspendedAt: reviewCase.suspendedAt,
	reviewersAlertedAt: reviewCase.reviewersAlertedAt,
	ownersNotifiedAt: reviewCase.ownersNotifiedAt,
	resolvedAt: reviewCase.resolvedAt,
	resolvedByUserId: reviewCase.resolvedByUserId,
	resolutionNote: reviewCase.resolutionNote,
};

function caseQuery() {
	return db
		.select(caseColumns)
		.from(reviewCase)
		.leftJoin(
			tables.organization,
			eq(tables.organization.id, reviewCase.organizationId),
		);
}

type CaseRow = Awaited<ReturnType<typeof caseQuery>>[number];

const iso = (value: Date | null) => value?.toISOString() ?? null;

function serializeCase(row: CaseRow): z.infer<typeof caseSchema> {
	return {
		...row,
		createdAt: row.createdAt.toISOString(),
		organizationStatus: row.organizationStatus ?? null,
		organizationCreatedAt: iso(row.organizationCreatedAt),
		firstSeenAt: row.firstSeenAt.toISOString(),
		lastSeenAt: row.lastSeenAt.toISOString(),
		suspendedAt: iso(row.suspendedAt),
		reviewersAlertedAt: iso(row.reviewersAlertedAt),
		ownersNotifiedAt: iso(row.ownersNotifiedAt),
		resolvedAt: iso(row.resolvedAt),
	};
}

async function findCase(id: string) {
	const [row] = await caseQuery().where(eq(reviewCase.id, id)).limit(1);
	if (!row) {
		throw new HTTPException(404, { message: "Case not found" });
	}
	return row;
}

const listCases = createRoute({
	method: "get",
	path: "/content-filter/child-safety-review",
	request: {
		query: z.object({
			status: z
				.enum([...childSafetyReviewCaseStatuses, "all"])
				.default("open")
				.optional(),
			limit: z.coerce.number().int().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().int().min(0).default(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						items: z.array(caseSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Review cases, most recent hit first.",
		},
	},
});

adminChildSafetyReview.openapi(listCases, async (c) => {
	requireFullAccessAdmin(c);
	const query = c.req.valid("query");
	const status = query.status ?? "open";
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;
	const where = status === "all" ? undefined : eq(reviewCase.status, status);

	const [[totalRow], rows] = await Promise.all([
		db.select({ total: count() }).from(reviewCase).where(where),
		caseQuery()
			.where(where)
			.orderBy(desc(reviewCase.lastSeenAt), desc(reviewCase.id))
			.limit(limit)
			.offset(offset),
	]);

	return c.json({
		items: rows.map(serializeCase),
		total: totalRow?.total ?? 0,
		limit,
		offset,
	});
});

const MAX_HITS = 200;

const getCase = createRoute({
	method: "get",
	path: "/content-filter/child-safety-review/{id}",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						item: caseSchema,
						hits: z.array(hitSchema),
					}),
				},
			},
			description: `One case with its newest ${MAX_HITS} hits.`,
		},
		404: { description: "Case not found." },
	},
});

adminChildSafetyReview.openapi(getCase, async (c) => {
	requireFullAccessAdmin(c);
	const { id } = c.req.valid("param");
	const item = await findCase(id);
	const hits = await db
		.select()
		.from(hit)
		.where(eq(hit.caseId, id))
		.orderBy(desc(hit.createdAt), desc(hit.id))
		.limit(MAX_HITS);
	const requestIds = [...new Set(hits.map((row) => row.requestId))];
	const payloads =
		requestIds.length > 0
			? await db
					.select({
						id: tables.contentFilterFlaggedPayload.id,
						requestId: tables.contentFilterFlaggedPayload.requestId,
					})
					.from(tables.contentFilterFlaggedPayload)
					.where(
						and(
							// Request ids are client-supplied: bind them to the case's org.
							eq(
								tables.contentFilterFlaggedPayload.organizationId,
								item.organizationId,
							),
							inArray(tables.contentFilterFlaggedPayload.requestId, requestIds),
						),
					)
			: [];
	const payloadIds = new Map<string, string[]>();
	for (const payload of payloads) {
		payloadIds.set(payload.requestId, [
			...(payloadIds.get(payload.requestId) ?? []),
			payload.id,
		]);
	}
	return c.json({
		item: serializeCase(item),
		hits: hits.map((row) => ({
			id: row.id,
			createdAt: row.createdAt.toISOString(),
			source: row.source,
			trigger: row.trigger,
			requestId: row.requestId,
			projectId: row.projectId,
			apiKeyId: row.apiKeyId,
			endpoint: row.endpoint,
			provider: row.provider,
			model: row.model,
			score: row.score,
			details: row.details,
			flaggedPayloadIds: payloadIds.get(row.requestId) ?? [],
		})),
	});
});

const decisions = {
	suspend: {
		note: z.string().trim().max(2000).optional(),
		description: "Confirmed: the organization is suspended pending appeal.",
	},
	dismiss: {
		note: z.string().trim().min(1).max(2000),
		description: "Dismissed; an automatic suspension is lifted.",
	},
	restore: {
		// Lifting a confirmed suspension is audited with its reason.
		note: z.string().trim().min(1).max(2000),
		description: "Suspension lifted.",
	},
} as const;

for (const [decision, config] of Object.entries(decisions) as [
	keyof typeof decisions,
	(typeof decisions)[keyof typeof decisions],
][]) {
	const route = createRoute({
		method: "post",
		path: `/content-filter/child-safety-review/{id}/${decision}`,
		request: {
			params: z.object({ id: z.string() }),
			body: {
				content: {
					"application/json": { schema: z.object({ note: config.note }) },
				},
			},
		},
		responses: {
			200: {
				content: {
					"application/json": { schema: z.object({ item: caseSchema }) },
				},
				description: config.description,
			},
			404: { description: "Case not found." },
			409: {
				description: "The case is not in a state this decision applies to.",
			},
		},
	});

	adminChildSafetyReview.openapi(route, async (c) => {
		const user = requireFullAccessAdmin(c);
		const { id } = c.req.valid("param");
		const { note } = c.req.valid("json");
		try {
			await decideChildSafetyReviewCase(
				id,
				decision,
				{ userId: user.id, email: user.email },
				note || null,
			);
		} catch (error) {
			if (error instanceof ChildSafetyReviewCaseError) {
				throw new HTTPException(error.code === "not_found" ? 404 : 409, {
					message: error.message,
				});
			}
			throw error;
		}
		return c.json({ item: serializeCase(await findCase(id)) });
	});
}
