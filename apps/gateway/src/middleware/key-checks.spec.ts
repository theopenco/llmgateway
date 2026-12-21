import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("key check limits and access log", () => {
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

	function get(
		path: string,
		bearer?: string,
		ip = "203.0.113.10",
		scheme = "Bearer",
	) {
		return app.request(path, {
			headers: {
				"X-Client-Ip": ip,
				...(bearer && { Authorization: `${scheme} ${bearer}` }),
			},
		});
	}

	function accessLines(info: { mock: { calls: unknown[][] } }) {
		return info.mock.calls
			.filter(([message]) => message === "Gateway API request")
			.map(([, extra]) => extra as Record<string, unknown>);
	}

	beforeEach(async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		vi.stubEnv("GATEWAY_KEY_CHECK_LIMITS", "enforce");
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
		// A lowercase scheme is the same key.
		expect((await get("/v1/key", token, "203.0.113.3", "bearer")).status).toBe(
			200,
		);
		const limited = await get("/v1/key", token, "203.0.113.4", "bearer");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
	});

	test.each([
		"/v1/key",
		"/v1/credits",
		"/v1/models",
		"/v1/batches",
		"/v1/files",
	])(
		"refuses invalid keys on %s from an address with too many rejected",
		async (path) => {
			vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "0");
			vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "2");
			await insertApiKey();

			expect((await get(path, "guess-1")).status).toBe(401);
			expect((await get(path, "guess-2")).status).toBe(401);
			expect((await get(path, "guess-3")).status).toBe(429);
			// Another address, and a valid key from the same one, still pass.
			expect((await get(path, "guess-4", "198.51.100.9")).status).toBe(401);
			expect((await get(path, token)).status).not.toBe(429);
		},
	);

	test("a valid key from an address that tried many invalid ones always passes", async () => {
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "0");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "2");
		await insertApiKey();
		for (let i = 0; i < 5; i++) {
			await get("/v1/key", `guess-${i}`);
		}
		for (let i = 0; i < 5; i++) {
			expect((await get("/v1/key", token)).status).toBe(200);
		}
	});

	test("parallel invalid keys from one address cannot pass the limit together", async () => {
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "0");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "2");
		const statuses = await Promise.all(
			Array.from({ length: 10 }, async (_, i) => {
				const response = await get("/v1/key", `parallel-${i}`);
				return response.status;
			}),
		);
		expect(statuses.filter((status) => status === 401)).toHaveLength(2);
		expect(statuses.filter((status) => status === 429)).toHaveLength(8);
	});

	test("fails open when Redis does not answer", async () => {
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "1");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "1");
		const evaluate = redisClient.eval.bind(redisClient) as (
			...args: unknown[]
		) => Promise<unknown>;
		vi.spyOn(redisClient, "eval").mockImplementation(((...args: unknown[]) =>
			String(args[2]).startsWith("rate_limit:key_status:")
				? new Promise(() => {})
				: evaluate(...args)) as typeof redisClient.eval);

		for (let i = 0; i < 3; i++) {
			expect((await get("/v1/key", `hung-${i}`)).status).toBe(401);
		}
	});

	test("off, the default, neither counts nor logs", async () => {
		vi.stubEnv("GATEWAY_KEY_CHECK_LIMITS", "");
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "1");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "1");
		await insertApiKey();
		const warn = vi.spyOn(logger, "warn");
		const evaluate = vi.spyOn(redisClient, "eval");

		for (let i = 0; i < 3; i++) {
			expect((await get("/v1/key", `off-${i}`)).status).toBe(401);
			expect((await get("/v1/key", token)).status).toBe(200);
		}
		expect(
			warn.mock.calls.filter(
				([message]) => message === "Key check limit exceeded",
			),
		).toEqual([]);
		expect(
			evaluate.mock.calls.filter(([, , key]) =>
				String(key).startsWith("rate_limit:key_status:"),
			),
		).toEqual([]);
	});

	test("monitor logs and never refuses", async () => {
		vi.stubEnv("GATEWAY_KEY_CHECK_LIMITS", "monitor");
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "1");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "1");
		await insertApiKey();
		const warn = vi.spyOn(logger, "warn");

		for (let i = 0; i < 3; i++) {
			expect((await get("/v1/key", `guess-${i}`)).status).toBe(401);
			expect((await get("/v1/key", token)).status).toBe(200);
		}
		const scopes = warn.mock.calls
			.filter(([message]) => message === "Key check limit exceeded")
			.map(([, extra]) => (extra as { scope: string }).scope);
		expect(scopes).toContain("ip");
		expect(scopes).toContain("key");
	});

	test("leaves the per-key limit off batch and file work", async () => {
		vi.stubEnv("GATEWAY_KEY_STATUS_RPM_PER_KEY", "1");
		vi.stubEnv("GATEWAY_KEY_STATUS_FAILED_PER_IP", "0");
		await insertApiKey();
		for (let i = 0; i < 3; i++) {
			expect((await get("/v1/batches", token)).status).not.toBe(429);
			expect((await get("/v1/files", token)).status).not.toBe(429);
		}
	});

	test("logs rejected keys and status requests with the key id or a fingerprint", async () => {
		await insertApiKey();
		const info = vi.spyOn(logger, "info");

		await get("/v1/key", token);
		await get("/v1/models", "unknown-token");
		await get("/v1/key", token, "203.0.113.10", "bearer");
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
		// A working key on a metadata route writes no line.
		await get("/v1/models", token);

		const [keyLine, modelsLine, lowercaseLine, chatLine, ...rest] =
			accessLines(info);
		expect(rest).toEqual([]);
		expect(keyLine).toMatchObject({
			method: "GET",
			path: "/v1/key",
			status: 200,
			apiKeyId: "key-status-token-id",
			projectId: "project-id",
			clientIp: "203.0.113.10",
		});
		expect(modelsLine).toMatchObject({
			path: "/v1/models",
			status: 401,
			apiKeyId: null,
		});
		expect(typeof modelsLine?.keyFingerprint).toBe("string");
		expect(modelsLine?.keyFingerprint).not.toContain("unknown");
		expect(lowercaseLine).toMatchObject({ apiKeyId: "key-status-token-id" });
		expect(chatLine).toMatchObject({
			path: "/v1/chat/completions",
			status: 401,
		});
		expect(chatLine?.keyFingerprint).toBe(modelsLine?.keyFingerprint);

		info.mockClear();
		vi.stubEnv("GATEWAY_API_ACCESS_LOG", "false");
		await get("/v1/key", token);
		expect(accessLines(info)).toEqual([]);
	});
});
