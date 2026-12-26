import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { resolveUserOrganizationLimit } from "@/lib/user-organization-limit.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type { ServerTypes } from "@/vars.js";

/** Staff overrides of limits that belong to a user rather than an organization. */
export const adminUserLimits = new OpenAPIHono<ServerTypes>();

adminUserLimits.use("/*", adminMiddleware);

adminUserLimits.openapi(
	createRoute({
		method: "patch",
		path: "/users/{userId}/organization-limit",
		request: {
			params: z.object({ userId: z.string() }),
			body: {
				content: {
					"application/json": {
						schema: z.object({
							// Null clears the override and reverts to the default.
							organizationLimit: z.number().int().min(1).max(1000).nullable(),
						}),
					},
				},
			},
		},
		responses: {
			200: {
				description: "Updated organization limit",
				content: {
					"application/json": {
						schema: z.object({
							organizationLimit: z.number().int().nullable(),
							effectiveLimit: z.number().int(),
						}),
					},
				},
			},
		},
	}),
	async (c) => {
		const { userId } = c.req.valid("param");
		const { organizationLimit } = c.req.valid("json");

		const previous = await db.query.user.findFirst({
			where: { id: { eq: userId } },
			columns: { organizationLimit: true },
		});
		if (!previous) {
			throw new HTTPException(404, { message: "User not found" });
		}

		await db
			.update(tables.user)
			.set({ organizationLimit })
			.where(eq(tables.user.id, userId));

		// audit_log is owned by an organization; this change belongs to a user.
		logger.info("Admin changed a user's organization limit", {
			userId,
			adminUserId: c.get("user")!.id,
			previousLimit: previous.organizationLimit,
			organizationLimit,
		});

		return c.json({
			organizationLimit,
			effectiveLimit: resolveUserOrganizationLimit(organizationLimit),
		});
	},
);
