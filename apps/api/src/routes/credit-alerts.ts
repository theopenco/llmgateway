import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	creditAlertAuditChanges,
	creditAlertSettingsInputSchema,
	creditAlertSettingsSchema,
	loadCreditAlertSettings,
	saveCreditAlertSettings,
} from "@/lib/credit-alerts.js";
import { createRoute } from "@/utils/create-route.js";

import { logAuditEvent } from "@llmgateway/audit";
import { db } from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/** Dollar credit balance alerts, managed by organization owners and admins. */
export const creditAlerts = new OpenAPIHono<ServerTypes>();

const orgParams = z.object({ organizationId: z.string() });

async function assertCanManage(
	c: Context<ServerTypes>,
	organizationId: string,
) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const membership = await db.query.userOrganization.findFirst({
		columns: { role: true },
		where: { organizationId: { eq: organizationId }, userId: { eq: user.id } },
		with: { organization: { columns: { status: true } } },
	});
	if (membership?.organization?.status !== "active") {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	if (membership.role !== "owner" && membership.role !== "admin") {
		throw new HTTPException(403, {
			message: "Only organization owners and admins can manage credit alerts",
		});
	}
	return user;
}

creditAlerts.openapi(
	createRoute({
		method: "get",
		path: "/{organizationId}/credit-alerts",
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
		const { organizationId } = c.req.valid("param");
		await assertCanManage(c, organizationId);
		return c.json(await loadCreditAlertSettings(organizationId));
	},
);

creditAlerts.openapi(
	createRoute({
		method: "put",
		path: "/{organizationId}/credit-alerts",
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
		const { organizationId } = c.req.valid("param");
		const user = await assertCanManage(c, organizationId);
		const result = await saveCreditAlertSettings(
			organizationId,
			c.req.valid("json"),
		);
		await logAuditEvent({
			organizationId,
			userId: user.id,
			action: "credit_alert.settings_update",
			resourceType: "organization",
			resourceId: organizationId,
			metadata: { changes: creditAlertAuditChanges(result) },
		});
		return c.json(result.settings);
	},
);
