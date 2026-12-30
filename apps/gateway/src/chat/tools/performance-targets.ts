import type { ProviderMetrics } from "@llmgateway/db";

/**
 * Metrics keys of the routes whose recent averages meet every requested
 * target. Reads only the routing metrics the request already loaded (SWR
 * cached), so preferences add no lookup. Undefined without targets.
 */
export function preferredPerformanceRoutes(
	metricsMap: ReadonlyMap<string, ProviderMetrics>,
	maxLatencySeconds: number | undefined,
	minThroughput: number | undefined,
): ReadonlySet<string> | undefined {
	if (maxLatencySeconds === undefined && minThroughput === undefined) {
		return undefined;
	}
	const preferred = new Set<string>();
	for (const [key, metrics] of metricsMap) {
		if (
			maxLatencySeconds !== undefined &&
			(metrics.averageLatency === undefined ||
				metrics.averageLatency > maxLatencySeconds * 1000)
		) {
			continue;
		}
		if (
			minThroughput !== undefined &&
			(metrics.throughput === undefined || metrics.throughput < minThroughput)
		) {
			continue;
		}
		preferred.add(key);
	}
	return preferred;
}
