import { Decimal } from "decimal.js";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { isInternalApiOrigin } from "@/lib/api-origin.js";
import { withCreditsMode } from "@/lib/end-user-session.js";
import { parseApiToken } from "@/lib/extract-api-token.js";

import { redisClient } from "@llmgateway/cache";
import {
	APP_OAUTH_OUTPUT_LIMIT,
	APP_OAUTH_PREFIX,
	APP_OAUTH_USAGE_LIMIT,
	claimAppOauthRequest,
	findAppOauthGrant,
} from "@llmgateway/db";
import { getClientIpFromContext } from "@llmgateway/shared/client-ip";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

const requestLimit = bodyLimit({ maxSize: 16 * 1024 });
const chatRequest = z.strictObject({
	model: z.string(),
	messages: z
		.array(
			z.strictObject({
				role: z.enum(["system", "user", "assistant"]),
				content: z.string().min(1),
			}),
		)
		.min(1)
		.max(32),
	max_tokens: z.number().int().positive().max(APP_OAUTH_OUTPUT_LIMIT),
	stream: z.boolean().optional(),
	temperature: z.number().min(0).max(2).optional(),
});

const excludedHeaders = [
	"x-api-key",
	"origin",
	"content-encoding",
	"x-session-id",
	"x-session-affinity",
	"session_id",
	"session-id",
	"x-responses-context-key",
	"x-debug",
	"x-request-id",
];

// App tokens are not API keys. Only a direct, bounded chat request can obtain
// this principal; other handlers and internal adapters never see a usable key.
export const appOauthMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const token = parseApiToken(c);
	if (!token?.startsWith(APP_OAUTH_PREFIX)) {
		return await next();
	}
	if (
		c.req.method !== "POST" ||
		c.req.path !== "/v1/chat/completions" ||
		isInternalApiOrigin(c) ||
		c.req.header("Authorization") !== `Bearer ${token}` ||
		excludedHeaders.some((header) => c.req.raw.headers.has(header)) ||
		c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !==
			"application/json"
	) {
		throw new HTTPException(403, {
			message:
				"This app token only permits direct server-side chat completions.",
		});
	}
	if (
		!process.env.APP_OAUTH_CLIENTS ||
		!/^[\w-]{43}$/.test(token.slice(APP_OAUTH_PREFIX.length))
	) {
		throw new HTTPException(401, {
			message: "Invalid or exhausted app token.",
		});
	}
	const ip = getClientIpFromContext(c) ?? "unknown";
	const bucket = `app_oauth:gateway:${ip}`;
	const result = await redisClient
		.multi()
		.incr(bucket)
		.expire(bucket, 60, "NX")
		.exec();
	if (
		!result ||
		result.some(([error]) => error) ||
		typeof result[0][1] !== "number"
	) {
		throw new HTTPException(503, { message: "App token check unavailable." });
	}
	if (result[0][1] > 120) {
		throw new HTTPException(429, { message: "Too many app token requests." });
	}
	return await requestLimit(c, async () => {
		let body: unknown;
		try {
			body = await c.req.json();
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw new HTTPException(400, { message: "Invalid JSON." });
			}
			throw error;
		}
		const data = chatRequest.safeParse(body);
		const access = await findAppOauthGrant(token);
		if (
			!access ||
			new Decimal(access.apiKey.usage).gte(APP_OAUTH_USAGE_LIMIT)
		) {
			throw new HTTPException(401, {
				message: "Invalid or exhausted app token.",
			});
		}
		if (!data.success || data.data.model !== access.grant.model) {
			throw new HTTPException(403, {
				message: "Request outside authorized app model or text chat scope.",
			});
		}
		if (!(await claimAppOauthRequest(access.apiKey.id))) {
			throw new HTTPException(401, {
				message: "Invalid or exhausted app token.",
			});
		}
		c.set("appGrant", {
			apiKey: access.apiKey,
			project: {
				...withCreditsMode(access.project),
				sharedSessions: null,
			},
		});
		await next();
	});
};
