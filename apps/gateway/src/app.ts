// eslint-disable-next-line import/order
import "dotenv/config";

import { swaggerUI } from "@hono/swagger-ui";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	EuResidencyError,
	InvalidFileContentError,
	RequestError,
	UnsupportedAudioFormatError,
	UnsupportedDocumentFormatError,
	withRefusedUrlContext,
} from "@llmgateway/actions";
import {
	DbCircuitOpenError,
	redisClient,
	storageRedisClient,
} from "@llmgateway/cache";
import { db } from "@llmgateway/db";
import {
	createHonoRequestLogger,
	createRequestLifecycleMiddleware,
} from "@llmgateway/instrumentation";
import { logger, toError } from "@llmgateway/logger";
import {
	getAppVersion,
	HealthChecker,
	isRefusedUrlError,
} from "@llmgateway/shared";
import {
	getClientIpFromContext,
	getClientIpHeaderName,
} from "@llmgateway/shared/client-ip";
import { buildSecurityTxt } from "@llmgateway/shared/security-txt";

import { aisdk } from "./aisdk/aisdk.js";
import { creditsRoute } from "./aisdk/credits.js";
import { anthropic } from "./anthropic/anthropic.js";
import { batches, files } from "./batches/batches.js";
import { chat } from "./chat/chat.js";
import { extractErrorCause } from "./chat/tools/extract-error-cause.js";
import { isUpstreamTermination } from "./chat/tools/normalize-streaming-error.js";
import { setWebSearchRoundTarget } from "./chat/tools/web-search-loop.js";
import { decisionsRoute } from "./decisions/route.js";
import { embeddingsRoute } from "./embeddings/route.js";
import { imagesRoute } from "./images/route.js";
import { airsideInference } from "./internal/airside-inference.js";
import { keyRoute } from "./key/route.js";
import { backpressureMiddleware } from "./lib/backpressure.js";
import { bloodGateway } from "./lib/blood-gateway.js";
import { isRequestBodyAbort } from "./lib/client-abort.js";
import {
	CodedHTTPException,
	renderGatewayError,
	setRetryAfter,
} from "./lib/error-response.js";
import { ExpectedHTTPException } from "./lib/expected-http-exception.js";
import { setInternalRequestHandler } from "./lib/internal-request.js";
import { withManagedKeySelection } from "./lib/managed-key-selection.js";
import { ProviderKeyRateLimitError } from "./lib/provider-key-rate-limit.js";
import { mcpHandler } from "./mcp/mcp.js";
import { registerMcpOAuthRoutes } from "./mcp/oauth.js";
import { abandonedResponseMiddleware } from "./middleware/abandoned-response.js";
import { bloodGatewayMiddleware } from "./middleware/blood-gateway.js";
import { corsMiddleware } from "./middleware/cors.js";
import { euRegionMiddleware } from "./middleware/eu-region.js";
import {
	apiAccessLogMiddleware,
	keyStatusRateLimitMiddleware,
} from "./middleware/key-checks.js";
import { orgRateLimitMiddleware } from "./middleware/org-rate-limit.js";
import { rejectionLogMiddleware } from "./middleware/rejection-log.js";
import {
	requestBodyAcceptedMiddleware,
	requestBodyMetricsMiddleware,
} from "./middleware/request-body-metrics.js";
import { requestBodyMiddleware } from "./middleware/request-body.js";
import { requestIdMiddleware } from "./middleware/request-id.js";
import { storableTextMiddleware } from "./middleware/storable-text.js";
import { tracingMiddleware } from "./middleware/tracing.js";
import { unverifiedAccountMiddleware } from "./middleware/unverified-account.js";
import { models } from "./models/route.js";
import { moderationsRoute } from "./moderations/route.js";
import { ocrRoute } from "./ocr/route.js";
import { realtimeClientSecretsRoute } from "./realtime/client-secrets-route.js";
import { rerankRoute } from "./rerank/route.js";
import { conversations } from "./responses/conversations.js";
import { responses } from "./responses/responses.js";
import { searchRoute } from "./search/route.js";
import { speechRoute } from "./speech/route.js";
import { systemoneRoute } from "./systemone/route.js";
import { transcriptionsRoute } from "./transcriptions/route.js";
import { videosRoute } from "./videos/route.js";
import { videoAssets } from "./videos/videos.js";

