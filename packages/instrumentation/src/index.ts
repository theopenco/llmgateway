import { TraceExporter } from "@google-cloud/opentelemetry-cloud-trace-exporter";
import { CloudPropagator } from "@google-cloud/opentelemetry-cloud-trace-propagator";
import { trace } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { CompositePropagator } from "@opentelemetry/core";
import {
	W3CTraceContextPropagator,
	W3CBaggagePropagator,
} from "@opentelemetry/core";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { createLogger } from "@llmgateway/logger";

import { isCredentialUrl } from "./bot-urls.js";
import { getSamplerConfig } from "./samplers/config.js";
import { FinalStatusSpanProcessor } from "./samplers/final-status-processor.js";

const logger = createLogger({ name: "instrumentation" });

export interface InstrumentationConfig {
	serviceName: string;
	projectId?: string;
}

export function initializeInstrumentation(
	config: InstrumentationConfig,
): NodeSDK {
	const projectId = config.projectId ?? process.env.GOOGLE_CLOUD_PROJECT;

	// Use Google Cloud Trace exporter for direct integration
	const traceExporter = new TraceExporter({
		projectId,
	});

	// Use BatchSpanProcessor as recommended by Google Cloud documentation
	const batchProcessor = new BatchSpanProcessor(traceExporter);

	const {
		sampler,
		completionSampler,
		description: samplingDescription,
	} = getSamplerConfig();
	const spanProcessor = completionSampler
		? new FinalStatusSpanProcessor(batchProcessor, completionSampler)
		: batchProcessor;

	// Configure composite propagator to support both W3C and Google Cloud formats
	const propagator = new CompositePropagator({
		propagators: [
			new CloudPropagator(),
			new W3CTraceContextPropagator(),
			new W3CBaggagePropagator(),
		],
	});

	const sdk = new NodeSDK({
		spanProcessors: [spanProcessor],
		sampler,
		serviceName: config.serviceName,
		textMapPropagator: propagator,
		instrumentations: [
			getNodeAutoInstrumentations({
				"@opentelemetry/instrumentation-http": {
					ignoreIncomingRequestHook: (req) =>
						req.url?.startsWith("/bots/callback/") ?? false,
				},
				"@opentelemetry/instrumentation-undici": {
					ignoreRequestHook: isCredentialUrl,
				},
				"@opentelemetry/instrumentation-fs": {
					enabled: false,
				},
			}),
		],
	});

	try {
		sdk.start();

		logger.info(
			`OpenTelemetry started successfully for project: ${projectId ?? "(not set)"}, service: ${config.serviceName}`,
		);
		logger.info(`Tracing configuration`, {
			projectId,
			serviceName: config.serviceName,
			samplingDescription,
		});

		// Validate authentication
		if (!projectId && process.env.NODE_ENV === "production") {
			logger.warn("⚠️  GOOGLE_CLOUD_PROJECT not set - traces may not export");
		}
	} catch (error) {
		logger.error("❌ Error initializing OpenTelemetry SDK:", error as Error);
		logger.error("Troubleshooting steps:");
		logger.error("1. Set GOOGLE_CLOUD_PROJECT environment variable");
		logger.error("2. Ensure Cloud Trace API is enabled");
		logger.error("3. Verify service account has Trace Agent role");
		logger.error("4. Check GOOGLE_APPLICATION_CREDENTIALS is set");
		throw error;
	}

	return sdk;
}

// sdk.shutdown() can hang on the final span export, which kept terminating
// pods alive until Kubernetes killed them at the end of their grace period.
const SHUTDOWN_TIMEOUT_MS = 10_000;

export async function shutdownInstrumentation(
	sdk: NodeSDK,
	timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
	logger.info("Shutting down OpenTelemetry SDK");
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	try {
		const result = await Promise.race([
			sdk.shutdown().then(() => "done" as const),
			timedOut,
		]);
		if (result === "timeout") {
			logger.warn(
				"OpenTelemetry SDK shutdown timed out, unexported spans dropped",
				{
					timeoutMs,
				},
			);
			return;
		}
		logger.info("OpenTelemetry SDK shut down successfully");
	} catch (error) {
		logger.error("Error shutting down OpenTelemetry SDK", error as Error);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

// Re-export trace API for convenience
export { trace };

// Re-export middleware
export {
	createTracingMiddleware,
	type TracingMiddlewareOptions,
} from "./middleware.js";

// Re-export request lifecycle middleware
export {
	createRequestLifecycleMiddleware,
	type RequestLifecycleMiddlewareOptions,
} from "./request-lifecycle.js";

// Re-export hono logger
export { createHonoRequestLogger } from "./logger.js";

// Re-export metrics
export { registerMemoryMetrics } from "./memory-metrics.js";
export {
	metricsRegistry,
	chatCompletionsTotal,
	chatCompletionDuration,
	timeToFirstToken,
	chatCompletionErrors,
	finishReasonTotal,
	tokenUsage,
	gatewayInflightRequests,
	gatewayRequestBodyBytes,
	gatewayRequestBodyInflightBytes,
	gatewayRequestBodyUncollectedBytes,
	gatewayRequestsShedTotal,
	gatewayBloodForwardsTotal,
	gatewaySpendHoldsTotal,
	gatewaySpendHoldReleasesTotal,
	gatewaySpendHoldsExpiredTotal,
	gatewaySpendHoldsActive,
	clientIpMissingTotal,
	recordChatCompletionMetrics,
	getMetrics,
	getMetricsContentType,
	setMetricsServiceName,
	registerDbPoolMetrics,
	logPersistLag,
	recordLogPersistLag,
	startMetricsServer,
	type ChatCompletionMetrics,
	type DbPoolStats,
	managedKeySelectionsTotal,
	managedKeySelectionDegradedTotal,
	imageHashImagesTotal,
	imageHashRowsTotal,
	imageHashQueueDepth,
	videoHashVideosTotal,
} from "./metrics.js";
