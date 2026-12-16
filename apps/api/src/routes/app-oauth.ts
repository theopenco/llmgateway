import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { html } from "hono/html";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { apiAuth, redisClient } from "@/auth/config.js";
import { getApiBaseUrl } from "@/lib/api-url.js";
import { tryConsumeRateLimit } from "@/utils/public-rate-limit.js";

import {
	and,
	appAccessTokenHashes,
	appOauthProjects,
	APP_OAUTH_OUTPUT_LIMIT,
	APP_OAUTH_PAGE_SIZE,
	APP_OAUTH_PREFIX,
	APP_OAUTH_REQUESTS,
	APP_OAUTH_SCOPE,
	APP_OAUTH_TTL,
	APP_OAUTH_USAGE_LIMIT,
	cdb,
	eq,
	inArray,
	registeredOauthApp,
	tables,
} from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import { getClientIpFromContext } from "@llmgateway/shared/client-ip";

import { createApiKeyForProject } from "./keys-api.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

const tokenLifetimeMs = APP_OAUTH_TTL * 1000;

export const appOauth = new OpenAPIHono<ServerTypes>();

const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const clientFields = {
	client_id: z.string().min(1).max(64),
	redirect_uri: z.string().min(1).max(1024),
};
const authorize = z.strictObject({
	...clientFields,
	response_type: z.literal("code"),
	state: z.string().regex(/^[!-~]{16,256}$/),
	scope: z.literal(APP_OAUTH_SCOPE),
	code_challenge_method: z.literal("S256"),
	code_challenge: opaque,
	page: z
		.string()
		.regex(/^[1-9]\d{0,5}$/)
		.optional(),
});
const decision = z.strictObject({
	csrf: opaque,
	decision: z.enum(["allow", "deny"]),
	project_id: z.string().max(128).optional(),
});
const exchange = z.strictObject({
	...clientFields,
	grant_type: z.literal("authorization_code"),
	code: opaque,
	code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});
const revoke = z.strictObject({
	client_id: clientFields.client_id,
	token: z.string().min(1).max(128),
	token_type_hint: z.literal("access_token").optional(),
});
const selection = z.object({
	projectId: z.string(),
	organizationId: z.string(),
	membershipId: z.string(),
});
const binding = z.object({
	request: authorize,
	model: z.string(),
	clientName: z.string(),
	userId: z.string(),
});
const pending = binding.extend({
	projects: z.array(selection).max(APP_OAUTH_PAGE_SIZE),
});
const approved = binding.extend({ project: selection });

function uniqueFields(params: URLSearchParams) {
	const fields = Object.fromEntries(params);
	return Object.keys(fields).length === params.size ? fields : null;
}

async function readForm(c: Context<ServerTypes>) {
	return uniqueFields(new URLSearchParams(await c.req.text()));
}

function randomValue() {
	return randomBytes(32).toString("base64url");
}

function oneTimeKey(kind: "consent" | "code", value: string, sessionId = "") {
	return `app_oauth:${kind}:${getApiKeyFingerprint(`app-oauth:${kind}:${sessionId}:${value}`)}`;
}

function stillRegistered(value: z.infer<typeof binding>) {
	const client = registeredOauthApp(
		value.request.client_id,
		value.request.redirect_uri,
	);
	return client?.model === value.model && client.name === value.clientName;
}

appOauth.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	c.header("Pragma", "no-cache");
	c.header(
		"Referrer-Policy",
		c.req.method === "GET" ? "same-origin" : "no-referrer",
	);
	c.header("X-Frame-Options", "DENY");
	c.header("X-Content-Type-Options", "nosniff");
	c.header("Cross-Origin-Opener-Policy", "same-origin");
	if (
		c.req.url.length > 4096 ||
		c.req.header("Authorization") ||
		(c.req.method === "POST" &&
			(new URL(c.req.url).search ||
				c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !==
					"application/x-www-form-urlencoded"))
	) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const ip = getClientIpFromContext(c) ?? "unknown";
	if (
		(await tryConsumeRateLimit(
			`app_oauth:rate:${c.req.method}:${c.req.routePath}:${ip}`,
			30,
			60,
		)) !== "allowed"
	) {
		return c.json({ error: "temporarily_unavailable" }, 429);
	}
	return await next();
});
appOauth.use("*", bodyLimit({ maxSize: 4096 }));

