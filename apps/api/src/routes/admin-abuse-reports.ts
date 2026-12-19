import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware, getAdminRole } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	count,
	db,
	desc,
	eq,
	ne,
	sql,
	tables,
	type SQL,
} from "@llmgateway/db";
import {
	ABUSE_REPORT_CATEGORIES,
	ABUSE_REPORT_NOTES_MAX,
	ABUSE_REPORT_STATUSES,
} from "@llmgateway/shared/abuse-report";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/**
 * Trust & safety queue for public abuse reports (`abuse_report`). Full-access
 * admins only; every list, view and update writes a platform audit entry
 * first, so nothing is returned without one.
 */
export const adminAbuseReports = new OpenAPIHono<ServerTypes>();

adminAbuseReports.use("/*", adminMiddleware);

const RESOURCE_TYPE = "abuse_report";
const report = tables.abuseReport;
const PREVIEW_LENGTH = 200;

function requireFullAccessAdmin(c: Context<ServerTypes>) {
	const user = c.get("user");
	if (!user || getAdminRole(user) !== "admin") {
		throw new HTTPException(403, {
			message: "Abuse reports require full admin access",
		});
	}
	return user;
}

const listItemSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	category: z.enum(ABUSE_REPORT_CATEGORIES),
	status: z.enum(ABUSE_REPORT_STATUSES),
	descriptionPreview: z.string(),
	requestId: z.string().nullable(),
	apiKeyPrefix: z.string().nullable(),
	hasUrl: z.boolean(),
	hasReporterEmail: z.boolean(),
	notifiedAt: z.string().nullable(),
});

const detailSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	category: z.enum(ABUSE_REPORT_CATEGORIES),
	status: z.enum(ABUSE_REPORT_STATUSES),
	description: z.string(),
	requestId: z.string().nullable(),
	apiKeyPrefix: z.string().nullable(),
	url: z.string().nullable(),
	reporterEmail: z.string().nullable(),
	ipAddress: z.string().nullable(),
	userAgent: z.string().nullable(),
	notifiedAt: z.string().nullable(),
	notes: z.string().nullable(),
	updatedByEmail: z.string().nullable(),
});

type Row = typeof report.$inferSelect;

function serializeDetail(
	row: Row,
	updatedByEmail: string | null,
): z.infer<typeof detailSchema> {
	return {
		id: row.id,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		category: row.category,
		status: row.status,
		description: row.description,
		requestId: row.requestId,
		apiKeyPrefix: row.apiKeyPrefix,
		url: row.url,
		reporterEmail: row.reporterEmail,
		ipAddress: row.ipAddress,
		userAgent: row.userAgent,
		notifiedAt: row.notifiedAt?.toISOString() ?? null,
		notes: row.notes,
		updatedByEmail,
	};
}

async function findReport(id: string) {
	const [row] = await db
		.select({ report, updatedByEmail: tables.user.email })
		.from(report)
		.leftJoin(tables.user, eq(tables.user.id, report.updatedByUserId))
		.where(eq(report.id, id))
		.limit(1);
	if (!row) {
		throw new HTTPException(404, { message: "Abuse report not found" });
	}
	return row;
}

