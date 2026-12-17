import { OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { createRoute } from "@/utils/create-route.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	and,
	db,
	eq,
	MAX_A2A_AGENTS_PER_PROJECT,
	sql,
	tables,
} from "@llmgateway/db";
import {
	agentTransport,
	resolveAgentEndpoint,
} from "@llmgateway/shared/a2a-node";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";
import { isTransientHostResolutionError } from "@llmgateway/shared/url-safety-node";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const a2aAgents = new OpenAPIHono<ServerTypes>();
const collection = "/{projectId}/a2a-agents";
const item = `${collection}/{agentId}`;
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const projectParams = z.object({ projectId: z.string().min(1).max(128) });
const itemParams = projectParams.extend({ agentId: id });
const registrationId = z.string().min(1).max(128);
const mutation = { params: itemParams, query: z.object({ registrationId }) };
const text = z.string().trim().min(1).max(128);
const description = z.string().trim().min(1).max(1024);
const modes = z
	.array(z.enum(["text", "text/plain"]))
	.min(1)
	.max(2)
	.refine(
		(values) => values.includes("text/plain"),
		"Expected text/plain support",
	);
const card = z.strictObject({
	protocolVersion: z.literal("0.3.0"),
	preferredTransport: z.literal("JSONRPC").optional(),
	name: text,
	description,
	version: text,
	url: z.string().min(1).max(2048),
	capabilities: z.strictObject({
		streaming: z.boolean().optional(),
		pushNotifications: z.boolean().optional(),
		stateTransitionHistory: z.boolean().optional(),
	}),
	defaultInputModes: modes,
	defaultOutputModes: modes,
	skills: z
		.array(
			z.object({
				id: text,
				name: text,
				description,
				tags: z.array(text).max(12),
			}),
		)
		.min(1)
		.max(8),
});
const grants = z.array(text).max(64);
const policy = z.strictObject({
	enabled: z.boolean(),
	allowedKeyIds: grants,
	allowedTeamIds: grants,
});
const registration = z.strictObject({
	id,
	card,
	enabled: z.boolean().default(false),
	allowedKeyIds: grants.default([]),
	allowedTeamIds: grants.default([]),
});
const agent = policy.extend({ id, registrationId, card });
const agentResponse = {
	description: "Registered agent and current grants",
	content: { "application/json": { schema: z.object({ agent }) } },
};

for (const path of [
	"/:projectId/a2a-agents",
	"/:projectId/a2a-agents/:agentId",
]) {
	a2aAgents.use(path, bodyLimit({ maxSize: 32 * 1024 }));
}

async function authorize(c: Context<ServerTypes>, projectId: string) {
	c.header("Cache-Control", "private, no-store");
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, status: { eq: "active" } },
		columns: { organizationId: true },
		with: {
			organization: {
				columns: { status: true, kind: true, riskFlagged: true },
				with: {
					userOrganizations: {
						where: { userId: { eq: user.id } },
						columns: { role: true },
						limit: 1,
					},
				},
			},
		},
	});
	const org = project?.organization;
	if (
		!project ||
		!org ||
		org.status !== "active" ||
		org.kind !== "default" ||
		org.riskFlagged ||
		!isOrganizationAdmin(org.userOrganizations[0]?.role)
	) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	return { organizationId: project.organizationId, userId: user.id };
}

async function validateGrants(
	projectId: string,
	organizationId: string,
	input: z.infer<typeof policy>,
) {
	const { enabled, allowedKeyIds, allowedTeamIds } = input;
	if (enabled && !allowedKeyIds.length && !allowedTeamIds.length) {
		throw new HTTPException(400, {
			message:
				"Grant at least one project key or team before enabling the agent",
		});
	}
	if (allowedKeyIds.length) {
		const keys = await db.query.apiKey.findMany({
			where: {
				id: { in: allowedKeyIds },
				projectId: { eq: projectId },
				status: { eq: "active" },
				keyType: { eq: "user" },
				kind: { eq: "regular" },
			},
			columns: { id: true },
		});
		if (keys.length !== allowedKeyIds.length) {
			throw new HTTPException(400, {
				message: "Expected distinct active project keys",
			});
		}
	}
	if (allowedTeamIds.length) {
		const teams = await db.query.organizationTeamProject.findMany({
			where: { teamId: { in: allowedTeamIds }, projectId: { eq: projectId } },
			columns: { teamId: true },
			with: { team: { columns: { organizationId: true } } },
		});
		if (
			teams.length !== allowedTeamIds.length ||
			teams.some(({ team }) => team?.organizationId !== organizationId)
		) {
			throw new HTTPException(400, {
				message: "Expected distinct teams assigned to this project",
			});
		}
	}
	return { enabled, allowedKeyIds, allowedTeamIds };
}

