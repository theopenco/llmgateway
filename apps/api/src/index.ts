// eslint-disable-next-line import/order
import "dotenv/config";

import { swaggerUI } from "@hono/swagger-ui";
import { OpenAPIHono } from "@hono/zod-openapi";
import { APICallError, ToolChoiceViolationError } from "ai";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { airsideApiErrorResponse } from "@/lib/airside-api-middleware.js";
import {
	AdminOnlyHTTPException,
	errorClass,
	loggableError,
	withoutAddresses,
} from "@/lib/log-safe.js";
import { createRoute } from "@/utils/create-route.js";

import { withRefusedUrlContext } from "@llmgateway/actions";
import { db } from "@llmgateway/db";
import {
	createHonoRequestLogger,
	createRequestLifecycleMiddleware,
} from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import { getAppVersion, HealthChecker } from "@llmgateway/shared";
import {
	getClientIpFromContext,
	getClientIpHeaderName,
} from "@llmgateway/shared/client-ip";
import { SIGN_IN_CHALLENGE_HEADER } from "@llmgateway/shared/sign-in-challenge";

import { redisClient } from "./auth/config.js";
import { authHandler } from "./auth/handler.js";
import { EmailNotVerifiedError } from "./lib/unverified-account-gate.js";
import { requestBodyMiddleware } from "./middleware/request-body.js";
import { tracingMiddleware } from "./middleware/tracing.js";
import { mountAirsideMcp } from "./routes/airside-mcp.js";
import { beacon } from "./routes/beacon.js";
import { channelCommands } from "./routes/channel-commands.js";
import { cliSkills } from "./routes/cli-skills.js";
import { emailChange } from "./routes/email-change.js";
import { routes } from "./routes/index.js";
import { internalModels } from "./routes/internal-models.js";
import { mcp } from "./routes/mcp.js";
import { nativeConnectorCallback } from "./routes/native-connector-callback.js";
import { platformConnect } from "./routes/platform-connect.js";
import { platformCustomers } from "./routes/platform-customers.js";
import { platformSessionRefresh } from "./routes/platform-session-refresh.js";
import { platformSessions } from "./routes/platform-sessions.js";
import { platformWallet } from "./routes/platform-wallet.js";
import { platformWebhooks } from "./routes/platform-webhooks.js";
import { publicAbuseReport } from "./routes/public-abuse-report.js";
import { publicApps } from "./routes/public-apps.js";
import { publicBadges } from "./routes/public-badges.js";
import { publicBanner } from "./routes/public-banner.js";
import { publicChatShares } from "./routes/public-chat-shares.js";
import { publicChatSupport } from "./routes/public-chat-support.js";
import { publicCliAuth } from "./routes/public-cli-auth.js";
import { publicConfig } from "./routes/public-config.js";
import { publicContact } from "./routes/public-contact.js";
import { publicDiscounts } from "./routes/public-discounts.js";
import { publicEscape } from "./routes/public-escape.js";
import { publicGrowthResend } from "./routes/public-growth-resend.js";
import { publicLeaderboard } from "./routes/public-leaderboard.js";
import { publicLoungeLeaderboard } from "./routes/public-lounge-leaderboard.js";
import { publicModelRatings } from "./routes/public-model-ratings.js";
import { publicModelStats } from "./routes/public-model-stats.js";
import { publicModelSurvey } from "./routes/public-model-survey.js";
import { publicNewsletter } from "./routes/public-newsletter.js";
import { publicProfile } from "./routes/public-profile.js";
import { publicProvidersStats } from "./routes/public-providers-stats.js";
import { publicProvidersStatus } from "./routes/public-providers-status.js";
import { publicUnsubscribe } from "./routes/public-unsubscribe.js";
import { publicUsageReport } from "./routes/public-usage-report.js";
import { referral } from "./routes/referral.js";
import { scim } from "./routes/scim.js";
import { v1Airside } from "./routes/v1-airside.js";
import { v1Master } from "./routes/v1-master.js";
import { stripeRoutes } from "./stripe.js";

