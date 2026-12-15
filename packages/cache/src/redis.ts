import { Redis } from "ioredis";

import { logger } from "@llmgateway/logger";

import {
	closeCacheInvalidationClients,
	fanOutCacheInvalidation,
} from "./invalidation-fanout.js";
import { baseRedisOptions } from "./redis-options.js";

export const redisClient = new Redis({
	...baseRedisOptions(),
	host: process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.REDIS_PORT) || 6379,
	password: process.env.REDIS_PASSWORD,
});

redisClient.on("error", (err) => logger.error("Redis Client Error", err));

export const LOG_QUEUE = "log_queue_" + process.env.NODE_ENV;

export const CREDIT_CHANGES_CHANNEL = `credit-changes:${redisClient.options.db}`;

export async function publishCreditChanges(organizationIds: string[]) {
	if (!organizationIds.length) {
		return;
	}
	const payload = JSON.stringify(organizationIds);
	try {
		await fanOutCacheInvalidation(
			"credit-changes",
			redisClient,
			async (client) => {
				await client.publish(CREDIT_CHANGES_CHANNEL, payload);
			},
		);
	} catch (error) {
		logger.warn("Failed to notify credit watchers", { error });
	}
}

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

export async function closeRedisClient(): Promise<void> {
	try {
		await closeCacheInvalidationClients();
		await redisClient.disconnect();
		logger.info("Redis client disconnected");
	} catch (error) {
		logger.error("Error disconnecting Redis client", error);
		throw error;
	}
}
