import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { createRoute } from "@/utils/create-route.js";

import { and, db, eq, sql, tables } from "@llmgateway/db";
import {
	MAX_MCP_SERVERS,
	mcpCredentialScope,
	mcpServerAlias,
	mcpServerUrl,
	mcpToolGrants,
} from "@llmgateway/shared";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";
import { encryptProviderKey } from "@llmgateway/shared/provider-key-crypto";
import { assertSafeResolvedUserUrl } from "@llmgateway/shared/url-safety-node";

import type { ServerTypes } from "@/vars.js";
import type { McpToolGrants } from "@llmgateway/shared";

export const mcpServers = new OpenAPIHono<ServerTypes>();
const org = z.object({ organizationId: z.string().min(1).max(128) });
const params = org.extend({ alias: mcpServerAlias });
const config = z.strictObject({
	url: z.string().min(1).max(2048),
	enabled: z.boolean().default(false),
	grants: mcpToolGrants,
});
const write = config.extend({
	bearerToken: z
		.string()
		.min(1)
		.max(4096)
		.regex(/^[A-Za-z0-9._~+/-]+=*$/)
		.optional(),
});
const listed = config.extend({
	alias: mcpServerAlias,
	hasBearerToken: z.boolean(),
});
const ok = {
	description: "Registry updated",
	content: {
		"application/json": { schema: z.object({ success: z.boolean() }) },
	},
};

async function requireAdmin(
	userId: string,
	organizationId: string,
	client: Pick<typeof db, "query"> = db,
) {
	const member = await client.query.userOrganization.findFirst({
		where: { userId, organizationId },
		columns: { role: true },
		with: {
			organization: {
				columns: { kind: true, status: true, riskFlagged: true },
			},
		},
	});
	const organization = member?.organization;
	if (
		!isOrganizationAdmin(member?.role) ||
		organization?.kind !== "default" ||
		organization.status !== "active" ||
		organization.riskFlagged
	) {
		throw new HTTPException(403, {
			message: "Organization owner or admin required.",
		});
	}
}

async function validateGrants(
	client: Pick<typeof db, "query">,
	organizationId: string,
	grants: McpToolGrants,
) {
	const projectIds = [...new Set(grants.map((grant) => grant.projectId))];
	const keyIds = grants.flatMap((grant) =>
		grant.apiKeyId ? [grant.apiKeyId] : [],
	);
	const teamIds = grants.flatMap((grant) =>
		grant.teamId ? [grant.teamId] : [],
	);
	const projects = await client.query.project.findMany({
		where: { organizationId, status: "active", id: { in: projectIds } },
		columns: { id: true },
	});
	const keys = keyIds.length
		? await client.query.apiKey.findMany({
				where: {
					id: { in: keyIds },
					projectId: { in: projectIds },
					status: "active",
					keyType: "user",
					kind: "regular",
				},
				columns: { id: true, projectId: true, expiresAt: true },
			})
		: [];
	const teams = teamIds.length
		? await client.query.organizationTeamProject.findMany({
				where: {
					teamId: { in: teamIds },
					projectId: { in: projectIds },
					team: { organizationId },
				},
				columns: { teamId: true, projectId: true },
			})
		: [];
	if (
		projects.length !== projectIds.length ||
		grants.some(
			(grant) =>
				(grant.apiKeyId &&
					!keys.some(
						(key) =>
							key.id === grant.apiKeyId &&
							key.projectId === grant.projectId &&
							(!key.expiresAt || key.expiresAt > new Date()),
					)) ||
				(grant.teamId &&
					!teams.some(
						(team) =>
							team.teamId === grant.teamId &&
							team.projectId === grant.projectId,
					)),
		)
	) {
		throw new HTTPException(400, {
			message:
				"Every grant must reference an active project and its own teams and keys.",
		});
	}
}

async function validatedUrl(value: string, requestSignal: AbortSignal) {
	const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(3000)]);
	try {
		signal.throwIfAborted();
		const url = mcpServerUrl(value).href;
		await Promise.race([
			assertSafeResolvedUserUrl(url),
			new Promise<never>((_, reject) =>
				signal.addEventListener(
					"abort",
					() => reject(new Error("MCP URL validation cancelled")),
					{ once: true },
				),
			),
		]);
		return url;
	} catch {
		throw new HTTPException(400, {
			message:
				"Use a public HTTPS MCP endpoint without credentials, query or fragment.",
		});
	}
}

mcpServers.openapi(
	createRoute({
		method: "get",
		path: "/{organizationId}",
		tags: ["MCP servers"],
		request: { params: org },
		responses: {
			200: {
				description: "Registered MCP servers",
				content: {
					"application/json": {
						schema: z.object({ servers: z.array(listed) }),
					},
				},
			},
		},
	}),
	async (c) => {
		const { organizationId } = c.req.valid("param");
		await requireAdmin(c.get("user")!.id, organizationId);
		const rows = await db.query.mcpServer.findMany({
			where: { organizationId },
			orderBy: { alias: "asc" },
			limit: MAX_MCP_SERVERS,
			columns: {
				alias: true,
				url: true,
				enabled: true,
				grants: true,
				bearerCiphertext: true,
			},
		});
		c.header("Cache-Control", "no-store");
		return c.json(
			{
				servers: rows.map(({ bearerCiphertext, ...server }) => ({
					...server,
					hasBearerToken: bearerCiphertext !== null,
				})),
			},
			200,
		);
	},
);

mcpServers.openapi(
	createRoute({
		method: "put",
		path: "/{organizationId}/{alias}",
		tags: ["MCP servers"],
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: write } },
			},
		},
		responses: { 200: ok },
	}),
	async (c) => {
		const { organizationId, alias } = c.req.valid("param");
		const userId = c.get("user")!.id;
		await requireAdmin(userId, organizationId);
		const { url: input, enabled, grants, bearerToken } = c.req.valid("json");
		const url = await validatedUrl(input, c.req.raw.signal);
		const bearerCiphertext = bearerToken
			? encryptProviderKey(
					bearerToken,
					mcpCredentialScope(alias, url),
					organizationId,
				)
			: null;
		await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`mcp-servers:${organizationId}`}))`,
			);
			await requireAdmin(userId, organizationId, tx);
			const servers = await tx.query.mcpServer.findMany({
				where: { organizationId },
				columns: { alias: true },
				limit: MAX_MCP_SERVERS,
			});
			if (
				servers.length === MAX_MCP_SERVERS &&
				!servers.some((server) => server.alias === alias)
			) {
				throw new HTTPException(409, {
					message: `At most ${MAX_MCP_SERVERS} MCP servers per organization.`,
				});
			}
			await validateGrants(tx, organizationId, grants);
			const settings = { url, enabled, grants, bearerCiphertext };
			await tx
				.insert(tables.mcpServer)
				.values({ organizationId, alias, ...settings })
				.onConflictDoUpdate({
					target: [tables.mcpServer.organizationId, tables.mcpServer.alias],
					set: { ...settings, updatedAt: new Date() },
				});
		});
		return c.json({ success: true }, 200);
	},
);

mcpServers.openapi(
	createRoute({
		method: "delete",
		path: "/{organizationId}/{alias}",
		tags: ["MCP servers"],
		request: { params },
		responses: { 200: ok },
	}),
	async (c) => {
		const { organizationId, alias } = c.req.valid("param");
		await requireAdmin(c.get("user")!.id, organizationId);
		await db
			.delete(tables.mcpServer)
			.where(
				and(
					eq(tables.mcpServer.organizationId, organizationId),
					eq(tables.mcpServer.alias, alias),
				),
			);
		return c.json({ success: true }, 200);
	},
);
