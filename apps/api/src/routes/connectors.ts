import { createHash, randomBytes } from "node:crypto";

import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	completeConnectorAuthorization,
	connectorCallbackQuery,
} from "@/lib/connectors/authorization.js";
import {
	assertConnectorAvailable,
	connectorAvailable,
	shopDomain,
} from "@/lib/connectors/catalogue.js";
import { openConnector, sealConnector } from "@/lib/connectors/crypto.js";
import {
	beginAuthorization,
	credentialsSchema,
} from "@/lib/connectors/oauth.js";
import { executePersistedToolApproval } from "@/lib/connectors/tool-approval.js";
import {
	assertConnectionReady,
	callConnectorTool,
	listConnectorTools,
} from "@/lib/connectors/tools.js";
import { createRoute } from "@/utils/create-route.js";

import { and, db, eq, lt, tables } from "@llmgateway/db";
import {
	loungeConnectorIds,
	loungeConnectors,
} from "@llmgateway/shared/lounge-connectors";

import type { ConnectorCredentials } from "@/lib/connectors/oauth.js";
import type { ServerTypes } from "@/vars.js";

export const connectors = new OpenAPIHono<ServerTypes>();
const connectorId = z.enum(loungeConnectorIds);
const params = z.object({ connectorId });
const ok = {
	description: "Success",
	content: {
		"application/json": { schema: z.object({ success: z.boolean() }) },
	},
};

const errorResponse = {
	description: "Connector request failed",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};
const errorResponses = {
	400: errorResponse,
	401: errorResponse,
	404: errorResponse,
	409: errorResponse,
	502: errorResponse,
	503: errorResponse,
};

connectors.openapi(
	createRoute({
		method: "get",
		path: "/",
		tags: ["Connectors"],
		responses: {
			...errorResponses,
			200: {
				description: "Available Lounge connectors",
				content: {
					"application/json": {
						schema: z.object({
							connectors: z.array(
								z.object({
									id: connectorId,
									name: z.string(),
									description: z.string(),
									available: z.boolean(),
									connected: z.boolean(),
									enabled: z.boolean(),
								}),
							),
						}),
					},
				},
			},
		},
	}),
	async (c) => {
		const connections = await db.query.loungeConnection.findMany({
			where: { userId: c.get("user")!.id },
			columns: { connectorId: true, enabled: true },
		});
		return c.json(
			{
				connectors: loungeConnectorIds.map((id) => {
					const connection = connections.find(
						(entry) => entry.connectorId === id,
					);
					const available = connectorAvailable(id);
					return {
						id,
						...loungeConnectors[id],
						available,
						connected: Boolean(connection),
						enabled: available && (connection?.enabled ?? false),
					};
				}),
			},
			200,
		);
	},
);

connectors.openapi(
	createRoute({
		method: "post",
		path: "/{connectorId}/authorize",
		tags: ["Connectors"],
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z
							.object({
								shop: z.string().max(255).optional(),
								platform: z.literal("ios").optional(),
								returnTo: z
									.string()
									.max(2048)
									.regex(/^\/(?!\/)/)
									.refine(
										(path) =>
											!path.includes("\\") &&
											new URL(path, "https://lounge.invalid").origin ===
												"https://lounge.invalid",
									)
									.optional(),
							})
							.strict(),
					},
				},
			},
		},
		responses: {
			...errorResponses,
			200: {
				description: "OAuth consent URL",
				content: {
					"application/json": { schema: z.object({ url: z.string() }) },
				},
			},
		},
	}),
	async (c) => {
		const { connectorId: id } = c.req.valid("param");
		assertConnectorAvailable(id);
		const userId = c.get("user")!.id;
		const state = randomBytes(32).toString("base64url");
		const stateHash = createHash("sha256").update(state).digest("hex");
		const existing = await db.query.loungeConnection.findFirst({
			where: { userId, connectorId: id },
		});
		const previous = existing
			? credentialsSchema.parse(openConnector(existing.credentials, userId, id))
			: undefined;
		const credentials: ConnectorCredentials = {
			client: previous?.client,
			returnTo: c.req.valid("json").returnTo,
			platform: c.req.valid("json").platform,
		};
		if (id === "shopify") {
			credentials.shop = shopDomain(
				c.req.valid("json").shop || previous?.shop || "",
			);
		}
		const url = await beginAuthorization(id, state, credentials);
		await db
			.delete(tables.loungeConnectorAuthorization)
			.where(lt(tables.loungeConnectorAuthorization.expiresAt, new Date()));
		await db.insert(tables.loungeConnectorAuthorization).values({
			id: stateHash,
			userId,
			sessionId: c.get("session")!.id,
			connectorId: id,
			credentials: sealConnector(credentials, userId, stateHash),
			expiresAt: new Date(Date.now() + 600_000),
		});
		c.header("Cache-Control", "no-store");
		return c.json({ url }, 200);
	},
);

connectors.openapi(
	createRoute({
		method: "get",
		path: "/{connectorId}/callback",
		tags: ["Connectors"],
		request: {
			params,
			query: connectorCallbackQuery,
		},
		responses: {
			...errorResponses,
			302: { description: "Return to The Lounge" },
		},
	}),
	async (c) => {
		const { connectorId: id } = c.req.valid("param");
		if (!connectorAvailable(id)) {
			throw new HTTPException(404, {
				message: "This connector is not configured yet",
			});
		}
		const result = await completeConnectorAuthorization({
			id,
			userId: c.get("user")!.id,
			sessionId: c.get("session")!.id,
			query: new URL(c.req.url).searchParams,
		});
		const returnUrl = new URL(
			result.returnTo ?? "/",
			process.env.PLAYGROUND_URL ?? "http://localhost:3003",
		);
		returnUrl.searchParams.set("connector", id);
		returnUrl.searchParams.set("connector_status", result.status);
		c.header("Cache-Control", "no-store");
		c.header("Referrer-Policy", "no-referrer");
		return c.redirect(returnUrl.toString(), 302);
	},
);