import type { ServerTypes } from "./vars.js";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export const config = {
	servers: [
		{
			url: "https://internal.llmgateway.io",
		},
		{
			url: "http://localhost:4002",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "LLM Gateway Platform API",
		description:
			"Internal platform API for the LLM Gateway dashboard (user, organization, billing and analytics management). The public LLM inference API is documented at https://api.llmgateway.io/openapi.json.",
	},
};

export const app = new OpenAPIHono<ServerTypes>();

const honoRequestLogger = createHonoRequestLogger({ service: "api" });

const requestLifecycleMiddleware = createRequestLifecycleMiddleware({
	serviceName: "llmgateway-api-lifecycle",
});

// Add tracing middleware first so instrumentation stays active for downstream handlers
app.use("*", tracingMiddleware);
app.use("*", requestLifecycleMiddleware);
app.use("*", honoRequestLogger);

const corsAllowList = process.env.ORIGIN_URLS?.split(",") ?? [
	"http://localhost:3002",
	"http://localhost:3003",
	"http://localhost:3004",
	"http://localhost:3005",
	"http://localhost:3006",
	"http://localhost:3007",
];

// LLM SDK endpoints are called cross-origin from arbitrary developer
// frontends with a bearer session token (no cookies), so they reflect the
// request origin. The per-project `allowedOrigins` allowlist is enforced
// server-side in the end-user session middleware / gateway handler.
const EMBEDDABLE_CORS_PREFIXES = ["/v1/wallet", "/v1/sessions", "/v1/config"];

app.use(
	"*",
	cors({
		origin: (origin, c) => {
			if (!origin) {
				return corsAllowList[0];
			}
			if (corsAllowList.includes(origin)) {
				return origin;
			}
			if (EMBEDDABLE_CORS_PREFIXES.some((p) => c.req.path.startsWith(p))) {
				return origin;
			}
			return corsAllowList[0];
		},
		allowHeaders: [
			"Content-Type",
			"Authorization",
			"Cache-Control",
			"x-api-key",
			SIGN_IN_CHALLENGE_HEADER,
		],
		allowMethods: ["POST", "GET", "OPTIONS", "PUT", "PATCH", "DELETE"],
		exposeHeaders: ["Content-Length"],
		maxAge: 600,
		credentials: true,
	}),
);

app.use("*", requestBodyMiddleware);
app.use("*", (c, next) => withRefusedUrlContext({ route: c.req.path }, next));

app.onError((error, c) => {
	if (/^\/v1\/airside(\/|$)/.test(c.req.path)) {
		return airsideApiErrorResponse(error, c);
	}

	if (error instanceof HTTPException) {
		const status = error.status;

		if (status >= 500) {
			logger.error(
				"HTTPException",
				error instanceof AdminOnlyHTTPException
					? { status, error: errorClass(error) }
					: error,
			);
		}

		return c.json(
			{
				error: true,
				status,
				message: error.message || "An error occurred",
				...(error instanceof EmailNotVerifiedError && { code: error.code }),
				...(error.res ? { details: error.res } : {}),
			},
			status,
		);
	}

	// Upstream gateway call failures from the AI SDK (e.g. skill generation,
	// memory extraction). 4xx statuses are expected user-facing conditions
	// (insufficient credits, rate limits), not backend bugs — forward them to
	// the client instead of logging an internal error.
	if (APICallError.isInstance(error)) {
		const status = error.statusCode;
		if (status && status >= 400 && status < 500) {
			logger.warn("Upstream gateway client error", {
				status,
				message: error.message,
				path: withoutAddresses(c.req.path),
				method: c.req.method,
			});
			return c.json(
				{
					error: true,
					status,
					message: error.message,
					...(error.data !== undefined ? { details: error.data } : {}),
				},
				status as ContentfulStatusCode,
			);
		}
		logger.error("Upstream gateway error", error, {
			status,
			path: withoutAddresses(c.req.path),
			method: c.req.method,
		});
		return c.json(
			{
				error: true,
				status: 502,
				message: "Upstream gateway request failed",
			},
			502,
		);
	}

	// A gateway content-filter block on a `toolChoice: "required"` call (skill
	// generation, memory extraction) is a user-content outcome, not a bug.
	if (
		ToolChoiceViolationError.isInstance(error) &&
		error.finishReason === "content-filter"
	) {
		logger.warn("Upstream content filter blocked request", {
			modelId: error.modelId,
			path: withoutAddresses(c.req.path),
			method: c.req.method,
		});
		const text = error.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("")
			.trim();
		return c.json(
			{
				error: true,
				status: 400,
				message: text || "The request was blocked by the content filter",
			},
			400,
		);
	}

	// Handle timeout errors - expected operational errors, not application bugs
	if (error instanceof Error && error.name === "TimeoutError") {
		logger.warn("Request timeout", {
			message: error.message,
			path: withoutAddresses(c.req.path),
			method: c.req.method,
		});
		return c.json(
			{
				error: true,
				status: 504,
				message: "Gateway Timeout",
			},
			504,
		);
	}

	// Handle client disconnection
	if (error instanceof Error && error.name === "AbortError") {
		logger.info("Request aborted by client", {
			message: error.message,
			path: withoutAddresses(c.req.path),
			method: c.req.method,
		});
		return c.json(
			{
				error: true,
				status: 499,
				message: "Client Closed Request",
			},
			499 as any,
		);
	}

	// For any other errors (non-HTTPException), return 500 Internal Server Error
	logger.error("Unhandled error", loggableError(error));
	return c.json(
		{
			error: true,
			status: 500,
			message: "Internal Server Error",
		},
		500,
	);
});

// Liveness: the process serves HTTP. Never touches the database, so a slow or
// locked database cannot get healthy pods restarted.
app.get("/livez", (c) => c.json({ status: "ok" }));

// This is an API, not a website: keep search engines from crawling its
// endpoints (GSC reports internal.llmgateway.io URLs as 401 and 404).
app.get("/robots.txt", (c) => {
	return c.text("User-agent: *\nDisallow: /\n");
});

// Deep health for external monitoring: checks Postgres and Redis. Readiness
// uses `/`, so a dependency outage or a schema the running release cannot
// read never pulls every pod out of the load balancer.
export const healthChecker = new HealthChecker(
	{ redisClient, db, logger },
	{ timeoutMs: Number(process.env.DEEP_HEALTH_CHECK_TIMEOUT_MS) || 5000 },
);
app.get("/health/deep", async (c) => {
	const { response, statusCode } = healthChecker.createHealthResponse(
		await healthChecker.performHealthChecks(),
	);
	return c.json(response, statusCode as 200 | 503);
});

const root = createRoute({
	method: "get",
	path: "/",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							message: z.string(),
							version: z.string(),
							clientIp: z.string().nullable(),
							clientIpHeader: z.string(),
						})
						.openapi({}),
				},
			},
			description:
				"Health check response. Once Postgres and Redis have answered after boot it touches no dependencies; `/health/deep` checks them on every call.",
		},
		503: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }).openapi({}),
				},
			},
			description: "Starting: Postgres and Redis have not answered since boot.",
		},
	},
});

