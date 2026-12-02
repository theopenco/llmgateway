import { Redis } from "ioredis";

import { logger } from "@llmgateway/logger";

import { redisTlsOptions } from "./redis-tls.js";

export const redisClient = new Redis({
	host: process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.REDIS_PORT) || 6379,
	password: process.env.REDIS_PASSWORD,
	// Logical database index. Deployments leave this at 0; the unit suite gives
	// every vitest worker its own so the files can run in parallel.
	db: Number(process.env.REDIS_DB) || 0,
	// Batch commands issued in the same event-loop tick into one round trip.
	// The gateway hot path issues dozens of independent commands per request
	// (rate-limit peeks, discount lookups, cached queries) on this single
	// connection; without pipelining they serialize RTT-by-RTT. No consumer
	// of this client uses blocking commands or subscriptions.
	enableAutoPipelining: true,
	...redisTlsOptions("REDIS"),
});

redisClient.on("error", (err) => logger.error("Redis Client Error", err));

export const LOG_QUEUE = "log_queue_" + process.env.NODE_ENV;

export async function publishToQueue(
	queue: string,
	message: unknown,
): Promise<void> {
	try {
		await redisClient.lpush(queue, JSON.stringify(message));
	} catch (error) {
		const msg = message as Record<string, unknown> | undefined;
		const item = msg
			? {
					requestId: msg.requestId,
					organizationId: msg.organizationId,
					projectId: msg.projectId,
					usedModel: msg.usedModel,
					usedProvider: msg.usedProvider,
				}
			: undefined;
		logger.error("Error publishing to queue", error, { queue, item });
		throw error;
	}
}

export async function consumeFromQueue(
	queue: string,
	count = 100,
): Promise<string[] | null> {
	try {
		const result = await redisClient.lpop(queue, count);

		if (!result) {
			return null;
		}

		return result;
	} catch (error) {
		logger.error("Error consuming from queue", error);
		throw error;
	}
}

export async function closeRedisClient(): Promise<void> {
	try {
		await redisClient.disconnect();
		logger.info("Redis client disconnected");
	} catch (error) {
		logger.error("Error disconnecting Redis client", error);
		throw error;
	}
}
