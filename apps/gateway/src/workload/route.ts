import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { renderGatewayError } from "@/lib/error-response.js";
import { standardErrorResponses } from "@/lib/error-schemas.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";

import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";

import { WORKLOAD_TOKEN_PREFIX, workloadContext } from "./context.js";
import {
	exchangeAssertion,
	isWorkloadToken,
	resolveGrant,
	revokeGrant,
	MAX_TTL,
} from "./grant.js";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

// Deny by default, including stored Responses, long-lived jobs and realtime.
const inferencePaths = new Set([
	"/v1/chat/completions",
	"/v1/messages",
	"/v1/embeddings",
	"/v1/ocr",
	"/v1/rerank",
	"/v1/search",
	"/v1/images/generations",
	"/v1/images/edits",
	"/v1/audio/speech",
	"/v1/audio/transcriptions",
	"/v1/decisions",
	"/v1/systemone",
	...[1, 2, 3, 4].map((version) => `/v${version}/ai/language-model`),
]);

export const workloadAuth: MiddlewareHandler<ServerTypes> = async (c, next) => {
	if (!process.env.GATEWAY_WORKLOAD_OIDC_BINDINGS) {
		return await next();
	}
	const token = parseApiToken(c);
	if (!token?.startsWith(WORKLOAD_TOKEN_PREFIX)) {
		// An in-process forward must never inherit another request's principal.
		return workloadContext.getStore()
			? await workloadContext.exit(next)
			: await next();
	}
	const principal =
		c.req.method === "POST" && inferencePaths.has(c.req.path)
			? await resolveGrant(token)
			: undefined;
	if (!principal) {
		throw new HTTPException(401, { message: "Invalid workload credential" });
	}
	return await workloadContext.run(principal, next);
};

const requestSchema = z.strictObject({
	binding_id: z.string().min(1).max(128),
	subject_token: z
		.string()
		.min(1)
		.max(16 * 1024),
});

export const workloadRoute = new OpenAPIHono<ServerTypes>();

const errors = standardErrorResponses();

// Keep size and rate checks ahead of JSON parsing and never echo validation input.
workloadRoute.openAPIRegistry.registerPath({
	method: "post",
	path: "/token",
	operationId: "exchangeWorkloadToken",
	summary: "Exchange a single-use OIDC assertion for an inference token",
	description:
		"Requires an operator-configured binding. Send uncompressed JSON, at most 20 KiB. Limited to 60 attempts per client IP per minute.",
	security: [],
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: requestSchema } },
		},
	},
	responses: {
		200: {
			description: "Short-lived inference credential",
			content: {
				"application/json": {
					schema: z.object({
						access_token: z.string(),
						token_type: z.literal("Bearer"),
						expires_in: z.number().int().min(1).max(MAX_TTL),
					}),
				},
			},
		},
		400: errors[400],
		401: {
			...errors[401],
			description: "Exchange disabled or assertion rejected",
		},
		403: { ...errors[403], description: "Client IP not allowed" },
		413: errors[413],
		415: errors[415],
		429: {
			...errors[429],
			headers: { "Retry-After": errors[429].headers["Retry-After"] },
		},
		500: errors[500],
		503: errors[503],
	},
});

workloadRoute.openAPIRegistry.registerPath({
	method: "post",
	path: "/revoke",
	operationId: "revokeWorkloadToken",
	summary: "Revoke the supplied workload bearer token",
	security: [{ bearerAuth: [] }],
	responses: {
		204: { description: "Token revoked or already absent" },
		401: { ...errors[401], description: "Expected a workload token" },
		500: errors[500],
	},
});

workloadRoute.post(
	"/token",
	bodyLimit({
		maxSize: 20 * 1024,
		onError: (c) => renderGatewayError(c, 413, "Request exceeds 20 KiB"),
	}),
	async (c) => {
		c.header("Cache-Control", "no-store");
		if (!process.env.GATEWAY_WORKLOAD_OIDC_BINDINGS) {
			return renderGatewayError(
				c,
				401,
				"Invalid workload assertion",
				"invalid_grant",
			);
		}
		if (
			c.req.header("content-encoding") ||
			c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !==
				"application/json"
		) {
			return renderGatewayError(c, 415, "Expected uncompressed JSON");
		}
		const ip = getClientIpFromRequest(c);
		const window = await checkAndAddSlidingWindow(
			`workload:rpm:${getApiKeyFingerprint(`workload:ip:${ip ?? "unknown"}`)}`,
			60,
			60,
			Date.now(),
			randomUUID(),
		);
		if (!window.allowed) {
			c.header("Retry-After", String(window.retryAfter));
			return renderGatewayError(c, 429, "Exchange rate exceeded");
		}
		let body: unknown;
		try {
			body = await c.req.json();
		} catch (error) {
			if (error instanceof SyntaxError) {
				return renderGatewayError(c, 400, "Invalid JSON");
			}
			throw error;
		}
		const request = requestSchema.safeParse(body);
		if (!request.success) {
			return renderGatewayError(c, 400, "Invalid exchange request");
		}
		const grant = await exchangeAssertion(
			request.data.binding_id,
			request.data.subject_token,
			ip,
		);
		return grant
			? c.json(grant)
			: renderGatewayError(
					c,
					401,
					"Invalid workload assertion",
					"invalid_grant",
				);
	},
);

workloadRoute.post("/revoke", async (c) => {
	c.header("Cache-Control", "no-store");
	const token = parseApiToken(c);
	if (!token || !isWorkloadToken(token)) {
		return renderGatewayError(
			c,
			401,
			"Expected a workload token",
			"invalid_token",
		);
	}
	await revokeGrant(token);
	return c.body(null, 204);
});
