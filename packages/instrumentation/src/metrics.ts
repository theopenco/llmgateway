import { createServer, type Server } from "node:http";

import { Counter, Gauge, Histogram, Registry } from "prom-client";

import { logger } from "@llmgateway/logger";

// Create a dedicated registry to avoid conflicts with default metrics
export const metricsRegistry = new Registry();

// Set default labels for all metrics
metricsRegistry.setDefaultLabels({
	service: "llmgateway-gateway",
});

// Counter for total chat completion requests
export const chatCompletionsTotal = new Counter({
	name: "chat_completions_total",
	help: "Total number of chat completion requests",
	labelNames: ["model", "provider", "finish_reason", "streaming"] as const,
	registers: [metricsRegistry],
});

// Histogram for request duration (in seconds)
export const chatCompletionDuration = new Histogram({
	name: "chat_completion_duration_seconds",
	help: "Duration of chat completion requests in seconds",
	labelNames: ["model", "provider", "streaming"] as const,
	buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
	registers: [metricsRegistry],
});

// Histogram for time to first token (streaming requests only, in milliseconds)
export const timeToFirstToken = new Histogram({
	name: "chat_completion_ttft_ms",
	help: "Time to first token for streaming chat completion requests in milliseconds",
	labelNames: ["model", "provider"] as const,
	buckets: [50, 100, 200, 500, 1000, 2000, 5000, 10000],
	registers: [metricsRegistry],
});

// Counter for errors by type
export const chatCompletionErrors = new Counter({
	name: "chat_completion_errors_total",
	help: "Total number of chat completion errors",
	labelNames: ["model", "provider", "error_type"] as const,
	registers: [metricsRegistry],
});

// Counter for finish reasons
export const finishReasonTotal = new Counter({
	name: "chat_completion_finish_reason_total",
	help: "Total number of chat completions by finish reason",
	labelNames: ["model", "provider", "finish_reason"] as const,
	registers: [metricsRegistry],
});

// Histogram for token usage
export const tokenUsage = new Histogram({
	name: "chat_completion_tokens",
	help: "Token usage for chat completion requests",
	labelNames: ["model", "provider", "token_type"] as const,
	buckets: [10, 50, 100, 500, 1000, 5000, 10000, 50000, 100000],
	registers: [metricsRegistry],
});

// Gauge for tracking in-flight inference requests across the whole gateway pod
// (used by the backpressure middleware to shed load above a configured cap).
// Only inference endpoints are counted; cheap metadata routes are exempt.
export const gatewayInflightRequests = new Gauge({
	name: "gateway_inflight_requests",
	help: "Number of inference requests currently in flight on this gateway pod",
	registers: [metricsRegistry],
});

const MIB = 1024 * 1024;

// Request bodies the gateway started to read, by decoded size, once each when
// both the response closed and its handler returned. result is answered,
// canceled (the connection closed before the whole answer was sent) or refused
// (too large, or not valid in its content encoding; its size is the one sent).
export const gatewayRequestBodyBytes = new Histogram({
	name: "gateway_request_body_bytes",
	help: "Size of request bodies in bytes, by endpoint and result",
	labelNames: ["endpoint", "result"] as const,
	buckets: [64 * 1024, ...[1, 5, 10, 20, 50, 100].map((mib) => mib * MIB)],
	registers: [metricsRegistry],
});

export const gatewayRequestBodyInflightBytes = new Gauge({
	name: "gateway_request_body_inflight_bytes",
	help: "Bytes of request bodies this gateway pod is working on",
	registers: [metricsRegistry],
});

// Bodies of 1 MiB and more whose handler returned while the request object that
// holds them is still in the heap: garbage until the next major collection, or
// kept by a reference when it stays high after one.
export const gatewayRequestBodyUncollectedBytes = new Gauge({
	name: "gateway_request_body_uncollected_bytes",
	help: "Bytes of handled request bodies (1 MiB and more) not garbage collected yet",
	registers: [metricsRegistry],
});

