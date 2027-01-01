import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { processLogQueue } from "worker";

import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { resolvePathRateLimit } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { RATE_LIMIT_LOG_SAMPLE_SIZE } from "./lib/client-error-log.js";
import { checkEndCustomerRateLimit } from "./lib/org-rate-limit.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import {
	sdkToken,
	seedGatewaySdkSession,
} from "./test-utils/gateway-sdk-session.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const orgWindow = "rate_limit:org_path:org-id:chat_completions";

function chat(token: string, clientIp = "198.51.100.7") {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			"X-Forwarded-For": clientIp,
		},
		body: JSON.stringify({
			model: "gpt-4o-mini",
			messages: [{ role: "user", content: "Hello" }],
		}),
	});
}

// Principals the organization restricted must not spend the budget that every
// other key and end user of the organization depends on.
describe("org rate limit for restricted principals", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		vi.stubEnv("GATEWAY_RATE_LIMITS_ENABLED", "true");
		vi.stubEnv("GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM", "4");
		await db.insert(tables.apiKey).values({
			id: "restricted-key",
			...hashApiKeyForStorage("restricted-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Office-only key",
		});
		await db.insert(tables.apiKeyIamRule).values({
			id: "restricted-rule",
			apiKeyId: "restricted-key",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["10.0.0.0/8"] },
		});
	});

	afterEach(() => vi.unstubAllEnvs());

	test("a key refused by its IP rules takes nothing from the org", async () => {
		for (let i = 0; i < RATE_LIMIT_LOG_SAMPLE_SIZE + 5; i++) {
			expect((await chat("restricted-token", "203.0.113.9")).status).toBe(403);
		}
		expect(await redisClient.zcard(orgWindow)).toBe(0);
		// Its rejections are logged only as a sample.
		const logs = await waitForLogs(RATE_LIMIT_LOG_SAMPLE_SIZE);
		await processLogQueue();
		expect(logs).toHaveLength(RATE_LIMIT_LOG_SAMPLE_SIZE);
		expect(await db.query.log.findMany()).toHaveLength(logs.length);
	});

	test("one end customer uses only a share of the org budget", async () => {
		await seedGatewaySdkSession();
		const statuses: number[] = [];
		for (let i = 0; i < 3; i++) {
			statuses.push((await chat(sdkToken)).status);
		}
		// A quarter of 4 requests per minute.
		expect(statuses.slice(1)).toEqual([429, 429]);
		expect(await redisClient.zcard(orgWindow)).toBe(1);
	});

	test("the end-customer share scales with the org's spend tier", async () => {
		const config = resolvePathRateLimit("/v1/chat/completions", "POST");
		if (!config) {
			throw new Error("chat completions has no rate limit");
		}
		const result = await checkEndCustomerRateLimit(
			"end-customer-id",
			config,
			"regular",
			async () => await Promise.resolve(3),
		);
		expect(result.limit).toBe(3);
	});
});
