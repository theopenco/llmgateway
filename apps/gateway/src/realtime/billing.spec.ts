import { Decimal } from "decimal.js";
import { afterEach, expect, test, vi } from "vitest";

import { PENDING_ALERT_LOGS_KEY, redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";

import { recordRealtimeResponse } from "./billing.js";

import type { RealtimePreflightResult } from "./preflight.js";

const ORGANIZATION_ID = "realtime-billing-spec-org";

afterEach(async () => {
	await db
		.delete(tables.log)
		.where(eq(tables.log.organizationId, ORGANIZATION_ID));
});

test("stores the beginning of a long response status", async () => {
	const status = "s".repeat(100_000);
	const none = new Decimal(0);

	await recordRealtimeResponse({
		preflight: {
			project: {
				id: "realtime-billing-spec-project",
				organizationId: ORGANIZATION_ID,
				mode: "api-keys",
			},
			apiKey: { id: "realtime-billing-spec-key" },
			usedMode: "api-keys",
			match: {
				modelId: "gpt-realtime",
				mapping: { providerId: "openai", externalId: "gpt-realtime" },
			},
		} as RealtimePreflightResult,
		sessionId: "realtime-billing-spec-session",
		requestedModel: "gpt-realtime",
		responseId: "response-1",
		responseStatus: status,
		durationMs: 1,
		responseSizeBytes: 1,
		usage: {
			totalTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			inputTextTokens: 0,
			inputAudioTokens: 0,
			inputImageTokens: 0,
			cachedTokens: 0,
			cachedTextTokens: 0,
			cachedAudioTokens: 0,
			cachedImageTokens: 0,
			outputTextTokens: 0,
			outputAudioTokens: 0,
		},
		costs: {
			inputCost: none,
			cachedInputCost: none,
			audioInputCost: none,
			imageInputCost: none,
			outputCost: none,
			audioOutputCost: none,
			totalCost: none,
		},
		pricingSnapshot: {},
		discount: 0,
		source: null,
		userAgent: undefined,
	});

	const [log] = await db
		.select()
		.from(tables.log)
		.where(eq(tables.log.organizationId, ORGANIZATION_ID));
	expect(log.finishReason).toBe(status.slice(0, 512));
	expect(log.unifiedFinishReason).toBe("unknown");
});

test("notes a managed credential's response for error alerts, and stores it without Redis", async () => {
	const none = new Decimal(0);

	const record = async (responseId: string) =>
		await recordRealtimeResponse({
			preflight: {
				project: {
					id: "realtime-billing-spec-project",
					organizationId: ORGANIZATION_ID,
					mode: "api-keys",
				},
				apiKey: { id: "realtime-billing-spec-key" },
				usedMode: "credits",
				trackedKeyHealthId: "realtime-billing-spec-managed",
				match: {
					modelId: "gpt-realtime",
					mapping: { providerId: "openai", externalId: "gpt-realtime" },
				},
			} as RealtimePreflightResult,
			sessionId: "realtime-billing-spec-session",
			requestedModel: "gpt-realtime",
			responseId,
			responseStatus: "failed",
			durationMs: 1,
			responseSizeBytes: 1,
			usage: {
				totalTokens: 0,
				inputTokens: 0,
				outputTokens: 0,
				inputTextTokens: 0,
				inputAudioTokens: 0,
				inputImageTokens: 0,
				cachedTokens: 0,
				cachedTextTokens: 0,
				cachedAudioTokens: 0,
				cachedImageTokens: 0,
				outputTextTokens: 0,
				outputAudioTokens: 0,
			},
			costs: {
				inputCost: none,
				cachedInputCost: none,
				audioInputCost: none,
				imageInputCost: none,
				outputCost: none,
				audioOutputCost: none,
				totalCost: none,
			},
			pricingSnapshot: {},
			discount: 0,
			source: null,
			userAgent: undefined,
		});

	await redisClient.del(PENDING_ALERT_LOGS_KEY);
	await record("response-1");
	const [first] = await db
		.select()
		.from(tables.log)
		.where(eq(tables.log.organizationId, ORGANIZATION_ID));
	const noted = await redisClient.hgetall(PENDING_ALERT_LOGS_KEY);
	expect(JSON.parse(noted[first.id])).toMatchObject({
		usedModel: first.usedModel,
		providerKeyId: "realtime-billing-spec-managed",
	});

	const hlen = vi
		.spyOn(redisClient, "hlen")
		.mockImplementation(() => new Promise(() => {}));
	try {
		expect(await record("response-2")).toEqual({ inserted: true });
	} finally {
		hlen.mockRestore();
		await redisClient.del(PENDING_ALERT_LOGS_KEY);
	}
});
