import { Decimal } from "decimal.js";
import { afterEach, expect, test } from "vitest";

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