app.openapi(root, (c) => {
	if (!healthChecker.isReady()) {
		return c.json({ message: "Starting: waiting for Postgres and Redis" }, 503);
	}
	// Echo the address this service resolves for the caller so a deployment can
	// be checked against a known client IP before any per-IP limit is relied on.
	return c.json(
		{
			message: "OK",
			version: getAppVersion(),
			clientIp: getClientIpFromContext(c),
			clientIpHeader: getClientIpHeaderName(),
		},
		200,
	);
});

app.route("/stripe", stripeRoutes);

app.route("/", beacon);

app.route("/", referral);

app.route("/internal", internalModels);

app.route("/public/banner", publicBanner);
app.route("/public/discounts", publicDiscounts);
app.route("/public/contact", publicContact);
app.route("/public/abuse-reports", publicAbuseReport);
app.route("/public/newsletter", publicNewsletter);
app.route("/public/unsubscribe", publicUnsubscribe);
app.route("/public/growth/resend", publicGrowthResend);
app.route("/public/chat-support", publicChatSupport);
app.route("/public/chats/share", publicChatShares);
app.route("/public/cli-auth", publicCliAuth);
app.route("/public/bots", channelCommands);
app.route("/public/apps", publicApps);
app.route("/public/profile", publicProfile);
app.route("/public/leaderboard", publicLeaderboard);
app.route("/public/escape", publicEscape);
app.route("/public/lounge-leaderboard", publicLoungeLeaderboard);
app.route("/public/providers/stats", publicProvidersStats);
app.route("/public/providers/status", publicProvidersStatus);
app.route("/public/models/stats", publicModelStats);
app.route("/public/models/report", publicUsageReport);
app.route("/public/badges", publicBadges);
app.route("/public/model-ratings", publicModelRatings);
app.route("/public/model-survey", publicModelSurvey);

app.doc("/json", config);

app.get("/docs", swaggerUI({ url: "./json" }));

app.route("/", authHandler);
app.route("/", emailChange);

app.route("/v1/master", v1Master);
mountAirsideMcp(app);
app.route("/v1/airside", v1Airside);
app.route("/mcp", mcp);

app.route("/v1", platformSessions);

app.route("/v1/sessions", platformSessionRefresh);

app.route("/v1/wallet", platformWallet);

app.route("/v1/customers", platformCustomers);

app.route("/v1/connect", platformConnect);

app.route("/v1/webhooks", platformWebhooks);

app.route("/v1/config", publicConfig);

// SCIM 2.0 provisioning (Okta → us). Bearer-token auth inside the router; mounted
// before the session-guarded `routes` group so it stays outside session auth.
app.route("/scim/v2", scim);
app.route("/v1/skills", cliSkills);

app.get("/connectors/:connectorId/callback", nativeConnectorCallback);
app.route("/", routes);
