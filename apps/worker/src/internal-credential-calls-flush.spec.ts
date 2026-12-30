import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
	flushInternalCredentialCalls,
	INTERNAL_CREDENTIAL_CALLS_KEY,
	recordInternalCredentialCall,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type { InternalCredentialCallOutcome } from "@llmgateway/actions";

const LATE_IN_HOUR_MS = 59 * 60_000;

describe("internal credential calls flush", () => {
	const providerKeyId = "internal-calls-test-key";
	const model = "omni-moderation-latest";
	const hour = new Date("2026-05-04T10:00:00.000Z");
	const flushingKey = `${INTERNAL_CREDENTIAL_CALLS_KEY}:flushing`;
	const stats = tables.providerKeyInternalHourlyStats;

	async function cleanup() {
		await redisClient.del(INTERNAL_CREDENTIAL_CALLS_KEY, flushingKey);
		await db.delete(stats).where(eq(stats.providerKeyId, providerKeyId));
	}

	beforeEach(cleanup);
	afterAll(cleanup);

	async function record(
		outcomes: InternalCredentialCallOutcome[],
		at = hour,
		forModel = model,
	) {
		for (const outcome of outcomes) {
			await recordInternalCredentialCall({
				providerKeyId,
				model: forModel,
				outcome,
				now: at.getTime() + LATE_IN_HOUR_MS,
			});
		}
	}

	async function rows() {
		const found = await db.query.providerKeyInternalHourlyStats.findMany({
			where: { providerKeyId: { eq: providerKeyId } },
			orderBy: { hourTimestamp: "asc", model: "asc" },
		});
		return found.map((row) => [
			row.hourTimestamp.toISOString(),
			row.model,
			row.requestCount,
			row.clientErrorCount,
			row.gatewayErrorCount,
			row.upstreamErrorCount,
		]);
	}

	test("adds each flush to the hour and model the calls were made in", async () => {
		const nextHour = new Date(hour.getTime() + 3_600_000);
		await record(["ok", "ok", "client_error", "gateway_error"]);
		await record(["upstream_error"], nextHour);
		await record(["ok"], hour, "other|model");
		expect(await flushInternalCredentialCalls()).toBe(3);
		expect(await redisClient.exists(INTERNAL_CREDENTIAL_CALLS_KEY)).toBe(0);
		expect(await redisClient.exists(flushingKey)).toBe(0);

		await record(["ok", "upstream_error"]);
		await flushInternalCredentialCalls();
		// Nothing buffered: nothing counted twice.
		expect(await flushInternalCredentialCalls()).toBe(0);

		expect(await rows()).toEqual([
			[hour.toISOString(), model, 6, 1, 1, 1],
			[hour.toISOString(), "other|model", 1, 0, 0, 0],
			[nextHour.toISOString(), model, 1, 0, 0, 1],
		]);
	});

	test("drains a hash left behind by a failed flush, then the live one", async () => {
		await record(["ok"]);
		await redisClient.rename(INTERNAL_CREDENTIAL_CALLS_KEY, flushingKey);
		await record(["upstream_error"]);

		await flushInternalCredentialCalls();

		expect(await rows()).toEqual([[hour.toISOString(), model, 2, 0, 0, 1]]);
	});

	test("logs a failed Redis command without throwing", async () => {
		const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
		try {
			// The wrong type makes the command itself fail, not the connection.
			await redisClient.set(INTERNAL_CREDENTIAL_CALLS_KEY, "x");
			await record(["ok"]);
			expect(logged).toHaveBeenCalledOnce();
		} finally {
			logged.mockRestore();
		}
	});

	test("skips a malformed count instead of blocking the rest", async () => {
		await redisClient.hset(INTERNAL_CREDENTIAL_CALLS_KEY, "garbage", "1");
		await record(["ok"]);
		expect(await flushInternalCredentialCalls()).toBe(1);
		expect(await rows()).toHaveLength(1);
	});
});
