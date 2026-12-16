import { redisClient } from "@llmgateway/cache";
import { metricsKey } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";

import type { performanceTargetSchema } from "@/chat/schemas/completions.js";
import type { z } from "@hono/zod-openapi";

const WINDOW_SECONDS = 300;
const WINDOW_MS = WINDOW_SECONDS * 1000;
const SAMPLE_LIMIT = 128;
const MIN_SAMPLES = 10;
const MAX_ROUTES = 64;

type Target = z.infer<typeof performanceTargetSchema>;
interface Route {
	modelId: string;
	providerId: string;
	region?: string;
}

function sampleKey(
	{ modelId, providerId, region }: Route,
	tier: string | null,
) {
	return `routing:performance:v1:${JSON.stringify([modelId, providerId, region, tier])}`;
}

async function runPipeline(pipeline: ReturnType<typeof redisClient.pipeline>) {
	let timer: NodeJS.Timeout | undefined;
	try {
		const results = await Promise.race([
			pipeline.exec(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Route performance metrics timed out")),
					150,
				);
			}),
		]);
		const failure = results?.find(([error]) => error)?.[0];
		if (failure) {
			throw failure;
		}
		return results ?? [];
	} finally {
		clearTimeout(timer);
	}
}

export async function recordRoutePerformance(
	route: Route,
	tier: string | null,
	durationMs: number,
	completionTokens: number | null,
	firstTokenMs?: number | null,
	firstReasoningMs?: number | null,
) {
	if (
		durationMs <= 0 ||
		!Number.isFinite(durationMs) ||
		route.providerId === "custom" ||
		route.providerId === "llmgateway"
	) {
		return;
	}
	const first = Math.min(
		firstTokenMs ?? Infinity,
		firstReasoningMs ?? Infinity,
	);
	const latency = first >= 0 && first <= durationMs ? first / 1000 : null;
	const throughput =
		completionTokens &&
		completionTokens > 0 &&
		Number.isFinite(completionTokens)
			? (completionTokens * 1000) / durationMs
			: null;
	if (latency === null && throughput === null) {
		return;
	}
	const key = sampleKey(route, tier);
	try {
		await runPipeline(
			redisClient
				.pipeline()
				.lpush(key, JSON.stringify([Date.now(), latency, throughput]))
				.ltrim(key, 0, SAMPLE_LIMIT - 1)
				.expire(key, WINDOW_SECONDS),
		);
	} catch (error) {
		logger.warn("Failed to record route performance", {
			error: toError(error),
		});
	}
}

function meetsTarget(
	values: number[],
	target: Target | undefined,
	maximum: boolean,
) {
	if (target === undefined) {
		return true;
	}
	if (values.length < MIN_SAMPLES) {
		return false;
	}
	values.sort((a, b) => a - b);
	return Object.entries(
		typeof target === "number" ? { p50: target } : target,
	).every(([key, threshold]) => {
		const rank = Math.ceil((Number(key.slice(1)) * values.length) / 100);
		const observed = values[rank - 1];
		return maximum ? observed <= threshold : observed >= threshold;
	});
}

export async function preferredPerformanceRoutes(
	candidates: Route[],
	tier: string | null,
	latency: Target | undefined,
	throughput: Target | undefined,
): Promise<ReadonlySet<string> | undefined> {
	if (latency === undefined && throughput === undefined) {
		return undefined;
	}
	const routes = candidates.filter(
		(route) =>
			route.providerId !== "custom" && route.providerId !== "llmgateway",
	);
	if (routes.length < 1 || routes.length > MAX_ROUTES) {
		return undefined;
	}
	try {
		const pipeline = redisClient.pipeline();
		for (const route of routes) {
			pipeline.lrange(sampleKey(route, tier), 0, SAMPLE_LIMIT - 1);
		}
		const results = await runPipeline(pipeline);
		const cutoff = Date.now() - WINDOW_MS;
		const preferred = new Set<string>();
		for (const [i, [, samples]] of results.entries()) {
			if (!Array.isArray(samples)) {
				continue;
			}
			const latencies: number[] = [];
			const throughputs: number[] = [];
			for (const sample of samples) {
				const [timestamp, ttft, tps] = JSON.parse(sample) as [
					number,
					number | null,
					number | null,
				];
				if (timestamp < cutoff) {
					continue;
				}
				if (ttft !== null && Number.isFinite(ttft)) {
					latencies.push(ttft);
				}
				if (tps !== null && Number.isFinite(tps)) {
					throughputs.push(tps);
				}
			}
			if (
				meetsTarget(latencies, latency, true) &&
				meetsTarget(throughputs, throughput, false)
			) {
				const route = routes[i];
				preferred.add(
					metricsKey(route.modelId, route.providerId, route.region),
				);
			}
		}
		return preferred.size ? preferred : undefined;
	} catch (error) {
		logger.warn("Routing without performance targets", {
			error: toError(error),
		});
		return undefined;
	}
}
