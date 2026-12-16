import { randomUUID } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";

import { storageRedisClient, redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

import type { TrainingAccess } from "./access.js";

export const DAY_SECONDS = 86_400;

export function resourceKey({ scope }: TrainingAccess, id: string) {
	return `fine-tuning:${scope}:${id}`;
}

export async function requireOwned(access: TrainingAccess, id: string) {
	const value = await storageRedisClient.get(resourceKey(access, id));
	if (!value) {
		throw new HTTPException(404, { message: "Fine-tuning resource not found" });
	}
	return value;
}

export async function reserveSubmission(
	access: TrainingAccess,
	operation: "upload" | "create",
) {
	const key = resourceKey(
		access,
		`${operation}:${Math.floor(Date.now() / 86_400_000)}`,
	);
	const result = await storageRedisClient
		.multi()
		.incr(key)
		.expire(key, DAY_SECONDS)
		.exec();
	if (
		!result ||
		result.some(([error]) => error) ||
		typeof result[0][1] !== "number"
	) {
		throw new HTTPException(503, {
			message: "Could not reserve fine-tuning capacity",
		});
	}
	if (result[0][1] > (operation === "upload" ? 20 : 5)) {
		throw new HTTPException(429, {
			message: "Daily fine-tuning limit reached",
		});
	}
}

export async function acquirePoll(access: TrainingAccess) {
	const now = Date.now();
	const member = randomUUID();
	const inflight = resourceKey(access, "inflight");
	const minute = resourceKey(access, "polls");
	if (
		!(await checkAndAddSlidingWindow(minute, 60, 60, now, member)).allowed ||
		!(await checkAndAddSlidingWindow(inflight, 60, 4, now, member)).allowed
	) {
		throw new HTTPException(429, {
			message: "Fine-tuning polling limit reached",
		});
	}
	return async () => {
		const result = await redisClient.pipeline().zrem(inflight, member).exec();
		if (!result || result[0][0]) {
			logger.warn("Fine-tuning polling slot will expire automatically");
		}
	};
}