// Counter for requests shed by a concurrency limit. scope="pod" is the
export const managedKeySelectionsTotal = new Counter({
	name: "managed_key_selections_total",
	help: "Managed credential selections by strategy and initial or retry attempt",
	labelNames: ["strategy", "attempt"] as const,
	registers: [metricsRegistry],
});

export const managedKeySelectionDegradedTotal = new Counter({
	name: "managed_key_selection_degraded_total",
	help: "Round-robin selections degraded to ordered keys after cursor errors",
	registers: [metricsRegistry],
});

// Stored responses in Cloud Storage. result is ok, missing (reads), error, or
// skipped: an upload not started because too many were running.
export const responsesArchiveTotal = new Counter({
	name: "responses_archive_total",
	help: "Stored-response object storage operations by result",
	labelNames: ["operation", "result"] as const,
	registers: [metricsRegistry],
});

export const contentFilterModerationCacheTotal = new Counter({
	name: "content_filter_moderation_cache_total",
	help: "Moderation inputs by cache result (hit, miss, error)",
	labelNames: ["result", "input_type"] as const,
	registers: [metricsRegistry],
});

export const contentFilterModerationOutcomeTotal = new Counter({
	name: "content_filter_moderation_outcome_total",
	help: "OpenAI content filter outcomes per text batch or image",
	labelNames: ["input_type", "outcome", "reason"] as const,
	registers: [metricsRegistry],
});

// Content checks skipped because the classifier has no credential for the
// organization: the request goes out unchecked. check is the part skipped: the
// deciding classifier or the images delegated to OpenAI; organization_kind is
// default, enterprise, plans or unknown.
export const contentFilterChecksSkippedTotal = new Counter({
	name: "content_filter_checks_skipped_total",
	help: "Content checks skipped for lack of a credential, by organization kind",
	labelNames: ["classifier", "check", "organization_kind"] as const,
	registers: [metricsRegistry],
});
// pod-wide backpressure cap (HTTP 529); scope="org" is a per-organization
// in-flight limit (HTTP 429). Lets us alert on dropped traffic and see how
// often limits are hit, rather than inferring it from the gauge riding the cap.
export const gatewayRequestsShedTotal = new Counter({
	name: "gateway_requests_shed_total",
	help: "Total number of requests shed due to an in-flight concurrency cap",
	labelNames: ["scope"] as const,
	registers: [metricsRegistry],
});

// Requests of organizations opted in to the Blood gateway
// (apps/gateway/src/lib/blood-gateway.ts). transport is http or websocket;
// outcome is answered, client_closed or failed (once sent, never retried), or
// unreachable or paused (circuit open), which this gateway served itself.
export const gatewayBloodForwardsTotal = new Counter({
	name: "gateway_blood_forwards_total",
	help: "Requests of organizations opted in to the Blood gateway, by outcome",
	labelNames: ["transport", "outcome"] as const,
	registers: [metricsRegistry],
});

// In-flight spend holds (apps/gateway/src/lib/spend-reservation.ts). result is
// admitted, rejected, shadow_rejected (shadow mode would have rejected),
// shadow_cap_reached (it would have because the cap in reason was already
// reached and the end-user wallet did not cover the request; also without a
// hold), fail_open (Redis error or timeout) or skipped (unpriced model); reason
// is the headroom that did not fit (balance, daily, monthly) or "". A wallet's
// request counts under one of the two shadow results at most, and once.
export const gatewaySpendHoldsTotal = new Counter({
	name: "gateway_spend_holds_total",
	help: "In-flight spend hold reservations by result and limiting headroom",
	labelNames: ["result", "reason"] as const,
	registers: [metricsRegistry],
});

// Hold releases: ok, retried (succeeded after a retry), gave_up (left to the
// lease to expire). A rise in gave_up means holds are lingering for a lease.
export const gatewaySpendHoldReleasesTotal = new Counter({
	name: "gateway_spend_hold_releases_total",
	help: "In-flight spend hold releases by result",
	labelNames: ["result"] as const,
	registers: [metricsRegistry],
});

