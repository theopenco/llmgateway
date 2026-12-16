import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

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

export const workloadRoute = new Hono<ServerTypes>();

workloadRoute.post("/token", bodyLimit({ maxSize: 20 * 1024 }), async (c) => {
	c.header("Cache-Control", "no-store");
	if (!process.env.GATEWAY_WORKLOAD_OIDC_BINDINGS) {
		return c.json({ error: "invalid_grant" }, 401);
	}
	if (
		c.req.header("content-encoding") ||
		c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !==
			"application/json"
	) {
		return c.json({ error: "invalid_request" }, 415);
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
		return c.json({ error: "rate_limited" }, 429);
	}
	let body: unknown;
	try {
		body = await c.req.json();
	} catch (error) {
		if (error instanceof SyntaxError) {
			return c.json({ error: "invalid_request" }, 400);
		}
		throw error;
	}
	const request = requestSchema.safeParse(body);
	if (!request.success) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const grant = await exchangeAssertion(
		request.data.binding_id,
		request.data.subject_token,
		ip,
	);
	return grant ? c.json(grant) : c.json({ error: "invalid_grant" }, 401);
});

workloadRoute.post("/revoke", async (c) => {
	c.header("Cache-Control", "no-store");
	const token = parseApiToken(c);
	if (!token || !isWorkloadToken(token)) {
		return c.json({ error: "invalid_token" }, 401);
	}
	await revokeGrant(token);
	return c.body(null, 204);
});