appOauth.use("/authorize", async (c, next) => {
	if (
		c.req.method === "POST" &&
		c.req.header("origin") !== new URL(getApiBaseUrl()).origin
	) {
		return c.json({ error: "access_denied" }, 403);
	}
	const session = await apiAuth.api.getSession({
		headers: c.req.raw.headers,
		query: { disableCookieCache: true },
	});
	if (!session?.user) {
		const dashboard = new URL(
			"/dashboard",
			process.env.UI_URL ??
				(process.env.HOSTED === "true"
					? "https://llmgateway.io"
					: "http://localhost:3002"),
		);
		return await c.html(
			html`<!doctype html>
				<html lang="en">
					<title>Sign in to LLM Gateway</title>
					<p>
						<a
							href="${dashboard.href}"
							target="_blank"
							rel="noopener noreferrer"
							>Sign in to LLM Gateway</a
						>, then reload this page to review the request.
					</p>
				</html>`,
			401,
		);
	}
	c.set("session", session.session);
	c.set("user", session.user);
	return await next();
});

appOauth.get("/authorize", async (c) => {
	const parsed = authorize.safeParse(
		uniqueFields(new URL(c.req.url).searchParams),
	);
	if (!parsed.success) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const request = parsed.data;
	const client = registeredOauthApp(request.client_id, request.redirect_uri);
	if (!client) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const user = c.get("user")!;
	const page = Number(request.page ?? 1);
	const rows = await appOauthProjects(user.id, undefined, page);
	const projects = rows.slice(0, APP_OAUTH_PAGE_SIZE);
	const pageLink = (target: number) => {
		const params = new URLSearchParams(new URL(c.req.url).search);
		params.set("page", String(target));
		return `/app-oauth/authorize?${params}`;
	};
	const csrf = randomValue();
	const consent = pending.parse({
		request,
		model: client.model,
		clientName: client.name,
		userId: user.id,
		projects,
	});
	await redisClient.set(
		oneTimeKey("consent", csrf, c.get("session")!.id),
		JSON.stringify(consent),
		"EX",
		300,
	);
	const nonce = randomValue();
	const destination = new URL(request.redirect_uri).origin;
	c.header(
		"Content-Security-Policy",
		`default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${destination}; style-src 'nonce-${nonce}'`,
	);
	return await c.html(
		html`<!doctype html>
			<html lang="en">
				<head>
					<meta charset="utf-8" />
					<meta name="viewport" content="width=device-width, initial-scale=1" />
					<title>Authorize ${client.name} | LLM Gateway</title>
					<style nonce="${nonce}">
						:root {
							color-scheme: light dark;
							font:
								16px/1.55 system-ui,
								sans-serif;
						}
						body {
							margin: 0;
							padding: 1rem;
							display: grid;
							place-items: center;
							min-height: 90svh;
						}
						main {
							box-sizing: border-box;
							width: min(100%, 32rem);
							min-width: 0;
							border: 1px solid #8886;
							border-radius: 1rem;
							padding: clamp(1rem, 5vw, 2rem);
							overflow-wrap: anywhere;
						}
						h1 {
							font-size: 1.5rem;
							line-height: 1.25;
						}
						small {
							display: block;
						}
						label,
						button {
							font: inherit;
							min-height: 2.75rem;
							padding: 0.5rem 0.75rem;
							border-radius: 0.5rem;
							border: 1px solid #888;
						}
						fieldset {
							min-width: 0;
							border: 0;
							padding: 0;
							margin: 1rem 0 0;
						}
						fieldset div {
							max-height: 15rem;
							overflow-y: auto;
						}
						label {
							display: flex;
							align-items: center;
							gap: 0.75rem;
							margin-top: 0.5rem;
							cursor: pointer;
						}
						label:has(:checked) {
							border-color: #5885ff;
							background: #5885ff12;
						}
						footer {
							display: flex;
							justify-content: flex-end;
							gap: 0.75rem;
							margin-top: 1.5rem;
						}
						button {
							cursor: pointer;
						}
						button[value="allow"] {
							background: #254fc6;
							color: white;
							border-color: transparent;
						}
					</style>
				</head>
				<body>
					<main>
						<strong>LLM Gateway</strong><small>${user.email}</small>
						<h1>Allow ${client.name} to use your project credits?</h1>
						<p>
							Return to <strong>${destination}</strong>. Only approve this
							request if you trust this app.
						</p>
						<p>
							The app can send ${APP_OAUTH_REQUESTS} text chat requests to
							<strong>${client.model}</strong> over ${APP_OAUTH_TTL / 60}
							minutes, up to ${APP_OAUTH_OUTPUT_LIMIT} output tokens each. It
							cannot read past chats or manage your account.
						</p>
						<p>
							Usage bills your organization. The key stops accepting requests
							after USD ${APP_OAUTH_USAGE_LIMIT} in recorded spend. In-flight
							charges can exceed this threshold.
						</p>
						<small
							>Revoke by deleting the OAuth key in the project's API Keys
							page.</small
						>
						<form method="post" action="/app-oauth/authorize">
							<input type="hidden" name="csrf" value="${csrf}" />
							${
								projects.length
									? html`<fieldset>
											<legend>Choose an organization and project</legend>
											<div>
												${projects.map(
													(p) =>
														html`<label
															><input
																type="radio"
																name="project_id"
																value="${p.projectId}"
																required
															/><span
																><bdi>${p.organizationName}</bdi> /
																<bdi>${p.projectName}</bdi
																><small>${p.projectId}</small></span
															></label
														>`,
												)}
											</div>
										</fieldset>`
									: html`<p>
											No eligible projects. Verify your email and use an
											organization you own with credits or hybrid mode.
										</p>`
							}
							${
								page > 1 || rows.length > projects.length
									? html`<nav aria-label="Project pages">
											${page > 1 ? html`<a href="${pageLink(page - 1)}">Previous</a>` : ""}
											Page ${page}
											${rows.length > projects.length ? html`<a href="${pageLink(page + 1)}">Next</a>` : ""}
										</nav>`
									: ""
							}
							<footer>
								<button
									type="submit"
									name="decision"
									value="deny"
									formnovalidate
								>
									Deny</button
								>${projects.length ? html`<button type="submit" name="decision" value="allow">Allow</button>` : ""}
							</footer>
						</form>
					</main>
				</body>
			</html>`,
	);
});