import type { ServerTypes } from "./vars.js";

export const config = {
	servers: [
		{
			url: "https://api.llmgateway.io",
		},
		{
			url: "http://localhost:4001",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "LLM Gateway API",
		description: `OpenAI-compatible LLM gateway: chat completions, embeddings, images, audio, video, moderation, OCR, rerank, web search and typed decisions across providers with one API key.

**Authentication**: create an API key at https://llmgateway.io/dashboard and send it as \`Authorization: Bearer <key>\` (or \`x-api-key\`).

**Deprecation policy**: https://docs.llmgateway.io/resources/api-versioning. No /v1 sunset is currently scheduled; notices describe the replacement and any retirement date. Deprecated endpoints use Deprecation and Link headers; scheduled retirements additionally use Sunset.

**Versioning**: the API is versioned in the URL path (\`/v1/...\`). Backwards-incompatible changes only ship under a new path version. Model and provider deprecations are announced in the changelog (https://llmgateway.io/changelog) and deprecated entries remain listed in \`/v1/models\` with their deactivation date.

**Rate limits**: requests are limited per organization and per endpoint. The structured \`RateLimit-Policy\` and \`RateLimit\` fields follow draft-ietf-httpapi-ratelimit-headers-11. 429 responses carry \`Retry-After\`, \`RateLimit-Limit\`, \`RateLimit-Remaining\` and \`RateLimit-Reset\` headers (plus legacy \`X-RateLimit-*\`); back off until \`Retry-After\` elapses. Successful authenticated responses carry the organization requests-per-minute (RPM) policy, remaining request quota, and reset delay only when they passed an RPM quota check. These headers describe only LLMGateway-enforced limits; upstream provider rate-limit and retry headers are never forwarded. Upstream throttling is treated as a provider error and is eligible for retries and fallback.

**MCP**: a Model Context Protocol server (Streamable HTTP) is served at \`/mcp\`; OAuth metadata and scopes are published at \`/.well-known/oauth-authorization-server\` and \`/.well-known/oauth-protected-resource\`.

This document: https://api.llmgateway.io/openapi.json (mirrored at https://llmgateway.io/openapi.json).`,
	},
	externalDocs: {
		url: "https://docs.llmgateway.io",
		description: "LLMGateway Documentation",
	},
	components: {
		securitySchemes: {
			bearerAuth: {
				type: "http",
				scheme: "bearer",
				description: "Bearer token authentication using API keys",
			},
		},
	},
};

export const app = new OpenAPIHono<ServerTypes>();

setInternalRequestHandler(async (path, init) => await app.request(path, init));

// Outermost, so it sees the response that would be sent.
app.use("*", abandonedResponseMiddleware);

// Before anything looks at the request: the Blood gateway counts, limits, logs,
// traces and answers CORS itself, and a request it passes on comes back through
// everything below. Any later and one request would count twice, or have its
// body read or its headers rewritten before it is passed on.
if (bloodGateway) {
	app.use("*", bloodGatewayMiddleware(bloodGateway));
}

app.use("*", async (_c, next) => await withManagedKeySelection(next));

const honoRequestLogger = createHonoRequestLogger({ service: "gateway" });

const requestLifecycleMiddleware = createRequestLifecycleMiddleware({
	serviceName: "llmgateway-gateway-lifecycle",
});

// Add tracing middleware first so instrumentation stays active for downstream handlers
app.use("*", tracingMiddleware);
app.use("*", requestIdMiddleware);
app.use("*", requestLifecycleMiddleware);
app.use("*", honoRequestLogger);
app.use("*", corsMiddleware);
app.use("*", euRegionMiddleware);

// Shed excess inference load early so each pod fast-fails with a retryable
// 529 instead of piling up unbounded connections. Only inference endpoints
// are counted — everything else completes near-instantly and keeps working
// under overload. Registered after CORS so shed responses still carry the
// Access-Control-* headers browser clients need to surface the 529, and
// before the org limiter so pod protection costs no Redis/DB lookups.
app.use("*", backpressureMiddleware);
app.use("*", (c, next) => withRefusedUrlContext({ route: c.req.path }, next));
app.use("*", rejectionLogMiddleware);
// Registered ahead of the key status limiter so its 429s are logged too.
app.use("*", apiAccessLogMiddleware);
app.use("*", keyStatusRateLimitMiddleware);

// Per-organization, per-path rate limiting plus the per-org in-flight
// concurrency cap. Registered before the other request gates (content-type
// validation) and ahead of every downstream DB check and rate limiter in the
// route handlers (credit checks, free-model and provider rate limits), so an
// over-limit org is rejected as early as possible. Enterprise orgs skip the
// RPM limits but get an elevated concurrency ceiling; regular org RPM limits
// scale with the organization's lifetime spend tier. Only configured `/v1/*`
// paths are throttled; everything else passes through.
app.use("*", orgRateLimitMiddleware);
app.use("*", unverifiedAccountMiddleware);

// Middleware to check for application/json content type on POST requests
// Excludes /mcp endpoint which handles its own content type validation
// Excludes /oauth endpoints which accept form-urlencoded or JSON
// Excludes /v1/images endpoints which accept multipart/form-data for file uploads
// Excludes /v1/audio/transcriptions which accepts multipart/form-data audio uploads
// Excludes /v1/files (multipart uploads), batch and response cancellation
// (no body) and conversation creation (optional body)
app.use("*", async (c, next) => {
	if (
		c.req.method === "POST" &&
		!c.req.path.startsWith("/mcp") &&
		!c.req.path.startsWith("/oauth") &&
		!c.req.path.startsWith("/v1/images") &&
		!c.req.path.startsWith("/v1/audio/transcriptions") &&
		c.req.path !== "/v1/files" &&
		c.req.path !== "/v1/conversations" &&
		!/^\/v1\/(batches|responses)\/[^/]+\/cancel$/.test(c.req.path)
	) {
		const contentType = c.req.header("Content-Type");
		if (!contentType || !contentType.includes("application/json")) {
			throw new HTTPException(415, {
				message:
					"Unsupported Media Type: Content-Type must be application/json",
			});
		}
	}
	return await next();
});

// After the content-type check, which rejects without reading the body. Cap
// request bodies and decode gzip/deflate/br/zstd before any route reads them.
// The metrics on both sides of it only count: neither reads the body.
app.use("*", requestBodyMetricsMiddleware);
app.use("*", requestBodyMiddleware);
app.use("*", requestBodyAcceptedMiddleware);
app.use("*", storableTextMiddleware);

app.onError((error, c) => {
	if (error instanceof UnsupportedAudioFormatError) {
		logger.warn("Unsupported audio format", {
			message: error.message,
			format: error.format,
			providerTarget: error.providerTarget,
		});
		return renderGatewayError(c, 400, error.message);
	}

	if (error instanceof InvalidFileContentError) {
		logger.warn("Invalid file content", { message: error.message });
		return renderGatewayError(c, 400, error.message);
	}

	if (error instanceof UnsupportedDocumentFormatError) {
		logger.warn("Unsupported document format", {
			message: error.message,
			mimeType: error.mimeType,
			providerTarget: error.providerTarget,
		});
		return renderGatewayError(c, 400, error.message);
	}

	// EU mode refused a non-EU upstream on a path without its own mapping.
	if (error instanceof EuResidencyError) {
		logger.warn("EU residency gate refused an upstream", {
			message: error.message,
		});
		return renderGatewayError(
			c,
			400,
			"The requested model has no EU-hosted deployment available on eu.llmgateway.io",
			"model_not_available_in_region",
		);
	}

	if (error instanceof RequestError) {
		logger.warn("Invalid request", {
			message: error.message,
			statusCode: error.statusCode,
		});
		return renderGatewayError(c, error.statusCode, error.message);
	}

	// A provider base URL that was refused, on a path without its own mapping.
	if (isRefusedUrlError(error)) {
		return renderGatewayError(
			c,
			502,
			`Failed to connect to provider: ${error.message}`,
			"fetch_failed",
		);
	}

	if (error instanceof ProviderKeyRateLimitError && error.retryAfter) {
		c.header("Retry-After", error.retryAfter.toString());
		c.header("RateLimit-Reset", error.retryAfter.toString());
		c.header("RateLimit-Remaining", "0");
	}

	if (error instanceof HTTPException) {
		const status = error.status;
		setRetryAfter(c, error.cause);

		// 502/503/504 are upstream/gateway conditions (e.g. a provider
		// terminating the connection), not application bugs. They are already
		// recorded as request logs via insertLog by the chat handler, so log
		// them at warn level instead of error to avoid alerting noise.
		if (status === 502 || status === 503 || status === 504) {
			logger.warn("Upstream gateway error", {
				status,
				message: error.message,
			});
		} else if (error instanceof ExpectedHTTPException) {
			logger.warn("Expected server error", {
				status,
				message: error.message,
			});
		} else if (status >= 500) {
			logger.error("HTTP 500 exception", error);
		} else {
			logger.warn("HTTP client error", { status, message: error.message });
		}

		return renderGatewayError(
			c,
			status,
			error.message || "An error occurred",
			error instanceof CodedHTTPException ? error.code : undefined,
		);
	}

	// Handle timeout errors (from AbortSignal.timeout) - these are expected
	// operational errors when upstream providers are slow, not application bugs
	if (error instanceof Error && error.name === "TimeoutError") {
		logger.warn("Request timeout", {
			message: error.message,
			path: c.req.path,
			method: c.req.method,
		});
		return renderGatewayError(c, 504, "Gateway Timeout");
	}

	// Handle client disconnection - the client closed the connection before the
	// response was sent, or before its body was read. Not an application error.
	if (
		(error instanceof Error && error.name === "AbortError") ||
		isRequestBodyAbort(error, c.req.raw.signal)
	) {
		logger.info("Request aborted by client", {
			message: error.message,
			path: c.req.path,
			method: c.req.method,
		});
		return renderGatewayError(c, 499, "Client Closed Request");
	}

	// An upstream-side socket close (e.g. undici "terminated: other side
	// closed" / ECONNRESET) that escaped the chat handler's own classification
	// is an expected provider/client disconnect, not a gateway bug. Log it at
	// warn to avoid raising server-error alerts.
	if (isUpstreamTermination(error)) {
		logger.warn("Upstream connection terminated", {
			message: error instanceof Error ? error.message : String(error),
			cause: extractErrorCause(error),
			path: c.req.path,
			method: c.req.method,
		});
		return renderGatewayError(c, 502, "Upstream connection terminated");
	}

	// Postgres is unavailable and the SWR mirror had no stale value for this
	// lookup: a dependency outage, not a gateway bug, so 503 with Retry-After.
	if (error instanceof DbCircuitOpenError) {
		logger.warn("Database unavailable (circuit open)", {
			path: c.req.path,
			method: c.req.method,
		});
		setRetryAfter(c, error);
		return renderGatewayError(c, 503, "Service temporarily unavailable");
	}

	// For any other errors (non-HTTPException), return 500 Internal Server Error
	logger.error("Unhandled error", toError(error));
	return renderGatewayError(c, 500, "Internal Server Error");
});

// Liveness: the process serves HTTP. Touches neither Redis nor Postgres, so a
// dependency outage cannot get healthy pods restarted.
app.get("/livez", (c) => c.json({ status: "ok" }));

// Deep health for external monitoring: checks Postgres and both Redis
// instances. Readiness uses `/`, so a dependency outage or a schema the
// running release cannot read never pulls every pod out of the load balancer;
// this endpoint is what pages when Postgres or Redis is unreachable.
export const healthChecker = new HealthChecker(
	{
		// Ping both the main and the storage Redis; either failing marks the
		// gateway unhealthy (they may be the same instance via env fallback).
		// Wait for both to settle so the shared call covers a stalled ping.
		redisClient: {
			ping: async () => {
				const results = await Promise.allSettled([
					redisClient.ping(),
					storageRedisClient.ping(),
				]);
				const failed = results.find((result) => result.status === "rejected");
				if (failed) {
					throw failed.reason;
				}
				return "PONG";
			},
		},
		db,
		logger,
	},
	{ timeoutMs: Number(process.env.DEEP_HEALTH_CHECK_TIMEOUT_MS) || 5000 },
);
app.get("/health/deep", async (c) => {
	const { response, statusCode } = healthChecker.createHealthResponse(
		await healthChecker.performHealthChecks(),
	);
	return c.json(response, statusCode as 200 | 503);
});

const root = createRoute({
	summary: "Health check",
	description:
		"Health check endpoint. Returns 503 after boot until Postgres and Redis have answered once, and when the process is about to restart. Otherwise it touches no dependencies; `/health/deep` checks them on every call.",
	operationId: "health",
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
			description: "Health check response.",
		},
		503: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }).openapi({}),
				},
			},
			description:
				"Starting: Postgres and Redis have not answered since boot. Leaving: the process is about to restart.",
		},
	},
});