function serialize(
	row: typeof tables.a2aAgent.$inferSelect,
): z.infer<typeof agent> {
	return {
		id: row.agentId,
		registrationId: row.id,
		card: {
			...row.card,
			...agentTransport(row.endpoint),
		},
		enabled: row.enabled,
		allowedKeyIds: row.allowedKeyIds,
		allowedTeamIds: row.allowedTeamIds,
	};
}

function agentWhere(
	projectId: string,
	agentId: string,
	registrationId: string,
) {
	return and(
		eq(tables.a2aAgent.id, registrationId),
		eq(tables.a2aAgent.projectId, projectId),
		eq(tables.a2aAgent.agentId, agentId),
	);
}

a2aAgents.openapi(
	createRoute({
		method: "get",
		path: collection,
		request: { params: projectParams },
		responses: {
			200: {
				description: "Project agent registrations",
				content: {
					"application/json": { schema: z.object({ agents: z.array(agent) }) },
				},
			},
		},
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		const rows = await db.query.a2aAgent.findMany({
			where: { projectId: { eq: projectId } },
			orderBy: { agentId: "asc" },
			limit: MAX_A2A_AGENTS_PER_PROJECT,
		});
		return c.json({ agents: rows.map(serialize) });
	},
);

a2aAgents.openapi(
	createRoute({
		method: "post",
		path: collection,
		request: {
			params: projectParams,
			body: {
				required: true,
				content: { "application/json": { schema: registration } },
			},
		},
		responses: { 201: agentResponse },
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		const actor = await authorize(c, projectId);
		const input = c.req.valid("json");
		const permissions = await validateGrants(
			projectId,
			actor.organizationId,
			input,
		);
		const { url, name, description, version, skills } = input.card;
		const signal = AbortSignal.any([
			c.req.raw.signal,
			AbortSignal.timeout(3000),
		]);
		const endpoint = await resolveAgentEndpoint(url, signal).catch(
			(error: unknown) => {
				const status = signal.aborted
					? 504
					: isTransientHostResolutionError(error)
						? 503
						: 400;
				throw new HTTPException(status, {
					message: "Could not validate public HTTPS agent endpoint",
				});
			},
		);
		const row = await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`a2a:${projectId}`}))`,
			);
			const total = await tx.$count(
				tables.a2aAgent,
				eq(tables.a2aAgent.projectId, projectId),
			);
			if (total >= MAX_A2A_AGENTS_PER_PROJECT) {
				throw new HTTPException(409, {
					message: "Project agent limit reached",
				});
			}
			const [created] = await tx
				.insert(tables.a2aAgent)
				.values({
					agentId: input.id,
					projectId,
					endpoint: endpoint.href,
					card: { name, description, version, skills },
					...permissions,
				})
				.onConflictDoNothing()
				.returning();
			if (!created) {
				throw new HTTPException(409, {
					message: "Agent ID already registered in this project",
				});
			}
			return created;
		});
		await logAuditEvent({
			...actor,
			action: "a2a_agent.create",
			resourceType: "a2a_agent",
			resourceId: row.id,
			metadata: { resourceName: row.agentId },
		});
		return c.json({ agent: serialize(row) }, 201);
	},
);

a2aAgents.openapi(
	createRoute({
		method: "put",
		path: item,
		request: {
			...mutation,
			body: {
				required: true,
				content: { "application/json": { schema: policy } },
			},
		},
		responses: { 200: agentResponse },
	}),
	async (c) => {
		const { projectId, agentId } = c.req.valid("param");
		const actor = await authorize(c, projectId);
		const permissions = await validateGrants(
			projectId,
			actor.organizationId,
			c.req.valid("json"),
		);
		const [row] = await db
			.update(tables.a2aAgent)
			.set(permissions)
			.where(
				agentWhere(projectId, agentId, c.req.valid("query").registrationId),
			)
			.returning();
		if (!row) {
			throw new HTTPException(404, { message: "Agent not found" });
		}
		await logAuditEvent({
			...actor,
			action: "a2a_agent.update",
			resourceType: "a2a_agent",
			resourceId: row.id,
			metadata: { resourceName: row.agentId },
		});
		return c.json({ agent: serialize(row) });
	},
);

a2aAgents.openapi(
	createRoute({
		method: "delete",
		path: item,
		request: mutation,
		responses: {
			200: {
				description: "Registration removed",
				content: {
					"application/json": { schema: z.object({ deleted: z.boolean() }) },
				},
			},
		},
	}),
	async (c) => {
		const { projectId, agentId } = c.req.valid("param");
		const actor = await authorize(c, projectId);
		const [row] = await db
			.delete(tables.a2aAgent)
			.where(
				agentWhere(projectId, agentId, c.req.valid("query").registrationId),
			)
			.returning();
		if (!row) {
			throw new HTTPException(404, { message: "Agent not found" });
		}
		await logAuditEvent({
			...actor,
			action: "a2a_agent.delete",
			resourceType: "a2a_agent",
			resourceId: row.id,
			metadata: { resourceName: row.agentId },
		});
		return c.json({ deleted: true });
	},
);