appOauth.post("/authorize", async (c) => {
	const input = decision.safeParse(await readForm(c));
	if (!input.success) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const raw = await redisClient.getdel(
		oneTimeKey("consent", input.data.csrf, c.get("session")!.id),
	);
	const consent = raw && pending.parse(JSON.parse(raw));
	if (
		!consent ||
		consent.userId !== c.get("user")!.id ||
		!stillRegistered(consent)
	) {
		return c.json({ error: "access_denied" }, 403);
	}
	const { projects, ...bound } = consent;
	const callback = new URL(bound.request.redirect_uri);
	callback.searchParams.set("state", bound.request.state);
	if (input.data.decision === "deny") {
		callback.searchParams.set("error", "access_denied");
	} else {
		const project = projects.find((p) => p.projectId === input.data.project_id);
		if (!project || !(await appOauthProjects(bound.userId, project)).length) {
			return c.json({ error: "access_denied" }, 403);
		}
		const code = randomValue();
		await redisClient.set(
			oneTimeKey("code", code),
			JSON.stringify({ ...bound, project }),
			"EX",
			120,
		);
		callback.searchParams.set("code", code);
	}
	return c.redirect(callback.toString(), 303);
});

appOauth.post("/token", async (c) => {
	const input = exchange.safeParse(await readForm(c));
	if (!input.success) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const fields = input.data;
	const raw = await redisClient.getdel(oneTimeKey("code", fields.code));
	const consent = raw && approved.parse(JSON.parse(raw));
	const challenge = createHash("sha256")
		.update(fields.code_verifier)
		.digest("base64url");
	if (
		!consent ||
		fields.client_id !== consent.request.client_id ||
		fields.redirect_uri !== consent.request.redirect_uri ||
		!timingSafeEqual(
			Buffer.from(challenge),
			Buffer.from(consent.request.code_challenge),
		) ||
		!stillRegistered(consent) ||
		!(await appOauthProjects(consent.userId, consent.project)).length
	) {
		return c.json({ error: "invalid_grant" }, 400);
	}
	const token = APP_OAUTH_PREFIX + randomValue();
	const expiresAt = new Date(Date.now() + tokenLifetimeMs);
	try {
		await createApiKeyForProject(
			consent.project.projectId,
			consent.userId,
			{
				description: `OAuth: ${consent.clientName} (${fields.client_id})`,
				usageLimit: APP_OAUTH_USAGE_LIMIT,
				expiresAt,
			},
			{
				appGrant: {
					organizationId: consent.project.organizationId,
					membershipId: consent.project.membershipId,
					accessTokenHash: appAccessTokenHashes(token)[0],
					scope: APP_OAUTH_SCOPE,
					clientId: fields.client_id,
					redirectUri: fields.redirect_uri,
					model: consent.model,
					expiresAt,
					requestsRemaining: APP_OAUTH_REQUESTS,
				},
			},
		);
	} catch (error) {
		if (error instanceof HTTPException && error.status < 500) {
			return c.json({ error: "invalid_grant" }, 400);
		}
		throw error;
	}
	return c.json({
		access_token: token,
		token_type: "Bearer",
		expires_in: APP_OAUTH_TTL,
		scope: APP_OAUTH_SCOPE,
	});
});

