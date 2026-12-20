import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("key status limits and access log", () => {
	const harness = createGatewayApiTestHarness();
	const token = ["real", "key", "status", "token"].join("-");

	async function insertApiKey() {
		await db.insert(tables.apiKey).values({
			id: "key-status-token-id",
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Key status test key",
			createdBy: "user-id",
		});
	}

	function get(path: string, bearer?: string, ip = "203.0.113.10") {
		return app.request(path, {
			headers: {
				"X-Client-Ip": ip,
				...(bearer && { Authorization: `Bearer ${bearer}` }),
			},
		});
	}

	beforeEach(async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		const keys = await redisClient.keys("rate_limit:key_status:*");
		if (keys.length > 0) {
			await redisClient.del(...keys);
		}
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	test("limits one key across /v1/key and /v1/credits, from any IP", async () => {
		expect(harness).toBeDefined();
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "3");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "0");
		await insertApiKey();

		expect((await get("/v1/key", token, "203.0.113.1")).status).toBe(200);
		expect((await get("/v1/credits", token, "203.0.113.2")).status).toBe(200);
		expect((await get("/v1/key", token, "203.0.113.3")).status).toBe(200);
		const limited = await get("/v1/key", token, "203.0.113.4");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
	});

	test("refuses one IP after too many rejected keys, never for valid ones", async () => {
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "0");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "2");
		await insertApiKey();

		// Valid keys from a shared address never count.
		for (let i = 0; i < 5; i++) {
			expect((await get("/v1/key", token)).status).toBe(200);
		}
		expect((await get("/v1/key", "guess-1")).status).toBe(401);
		expect((await get("/v1/credits", "guess-2")).status).toBe(401);
		expect((await get("/v1/key", "guess-3")).status).toBe(429);
		expect((await get("/v1/key", "guess-4", "198.51.100.9")).status).toBe(401);
	});

	test("leaves other endpoints alone", async () => {
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "1");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "1");
		await insertApiKey();
		for (let i = 0; i < 5; i++) {
			expect((await get("/v1/models", token)).status).not.toBe(429);
		}
	});

	test("logs the API key id, or a fingerprint for an unknown token", async () => {
		await insertApiKey();
		const info = vi.spyOn(logger, "info");
		const accessLines = () =>
			info.mock.calls
				.filter(([message]) => message === "Gateway API request")
				.map(([, extra]) => extra as Record<string, unknown>);

		await get("/v1/key", token);
		await get("/v1/models", "unknown-token");
		await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer unknown-token",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				messages: [{ role: "user", content: "hi" }],
			}),
		});

		const [keyLine, modelsLine, chatLine] = accessLines();
		expect(keyLine).toMatchObject({
			method: "GET",
			path: "/v1/key",
			status: 200,
			apiKeyId: "key-status-token-id",
			projectId: "project-id",
			clientIp: "203.0.113.10",
		});
		expect(modelsLine).toMatchObject({ path: "/v1/models", apiKeyId: null });
		expect(typeof modelsLine?.keyFingerprint).toBe("string");
		expect(modelsLine?.keyFingerprint).not.toContain("unknown");
		expect(chatLine).toMatchObject({
			path: "/v1/chat/completions",
			status: 401,
		});
		expect(chatLine?.keyFingerprint).toBe(modelsLine?.keyFingerprint);

		info.mockClear();
		vi.stubEnv("GATEWAY_API_ACCESS_LOG", "false");
		await get("/v1/key", token);
		expect(accessLines()).toEqual([]);
	});
});
