import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { airsideKeySchema, listAirsideKeys } from "@/lib/airside-api-keys.js";
import {
	decodeCursor,
	inPageOrder,
	keysetRows,
	toPage,
} from "@/lib/keyset-page.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { db, eq, tables } from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

/** Staff view of a carrier's API keys and of every change made with them. */
export const adminAirsideApi = new OpenAPIHono<ServerTypes>();

adminAirsideApi.use("/*", adminMiddleware);

const listApiActivity = createRoute({
	method: "get",
	path: "/airside/companies/{id}/api-activity",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({
			limit: z.coerce.number().int().min(1).max(100).default(20),
			cursor: z.string().max(500).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeys: z.array(airsideKeySchema),
						writes: z.array(
							z.object({
								id: z.string(),
								createdAt: z.string(),
								action: z.string(),
								resourceId: z.string().nullable(),
								filingId: z.string().nullable(),
								changes: z
									.record(
										z.string(),
										z.object({
											old: z.unknown().optional(),
											new: z.unknown().optional(),
										}),
									)
									.nullable(),
								// Null when the write was interrupted: its outcome is unknown.
								statusCode: z.number().int().nullable(),
								requestId: z.string(),
								keyName: z.string().nullable(),
								userEmail: z.string().nullable(),
							}),
						),
						pagination: z.object({
							nextCursor: z.string().nullable(),
							hasMore: z.boolean(),
							limit: z.number().int(),
						}),
					}),
				},
			},
			description:
				"The company's API keys, revoked ones included, and its writes through the public Airside API, newest first.",
		},
	},
});

adminAirsideApi.openapi(listApiActivity, async (c) => {
	const { id } = c.req.valid("param");
	const { limit, cursor } = c.req.valid("query");
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: id } },
		columns: { id: true },
	});
	if (!company) {
		throw new HTTPException(404, { message: "Company not found" });
	}
	const table = tables.providerCompanyApiWrite;
	const { rows, pagination } = toPage(
		await keysetRows(
			table,
			{ id: table.id, at: table.createdAt },
			{
				where: eq(table.providerCompanyId, id),
				cursor: cursor ? decodeCursor(cursor) : null,
				limit: limit + 1,
			},
		),
		limit,
	);
	const [apiKeys, writes] = await Promise.all([
		listAirsideKeys(id, { includeRevoked: true }),
		rows.length
			? db.query.providerCompanyApiWrite.findMany({
					where: { id: { in: rows.map((row) => row.id) } },
					with: {
						apiKey: { columns: { name: true } },
						user: { columns: { email: true } },
					},
				})
			: [],
	]);
	return c.json({
		apiKeys,
		writes: inPageOrder(rows, writes).map((write) => ({
			id: write.id,
			createdAt: write.createdAt.toISOString(),
			action: write.action,
			resourceId: write.resourceId,
			filingId: write.filingId,
			changes: write.changes,
			statusCode: write.statusCode,
			requestId: write.requestId,
			keyName: write.apiKey?.name ?? null,
			userEmail: write.user?.email ?? null,
		})),
		pagination,
	});
});