appOauth.post("/revoke", async (c) => {
	const input = revoke.safeParse(await readForm(c));
	if (!input.success) {
		return c.json({ error: "invalid_request" }, 400);
	}
	const { client_id, token } = input.data;
	await cdb.transaction(async (tx) => {
		const [grant] = await tx
			.delete(tables.appOauthGrant)
			.where(
				and(
					eq(tables.appOauthGrant.clientId, client_id),
					inArray(
						tables.appOauthGrant.accessTokenHash,
						appAccessTokenHashes(token),
					),
				),
			)
			.returning();
		if (grant) {
			await tx
				.update(tables.apiKey)
				.set({ status: "deleted" })
				.where(
					and(
						eq(tables.apiKey.id, grant.apiKeyId),
						eq(tables.apiKey.tokenHash, grant.keyHash),
						eq(tables.apiKey.projectId, grant.projectId),
						eq(tables.apiKey.createdBy, grant.userId),
					),
				);
		}
	});
	return c.body(null, 200);
});

const errors = {
	400: { description: "Invalid request or grant." },
	413: { description: "Request body too large." },
	429: { description: "Too many requests." },
};
const consentPage = {
	description: "Browser consent page.",
	content: { "text/html": { schema: z.string() } },
};
const form = (schema: typeof decision | typeof exchange | typeof revoke) => ({
	body: {
		required: true,
		content: { "application/x-www-form-urlencoded": { schema } },
	},
});

appOauth.openAPIRegistry.registerPath({
	method: "get",
	path: "/authorize",
	summary: "Review a registered app's chat access in a signed-in browser",
	request: { query: authorize },
	responses: {
		...errors,
		200: consentPage,
		401: { description: "Sign in required." },
	},
});
appOauth.openAPIRegistry.registerPath({
	method: "post",
	path: "/authorize",
	summary: "Submit the same-origin browser consent form",
	request: form(decision),
	responses: {
		...errors,
		303: {
			description: "Registered callback with state and code or access_denied.",
		},
		401: { description: "Sign in required." },
		403: { description: "Invalid origin, consent or project." },
	},
});
appOauth.openAPIRegistry.registerPath({
	method: "post",
	path: "/token",
	summary: "Exchange a single-use app code with S256 PKCE",
	request: form(exchange),
	responses: {
		...errors,
		200: {
			description: "Short-lived chat credential.",
			content: {
				"application/json": {
					schema: z.object({
						access_token: z.string(),
						token_type: z.literal("Bearer"),
						expires_in: z.number().int(),
						scope: z.literal(APP_OAUTH_SCOPE),
					}),
				},
			},
		},
	},
});
appOauth.openAPIRegistry.registerPath({
	method: "post",
	path: "/revoke",
	summary: "Revoke an app token",
	request: form(revoke),
	responses: { ...errors, 200: { description: "Revoked or unknown token." } },
});
