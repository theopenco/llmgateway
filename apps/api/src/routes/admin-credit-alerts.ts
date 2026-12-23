import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	creditAlertAuditChanges,
	creditAlertSettingsInputSchema,
	creditAlertSettingsSchema,
	loadCreditAlertSettings,
	saveCreditAlertSettings,
} from "@/lib/credit-alerts.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { logAuditEvent } from "@llmgateway/audit";
import { db } from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

/** Staff view and edit of an organization's credit balance alerts. */
export const adminCreditAlerts = new OpenAPIHono<ServerTypes>();

adminCreditAlerts.use("/*", adminMiddleware);

const orgParams = z.object({ orgId: z.string() });

async function assertOrgExists(orgId: string) {
	const org = await db.query.organization.findFirst({
		columns: { status: true },
		where: { id: { eq: orgId } },
	});
	if (!org || org.status === "deleted") {
		throw new HTTPException(404, { message: "Organization not found" });
	}
}

adminCreditAlerts.openapi(
	createRoute({
		method: "get",
		path: "/organizations/{orgId}/credit-alerts",
		request: { params: orgParams },
		responses: {
			200: {
				description: "Credit balance alert settings",
				content: {
					"application/json": { schema: creditAlertSettingsSchema },
				},
			},
		},
	}),
	async (c) => {
		const { orgId } = c.req.valid("param");
		await assertOrgExists(orgId);
		return c.json(await loadCreditAlertSettings(orgId));
	},
);

adminCreditAlerts.openapi(
	createRoute({
		method: "put",
		path: "/organizations/{orgId}/credit-alerts",
		request: {
			params: orgParams,
			body: {
				content: {
					"application/json": { schema: creditAlertSettingsInputSchema },
				},
			},
		},
		responses: {
			200: {
				description: "Updated credit balance alert settings",
				content: {
					"application/json": { schema: creditAlertSettingsSchema },
				},
			},
		},
	}),
	async (c) => {
		const { orgId } = c.req.valid("param");
		await assertOrgExists(orgId);
		const result = await saveCreditAlertSettings(orgId, c.req.valid("json"));
		await logAuditEvent({
			organizationId: orgId,
			userId: c.get("user")!.id,
			action: "credit_alert.settings_update",
			resourceType: "organization",
			resourceId: orgId,
			metadata: { changes: creditAlertAuditChanges(result), byStaff: true },
		});
		return c.json(result.settings);
	},
);
