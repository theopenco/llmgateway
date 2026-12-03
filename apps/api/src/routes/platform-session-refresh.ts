import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { endUserSessionAuth } from "@/lib/end-user-session-auth.js";
import { createRoute } from "@/utils/create-route.js";

import { and, db, eq, shortid, tables } from "@llmgateway/db";
import { hashTokenForStorage } from "@llmgateway/shared/api-key-hash";

import type { ServerTypes } from "@/vars.js";

/**
 * LLM SDK — rotate an end-user session token. Authenticated with the
 * current (still-valid) ephemeral token. Replaces the token on the same session
 * row, so scope, spend limits and usage booked for requests made with the old
 * token keep applying, and the old token can't be replayed. The browser client
 * calls this automatically shortly before expiry.
 */
export const platformSessionRefresh = new OpenAPIHono<ServerTypes>();

const EPHEMERAL_PREFIX = "es_";
const DEFAULT_TTL_SECONDS = 15 * 60;

platformSessionRefresh.use("*", endUserSessionAuth);

const refresh = createRoute({
	method: "post",
	path: "/refresh",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						sessionToken: z.string(),
						walletId: z.string(),
						expiresAt: z.string(),
					}),
				},
			},
			description: "A rotated session token bound to the same wallet.",
		},
	},
});

platformSessionRefresh.openapi(refresh, async (c) => {
	const session = c.get("endUserSession");
	if (!session) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const ttlMs = DEFAULT_TTL_SECONDS * 1000;
	const expiresAt = new Date(Date.now() + ttlMs);
	const token = EPHEMERAL_PREFIX + shortid(40);

	// Compare-and-swap on the presented token so one token rotates into exactly
	// one successor.
	const [rotated] = await db
		.update(tables.endUserSession)
		.set({ ...hashTokenForStorage(token), expiresAt })
		.where(
			and(
				eq(tables.endUserSession.id, session.sessionId),
				eq(tables.endUserSession.tokenHash, session.tokenHash),
				eq(tables.endUserSession.status, "active"),
			),
		)
		.returning();
	if (!rotated) {
		throw new HTTPException(401, {
			message: "Session token was already rotated",
		});
	}

	return c.json({
		sessionToken: token,
		walletId: rotated.walletId,
		expiresAt: rotated.expiresAt.toISOString(),
	});
});

export default platformSessionRefresh;
