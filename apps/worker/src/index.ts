import { fileURLToPath } from "node:url";

import { getPoolStats, setQueryTags } from "@llmgateway/db";
import {
	registerDbPoolMetrics,
	setMetricsServiceName,
	startMetricsServer,
} from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";
import { installPostQuantumOnlyDispatcher } from "@llmgateway/shared/post-quantum-tls";

import { startWorker, stopWorker } from "./worker.js";

export { batchProcessLogs, processLogQueue } from "./worker.js";
export { calculateContentFilterErrorStatsForHour } from "./services/content-filter-error-stats-aggregator.js";
export { calculateContentFilterStatsForHour } from "./services/content-filter-stats-aggregator.js";
export {
	createBatchLoopState,
	runBatchHousekeeping,
	startBatchRequests,
} from "./services/batches.js";
export {
	processPendingVideoJobs,
	processPendingWebhookDeliveries,
} from "./services/video-jobs.js";

let isShuttingDown = false;

async function gracefulShutdown(): Promise<void> {
	if (isShuttingDown) {
		return;
	}

	isShuttingDown = true;
	logger.info("Received shutdown signal, stopping worker...");

	try {
		await stopWorker();
		logger.info("Worker stopped gracefully");
		process.exit(0);
	} catch (error) {
		logger.error(
			"Error during graceful shutdown",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	}
}

// Handle graceful shutdown
process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

// Handle uncaught exceptions
process.on("uncaughtException", (error) => {
	logger.error("Uncaught exception", error);
	void gracefulShutdown();
});

process.on("unhandledRejection", (reason) => {
	logger.error(
		"Unhandled promise rejection",
		reason instanceof Error ? reason : new Error(String(reason)),
	);
	void gracefulShutdown();
});

function isDirectExecution() {
	const entrypoint = process.argv[1];
	if (!entrypoint) {
		return false;
	}

	return fileURLToPath(import.meta.url) === entrypoint;
}

if (isDirectExecution()) {
	// Tag every DB query with the originating service for Cloud SQL Query Insights
	setQueryTags({ application: "worker" });

	// DB pool and log persist lag for Prometheus, served only when METRICS_PORT is set.
	setMetricsServiceName("llmgateway-worker");
	registerDbPoolMetrics(getPoolStats);
	if (process.env.METRICS_PORT) {
		startMetricsServer(Number(process.env.METRICS_PORT));
	}

	if (installPostQuantumOnlyDispatcher()) {
		logger.info("Outgoing TLS restricted to post-quantum key exchanges");
	}

	logger.info("Starting worker application...");
	startWorker().catch((error) => {
		logger.error(
			"Failed to start worker",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	});
}
