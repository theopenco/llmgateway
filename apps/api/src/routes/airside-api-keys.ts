import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	requireCompanyOwnership,
	requireUser,
	requireVerifiedUser,
} from "@/lib/airside-access.js";
import {
	AIRSIDE_KEYS_OWNERS_ONLY,
	airsideKeyAccessSchema,
	airsideKeySchema,
	createAirsideKey,
	listAirsideKeys,
	MAX_AIRSIDE_API_KEYS,
	revokeAirsideKey,
} from "@/lib/airside-api-keys.js";
import { createRoute } from "@/utils/create-route.js";

import { db } from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

/** Console side of the public Airside API: a company's owners manage its keys. */
export const airsideApiKeys = new OpenAPIHono<ServerTypes>();

const listKeys = createRoute({
	method: "get",
	path: "/companies/{id}/api-keys",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeys: z.array(airsideKeySchema),
						limit: z.number().int(),
					}),
				},
			},
			description: "The company's API keys that are not revoked. Owners only.",
		},
	},
});

airsideApiKeys.openapi(listKeys, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyOwnership(user.id, id, AIRSIDE_KEYS_OWNERS_ONLY);
	return c.json({
		apiKeys: await listAirsideKeys(id),
		limit: MAX_AIRSIDE_API_KEYS,
	});
});

const createKey = createRoute({
	method: "post",
	path: "/companies/{id}/api-keys",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							name: z.string().trim().min(1).max(100),
							access: airsideKeyAccessSchema,
							expiresAt: z
								.string()
								.datetime()
								.refine((value) => new Date(value) > new Date(), {
									message: "The expiry must be in the future.",
								})
								.nullish(),
						})
						.strict(),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ id: z.string(), token: z.string() }),
				},
			},
			description: "The new key. The token is shown only here.",
		},
	},
});

airsideApiKeys.openapi(createKey, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { name, access, expiresAt } = c.req.valid("json");
	await requireCompanyOwnership(user.id, id, AIRSIDE_KEYS_OWNERS_ONLY);
	const claim = await db.query.providerClaim.findFirst({
		where: { providerCompanyId: { eq: id }, status: { eq: "active" } },
		columns: { id: true },
	});
	if (!claim) {
		throw new HTTPException(409, {
			message: "API keys need an approved provider.",
		});
	}
	const { row, token } = await createAirsideKey({
		providerCompanyId: id,
		userId: user.id,
		name,
		access,
		expiresAt: expiresAt ? new Date(expiresAt) : null,
	});
	c.header("Cache-Control", "no-store");
	return c.json({ id: row.id, token }, 201);
});

const revokeKey = createRoute({
	method: "delete",
	path: "/companies/{id}/api-keys/{keyId}",
	request: { params: z.object({ id: z.string(), keyId: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ revoked: z.literal(true) }),
				},
			},
			description: "The key no longer works.",
		},
	},
});

airsideApiKeys.openapi(revokeKey, async (c) => {
	const user = requireUser(c.get("user"));
	const { id, keyId } = c.req.valid("param");
	await requireCompanyOwnership(user.id, id, AIRSIDE_KEYS_OWNERS_ONLY);
	if (!(await revokeAirsideKey(id, keyId, user.id))) {
		throw new HTTPException(404, { message: "API key not found" });
	}
	return c.json({ revoked: true as const });
});