// Holds dropped because their lease expired without a release: each one is a
// request whose pod died or whose release and heartbeat both failed.
export const gatewaySpendHoldsExpiredTotal = new Counter({
	name: "gateway_spend_holds_expired_total",
	help: "In-flight spend holds pruned after their lease expired",
	registers: [metricsRegistry],
});

export const gatewaySpendHoldsActive = new Gauge({
	name: "gateway_spend_holds_active",
	help: "In-flight spend holds this pod currently keeps alive",
	registers: [metricsRegistry],
});

// Requests whose client IP could not be read from CLIENT_IP_HEADER. Only
// in-cluster probes should ever land here, so a rise means a route stopped
// stamping the header or its name no longer matches the load balancer — the
// failure that silently collapses every per-IP limit into one bucket.
export const clientIpMissingTotal = new Counter({
	name: "client_ip_missing_total",
	help: "Total number of requests with no resolvable client IP",
	labelNames: ["service"] as const,
	registers: [metricsRegistry],
});

// Images seen with "store image hashes" on, by outcome: hashed (SHA-256,
// MD5 and PDQ) or why a hash is missing (remote, too_large, skipped_busy,
// pdq_busy, decode_failed).
export const imageHashImagesTotal = new Counter({
	name: "image_hash_images_total",
	help: "Images recorded for the image hash store, by outcome",
	labelNames: ["outcome"] as const,
	registers: [metricsRegistry],
});

// Videos seen by the video hash store, by outcome: hashed (SHA-256, SHA-1 and
// MD5) or why the hashes are missing (too_large, skipped_busy, fetch_failed,
// decode_failed).
export const videoHashVideosTotal = new Counter({
	name: "video_hash_videos_total",
	help: "Videos recorded for the video hash store, by outcome",
	labelNames: ["outcome"] as const,
	registers: [metricsRegistry],
});

// Image and video hash rows by result: written, dropped (buffer full) or write_failed.
export const imageHashRowsTotal = new Counter({
	name: "image_hash_rows_total",
	help: "Image hash store rows by write result",
	labelNames: ["result"] as const,
	registers: [metricsRegistry],
});

// Requests waiting to be hashed for the image hash store.
export const imageHashQueueDepth = new Gauge({
	name: "image_hash_queue_depth",
	help: "Requests waiting to be hashed for the image hash store",
	registers: [metricsRegistry],
});

export interface ChatCompletionMetrics {
	model: string;
	provider: string;
	finishReason: string | null;
	streaming: boolean;
	// Omitted for requests that never reached the provider.
	durationMs?: number;
	ttftMs?: number;
	inputTokens?: number;
	outputTokens?: number;
	reasoningTokens?: number;
	cachedTokens?: number;
	errorType?: string;
}

/**
 * Record metrics for a completed chat completion request
 */
export function recordChatCompletionMetrics(metrics: ChatCompletionMetrics) {
	const {
		model,
		provider,
		finishReason,
		streaming,
		durationMs,
		ttftMs,
		inputTokens,
		outputTokens,
		reasoningTokens,
		cachedTokens,
		errorType,
	} = metrics;

	const normalizedFinishReason = finishReason ?? "unknown";
	const streamingLabel = streaming ? "true" : "false";

	// Increment total request counter
	chatCompletionsTotal
		.labels(model, provider, normalizedFinishReason, streamingLabel)
		.inc();

	if (durationMs !== undefined) {
		chatCompletionDuration
			.labels(model, provider, streamingLabel)
			.observe(durationMs / 1000);
	}

	// Record TTFT for streaming requests
	if (streaming && ttftMs !== undefined && ttftMs > 0) {
		timeToFirstToken.labels(model, provider).observe(ttftMs);
	}

	// Record finish reason
	if (finishReason) {
		finishReasonTotal.labels(model, provider, normalizedFinishReason).inc();
	}

	// Record errors
	if (errorType) {
		chatCompletionErrors.labels(model, provider, errorType).inc();
	}

	// Record token usage
	if (inputTokens !== undefined && inputTokens > 0) {
		tokenUsage.labels(model, provider, "input").observe(inputTokens);
	}
	if (outputTokens !== undefined && outputTokens > 0) {
		tokenUsage.labels(model, provider, "output").observe(outputTokens);
	}
	if (reasoningTokens !== undefined && reasoningTokens > 0) {
		tokenUsage.labels(model, provider, "reasoning").observe(reasoningTokens);
	}
	if (cachedTokens !== undefined && cachedTokens > 0) {
		tokenUsage.labels(model, provider, "cached").observe(cachedTokens);
	}
}

