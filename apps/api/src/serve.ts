import { serve, type ServerType } from "@hono/node-server";

import {
	closeDatabase,
	getPoolStats,
	runMigrations,
	setQueryTags,
} from "@llmgateway/db";
import {
	initializeInstrumentation,
	registerDbPoolMetrics,
	setMetricsServiceName,
	shutdownInstrumentation,
	startMetricsServer,
} from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import { assertClientIpHeaderConfigured } from "@llmgateway/shared/client-ip";
import { getEnterpriseLicenseStatus } from "@llmgateway/shared/enterprise-license";

import { redisClient } from "./auth/config.js";
import { app, healthChecker } from "./index.js";
import { drainBackgroundTasks } from "./lib/background-tasks.js";
import {
	sendInstallationBeacon,
	startDailyBeacon,
	stopDailyBeacon,
} from "./lib/beacon.js";
import { drainSignInRecords } from "./lib/sign-in-record.js";
import { posthog } from "./posthog.js";

import type { NodeSDK } from "@opentelemetry/sdk-node";
import type { Server } from "node:http";

// Increase keepAliveTimeout from Node.js default of 5s to reduce 502 errors
// from GCP Load Balancer reusing stale connections.
const keepAliveTimeoutS = Number(process.env.KEEP_ALIVE_TIMEOUT_S) || 60;
// How long shutdown waits for work started after an answer.
const BACKGROUND_DRAIN_MS = 10_000;

let sdk: NodeSDK | null = null;
let metricsServer: Server | null = null;
let stopReadinessGate: (() => void) | null = null;

async function startServer() {
	// API_PORT wins over PORT so a local worktree can pin api and gateway to
	// different ports from one shared shell env (both services read PORT).
	// Deployments only ever set PORT, so they are unaffected.
	const port = Number(process.env.API_PORT || process.env.PORT) || 4002;

	// Refuse to serve without a named client IP header: every rate limit and
	// IP allow-list keys on it, and getting it wrong fails silently under real
	// traffic rather than here.
	assertClientIpHeaderConfigured();

	// Tag every DB query with the originating service for Cloud SQL Query Insights
	setQueryTags({ application: "api" });

	// Prometheus metrics (DB pool occupancy) on a separate internal port, only
	// when METRICS_PORT is set so local stacks do not collide with the gateway.
	setMetricsServiceName("llmgateway-api");
	registerDbPoolMetrics(getPoolStats);
	if (process.env.METRICS_PORT) {
		const metricsPort = Number(process.env.METRICS_PORT);
		logger.info("Metrics server starting", { port: metricsPort });
		metricsServer = startMetricsServer(metricsPort);
	}

	// Initialize tracing for API service
	try {
		sdk = initializeInstrumentation({
			serviceName: process.env.OTEL_SERVICE_NAME ?? "llmgateway-api",
			projectId: process.env.GOOGLE_CLOUD_PROJECT,
		});
	} catch (error) {
		logger.error("Failed to initialize instrumentation", error as Error);
		// Continue without tracing
	}

	// Run migrations if the environment variable is set
	if (process.env.RUN_MIGRATIONS === "true") {
		try {
			await runMigrations();
		} catch (error) {
			logger.error(
				"Failed to run migrations, exiting",
				error instanceof Error ? error : new Error(String(error)),
			);
			process.exit(1);
		}
	}

	// Send installation beacon for self-hosted tracking
	// This runs in the background and won't block startup
	void sendInstallationBeacon();

	// Start daily beacon schedule to track active installations
	startDailyBeacon();

	const enterpriseLicense = getEnterpriseLicenseStatus();
	// kind + organizationId matter as much as status: an org-bound "enterprise"
	// license reads "active" yet denies enterprise access to every other org.
	logger.info("Enterprise license status", {
		status: enterpriseLicense.status,
		kind: enterpriseLicense.kind,
		organizationId: enterpriseLicense.organizationId,
		licenseId: enterpriseLicense.licenseId,
		keyId: enterpriseLicense.keyId,
		expiresAt: enterpriseLicense.expiresAt,
		maxSeats: enterpriseLicense.maxSeats,
	});

	// Hold readiness closed until Postgres and Redis answer once, so a release
	// that cannot reach them never replaces healthy pods.
	stopReadinessGate = healthChecker.gateReadiness();

	logger.info("Server listening", { port });

	return serve({
		port,
		fetch: app.fetch,
	});
}

