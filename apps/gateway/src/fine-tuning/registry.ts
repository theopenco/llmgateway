import { randomUUID } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";

import { storageRedisClient, redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

import type { TrainingAccess } from "./access.js";

export const FINE_TUNING_KEY_PREFIX = "fine-tuning:";

export const DAY_SECONDS = 86_400;

export function resourceKey({ scope }: TrainingAccess, id: string) {
	return `${FINE_TUNING_KEY_PREFIX}${scope}:${id}`;
}

export async function requireOwned(access: TrainingAccess, id: string) {
	const value = await storageRedisClient.get(resourceKey(access, id));
	if (!value) {
		throw new HTTPException(404, { message: "Fine-tuning resource not found" });
	}
	return value;
}

export function quotaKey({ quotaScope }: TrainingAccess, id: string) {
	return `${FINE_TUNING_KEY_PREFIX}${quotaScope}:${id}`;
}

export async function reserveSubmission(
	access: TrainingAccess,
	claim?: { key: string; nonce: string; pin: string; ttl: number },
) {
	access.signal.throwIfAborted();
	const operation = claim ? "create" : "upload";
	const key = quotaKey(
		access,
		`${operation}:${Math.floor(Date.now() / 86_400_000)}`,
	);
	const keys = claim ? [key, claim.key] : [key];
	const nonce = claim?.nonce ?? randomUUID();
	const value = claim ? `${nonce}:${claim.pin}` : "";
	const result = await storageRedisClient.eval(
		`if redis.call('SISMEMBER', KEYS[1], ARGV[2]) == 1 then
			if KEYS[2] and redis.call('GET', KEYS[2]) ~= ARGV[4] then return 409 end
			return 1
		end
		if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 429 end
		redis.call('SADD', KEYS[1], ARGV[2])
		redis.call('EXPIRE', KEYS[1], ARGV[3])
		if KEYS[2] and not redis.call('SET', KEYS[2], ARGV[4], 'EX', ARGV[5], 'NX') then return 409 end
		return 1`,
		keys.length,
		...keys,
		claim ? 5 : 20,
		nonce,
		DAY_SECONDS,
		value,
		claim?.ttl ?? 0,
	);
	if (result === 429) {
		throw new HTTPException(429, {
			message: "Daily fine-tuning limit reached",
		});
	}
	if (result === 409) {
		throw new HTTPException(409, {
			message:
				"This training file was already submitted. Check existing jobs before uploading again.",
		});
	}
	if (result !== 1) {
		throw new HTTPException(503, {
			message: "Could not reserve fine-tuning capacity",
		});
	}
	return async () => {
		await storageRedisClient.eval(
			`if KEYS[2] and redis.call('GET', KEYS[2]) == ARGV[2] then redis.call('DEL', KEYS[2]) end
			return redis.call('SREM', KEYS[1], ARGV[1])`,
			keys.length,
			...keys,
			nonce,
			value,
		);
	};
}

export async function acquirePoll(access: TrainingAccess) {
	const now = Date.now();
	const member = randomUUID();
	const inflight = quotaKey(access, "inflight");
	const minute = quotaKey(access, "polls");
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