connectors.openapi(
	createRoute({
		method: "post",
		path: "/{connectorId}/complete",
		tags: ["Connectors"],
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z
							.object({ callbackQuery: z.string().min(1).max(16_384) })
							.strict(),
					},
				},
			},
		},
		responses: {
			...errorResponses,
			200: {
				description: "Native connector authorization result",
				content: {
					"application/json": {
						schema: z.object({
							status: z.enum(["connected", "cancelled", "failed"]),
						}),
					},
				},
			},
		},
	}),
	async (c) => {
		const result = await completeConnectorAuthorization({
			id: c.req.valid("param").connectorId,
			userId: c.get("user")!.id,
			sessionId: c.get("session")!.id,
			query: new URLSearchParams(c.req.valid("json").callbackQuery),
			platform: "ios",
		});
		c.header("Cache-Control", "no-store");
		return c.json({ status: result.status }, 200);
	},
);

connectors.openapi(
	createRoute({
		method: "patch",
		path: "/{connectorId}",
		tags: ["Connectors"],
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z.object({ enabled: z.boolean() }).strict(),
					},
				},
			},
		},
		responses: { ...errorResponses, 200: ok },
	}),
	async (c) => {
		if (c.req.valid("json").enabled) {
			assertConnectorAvailable(c.req.valid("param").connectorId);
		}
		const rows = await db
			.update(tables.loungeConnection)
			.set(c.req.valid("json"))
			.where(
				and(
					eq(tables.loungeConnection.userId, c.get("user")!.id),
					eq(
						tables.loungeConnection.connectorId,
						c.req.valid("param").connectorId,
					),
				),
			)
			.returning({ id: tables.loungeConnection.id });
		if (!rows.length) {
			throw new HTTPException(404, { message: "Connector is not connected" });
		}
		return c.json({ success: true }, 200);
	},
);

connectors.openapi(
	createRoute({
		method: "delete",
		path: "/{connectorId}",
		tags: ["Connectors"],
		request: { params },
		responses: { ...errorResponses, 200: ok },
	}),
	async (c) => {
		const userId = c.get("user")!.id;
		const id = c.req.valid("param").connectorId;
		await db.transaction(async (tx) => {
			await tx
				.delete(tables.loungeConnection)
				.where(
					and(
						eq(tables.loungeConnection.userId, userId),
						eq(tables.loungeConnection.connectorId, id),
					),
				);
			await tx
				.delete(tables.loungeConnectorAuthorization)
				.where(
					and(
						eq(tables.loungeConnectorAuthorization.userId, userId),
						eq(tables.loungeConnectorAuthorization.connectorId, id),
					),
				);
		});
		return c.json({ success: true }, 200);
	},
);

connectors.openapi(
	createRoute({
		method: "post",
		path: "/tools",
		tags: ["Connectors"],
		request: {
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z
							.object({
								connectors: z.array(connectorId).max(loungeConnectorIds.length),
							})
							.strict(),
					},
				},
			},
		},
		responses: {
			...errorResponses,
			200: {
				description: "Tools for the selected connections",
				content: {
					"application/json": {
						schema: z.object({
							tools: z.array(
								z.object({
									connectorId,
									name: z.string(),
									description: z.string(),
									inputSchema: z.record(z.string(), z.unknown()),
								}),
							),
						}),
					},
				},
			},
		},
	}),
	async (c) =>
		c.json(
			{
				tools: await listConnectorTools(c.get("user")!.id, [
					...new Set(c.req.valid("json").connectors),
				]),
			},
			200,
		),
);

connectors.openapi(
	createRoute({
		method: "post",
		path: "/{connectorId}/tools/{toolName}",
		tags: ["Connectors"],
		request: {
			params: params.extend({
				toolName: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
			}),
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z
							.object({ input: z.record(z.string(), z.unknown()) })
							.strict(),
					},
				},
			},
		},
		responses: {
			...errorResponses,
			200: {
				description: "Connector tool result",
				content: {
					"application/json": {
						schema: z.object({
							result: z.string(),
							tools: z.string().optional(),
						}),
					},
				},
			},
		},
	}),
	async (c) => {
		const { connectorId: id, toolName } = c.req.valid("param");
		const messageId = c.req.header("x-tool-message-id");
		const toolCallId = c.req.header("x-tool-call-id");
		const approved = c.req.header("x-tool-approved");
		if (messageId || toolCallId || approved !== undefined) {
			if (
				!messageId ||
				!toolCallId ||
				!["true", "false"].includes(approved ?? "")
			) {
				throw new HTTPException(400, {
					message:
						"A saved message, tool call, and approval decision are required",
				});
			}
			const result = await executePersistedToolApproval({
				chatId: c.req.header("x-tool-chat-id"),
				userId: c.get("user")!.id,
				messageId,
				toolCallId,
				connectorId: id,
				toolName,
				input: c.req.valid("json").input,
				approved: approved === "true",
				ready: () => assertConnectionReady(c.get("user")!.id, id),
				execute: () =>
					callConnectorTool(
						c.get("user")!.id,
						id,
						toolName,
						c.req.valid("json").input,
					),
			});
			return c.json(result, 200);
		}

		return c.json(
			{
				result: JSON.stringify(
					await callConnectorTool(
						c.get("user")!.id,
						id,
						toolName,
						c.req.valid("json").input,
					),
				),
			},
			200,
		);
	},
);