/**
 * Get metrics in Prometheus exposition format
 */
export async function getMetrics(): Promise<string> {
	return await metricsRegistry.metrics();
}

/**
 * Get the content type for Prometheus metrics
 */
export function getMetricsContentType(): string {
	return metricsRegistry.contentType;
}

/** Labels every metric with the emitting service (default: the gateway). */
export function setMetricsServiceName(service: string): void {
	metricsRegistry.setDefaultLabels({ service });
}

export interface DbPoolStats {
	total: number;
	idle: number;
	waiting: number;
	max: number;
}

let dbPoolMetricsRegistered = false;

/**
 * Exports the shared pg pool's occupancy, read at scrape time. Saturation
 * (active == max) with waiting clients is the early signal of a lock pile-up:
 * queries queue behind a blocked statement long before Postgres runs out of
 * connection slots.
 */
export function registerDbPoolMetrics(getStats: () => DbPoolStats): void {
	if (dbPoolMetricsRegistered) {
		return;
	}
	dbPoolMetricsRegistered = true;

	const gauges = [
		new Gauge({
			name: "db_pool_connections",
			help: "Connections in the database pool by state (total, idle, active)",
			labelNames: ["state"] as const,
			registers: [],
			collect() {
				const stats = getStats();
				this.set({ state: "total" }, stats.total);
				this.set({ state: "idle" }, stats.idle);
				this.set({ state: "active" }, stats.total - stats.idle);
			},
		}),
		new Gauge({
			name: "db_pool_waiting_clients",
			help: "Queries waiting for a free database pool connection",
			registers: [],
			collect() {
				this.set(getStats().waiting);
			},
		}),
		new Gauge({
			name: "db_pool_max_connections",
			help: "Configured database pool size",
			registers: [],
			collect() {
				this.set(getStats().max);
			},
		}),
		new Gauge({
			name: "db_pool_utilization_ratio",
			help: "Active database pool connections divided by the pool size",
			registers: [],
			collect() {
				const stats = getStats();
				this.set(stats.max > 0 ? (stats.total - stats.idle) / stats.max : 0);
			},
		}),
	];
	for (const gauge of gauges) {
		metricsRegistry.registerMetric(gauge);
	}
}

// Seconds from the gateway publishing a log row to LOG_QUEUE until the worker
// committed it to Postgres. Registered on first observation so only services
// that persist logs export it.
export const logPersistLag = new Histogram({
	name: "log_persist_lag_seconds",
	help: "Seconds between a log row being queued by the gateway and persisted by the worker",
	buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600],
	registers: [],
});

let logPersistLagRegistered = false;

export function recordLogPersistLag(seconds: number): void {
	if (!logPersistLagRegistered) {
		logPersistLagRegistered = true;
		metricsRegistry.registerMetric(logPersistLag);
	}
	logPersistLag.observe(Math.max(0, seconds));
}

/**
 * Serves `GET /metrics` on its own port, for services without an HTTP app of
 * their own (the worker) or that keep metrics off their public port (the API).
 */
export function startMetricsServer(port: number): Server {
	const server = createServer((req, res) => {
		if (req.method !== "GET" || req.url !== "/metrics") {
			res.writeHead(404).end();
			return;
		}
		metricsRegistry.metrics().then(
			(body) => {
				res.writeHead(200, { "Content-Type": metricsRegistry.contentType });
				res.end(body);
			},
			(error: unknown) => {
				logger.error(
					"Failed to collect metrics",
					error instanceof Error ? error : new Error(String(error)),
				);
				res.writeHead(500).end();
			},
		);
	});
	server.listen(port);
	return server;
}
