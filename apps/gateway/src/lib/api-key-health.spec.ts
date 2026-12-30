import { describe, it, expect, beforeEach } from "vitest";

import {
	isKeyHealthy,
	isTrackedKeyHealthy,
	reportKeySuccess,
	reportKeyError,
	reportTrackedKeyError,
	getKeyHealth,
	getKeyMetrics,
	getAllKeyMetrics,
	getTrackedKeyMetrics,
	calculateUptimePenalty,
	resetKeyHealth,
	UPTIME_PENALTY_THRESHOLD,
} from "./api-key-health.js";

describe("api-key-health", () => {
	beforeEach(() => {
		resetKeyHealth();
	});

	describe("isKeyHealthy", () => {
		it("should return true for keys with no health data", () => {
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(true);
		});

		it("should return true after successful requests", () => {
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(true);
		});

		it("should return true after fewer than threshold errors", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(true);
		});

		it("should return false after reaching error threshold", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(false);
		});

		it("should return false for permanently blacklisted keys (401)", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 401);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(false);
		});

		it("should return false for permanently blacklisted keys (403)", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 403);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(false);
		});

		it("should count 402 out-of-funds responses against the key", () => {
			const body =
				'{"error":{"code":"401008","message":"The free trial quota for the service has been exhausted and postpaid billing is not enabled."}}';
			reportKeyError("LLM_TENCENT_API_KEY", 0, 402, body);
			reportKeyError("LLM_TENCENT_API_KEY", 0, 402, body);
			reportKeyError("LLM_TENCENT_API_KEY", 0, 402, body);
			expect(isKeyHealthy("LLM_TENCENT_API_KEY", 0)).toBe(false);
			expect(getKeyMetrics("LLM_TENCENT_API_KEY", 0).uptime).toBe(0);
		});

		it("should count out-of-funds payloads on other 4xx codes", () => {
			const body =
				"Your credit balance is too low to access the Anthropic API.";
			reportKeyError("LLM_ANTHROPIC_API_KEY", 0, 400, body);
			reportKeyError("LLM_ANTHROPIC_API_KEY", 0, 400, body);
			reportKeyError("LLM_ANTHROPIC_API_KEY", 0, 400, body);
			expect(isKeyHealthy("LLM_ANTHROPIC_API_KEY", 0)).toBe(false);
		});

		it.each([408, 424])("should count a %i against the key", (status) => {
			reportKeyError("LLM_AZURE_API_KEY", 0, status);
			reportKeyError("LLM_AZURE_API_KEY", 0, status);
			reportKeyError("LLM_AZURE_API_KEY", 0, status);
			expect(isKeyHealthy("LLM_AZURE_API_KEY", 0)).toBe(false);
			expect(getKeyMetrics("LLM_AZURE_API_KEY", 0).permanentlyBlacklisted).toBe(
				false,
			);
		});

		it("should count an Azure deployment without quota against the key", () => {
			const body =
				'{"error":{"message":"Insufficient quota available for instant inference."}}';
			reportKeyError("LLM_AZURE_API_KEY", 0, 400, body);
			reportKeyError("LLM_AZURE_API_KEY", 0, 400, body);
			reportKeyError("LLM_AZURE_API_KEY", 0, 400, body);
			expect(isKeyHealthy("LLM_AZURE_API_KEY", 0)).toBe(false);
		});

		it("should not permanently blacklist an out-of-funds key", () => {
			reportKeyError("LLM_TENCENT_API_KEY", 0, 402);
			expect(
				getKeyMetrics("LLM_TENCENT_API_KEY", 0).permanentlyBlacklisted,
			).toBe(false);
			expect(isKeyHealthy("LLM_TENCENT_API_KEY", 0)).toBe(true);
		});

		it("should count 402 against tracked provider keys", () => {
			reportTrackedKeyError("provider-key-402", 402);
			reportTrackedKeyError("provider-key-402", 402);
			reportTrackedKeyError("provider-key-402", 402);
			expect(isTrackedKeyHealthy("provider-key-402")).toBe(false);
		});

		it("should track different keys independently", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);

			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(false);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 1)).toBe(true);
			expect(isKeyHealthy("LLM_ANTHROPIC_API_KEY", 0)).toBe(true);
		});

		it("should propagate auth blacklist across selection scopes", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 401, undefined, "gpt-4");
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "gpt-4")).toBe(false);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "claude-3-5-sonnet")).toBe(
				false,
			);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(false);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 1, "gpt-4")).toBe(true);
		});

		it("should propagate invalid-key payload blacklist across scopes", () => {
			reportKeyError(
				"LLM_OPENAI_API_KEY",
				0,
				400,
				"API key not valid. Please pass a valid API key.",
				"gpt-4",
			);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "gpt-4")).toBe(false);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "claude-3-5-sonnet")).toBe(
				false,
			);
		});

		it("should keep non-auth uptime penalties scoped per model", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500, undefined, "gpt-4");
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500, undefined, "gpt-4");
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500, undefined, "gpt-4");

			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "gpt-4")).toBe(false);
			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "claude-3-5-sonnet")).toBe(
				true,
			);
		});

		it("should propagate tracked-key auth blacklist across scopes", () => {
			reportTrackedKeyError("provider-key-1", 401, undefined, "gpt-4");
			expect(isTrackedKeyHealthy("provider-key-1", "gpt-4")).toBe(false);
			expect(isTrackedKeyHealthy("provider-key-1", "claude-3-5-sonnet")).toBe(
				false,
			);
			expect(isTrackedKeyHealthy("provider-key-1")).toBe(false);
			expect(isTrackedKeyHealthy("provider-key-2", "gpt-4")).toBe(true);
		});

		// Vertex answers 403 PERMISSION_DENIED for one model (no access, or a
		// prompt rejected under its terms of use) while the key serves the rest.
		it("should keep a 403 blacklist scoped to its model mapping", () => {
			const rejection =
				'{"error":{"code":403,"message":"Request rejected in accordance with our terms of use and policies.","status":"PERMISSION_DENIED"}}';
			reportTrackedKeyError("provider-key-1", 403, rejection, "gemini-4-argon");
			reportKeyError(
				"LLM_GOOGLE_VERTEX_API_KEY",
				0,
				403,
				rejection,
				"gemini-4-argon",
			);

			expect(isTrackedKeyHealthy("provider-key-1", "gemini-4-argon")).toBe(
				false,
			);
			expect(isTrackedKeyHealthy("provider-key-1", "gemini-3.7-flash")).toBe(
				true,
			);
			expect(isTrackedKeyHealthy("provider-key-1")).toBe(true);
			expect(
				getTrackedKeyMetrics("provider-key-1", "gemini-3.7-flash"),
			).toMatchObject({ permanentlyBlacklisted: false, uptime: 100 });
			expect(
				isKeyHealthy("LLM_GOOGLE_VERTEX_API_KEY", 0, "gemini-4-argon"),
			).toBe(false);
			expect(
				isKeyHealthy("LLM_GOOGLE_VERTEX_API_KEY", 0, "gemini-3.7-flash"),
			).toBe(true);
		});

		it("should still blacklist the whole key on a 403 with invalid-key text", () => {
			reportTrackedKeyError(
				"provider-key-1",
				403,
				"API key not valid. Please pass a valid API key.",
				"gemini-4-argon",
			);
			expect(isTrackedKeyHealthy("provider-key-1", "gemini-3.7-flash")).toBe(
				false,
			);
		});

		it("should surface unscoped blacklist in metrics for new scopes", () => {
			reportTrackedKeyError("provider-key-1", 401, undefined, "gpt-4");
			const metrics = getTrackedKeyMetrics(
				"provider-key-1",
				"claude-3-5-sonnet",
			);
			expect(metrics.permanentlyBlacklisted).toBe(true);
			expect(metrics.uptime).toBe(0);
		});

		it("should report zero uptime for blacklisted keys even with prior successes in another scope", () => {
			reportKeySuccess("LLM_OPENAI_API_KEY", 0, "gpt-4");
			reportKeySuccess("LLM_OPENAI_API_KEY", 0, "gpt-4");
			reportKeyError(
				"LLM_OPENAI_API_KEY",
				0,
				401,
				undefined,
				"claude-3-5-sonnet",
			);

			const successScopeMetrics = getKeyMetrics(
				"LLM_OPENAI_API_KEY",
				0,
				"gpt-4",
			);
			expect(successScopeMetrics.permanentlyBlacklisted).toBe(true);
			expect(successScopeMetrics.uptime).toBe(0);

			const unscopedMetrics = getKeyMetrics("LLM_OPENAI_API_KEY", 0);
			expect(unscopedMetrics.permanentlyBlacklisted).toBe(true);
			expect(unscopedMetrics.uptime).toBe(0);
		});
	});

	describe("reportKeySuccess", () => {
		it("should reset consecutive errors", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);

			reportKeySuccess("LLM_OPENAI_API_KEY", 0);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.consecutiveErrors).toBe(0);
		});

		it("should not reset permanently blacklisted keys", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 401);
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);

			expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0)).toBe(false);
		});
	});

	describe("reportKeyError", () => {
		it("should increment consecutive errors", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.consecutiveErrors).toBe(1);
		});

		it("should update last error time", () => {
			const before = Date.now();
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			const after = Date.now();

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.lastErrorTime).toBeGreaterThanOrEqual(before);
			expect(health?.lastErrorTime).toBeLessThanOrEqual(after);
		});

		it("should permanently blacklist on 401", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 401);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.permanentlyBlacklisted).toBe(true);
		});

		it("should permanently blacklist on 403", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 403);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.permanentlyBlacklisted).toBe(true);
		});

		// Bedrock answers a web search request with 401 when the key lacks the
		// bedrock-websearch:* permissions, though it serves everything else.
		it("keeps a key that is only denied web search", () => {
			const denial =
				'{"error":{"code":"access_denied","message":"Access denied: web search is not authorized for this identity."}}';
			reportKeyError("LLM_AWS_BEDROCK_API_KEY", 0, 401, denial, "gpt-6-sol");
			reportTrackedKeyError("key-1", 401, denial, "gpt-6-sol");

			expect(isKeyHealthy("LLM_AWS_BEDROCK_API_KEY", 0)).toBe(true);
			expect(isKeyHealthy("LLM_AWS_BEDROCK_API_KEY", 0, "gpt-6-sol")).toBe(
				true,
			);
			expect(isTrackedKeyHealthy("key-1")).toBe(true);
		});

		it("should not permanently blacklist on other errors", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 429);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 502);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.permanentlyBlacklisted).toBe(false);
		});

		it("should ignore non-exempt 4xx errors for uptime routing", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 400);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 422);

			expect(getKeyHealth("LLM_OPENAI_API_KEY", 0)).toBeDefined();
			expect(getKeyMetrics("LLM_OPENAI_API_KEY", 0)).toMatchObject({
				uptime: 100,
				totalRequests: 0,
				consecutiveErrors: 0,
				permanentlyBlacklisted: false,
			});
		});

		it("should still track 404, 409 and 429 for uptime routing", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 404);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 409);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 429);

			expect(getKeyMetrics("LLM_OPENAI_API_KEY", 0)).toMatchObject({
				uptime: 0,
				totalRequests: 3,
				consecutiveErrors: 3,
				permanentlyBlacklisted: false,
			});
		});

		it("should still permanently blacklist ignored 4xx with permanent auth text", () => {
			reportKeyError(
				"LLM_OPENAI_API_KEY",
				0,
				400,
				"API Key not found. Please pass a valid API key.",
			);

			expect(getKeyMetrics("LLM_OPENAI_API_KEY", 0)).toMatchObject({
				uptime: 0,
				totalRequests: 1,
				consecutiveErrors: 0,
				permanentlyBlacklisted: true,
			});
		});

		it("should permanently blacklist ignored 4xx with invalid key text", () => {
			reportKeyError(
				"LLM_OPENAI_API_KEY",
				0,
				400,
				"API key not valid. Please pass a valid API key.",
			);

			expect(getKeyMetrics("LLM_OPENAI_API_KEY", 0)).toMatchObject({
				uptime: 0,
				totalRequests: 1,
				consecutiveErrors: 0,
				permanentlyBlacklisted: true,
			});
		});
	});

	describe("getKeyHealth", () => {
		it("should return undefined for unknown keys", () => {
			expect(getKeyHealth("LLM_UNKNOWN", 0)).toBeUndefined();
		});

		it("should return health data for known keys", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health).toBeDefined();
			expect(health?.consecutiveErrors).toBe(1);
		});
	});

	describe("resetKeyHealth", () => {
		it("should clear all health data", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_ANTHROPIC_API_KEY", 1, 401);

			resetKeyHealth();

			expect(getKeyHealth("LLM_OPENAI_API_KEY", 0)).toBeUndefined();
			expect(getKeyHealth("LLM_ANTHROPIC_API_KEY", 1)).toBeUndefined();
		});
	});

	describe("getKeyMetrics", () => {
		it("should return 100% uptime for unknown keys", () => {
			const metrics = getKeyMetrics("LLM_UNKNOWN", 0);
			expect(metrics.uptime).toBe(100);
			expect(metrics.totalRequests).toBe(0);
			expect(metrics.consecutiveErrors).toBe(0);
			expect(metrics.permanentlyBlacklisted).toBe(false);
		});

		it("should return 100% uptime for all successful requests", () => {
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);

			const metrics = getKeyMetrics("LLM_OPENAI_API_KEY", 0);
			expect(metrics.uptime).toBe(100);
			expect(metrics.totalRequests).toBe(3);
		});

		it("should calculate uptime based on success/error ratio", () => {
			// 7 successes, 3 errors = 70% uptime
			for (let i = 0; i < 7; i++) {
				reportKeySuccess("LLM_OPENAI_API_KEY", 0);
			}
			for (let i = 0; i < 3; i++) {
				reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			}

			const metrics = getKeyMetrics("LLM_OPENAI_API_KEY", 0);
			expect(metrics.uptime).toBe(70);
			expect(metrics.totalRequests).toBe(10);
		});

		it("should track permanently blacklisted status", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 401);

			const metrics = getKeyMetrics("LLM_OPENAI_API_KEY", 0);
			expect(metrics.permanentlyBlacklisted).toBe(true);
		});

		it("should track consecutive errors", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);

			const metrics = getKeyMetrics("LLM_OPENAI_API_KEY", 0);
			expect(metrics.consecutiveErrors).toBe(2);
		});
	});

	describe("getAllKeyMetrics", () => {
		it("should return metrics for all key indices", () => {
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);
			reportKeyError("LLM_OPENAI_API_KEY", 1, 500);

			const metrics = getAllKeyMetrics("LLM_OPENAI_API_KEY", 3);
			expect(metrics).toHaveLength(3);
			expect(metrics[0].totalRequests).toBe(1);
			expect(metrics[0].uptime).toBe(100);
			expect(metrics[1].totalRequests).toBe(1);
			expect(metrics[1].uptime).toBe(0);
			expect(metrics[2].totalRequests).toBe(0);
			expect(metrics[2].uptime).toBe(100); // No data = 100%
		});
	});

	describe("calculateUptimePenalty", () => {
		it("should return 0 penalty for uptime >= threshold", () => {
			expect(calculateUptimePenalty(100)).toBe(0);
			expect(calculateUptimePenalty(UPTIME_PENALTY_THRESHOLD)).toBe(0);
		});

		it("should return increasing penalty for lower uptime", () => {
			const penalty90 = calculateUptimePenalty(90);
			const penalty80 = calculateUptimePenalty(80);
			const penalty70 = calculateUptimePenalty(70);
			const penalty50 = calculateUptimePenalty(50);

			expect(penalty90).toBeGreaterThan(0);
			expect(penalty80).toBeGreaterThan(penalty90);
			expect(penalty70).toBeGreaterThan(penalty80);
			expect(penalty50).toBeGreaterThan(penalty70);
		});

		it("should have approximately expected penalty values", () => {
			// Based on the formula: ((95 - uptime) / 95 * 5)^2
			expect(calculateUptimePenalty(90)).toBeCloseTo(0.069, 1);
			expect(calculateUptimePenalty(80)).toBeCloseTo(0.62, 1);
			expect(calculateUptimePenalty(70)).toBeCloseTo(1.73, 1);
		});
	});

	describe("history tracking", () => {
		it("should track success in history", () => {
			reportKeySuccess("LLM_OPENAI_API_KEY", 0);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.history).toHaveLength(1);
			expect(health?.history[0].success).toBe(true);
		});

		it("should track errors in history", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 500);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.history).toHaveLength(1);
			expect(health?.history[0].success).toBe(false);
		});

		it("should track permanent blacklist errors in history", () => {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 401);

			const health = getKeyHealth("LLM_OPENAI_API_KEY", 0);
			expect(health?.history).toHaveLength(1);
			expect(health?.history[0].success).toBe(false);
			expect(health?.permanentlyBlacklisted).toBe(true);
		});
	});
});