const listAbuseReports = createRoute({
	method: "get",
	path: "/abuse-reports",
	request: {
		query: z.object({
			// "open" is every report not yet closed.
			status: z.enum([...ABUSE_REPORT_STATUSES, "open", "all"]).optional(),
			category: z.enum(ABUSE_REPORT_CATEGORIES).optional(),
			limit: z.coerce.number().int().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().int().min(0).default(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						items: z.array(listItemSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description:
				"Abuse reports, child safety first, then newest first. Audit-logged.",
		},
	},
});

adminAbuseReports.openapi(listAbuseReports, async (c) => {
	const user = requireFullAccessAdmin(c);
	const query = c.req.valid("query");
	const status = query.status ?? "open";
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;

	const conditions: SQL[] = [];
	if (status === "open") {
		conditions.push(ne(report.status, "closed"));
	} else if (status !== "all") {
		conditions.push(eq(report.status, status));
	}
	if (query.category) {
		conditions.push(eq(report.category, query.category));
	}
	const where = conditions.length > 0 ? and(...conditions) : undefined;

	await logPlatformAuditEvent({
		userId: user.id,
		action: "abuse_report.list",
		resourceType: RESOURCE_TYPE,
		metadata: {
			actorEmail: user.email,
			filters: {
				status,
				limit,
				offset,
				...(query.category ? { category: query.category } : {}),
			},
		},
	});

	const [[totalRow], rows] = await Promise.all([
		db.select({ total: count() }).from(report).where(where),
		db
			.select()
			.from(report)
			.where(where)
			.orderBy(
				desc(sql`${report.category} = 'child_safety'`),
				desc(report.createdAt),
				desc(report.id),
			)
			.limit(limit)
			.offset(offset),
	]);

	return c.json({
		items: rows.map((row) => ({
			id: row.id,
			createdAt: row.createdAt.toISOString(),
			updatedAt: row.updatedAt.toISOString(),
			category: row.category,
			status: row.status,
			descriptionPreview: row.description.slice(0, PREVIEW_LENGTH),
			requestId: row.requestId,
			apiKeyPrefix: row.apiKeyPrefix,
			hasUrl: row.url !== null,
			hasReporterEmail: row.reporterEmail !== null,
			notifiedAt: row.notifiedAt?.toISOString() ?? null,
		})),
		total: totalRow?.total ?? 0,
		limit,
		offset,
	});
});

const getAbuseReport = createRoute({
	method: "get",
	path: "/abuse-reports/{id}",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ item: detailSchema }) },
			},
			description: "One abuse report. Audit-logged.",
		},
		404: { description: "Abuse report not found." },
	},
});

adminAbuseReports.openapi(getAbuseReport, async (c) => {
	const user = requireFullAccessAdmin(c);
	const { id } = c.req.valid("param");
	const row = await findReport(id);

	await logPlatformAuditEvent({
		userId: user.id,
		action: "abuse_report.view",
		resourceType: RESOURCE_TYPE,
		resourceId: id,
		metadata: { actorEmail: user.email },
	});

	c.header("Cache-Control", "no-store");
	return c.json({ item: serializeDetail(row.report, row.updatedByEmail) });
});

const updateAbuseReport = createRoute({
	method: "patch",
	path: "/abuse-reports/{id}",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							status: z.enum(ABUSE_REPORT_STATUSES).optional(),
							notes: z.string().max(ABUSE_REPORT_NOTES_MAX).optional(),
						})
						.refine(
							(body) => body.status !== undefined || body.notes !== undefined,
							{ message: "Provide a status or notes" },
						),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ item: detailSchema }) },
			},
			description: "Updated abuse report. Audit-logged.",
		},
		404: { description: "Abuse report not found." },
	},
});

adminAbuseReports.openapi(updateAbuseReport, async (c) => {
	const user = requireFullAccessAdmin(c);
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const existing = await findReport(id);
	const notes =
		body.notes === undefined ? undefined : body.notes.trim() || null;

	await logPlatformAuditEvent({
		userId: user.id,
		action: "abuse_report.update",
		resourceType: RESOURCE_TYPE,
		resourceId: id,
		metadata: {
			actorEmail: user.email,
			...(body.status ? { status: body.status } : {}),
			notesChanged: notes !== undefined && notes !== existing.report.notes,
		},
	});

	await db
		.update(report)
		.set({
			...(body.status ? { status: body.status } : {}),
			...(notes !== undefined ? { notes } : {}),
			updatedByUserId: user.id,
		})
		.where(eq(report.id, id));

	const updated = await findReport(id);
	return c.json({
		item: serializeDetail(updated.report, updated.updatedByEmail),
	});
});