app.openapi(root, (c) => {
	if (!healthChecker.isReady()) {
		return c.json(
			{
				message: healthChecker.isLeaving()
					? "Leaving: about to restart"
					: "Starting: waiting for Postgres and Redis",
			},
			503,
		);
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

const v1 = new OpenAPIHono<ServerTypes>();

v1.route("/video-assets", videoAssets);

v1.route("/chat", chat);
// Gateway-run web search sends each model call back through the app.
setWebSearchRoundTarget(async (path, init) => await app.request(path, init));

v1.route("/embeddings", embeddingsRoute);
v1.route("/images", imagesRoute);
v1.route("/key", keyRoute);
v1.route("/models", models);
v1.route("/moderations", moderationsRoute);
v1.route("/ocr", ocrRoute);
v1.route("/rerank", rerankRoute);
v1.route("/search", searchRoute);
v1.route("/decisions", decisionsRoute);
v1.route("/systemone", systemoneRoute);
v1.route("/messages", anthropic);
v1.route("/responses", responses);
v1.route("/conversations", conversations);
v1.route("/audio/speech", speechRoute);
v1.route("/audio/transcriptions", transcriptionsRoute);
v1.route("/realtime", realtimeClientSecretsRoute);
v1.route("/videos", videosRoute);
v1.route("/files", files);
v1.route("/batches", batches);
v1.route("/credits", creditsRoute);

v1.route("/", airsideInference);

app.route("/v1", v1);

// AI SDK Gateway protocol surface. `@ai-sdk/gateway` derives its default base
// URL from the spec version it implements (`/v4/ai` for AI SDK 7, `/v2|3/ai`
// for the versions before it), and the request carries the spec version in a
// header — so every prefix maps to the same router, which answers in whichever
// shape the header asked for. `/v1/ai` is registered too, for AI SDK 5's base
// URL; it is registered after `app.route("/v1", v1)` because the `/v1` sub-app
// has no `/ai` route and Hono falls through to the next matching handler.
for (const prefix of ["/v1/ai", "/v2/ai", "/v3/ai", "/v4/ai"]) {
	app.route(prefix, aisdk);
}

// MCP endpoint - Model Context Protocol server
app.all("/mcp", mcpHandler);

// Register MCP OAuth routes for Claude Code authentication workaround
// This adds OAuth endpoints at /.well-known/oauth-authorization-server and /oauth/*
registerMcpOAuthRoutes(app);

// `app.doc` does not merge `config.components`, so register the security
// scheme on the registry too — otherwise the served spec lacks it (the
// generate-openapi script patches the written file, but /json is live).
app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
	type: "http",
	scheme: "bearer",
	description: "Bearer token authentication using API keys",
});

app.doc("/json", config);
// Standard, predictable location agents probe for.
app.doc("/openapi.json", config);

app.get("/docs", swaggerUI({ url: "/json" }));

// The gateway is an API, not a website: keep search engines from crawling and
// indexing its endpoints (GSC keeps reporting api.llmgateway.io URLs).
app.get("/robots.txt", (c) => {
	return c.text("User-agent: *\nDisallow: /\n");
});

app.get("/.well-known/security.txt", (c) => {
	c.header("Cache-Control", "public, max-age=86400");
	return c.text(buildSecurityTxt());
});