let isShuttingDown = false;

// Grace period for in-flight requests to complete before force closing (default 120s)
const shutdownGracePeriodMs =
	Number(process.env.SHUTDOWN_GRACE_PERIOD_MS) || 120000;

const closeServer = (server: ServerType): Promise<void> => {
	return new Promise((resolve, reject) => {
		const httpServer = server as Server;

		// server.close() stops accepting new connections but waits for ALL connections
		// to close, including idle keep-alive connections (which could wait 60s!)
		httpServer.close((error) => {
			clearTimeout(timeout);
			clearInterval(drainInterval);
			if (error) {
				reject(error);
			} else {
				resolve();
			}
		});

		// Periodically close idle keep-alive connections so server.close() can complete
		// This is safe because it only closes connections without active requests
		const drainInterval = setInterval(() => {
			httpServer.closeIdleConnections();
		}, 100);

		// Force close all connections after grace period expires
		const timeout = setTimeout(() => {
			logger.warn(
				"Graceful shutdown timeout reached, forcing close of remaining connections",
				{ gracePeriodMs: shutdownGracePeriodMs },
			);
			clearInterval(drainInterval);
			httpServer.closeAllConnections();
		}, shutdownGracePeriodMs);
	});
};

const gracefulShutdown = async (signal: string, server: ServerType) => {
	if (isShuttingDown) {
		logger.info("Shutdown already in progress, ignoring signal", { signal });
		return;
	}

	isShuttingDown = true;
	logger.info("Starting graceful shutdown", { signal });
	stopReadinessGate?.();

	try {
		logger.info("Closing HTTP server");
		await closeServer(server);
		logger.info("HTTP server closed");

		// Mail and checks sent after an answer still need the database and Redis.
		await drainBackgroundTasks(BACKGROUND_DRAIN_MS);

		if (metricsServer) {
			metricsServer.close();
		}

		logger.info("Stopping daily beacon schedule");
		stopDailyBeacon();

		// No sign-in starts any more; finish the records of the last ones.
		await drainSignInRecords(BACKGROUND_DRAIN_MS);

		// Events are sent in batches; without this a deploy drops the last one.
		// It rejects on timeout, which must not skip the steps below.
		await posthog.shutdown(5000).catch((error: unknown) => {
			logger.warn("Failed to flush PostHog events", { error });
		});

		logger.info("Closing database connection");
		await closeDatabase();
		logger.info("Database connection closed");

		logger.info("Closing Redis connection");
		await redisClient.quit();
		logger.info("Redis connection closed");

		// Shutdown instrumentation last to ensure all spans are flushed
		if (sdk) {
			await shutdownInstrumentation(sdk);
		}

		logger.info("Graceful shutdown completed");
		process.exit(0);
	} catch (error) {
		logger.error(
			"Error during graceful shutdown",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	}
};

// Start the server
startServer()
	.then((server) => {
		(server as Server).keepAliveTimeout = keepAliveTimeoutS * 1000;
		(server as Server).headersTimeout = (keepAliveTimeoutS + 1) * 1000;

		process.on("SIGTERM", () => gracefulShutdown("SIGTERM", server));
		process.on("SIGINT", () => gracefulShutdown("SIGINT", server));

		process.on("uncaughtException", (error) => {
			logger.error("Uncaught exception", error);
			process.exit(1);
		});

		process.on("unhandledRejection", (reason) => {
			logger.error("Unhandled rejection", reason);
			process.exit(1);
		});
	})
	.catch((error) => {
		logger.error("Failed to start server", error);
		process.exit(1);
	});
