import {
	afterAll,
	afterEach,
	beforeEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, eq, ne, tables, type Log } from "@llmgateway/db";
import { getProviderDefinition } from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { maskToken } from "@llmgateway/shared/mask-token";

import { app } from "./app.js";
import { SAME_KEY_RETRY_DELAY_MS } from "./chat/tools/retry-with-fallback.js";
import { getApiKeyFingerprint } from "./lib/api-key-fingerprint.js";
import {
	isTrackedKeyHealthy,
	reportTrackedKeyError,
	resetKeyHealth,
} from "./lib/api-key-health.js";
import {
	startMockServer,
	stopMockServer,
	resetFailOnceCounter,
} from "./test-utils/mock-openai-server.js";
import { clearCache, waitForLogs, readAll } from "./test-utils/test-helpers.js";

describe("fallback and error status code handling", () => {
	let mockServerUrl: string;

	async function ensureBaseFixtures() {
		await db
			.insert(tables.user)
			.values({
				id: "user-id",
				name: "user",
				email: "user",
			})
			.onConflictDoNothing();

		await db
			.insert(tables.organization)
			.values({
				id: "org-id",
				name: "Test Organization",
				billingEmail: "user",
				plan: "pro",
				retentionLevel: "retain",
				credits: "100.00",
			})
			.onConflictDoNothing();

		await db
			.insert(tables.userOrganization)
			.values({
				id: "user-org-id",
				userId: "user-id",
				organizationId: "org-id",
			})
			.onConflictDoNothing();

		await db
			.insert(tables.project)
			.values({
				id: "project-id",
				name: "Test Project",
				organizationId: "org-id",
				mode: "api-keys",
			})
			.onConflictDoNothing();
	}

	async function ensureProviders(providerIds: string[]) {
		for (const providerId of providerIds) {
			const providerDefinition = getProviderDefinition(providerId);
			await db
				.insert(tables.provider)
				.values({
					id: providerId,
					name: providerDefinition?.name ?? providerId,
					description:
						providerDefinition?.description ?? `${providerId} provider`,
					cancellation: providerDefinition?.cancellation ?? false,
					color: providerDefinition?.color ?? "#000000",
					website: providerDefinition?.website ?? `https://${providerId}.com`,
					announcement: providerDefinition?.announcement,
					status: "active",
				})
				.onConflictDoNothing();
		}
	}

	async function resetTestState() {
		resetFailOnceCounter();
		resetKeyHealth();
		await clearCache();
		await db.delete(tables.modelProviderMappingHistory);

		// Sequential, children before parents: concurrent deletes on
		// cascade-linked tables (e.g. user -> account) deadlock in postgres.
		await db.delete(tables.log);
		await db.delete(tables.apiKeyIamRule);
		await db.delete(tables.apiKey);
		await db.delete(tables.providerKey);
		await db.delete(tables.userOrganization);
		await db.delete(tables.project);
		await db.delete(tables.session);
		await db.delete(tables.account);
		await db.delete(tables.verification);
		await db.delete(tables.organization);
		await db.delete(tables.user);
	}

	beforeAll(async () => {
		mockServerUrl = await startMockServer();
	});

	afterAll(() => {
		stopMockServer();
	});

	beforeEach(async () => {
		await resetTestState();
	});

	beforeEach(async () => {
		await ensureBaseFixtures();
	});

	afterEach(async () => {
		await resetTestState();
	});

	// Helper to set up API key and provider key
	async function setupKeys(provider = "openai") {
		await ensureBaseFixtures();

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"provider-key-id",
				"org-id",
			),
			provider,
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
	}

	// Helper to set up API key and llmgateway custom provider key
	async function setupCustomKeys() {
		await ensureBaseFixtures();

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"provider-key-id",
				"org-id",
			),
			provider: "llmgateway",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
	}

	async function setupMultiProviderKeys() {
		await ensureBaseFixtures();

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values([
			{
				id: "provider-key-together",
				...encryptProviderKeyForStorage(
					"sk-together-key",
					"provider-key-together",
					"org-id",
				),
				provider: "together-ai",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			},
			{
				id: "provider-key-novita",
				...encryptProviderKeyForStorage(
					"sk-novita-key",
					"provider-key-novita",
					"org-id",
				),
				provider: "novita",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			},
		]);
	}

	async function setupSingleProviderWithMultipleKeys(provider = "together-ai") {
		await ensureBaseFixtures();

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values([
			{
				id: `${provider}-key-primary`,
				...encryptProviderKeyForStorage(
					`${provider}-primary-token`,
					`${provider}-key-primary`,
					"org-id",
				),
				provider,
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			},
			{
				id: `${provider}-key-secondary`,
				...encryptProviderKeyForStorage(
					`${provider}-secondary-token`,
					`${provider}-key-secondary`,
					"org-id",
				),
				provider,
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			},
		]);
	}

	async function setupSingleProviderWithRegionalKeys(provider = "alibaba") {
		await ensureBaseFixtures();

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values([
			{
				id: `${provider}-key-singapore`,
				...encryptProviderKeyForStorage(
					`${provider}-singapore-token`,
					`${provider}-key-singapore`,
					"org-id",
				),
				provider,
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: {
					alibaba_region: "singapore",
				},
			},
			{
				id: `${provider}-key-beijing`,
				...encryptProviderKeyForStorage(
					`${provider}-beijing-token`,
					`${provider}-key-beijing`,
					"org-id",
				),
				provider,
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: {
					alibaba_region: "cn-beijing",
				},
			},
		]);
	}

	async function setRoutingMetrics(
		modelId: string,
		providerId: string,
		routingUptime: number,
		options?: {
			region?: string;
			routingLatency?: number;
			routingThroughput?: number;
			routingTotalRequests?: number;
		},
	) {
		// Seed a recent model_provider_mapping_history row whose unweighted
		// aggregates reproduce the requested uptime/latency/throughput.
		// Routing reads from this table on-demand
		// (see packages/db/src/provider-metrics-history.ts).
		const totalRequests = options?.routingTotalRequests ?? 100;
		const latency = options?.routingLatency ?? 100;
		const throughput = options?.routingThroughput ?? 100;
		const uptimeFraction = routingUptime / 100;
		const errorRate = 1 - uptimeFraction;
		const errorsCount = Math.round(totalRequests * errorRate);
		const totalDurationMs = 1000;
		const totalOutputTokens = Math.round((throughput * totalDurationMs) / 1000);
		const totalTimeToFirstToken = latency * totalRequests;
		const minuteTimestamp = new Date(Math.floor(Date.now() / 60000) * 60000);
		const mappingId = options?.region
			? `${modelId}::${providerId}::${options.region}`
			: `${modelId}::${providerId}`;

		await db
			.insert(tables.modelProviderMappingHistory)
			.values({
				modelId,
				providerId,
				modelProviderMappingId: mappingId,
				usedMode: "credits",
				minuteTimestamp,
				logsCount: totalRequests,
				errorsCount,
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: errorsCount,
				cachedCount: 0,
				totalOutputTokens,
				totalDuration: totalDurationMs,
				totalTimeToFirstToken,
				totalTimeToFirstReasoningToken: 0,
				timeToFirstTokenCount: totalRequests,
				timeToFirstReasoningTokenCount: 0,
			})
			.onConflictDoUpdate({
				target: [
					tables.modelProviderMappingHistory.modelProviderMappingId,
					tables.modelProviderMappingHistory.minuteTimestamp,
					tables.modelProviderMappingHistory.usedMode,
				],
				set: {
					logsCount: totalRequests,
					errorsCount,
					clientErrorsCount: 0,
					gatewayErrorsCount: 0,
					upstreamErrorsCount: errorsCount,
					cachedCount: 0,
					totalOutputTokens,
					totalDuration: totalDurationMs,
					totalTimeToFirstToken,
					totalTimeToFirstReasoningToken: 0,
					timeToFirstTokenCount: totalRequests,
					timeToFirstReasoningTokenCount: 0,
				},
			});
	}

	/** Ensure a regional modelProviderMapping row exists for routing tests. */
	async function ensureRegionalMapping(
		modelId: string,
		providerId: string,
		region: string,
	) {
		const id = `${modelId}::${providerId}::${region}`;
		// Ensure the parent model row exists (seed may not include it)
		await db
			.insert(tables.model)
			.values({
				id: modelId,
				name: modelId,
				description: modelId,
				family: "test",
				status: "active",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.modelProviderMapping)
			.values({
				id,
				modelId,
				providerId,
				externalId: modelId,
				region,
				status: "active",
			})
			.onConflictDoNothing();
	}

	async function insertIamRules(
		rules: Array<{
			id: string;
			ruleType: "allow_providers" | "deny_providers";
			providers: string[];
		}>,
	) {
		await db.insert(tables.apiKeyIamRule).values(
			rules.map((rule) => ({
				id: rule.id,
				apiKeyId: "token-id",
				ruleType: rule.ruleType,
				ruleValue: { providers: rule.providers },
				status: "active" as const,
			})),
		);
	}

	async function setupCustomAutoRouting() {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "org-id"));
		await db.insert(tables.apiKey).values({
			id: "auto-custom-token-id",
			...hashApiKeyForStorage("auto-custom-token"),
			projectId: "project-id",
			description: "Custom auto-routing key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values([
			{
				id: "auto-custom-provider-key",
				...encryptProviderKeyForStorage(
					"sk-custom-auto",
					"auto-custom-provider-key",
					"org-id",
				),
				provider: "custom",
				name: "my-custom",
				baseUrl: mockServerUrl,
				organizationId: "org-id",
				customModelsOnly: true,
			},
			{
				id: "auto-anthropic-provider-key",
				...encryptProviderKeyForStorage(
					"sk-anthropic-auto",
					"auto-anthropic-provider-key",
					"org-id",
				),
				provider: "anthropic",
				baseUrl: mockServerUrl,
				organizationId: "org-id",
			},
		]);
		await db.insert(tables.customModel).values({
			id: "auto-custom-model",
			providerKeyId: "auto-custom-provider-key",
			organizationId: "org-id",
			modelName: "claude-haiku-4-5",
			inputPrice: "0.1e-6",
			outputPrice: "0.2e-6",
			contextSize: 200_000,
			jsonOutput: true,
			streaming: "true",
		});
	}

	describe("custom provider auto routing", () => {
		test("streams a catalog-backed custom model", async () => {
			await setupCustomAutoRouting();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "my-custom/claude-haiku-4-5",
					messages: [{ role: "user", content: "Hello custom stream!" }],
					stream: true,
				}),
			});

			expect(res.status).toBe(200);
			const streamResult = await readAll(res.body);
			expect(streamResult.hasError).toBe(false);
			expect(streamResult.eventCount).toBeGreaterThan(0);

			const logs = await waitForLogs(1);
			expect(logs[0].usedProvider).toBe("custom");
			expect(logs[0].streamed).toBe(true);
		});

		test("routes a canonical model id to a cheaper matching custom model", async () => {
			await setupCustomAutoRouting();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					routing: "price",
					messages: [{ role: "user", content: "Hello custom route!" }],
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].requestedModel).toBe("claude-haiku-4-5");
			expect(logs[0].usedProvider).toBe("custom");
			expect(logs[0].usedModel).toBe("my-custom/claude-haiku-4-5");
			expect(Number(logs[0].cost)).toBeGreaterThan(0);
		});

		test("skips a cheaper mapping far below the model's context window, even for a short prompt", async () => {
			await setupCustomAutoRouting();
			await db
				.update(tables.customModel)
				.set({ contextSize: 1_000 })
				.where(eq(tables.customModel.id, "auto-custom-model"));

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					routing: "price",
					messages: [{ role: "user", content: "Hello" }],
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("anthropic");
			const filtered = logs[0].routingMetadata?.filteredProviders ?? [];
			expect(filtered.find((f) => f.providerId === "custom")?.codes).toContain(
				"context_size",
			);
		});

		test("honors scoring weights with a matching custom model", async () => {
			await setupCustomAutoRouting();
			await db.insert(tables.routingConfig).values({
				projectId: "project-id",
				enabled: true,
				weights: {
					price: 0,
					imagePrice: 0,
					uptime: 0,
					throughput: 1,
					latency: 0,
					cache: 0,
				},
				sticky: { enabled: false },
				providerPriorities: { anthropic: 1, custom: 1 },
			});
			await setRoutingMetrics("claude-haiku-4-5", "anthropic", 100, {
				routingThroughput: 100,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					messages: [{ role: "user", content: "Honor routing weights" }],
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(1);
			expect(logs[0].usedProvider).toBe("anthropic");
			expect(logs[0].routingMetadata?.selectionReason).toBe("weighted-score");
		});

		test("routes to a priced custom model with a matching catalog id", async () => {
			await setupCustomAutoRouting();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "auto",
					messages: [{ role: "user", content: "Hello custom auto!" }],
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("custom");
			expect(logs[0].usedModel).toBe("my-custom/claude-haiku-4-5");
			expect(Number(logs[0].cost)).toBeGreaterThan(0);
		});

		test("routes JSON schema requests to capable custom models", async () => {
			await setupCustomAutoRouting();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "auto",
					messages: [{ role: "user", content: "Return JSON" }],
					response_format: {
						type: "json_schema",
						json_schema: {
							name: "response",
							schema: { type: "object" },
						},
					},
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("custom");
			expect(logs[0].usedModel).toBe("my-custom/claude-haiku-4-5");
		});

		test("falls back after an auto-selected custom provider fails", async () => {
			await setupCustomAutoRouting();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer auto-custom-token",
				},
				body: JSON.stringify({
					model: "auto",
					messages: [
						{ role: "user", content: "TRIGGER_FAIL_ONCE custom auto" },
					],
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(2);
			const failedLog = logs.find((log: Log) => log.hasError);
			const successLog = logs.find((log: Log) => !log.hasError);
			expect(failedLog?.usedProvider).toBe("custom");
			expect(failedLog?.retried).toBe(true);
			expect(successLog?.usedProvider).toBe("anthropic");
			expect(successLog?.usedModel).toBe("anthropic/claude-haiku-4-5");
			expect(failedLog?.retriedByLogId).toBe(successLog?.id);
		});
	});

	describe("error status code classification", () => {
		test.each([false, true])(
			"retains upstream error text with retention disabled (stream=%s)",
			async (stream) => {
				await setupCustomKeys();
				await db
					.update(tables.organization)
					.set({ retentionLevel: "none" })
					.where(eq(tables.organization.id, "org-id"));

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
						"x-no-fallback": "true",
						"x-debug": "true",
					},
					body: JSON.stringify({
						model: "llmgateway/custom",
						messages: [{ role: "user", content: "TRIGGER_STATUS_400" }],
						stream,
					}),
				});

				expect(res.status).toBe(stream ? 200 : 400);
				expect(await res.text()).toContain("Invalid request: malformed input.");

				const logs = await waitForLogs(1);
				expect(logs).toHaveLength(1);
				const log = logs[0];
				expect(log.finishReason).toBe("client_error");
				expect(log.errorDetails?.statusCode).toBe(400);
				expect(JSON.parse(log.errorDetails?.responseText ?? "")).toEqual({
					error: {
						message: "Invalid request: malformed input.",
						type: "invalid_request_error",
						param: null,
						code: "invalid_request",
					},
				});
				expect(log.messages).toBeNull();
				expect(log.content).toBeNull();
				expect(log.rawRequest).toBeNull();
				expect(log.rawResponse).toBeNull();
				expect(log.upstreamRequest).toBeNull();
				expect(log.upstreamResponse).toBeNull();
			},
		);

		test("500 upstream error is classified as upstream_error with correct metadata in response and DB log", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_500" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("upstream_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(500);
			expect(log.usedProvider).toBe("llmgateway");
			expect(log.requestedModel).toBe("llmgateway/custom");
		});

		test("upstream socket close while reading the response body is classified as upstream_error (502), not an unhandled 500", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_BODY_ABORT" }],
				}),
			});

			expect(res.status).toBe(502);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("upstream_error");
			expect(json.error.code).toBe("fetch_failed");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.usedProvider).toBe("llmgateway");
			expect(log.requestedModel).toBe("llmgateway/custom");
		});

		test("null upstream response body is classified as upstream_error (502), not an unhandled 500", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_NULL_BODY" }],
				}),
			});

			expect(res.status).toBe(502);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("upstream_error");
			expect(json.error.code).toBe("fetch_failed");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails?.responseText).toBe(
				"Provider response body must be a JSON object",
			);
		});

		test("mid-body failure marks the routed provider attempt as failed, not a succeeded routing attempt", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					// Auto-routed (no provider prefix) so routingMetadata is populated.
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_BODY_ABORT" }],
				}),
			});

			expect(res.status).toBe(502);

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);
			const log = logs[0];
			expect(log.hasError).toBe(true);
			expect(log.finishReason).toBe("upstream_error");

			// The headers arrived (2xx) but the body read failed, so the provider
			// must not be recorded as a succeeded (green) routing attempt.
			const routing = log.routingMetadata?.routing ?? [];
			expect(routing.length).toBeGreaterThanOrEqual(1);
			expect(routing.every((a) => a.succeeded === false)).toBe(true);
			expect(routing.some((a) => a.error_type === "upstream_error")).toBe(true);

			// The used provider's score is flagged as failed.
			const usedScore = log.routingMetadata?.providerScores?.find(
				(s) => s.providerId === log.usedProvider,
			);
			expect(usedScore?.failed).toBe(true);
		});

		test("429 rate limit is classified as upstream_error with correct error details in DB log", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_429" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("upstream_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(429);
			expect(log.errorDetails?.responseText).toContain("rate_limit");
		});

		test("404 not found is classified as upstream_error with correct error details in DB log", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_404" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("upstream_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(404);
			expect(log.errorDetails?.responseText).toContain("model_not_found");
		});

		test.each([408, 424])(
			"a provider %i is an upstream_error, not passed through",
			async (statusCode) => {
				await setupCustomKeys();

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "llmgateway/custom",
						messages: [
							{ role: "user", content: `TRIGGER_STATUS_${statusCode}` },
						],
					}),
				});

				expect(res.status).toBe(500);
				expect((await res.json()).error.type).toBe("upstream_error");

				const logs = await waitForLogs(1);
				expect(logs).toHaveLength(1);
				expect(logs[0].finishReason).toBe("upstream_error");
				expect(logs[0].errorDetails?.statusCode).toBe(statusCode);
			},
		);

		test("a provider 400 for missing quota is a gateway_error, not passed through as 400", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_NO_QUOTA_400" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json.error.type).toBe("gateway_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);
			expect(logs[0].finishReason).toBe("gateway_error");
			expect(logs[0].errorDetails?.statusCode).toBe(400);
		});

		test("401 auth error is classified as gateway_error with correct error details in DB log", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_401" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("gateway_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("gateway_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(401);
			expect(log.errorDetails?.responseText).toContain("authentication_error");
		});

		test("403 forbidden is classified as gateway_error with correct error details in DB log", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_403" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("gateway_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("gateway_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(403);
		});

		test("503 service unavailable is classified as upstream_error", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_503" }],
				}),
			});

			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
			expect(json.error.type).toBe("upstream_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(503);
		});
	});

	describe("response metadata on successful requests", () => {
		test("non-streaming success includes metadata with requested and used model/provider", async () => {
			await setupKeys("openai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const responseRequestId = res.headers.get("x-request-id");
			expect(responseRequestId).toBeTruthy();
			const json = await res.json();

			// Verify response metadata
			expect(json).toHaveProperty("metadata");
			expect(json.metadata).toHaveProperty("request_id", responseRequestId);
			expect(json.metadata).toHaveProperty(
				"requested_model",
				"openai/gpt-4o-mini",
			);
			expect(json.metadata).toHaveProperty("requested_provider", "openai");
			expect(json.metadata).toHaveProperty("used_provider", "openai");
			expect(json.metadata).toHaveProperty("used_model");
			expect(json.metadata).toHaveProperty("underlying_used_model");

			// Verify DB log entry
			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.requestedModel).toBe("openai/gpt-4o-mini");
			expect(log.requestedProvider).toBe("openai");
			expect(log.usedProvider).toBe("openai");
			expect(log.finishReason).toBe("stop");
			expect(log.hasError).toBe(false);
			expect(log.streamed).toBe(false);
		});

		test("non-streaming success with llmgateway/custom includes correct metadata", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();

			expect(json).toHaveProperty(["choices", 0, "message", "content"]);
			expect(json.choices[0].message.content).toContain("Hello!");

			// Verify DB log entry has correct model info
			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.requestedModel).toBe("llmgateway/custom");
			expect(log.usedProvider).toBe("llmgateway");
			expect(log.finishReason).toBe("stop");
			expect(log.hasError).toBe(false);
		});
	});

	describe("provider measurements", () => {
		afterEach(() => vi.restoreAllMocks());

		function complete(
			upstream: Response,
			options: Record<string, unknown> = {},
		) {
			vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(upstream);
			return app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"X-No-Fallback": "true",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "Say hello" }],
					...options,
				}),
			});
		}

		function chunk(
			delta: Record<string, string>,
			reason: string | null = null,
			index = 0,
		) {
			return `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ index, delta, finish_reason: reason }] })}\n\n`;
		}

		test.each(["glm-4.7", "aws-bedrock/kimi-k3"])(
			"a slow reader does not delay provider content or reasoning timestamps on %s",
			async (model) => {
				if (model.startsWith("aws-bedrock/")) {
					await setupKeys("aws-bedrock");
				} else {
					await setupMultiProviderKeys();
				}
				const chunks = [
					chunk({ role: "assistant" }),
					chunk({ reasoning: "Thinking" }),
					chunk({ content: "Hi" }) + chunk({}, "stop") + "data: [DONE]\n\n",
				];
				let delivered = false;
				const upstream = new Response(
					new ReadableStream({
						pull(controller) {
							const next = chunks.shift();
							if (next) {
								controller.enqueue(new TextEncoder().encode(next));
							} else {
								controller.close();
								delivered = true;
							}
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
				const start = Date.now();
				const response = await complete(upstream, {
					model,
					stream: true,
				});
				await vi.waitFor(() => expect(delivered).toBe(true));
				const upstreamElapsed = Date.now() - start;
				await new Promise((resolve) => setTimeout(resolve, 300));
				expect(await response.text()).toContain("Hi");
				const [entry] = await waitForLogs(1);
				expect(entry.hasError).toBe(false);
				expect(entry.timeToFirstReasoningToken).toBeLessThanOrEqual(
					upstreamElapsed,
				);
				expect(entry.timeToFirstToken).toBeLessThanOrEqual(upstreamElapsed);
				expect(entry.duration).toBeLessThanOrEqual(upstreamElapsed);
			},
		);

		test.each([
			["abort", chunk({}, "abort", 1)],
			["upstream_error", chunk({}, "upstream_error", 1)],
			["normalized error", 'data: {"finish_reason":"error"}\n\n'],
		])(
			"a streamed %s is terminal before another choice stops",
			async (_reason, failure) => {
				await setupKeys();
				const upstream = new Response(
					chunk({ content: "partial" }) +
						failure +
						chunk({}, "stop") +
						"data: [DONE]\n\n",
					{ headers: { "Content-Type": "text/event-stream" } },
				);
				const response = await complete(upstream, { stream: true, n: 2 });
				const body = await response.text();
				expect(body).toContain("partial");
				expect(body).toContain("event: error");
				expect(body.match(/\[DONE\]/g)).toHaveLength(1);
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					canceled: false,
					unifiedFinishReason: "upstream_error",
				});
				expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
			},
		);

		test.each(["error", "abort", "upstream_error"])(
			"a buffered %s on a later choice fails the request, not choice zero",
			async (reason) => {
				await setupKeys();
				const response = await complete(
					Response.json({
						usage: {
							prompt_tokens: 10,
							completion_tokens: 5,
							total_tokens: 15,
						},
						choices: ["stop", reason].map((finish_reason, index) => ({
							index,
							message: { role: "assistant", content: "Hi" },
							finish_reason,
						})),
					}),
					{ n: 2 },
				);
				expect(await response.json()).toMatchObject({
					choices: [{ finish_reason: "stop" }, { index: 1 }],
					usage: { cost: 0, completion_tokens: 5 },
				});
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
					errorDetails: { statusText: `finish_reason: ${reason}` },
					completionTokens: "5",
				});
				expect(entry.routingMetadata?.routing?.at(-1)).toMatchObject({
					succeeded: false,
					logId: entry.id,
				});
			},
		);

		test("a policy event cannot clear an earlier choice failure", async () => {
			await setupKeys();
			const data =
				chunk({ content: "partial" }) +
				chunk({}, "abort", 0) +
				'data: {"error":{"code":"content_filter","message":"failed safety check"}}\n\ndata: [DONE]\n\n';
			const res = await complete(
				new Response(data, {
					headers: { "Content-Type": "text/event-stream" },
				}),
				{ stream: true, n: 2 },
			);
			const body = await res.text();
			expect(body.match(/event: error/g)).toHaveLength(1);
			expect(body.match(/\[DONE\]/g)).toHaveLength(1);
			expect(body.indexOf("event: error")).toBeLessThan(body.indexOf("[DONE]"));
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
			expect(Number(entry.cost)).toBe(0);
		});

		test.each(["error", "abort", "upstream_error"])(
			"flat %s with usage cannot be hidden by a later stop",
			async (reason) => {
				await setupKeys();
				const failure = {
					finish_reason: reason,
					usage: { prompt_tokens: 7, completion_tokens: 12, total_tokens: 19 },
				};
				const stream =
					chunk({ content: "partial" }) +
					`data: ${JSON.stringify(failure)}\n\n` +
					chunk({}, "stop") +
					"data: [DONE]\n\n";
				const response = await complete(
					new Response(stream, {
						headers: { "Content-Type": "text/event-stream" },
					}),
					{ stream: true },
				);
				const body = await response.text();
				expect(body).toContain("partial");
				expect(body.match(/event: error/g)).toHaveLength(1);
				expect(body.match(/\[DONE\]/g)).toHaveLength(1);
				expect(body.indexOf("event: error")).toBeLessThan(
					body.indexOf("[DONE]"),
				);
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
					completionTokens: "12",
					totalTokens: "19",
				});
				expect(Number(entry.cost)).toBe(0);
			},
		);

		test("a malformed event after a failed choice still emits one error and DONE", async () => {
			await setupKeys();
			const body =
				chunk({ content: "partial" }) +
				chunk({}, "abort", 0) +
				'data: {"broken":}\n\ndata: [DONE]\n\n';
			const res = await complete(
				new Response(body, {
					headers: { "Content-Type": "text/event-stream" },
				}),
				{ stream: true, n: 2 },
			);
			const text = await res.text();
			expect(text.match(/event: error/g)).toHaveLength(1);
			expect(text.match(/\[DONE\]/g)).toHaveLength(1);
			expect(text.indexOf("event: error")).toBeLessThan(text.indexOf("[DONE]"));
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
		});

		test.each([
			{ count: 37, includeId: true },
			{ count: 37, includeId: false },
			{ count: 0, includeId: true },
		])(
			"a failed choice preserves later sibling output and terminal usage ($count, ID: $includeId)",
			async ({ count, includeId }) => {
				await setupKeys();
				const frames = [
					chunk({ content: "first" }),
					chunk({}, "abort", 0),
					chunk({ content: "discarded" }, null, 0),
					includeId
						? chunk({ content: "later" }, null, 1)
						: 'data: {"choices":[{"index":1,"delta":{"content":"later"}}]}\n\n',
					chunk({}, "stop", 1),
					`data: {"id":"usage","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":${count},"total_tokens":${12 + count}}}\n\n`,
					"data: [DONE]\n\n",
				];
				const response = await complete(
					new Response(
						new ReadableStream({
							start(controller) {
								for (const frame of frames) {
									controller.enqueue(new TextEncoder().encode(frame));
								}
								controller.close();
							},
						}),
						{ headers: { "Content-Type": "text/event-stream" } },
					),
					{ stream: true, n: 2 },
				);
				const body = await response.text();
				expect(body).toContain("later");
				expect(body).toContain(`"completion_tokens":${count}`);
				expect(body).not.toContain("discarded");
				expect(body.match(/event: error/g)).toHaveLength(1);
				expect(body.match(/\[DONE\]/g)).toHaveLength(1);
				expect(body.indexOf("later")).toBeLessThan(
					body.indexOf("event: error"),
				);
				expect(body.indexOf("event: error")).toBeLessThan(
					body.indexOf("[DONE]"),
				);
				const logs = await waitForLogs(1);
				expect(logs).toHaveLength(1);
				expect(logs[0]).toMatchObject({
					content: "firstlater",
					promptTokens: "12",
					completionTokens: String(count),
					totalTokens: String(12 + count),
					hasError: true,
					unifiedFinishReason: "upstream_error",
				});
				expect(Number(logs[0].cost)).toBe(0);
			},
		);

		test("a failed choice preserves sibling deltas in the same frame", async () => {
			await setupKeys();
			const frame = {
				id: "chatcmpl-mixed",
				object: "chat.completion.chunk",
				choices: [
					{ index: 0, delta: { content: "discarded" }, finish_reason: "abort" },
					{ index: 1, delta: { content: "sibling" }, finish_reason: "stop" },
				],
			};
			const response = await complete(
				new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				}),
				{ stream: true, n: 2 },
			);
			const body = await response.text();
			expect(body).toContain('"index":1');
			expect(body).toContain("sibling");
			expect(body).not.toContain("discarded");
			expect(body).toContain("event: error");
			expect(body.indexOf("sibling")).toBeLessThan(
				body.indexOf("event: error"),
			);
			expect(body.match(/\[DONE\]/g)).toHaveLength(1);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				content: "sibling",
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
		});

		test.each([
			{
				type: "response.failed",
				response: {
					error: { type: "server_error", message: "Capacity exceeded" },
				},
			},
			{ type: "error", code: "server_error", message: "Capacity exceeded" },
			{ type: "error", code: "server_error", message: "failed safety check" },
		])("a midstream $type cannot be hidden by DONE", async (failed) => {
			await setupKeys();
			const response = await complete(
				new Response(
					chunk({ content: "partial" }) +
						`data: ${JSON.stringify(failed)}\n\ndata: [DONE]\n\n`,
					{ headers: { "Content-Type": "text/event-stream" } },
				),
				{ stream: true },
			);
			const body = await response.text();
			expect(body).toContain("event: error");
			expect(body.match(/\[DONE\]/g)).toHaveLength(1);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
			expect(Number(entry.cost)).toBe(0);
		});

		test.each([
			["openai", "openai/gpt-4o-mini"],
			["anthropic", "anthropic/claude-opus-4-8"],
			["google-ai-studio", "google-ai-studio/gemini-3.1-flash-lite"],
		])(
			"an HTTP 200 policy block is still content filtering on %s",
			async (provider, model) => {
				await setupKeys(provider);
				const response = await complete(
					Response.json({
						error: {
							code: "content_filter",
							message: "Your request was rejected by the safety system",
						},
						usage: {
							prompt_tokens: 100,
							completion_tokens: 0,
							total_tokens: 100,
						},
					}),
					{ model },
				);
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					choices: [{ finish_reason: "content_filter" }],
					usage: { prompt_tokens: 100 },
				});
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: false,
					unifiedFinishReason: "content_filter",
					promptTokens: "100",
				});
			},
		);

		test.each([{ content: [] }, { content: [{ text: "" }] }])(
			"Bedrock usage without a completion or stop reason is not successful: $content",
			async ({ content }) => {
				await setupKeys("aws-bedrock");
				const response = await complete(
					Response.json({
						output: { message: { role: "assistant", content } },
						usage: { inputTokens: 2, outputTokens: 5, totalTokens: 7 },
					}),
					{ model: "aws-bedrock/claude-sonnet-4-5" },
				);
				await response.text();
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
				});
				expect(Number(entry.cost)).toBe(0);
			},
		);

		test.each([
			{ choices: undefined },
			{
				choices: [
					{ index: 0, message: { content: null }, finish_reason: "stop" },
				],
			},
		])(
			"an HTTP 200 error object is not a completion (choices: $choices)",
			async ({ choices }) => {
				await setupKeys();
				const response = await complete(
					Response.json({
						error: { message: "No capacity", type: "server_error" },
						choices,
						usage: { prompt_tokens: 2, completion_tokens: 5, total_tokens: 7 },
					}),
				);
				expect(response.status).toBe(502);
				expect(await response.json()).toMatchObject({
					error: { type: "upstream_error" },
				});
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
				});
				expect(Number(entry.cost)).toBe(0);
				expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
			},
		);

		test("an Anthropic message_stop cannot turn usage alone into output", async () => {
			await setupKeys("anthropic");
			const events = [
				{
					type: "message_start",
					message: {
						id: "msg_test",
						role: "assistant",
						content: [],
						usage: { input_tokens: 2, output_tokens: 5 },
					},
				},
				{ type: "message_stop" },
			];
			const response = await complete(
				new Response(
					events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
				{ model: "anthropic/claude-opus-4-8", stream: true },
			);
			const body = await response.text();
			expect(body).toContain("event: error");
			expect(body.match(/\[DONE\]/g)).toHaveLength(1);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
			expect(Number(entry.cost)).toBe(0);
		});

		test.each([0, 5])(
			"a DONE sentinel without output is not success even with %i reported tokens",
			async (count) => {
				await setupKeys();
				const usage = {
					choices: [],
					usage: {
						completion_tokens: count,
						prompt_tokens: 2,
						total_tokens: 2 + count,
					},
				};
				const response = await complete(
					new Response(
						chunk({ role: "assistant" }) +
							`data: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`,
						{ headers: { "Content-Type": "text/event-stream" } },
					),
					{ stream: true },
				);
				const body = await response.text();
				expect(body).toContain("event: error");
				expect(body.match(/\[DONE\]/g)).toHaveLength(1);
				expect(body.indexOf("event: error")).toBeLessThan(
					body.indexOf("[DONE]"),
				);
				const [entry] = await waitForLogs(1);
				expect(entry).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
				});
				expect(Number(entry.cost)).toBe(0);
			},
		);

		test.each([
			[null, 0],
			[null, 5],
			["Hi", 0],
		] as const)(
			"no finish reason with content %s and %i reported tokens",
			async (content, count) => {
				await setupKeys();
				const response = await complete(
					Response.json({
						usage: {
							prompt_tokens: 2,
							completion_tokens: count,
							total_tokens: 2 + count,
						},
						choices: [
							{
								index: 0,
								message: { role: "assistant", content },
								finish_reason: null,
							},
						],
					}),
				);
				await response.text();
				const [entry] = await waitForLogs(1);
				expect(entry.hasError).toBe(content === null);
				if (content === null) {
					expect(entry.unifiedFinishReason).toBe("upstream_error");
					expect(Number(entry.cost)).toBe(0);
				}
			},
		);
	});

	describe("streaming error handling", () => {
		test("a second choice stopping cannot hide an explicit upstream error", async () => {
			await setupSingleProviderWithMultipleKeys("openai");
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "gpt-4o-mini",
					stream: true,
					n: 2,
					messages: [{ role: "user", content: "TRIGGER_CHOICE_ERROR" }],
				}),
			});
			expect(res.status).toBe(200);
			const body = await res.text();
			expect(body.match(/\[DONE\]/g)).toHaveLength(1);
			expect(body).toContain("event: error");
			expect(body.indexOf("event: error")).toBeLessThan(body.indexOf("[DONE]"));
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
			expect(entry.routingMetadata?.routing?.at(-1)).toMatchObject({
				succeeded: false,
				error_type: "upstream_error",
				logId: entry.id,
			});
		});

		test("streaming 500 error returns error SSE event and logs upstream_error", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_500" }],
					stream: true,
				}),
			});

			// Streaming responses return 200 even on error
			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			expect(streamResult.hasError).toBe(true);
			expect(streamResult.errorEvents.length).toBeGreaterThan(0);

			const errorEvent = streamResult.errorEvents[0];
			expect(errorEvent.error.type).toBe("upstream_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.streamed).toBe(true);
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(500);
		});

		test("streaming 429 rate limit returns error SSE event and logs upstream_error", async () => {
			await setupCustomKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_429" }],
					stream: true,
				}),
			});

			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			expect(streamResult.hasError).toBe(true);
			expect(streamResult.errorEvents.length).toBeGreaterThan(0);

			const errorEvent = streamResult.errorEvents[0];
			expect(errorEvent.error.type).toBe("upstream_error");

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.finishReason).toBe("upstream_error");
			expect(log.hasError).toBe(true);
			expect(log.streamed).toBe(true);
			expect(log.errorDetails?.statusCode).toBe(429);
		});

		test("streaming aws-bedrock 400 surfaces x-amzn error headers", async () => {
			await setupKeys("aws-bedrock");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					// Converse reports errors in x-amzn headers.
					model: "aws-bedrock/claude-sonnet-4-5",
					messages: [{ role: "user", content: "TRIGGER_BEDROCK_HEADER_ERROR" }],
					stream: true,
				}),
			});

			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			expect(streamResult.hasError).toBe(true);
			expect(streamResult.errorEvents.length).toBeGreaterThan(0);

			const errorEvent = streamResult.errorEvents[0];
			const errorPayload = errorEvent.error ?? errorEvent;
			expect(errorPayload.type).toBe("ValidationException");
			expect(errorPayload.message).toContain(
				"The provided model identifier is invalid for this account.",
			);

			const logs = await waitForLogs(1);
			const log = logs[0];
			expect(log.finishReason).toBe("client_error");
			expect(log.hasError).toBe(true);
			expect(log.streamed).toBe(true);
			expect(log.errorDetails?.statusCode).toBe(400);
			expect(log.errorDetails?.responseText).toContain("ValidationException");
			expect(log.errorDetails?.responseText).toContain(
				"The provided model identifier is invalid for this account.",
			);
		});

		test("/v1/messages budget thinking on adaptive model logs a client_error", async () => {
			await setupKeys("anthropic");

			const res = await app.request("/v1/messages", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 1024,
					thinking: { type: "enabled", budget_tokens: 8000 },
					messages: [{ role: "user", content: "What is 2+2?" }],
				}),
			});

			expect(res.status).toBe(400);
			const body = (await res.json()) as {
				type: string;
				error: { type: string; message: string };
			};
			expect(body.type).toBe("error");
			expect(body.error.message).toContain("thinking.type.adaptive");

			// The rejection must be visible in the activity feed as a client_error,
			// not silently dropped by the global error handler.
			const logs = await waitForLogs(1);
			const log = logs[0];
			expect(log.finishReason).toBe("client_error");
			expect(log.hasError).toBe(true);
			expect(log.errorDetails?.statusCode).toBe(400);
			expect(log.errorDetails?.responseText).toContain(
				"thinking.type.adaptive",
			);
		});

		test("streaming aws-bedrock success closes cleanly", async () => {
			await setupKeys("aws-bedrock");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "aws-bedrock/claude-sonnet-4-5",
					messages: [{ role: "user", content: "Reply with exactly: hi" }],
					stream: true,
				}),
			});

			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			expect(streamResult.hasContent).toBe(true);
			expect(streamResult.hasError).toBe(false);
			expect(streamResult.errorEvents).toHaveLength(0);
			expect(streamResult.hasUsage).toBe(true);
			expect(
				streamResult.chunks.some(
					(chunk) => chunk.choices?.[0]?.finish_reason === "stop",
				),
			).toBe(true);

			const logs = await waitForLogs(1);
			const log = logs[0];
			expect(log.finishReason).toBe("stop");
			expect(log.unifiedFinishReason).toBe("completed");
			expect(log.hasError).toBe(false);
			expect(log.streamed).toBe(true);
			expect(log.usedProvider).toBe("aws-bedrock");
		});
	});

	describe("deactivated provider fallback with metadata", () => {
		// Use fake timers to set the date between the two deactivation dates:
		// google-ai-studio deactivatedAt: 2026-01-17
		// google-vertex deactivatedAt: 2026-01-27
		// At 2026-01-20, google-ai-studio is deactivated but google-vertex is still active
		let originalGoogleCloudProject: string | undefined;

		beforeAll(() => {
			originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "test-project";
		});

		afterAll(() => {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
		});

		test("unpinned request skips the deactivated provider and logs the active one", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			vi.setSystemTime(new Date("2026-01-20T12:00:00Z"));

			try {
				await db.insert(tables.apiKey).values({
					id: "token-id",
					...hashApiKeyForStorage("real-token"),
					projectId: "project-id",
					description: "Test API Key",
					createdBy: "user-id",
				});

				// Create provider key for google-vertex (active at 2026-01-20) with mock server URL
				await db.insert(tables.providerKey).values({
					id: "provider-key-google",
					...encryptProviderKeyForStorage(
						"google-test-key",
						"provider-key-google",
						"org-id",
					),
					provider: "google-vertex",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				});

				// google-ai-studio is deactivated (2026-01-17); google-vertex is
				// still active (until 2026-01-27).
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "gemini-2.5-flash-preview-09-2025",
						messages: [
							{
								role: "user",
								content: "Hello with deactivated provider!",
							},
						],
					}),
				});

				expect(res.status).toBe(200);
				const json = await res.json();

				expect(json).toHaveProperty("metadata");
				expect(json.metadata.used_provider).toBe("google-vertex");
				expect(json.metadata.requested_provider).toBeNull();

				// Verify DB log entry
				const logs = await waitForLogs(1);
				expect(logs.length).toBe(1);

				const log = logs[0];
				expect(log.usedProvider).toBe("google-vertex");
				expect(log.hasError).toBe(false);
				expect(log.finishReason).toBeTruthy();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("encrypted-reasoning models stay on their provider", () => {
		beforeEach(async () => {
			await ensureBaseFixtures();
			await ensureProviders(["google-ai-studio", "google-vertex"]);
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values(
				["google-ai-studio", "google-vertex"].map((provider) => ({
					id: `provider-key-${provider}`,
					...encryptProviderKeyForStorage(
						`${provider}-key`,
						`provider-key-${provider}`,
						"org-id",
					),
					provider,
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				})),
			);
		});

		test("does not reroute away from a low-uptime provider", async () => {
			await setRoutingMetrics("gemini-3.1-flash-lite", "google-ai-studio", 0);
			await setRoutingMetrics("gemini-3.1-flash-lite", "google-vertex", 100);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-ai-studio/gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.metadata.used_provider).toBe("google-ai-studio");

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].routingMetadata?.selectionReason).not.toBe(
				"low-uptime-fallback",
			);
		});

		test.each([false, true])(
			"does not retry replayed reasoning on another provider (cached=%s)",
			async (cached) => {
				if (cached) {
					await redisClient.set(
						"thought_signature:call_retry",
						"cached-signature",
					);
				}
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "gemini-3.1-flash-lite",
						messages: [
							{
								role: "assistant",
								content: "Earlier answer",
								...(cached
									? {
											tool_calls: [
												{
													id: "call_retry",
													type: "function",
													function: { name: "lookup", arguments: "{}" },
												},
											],
										}
									: {
											reasoning_details: [
												{
													type: "reasoning.text",
													format: "google-gemini-v1",
													signature: "signed-reasoning",
												},
											],
										}),
							},
							...(cached
								? [
										{
											role: "tool",
											tool_call_id: "call_retry",
											content: "Result",
										},
									]
								: []),
							{ role: "user", content: "TRIGGER_FAIL_ONCE hello" },
						],
					}),
				});

				expect(res.status).toBe(500);
				const logs = await waitForLogs(1);
				expect(logs).toHaveLength(1);
				expect(["google-ai-studio", "google-vertex"]).toContain(
					logs[0].usedProvider,
				);
				expect(logs[0].retried).toBe(false);
			},
		);
	});

	describe("low-uptime fallback respects IAM provider rules", () => {
		const modelId = "glm-4.7";

		beforeEach(async () => {
			await setupMultiProviderKeys();
			await setRoutingMetrics(modelId, "together-ai", 0);
			await setRoutingMetrics(modelId, "novita", 100);
		});

		test("does not reroute a 0% uptime provider when IAM only allows the requested provider", async () => {
			await insertIamRules([
				{
					id: "iam-allow-together",
					ruleType: "allow_providers",
					providers: ["together-ai"],
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.metadata.used_provider).toBe("together-ai");
			expect(json.metadata.requested_provider).toBe("together-ai");

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
			expect(logs[0].routingMetadata?.selectedProvider).toBe("together-ai");
			expect(logs[0].routingMetadata?.selectionReason).not.toBe(
				"low-uptime-fallback",
			);
		});

		test("does not reroute a 0% uptime provider when IAM denies the fallback provider", async () => {
			await insertIamRules([
				{
					id: "iam-deny-novita",
					ruleType: "deny_providers",
					providers: ["novita"],
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.metadata.used_provider).toBe("together-ai");

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
			expect(logs[0].routingMetadata?.selectedProvider).toBe("together-ai");
			expect(logs[0].routingMetadata?.selectionReason).not.toBe(
				"low-uptime-fallback",
			);
		});

		test("does not reroute a 0% uptime provider when IAM both allows one provider and denies the rest", async () => {
			await insertIamRules([
				{
					id: "iam-allow-together-combo",
					ruleType: "allow_providers",
					providers: ["together-ai"],
				},
				{
					id: "iam-deny-novita-combo",
					ruleType: "deny_providers",
					providers: ["novita"],
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.metadata.used_provider).toBe("together-ai");

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
			expect(logs[0].routingMetadata?.selectedProvider).toBe("together-ai");
			expect(logs[0].routingMetadata?.selectionReason).not.toBe(
				"low-uptime-fallback",
			);
		});

		test("low-uptime fallback ignores synthetic root region mappings", async () => {
			await ensureProviders(["zai", "alibaba", "novita"]);

			await db.insert(tables.providerKey).values([
				{
					id: "provider-key-zai",
					...encryptProviderKeyForStorage(
						"sk-zai-key",
						"provider-key-zai",
						"org-id",
					),
					provider: "zai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				},
				{
					id: "provider-key-alibaba",
					...encryptProviderKeyForStorage(
						"sk-alibaba-key",
						"provider-key-alibaba",
						"org-id",
					),
					provider: "alibaba",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				},
			]);

			await db
				.insert(tables.model)
				.values({
					id: "glm-5",
					name: "GLM-5",
					family: "zai",
					releasedAt: new Date("2025-09-30"),
				})
				.onConflictDoNothing();

			await db
				.insert(tables.modelProviderMapping)
				.values([
					{
						id: "glm-5-zai-root",
						modelId: "glm-5",
						providerId: "zai",
						externalId: "glm-5",
						streaming: true,
					},
					{
						id: "glm-5-alibaba-root",
						modelId: "glm-5",
						providerId: "alibaba",
						externalId: "glm-5",
						streaming: true,
					},
					{
						id: "glm-5-alibaba-cn-beijing",
						modelId: "glm-5",
						providerId: "alibaba",
						externalId: "glm-5",
						region: "cn-beijing",
						streaming: true,
					},
					{
						id: "glm-5-novita-root",
						modelId: "glm-5",
						providerId: "novita",
						externalId: "zai-org/glm-5",
						streaming: true,
					},
				])
				.onConflictDoNothing();

			await setRoutingMetrics("glm-5", "zai", 55, {
				routingLatency: 238,
				routingThroughput: 65,
			});
			await setRoutingMetrics("glm-5", "alibaba", 100, {
				routingLatency: 10,
				routingThroughput: 1000,
			});
			await setRoutingMetrics("glm-5", "alibaba", 100, {
				region: "cn-beijing",
				routingLatency: 400,
				routingThroughput: 80,
			});
			await setRoutingMetrics("glm-5", "novita", 100, {
				routingLatency: 1200,
				routingThroughput: 30,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "zai/glm-5",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("alibaba");
			expect(logs[0].usedModel).toBe("alibaba/glm-5:cn-beijing");
			expect(logs[0].routingMetadata?.selectedProvider).toBe("alibaba");
			expect(logs[0].routingMetadata?.selectionReason).toBe(
				"low-uptime-fallback",
			);
			expect(
				logs[0].routingMetadata?.providerScores?.some(
					(score) => score.providerId === "alibaba" && !score.region,
				),
			).toBe(false);
			expect(
				logs[0].routingMetadata?.providerScores?.some(
					(score) =>
						score.providerId === "alibaba" && score.region === "singapore",
				),
			).toBe(false);
		});

		test("flex load-shedding does not reroute standard requests", async () => {
			await ensureProviders(["zai", "alibaba"]);
			await db.insert(tables.providerKey).values(
				["zai", "alibaba"].map((provider) => ({
					id: `provider-key-${provider}`,
					...encryptProviderKeyForStorage(
						`sk-${provider}-key`,
						`provider-key-${provider}`,
						"org-id",
					),
					provider,
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				})),
			);
			await db
				.insert(tables.model)
				.values({
					id: "glm-5",
					name: "GLM-5",
					family: "zai",
					releasedAt: new Date("2025-09-30"),
				})
				.onConflictDoNothing();
			await db
				.insert(tables.modelProviderMapping)
				.values(
					["zai", "alibaba"].map((providerId) => ({
						id: `glm-5::${providerId}`,
						modelId: "glm-5",
						providerId,
						externalId: "glm-5",
						streaming: true,
					})),
				)
				.onConflictDoNothing();
			await setRoutingMetrics("glm-5", "zai", 100);
			// 55% overall uptime, but every failure was a shed flex request.
			await db.insert(tables.modelProviderMappingHistory).values({
				modelId: "glm-5",
				providerId: "alibaba",
				modelProviderMappingId: "glm-5::alibaba",
				usedMode: "credits",
				minuteTimestamp: new Date(Math.floor(Date.now() / 60000) * 60000),
				logsCount: 100,
				errorsCount: 45,
				upstreamErrorsCount: 45,
				totalOutputTokens: 100,
				totalDuration: 1000,
				flexLogsCount: 50,
				flexUpstreamErrorsCount: 45,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "alibaba/glm-5",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);
			const logs = await waitForLogs(1);
			expect(logs[0].usedProvider).toBe("alibaba");
			expect(logs[0].routingMetadata?.selectionReason).not.toBe(
				"low-uptime-fallback",
			);
		});

		test("auto routing ignores synthetic root region mappings", async () => {
			await ensureProviders(["zai", "alibaba", "novita"]);

			// zai carries a default provider-priority bonus that would otherwise win
			// auto-routing outright. Neutralize provider priorities via an enterprise
			// routing config so this test exercises pure metric-based selection of
			// the regional mapping.
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "org-id"));
			await db.insert(tables.routingConfig).values({
				projectId: "project-id",
				enabled: true,
				providerPriorities: { zai: 1, alibaba: 1, novita: 1 },
			});

			await db.insert(tables.providerKey).values([
				{
					id: "provider-key-zai",
					...encryptProviderKeyForStorage(
						"sk-zai-key",
						"provider-key-zai",
						"org-id",
					),
					provider: "zai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				},
				{
					id: "provider-key-alibaba",
					...encryptProviderKeyForStorage(
						"sk-alibaba-key",
						"provider-key-alibaba",
						"org-id",
					),
					provider: "alibaba",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				},
			]);

			await db
				.insert(tables.model)
				.values({
					id: "glm-5",
					name: "GLM-5",
					family: "zai",
					releasedAt: new Date("2025-09-30"),
				})
				.onConflictDoNothing();

			await db
				.insert(tables.modelProviderMapping)
				.values([
					{
						id: "glm-5-zai-auto-root",
						modelId: "glm-5",
						providerId: "zai",
						externalId: "glm-5",
						streaming: true,
					},
					{
						id: "glm-5-alibaba-auto-root",
						modelId: "glm-5",
						providerId: "alibaba",
						externalId: "glm-5",
						streaming: true,
					},
					{
						id: "glm-5-alibaba-auto-cn-beijing",
						modelId: "glm-5",
						providerId: "alibaba",
						externalId: "glm-5",
						region: "cn-beijing",
						streaming: true,
					},
					{
						id: "glm-5-novita-auto-root",
						modelId: "glm-5",
						providerId: "novita",
						externalId: "zai-org/glm-5",
						streaming: true,
					},
				])
				.onConflictDoNothing();

			await setRoutingMetrics("glm-5", "zai", 100, {
				routingLatency: 250,
				routingThroughput: 90,
			});
			await setRoutingMetrics("glm-5", "alibaba", 100, {
				routingLatency: 1,
				routingThroughput: 1000,
			});
			await setRoutingMetrics("glm-5", "alibaba", 100, {
				region: "cn-beijing",
				routingLatency: 20,
				routingThroughput: 400,
			});
			await setRoutingMetrics("glm-5", "novita", 100, {
				routingLatency: 1200,
				routingThroughput: 30,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-5",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			const log =
				logs.find((entry) => entry.requestedModel === "glm-5") ?? logs.at(-1);
			expect(log).toBeTruthy();
			expect(log?.usedProvider).toBe("alibaba");
			expect(log?.usedModel).toBe("alibaba/glm-5:cn-beijing");
			expect(
				log?.routingMetadata?.providerScores?.some(
					(score) => score.providerId === "alibaba" && !score.region,
				),
			).toBe(false);
			expect(
				log?.routingMetadata?.providerScores?.some(
					(score) =>
						score.providerId === "alibaba" && score.region === "singapore",
				),
			).toBe(false);
		});

		test("routing excludes providers whose maxOutput is below max_tokens", async () => {
			await ensureProviders(["zai", "alibaba", "novita"]);

			await db.insert(tables.providerKey).values([
				{
					id: "provider-key-zai",
					...encryptProviderKeyForStorage(
						"sk-zai-key",
						"provider-key-zai",
						"org-id",
					),
					provider: "zai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				},
				{
					id: "provider-key-alibaba",
					...encryptProviderKeyForStorage(
						"sk-alibaba-key",
						"provider-key-alibaba",
						"org-id",
					),
					provider: "alibaba",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				},
			]);

			await db
				.insert(tables.model)
				.values({
					id: "glm-4.6",
					name: "GLM-4.6",
					family: "zai",
					releasedAt: new Date("2025-09-30"),
				})
				.onConflictDoNothing();

			await db
				.insert(tables.modelProviderMapping)
				.values([
					{
						id: "glm-4-6-zai-root-max-tokens",
						modelId: "glm-4.6",
						providerId: "zai",
						externalId: "glm-4.6",
						maxOutput: 32768,
						streaming: true,
					},
					{
						id: "glm-4-6-alibaba-cn-beijing-max-tokens",
						modelId: "glm-4.6",
						providerId: "alibaba",
						externalId: "glm-4.6",
						region: "cn-beijing",
						maxOutput: 16384,
						streaming: true,
					},
					{
						id: "glm-4-6-novita-root-max-tokens",
						modelId: "glm-4.6",
						providerId: "novita",
						externalId: "zai-org/glm-4.6",
						maxOutput: 32768,
						streaming: true,
					},
				])
				.onConflictDoNothing();

			await setRoutingMetrics("glm-4.6", "zai", 100, {
				routingLatency: 20,
				routingThroughput: 500,
			});
			await setRoutingMetrics("glm-4.6", "alibaba", 100, {
				region: "cn-beijing",
				routingLatency: 5,
				routingThroughput: 1000,
			});
			await setRoutingMetrics("glm-4.6", "novita", 70, {
				routingLatency: 1200,
				routingThroughput: 20,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "zai/glm-4.6",
					max_tokens: 20000,
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).not.toBe(400);

			const logs = await waitForLogs(1);
			const log =
				logs.find((entry) => entry.requestedModel === "glm-4.6") ?? logs.at(-1);
			expect(log).toBeTruthy();
			expect(log?.usedProvider).not.toBe("alibaba");
			expect(log?.usedModel).not.toBe("alibaba/glm-4.6:cn-beijing");
			expect(log?.routingMetadata?.providerScores).not.toContainEqual(
				expect.objectContaining({
					providerId: "alibaba",
					region: "cn-beijing",
				}),
			);
		});
	});

	describe("routing metadata in DB log entries", () => {
		test("direct provider selection picks the best available region", async () => {
			await setupKeys("alibaba");

			await ensureRegionalMapping("qwen3.8-27b", "alibaba", "singapore");
			await ensureRegionalMapping("qwen3.8-27b", "alibaba", "cn-beijing");

			await setRoutingMetrics("qwen3.8-27b", "alibaba", 100, {
				region: "singapore",
				routingLatency: 1200,
				routingThroughput: 10,
			});
			await setRoutingMetrics("qwen3.8-27b", "alibaba", 100, {
				region: "cn-beijing",
				routingLatency: 900,
				routingThroughput: 20,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "alibaba/qwen3.8-27b",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			const singaporeScore = logs[0].routingMetadata?.providerScores?.find(
				(score) =>
					score.providerId === "alibaba" && score.region === "singapore",
			);
			const beijingScore = logs[0].routingMetadata?.providerScores?.find(
				(score) =>
					score.providerId === "alibaba" && score.region === "cn-beijing",
			);

			expect(logs[0].usedModel).toBe("alibaba/qwen3.8-27b:cn-beijing");
			expect(logs[0].routingMetadata?.selectionReason).toBe(
				"direct-provider-specified",
			);
			expect(singaporeScore).toBeTruthy();
			expect(beijingScore).toBeTruthy();
			expect(beijingScore?.score).not.toBeUndefined();
			expect(singaporeScore?.score).not.toBeUndefined();
			expect(logs[0].routingMetadata?.routing).toEqual([
				expect.objectContaining({
					provider: "alibaba",
					model: "qwen3.8-27b",
					region: "cn-beijing",
					status_code: 200,
					succeeded: true,
				}),
			]);
		});

		test("direct provider selection only records the direct region", async () => {
			await setupKeys("alibaba");
			await db
				.update(tables.providerKey)
				.set({
					options: {
						alibaba_region: "singapore",
					},
				})
				.where(eq(tables.providerKey.id, "provider-key-id"));

			await setRoutingMetrics("deepseek-v4-flash-0731", "alibaba", 100, {
				region: "singapore",
				routingLatency: 866,
				routingThroughput: 1,
			});
			await setRoutingMetrics("deepseek-v4-flash-0731", "alibaba", 100, {
				region: "cn-beijing",
				routingLatency: 1767,
				routingThroughput: 0.5,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "alibaba/deepseek-v4-flash-0731",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			const singaporeScore = logs[0].routingMetadata?.providerScores?.find(
				(score) =>
					score.providerId === "alibaba" && score.region === "singapore",
			);
			const beijingScore = logs[0].routingMetadata?.providerScores?.find(
				(score) =>
					score.providerId === "alibaba" && score.region === "cn-beijing",
			);
			expect(logs[0].routingMetadata?.selectionReason).toBe(
				"direct-provider-specified",
			);
			expect(singaporeScore).toBeTruthy();
			expect(beijingScore).toBeFalsy();
			expect(
				logs[0].routingMetadata?.providerScores?.some(
					(score) => score.providerId === "alibaba" && !score.region,
				),
			).toBe(false);
			expect(logs[0].routingMetadata?.routing).toEqual([
				expect.objectContaining({
					provider: "alibaba",
					model: "deepseek-v4-flash-0731",
					region: "singapore",
					status_code: 200,
					succeeded: true,
				}),
			]);
			expect(logs[0].routingMetadata?.providerScores).toEqual([
				expect.objectContaining({
					providerId: "alibaba",
					region: "singapore",
					score: 1,
				}),
			]);
		});

		test("direct provider selection follows the scoped key region after failover", async () => {
			await setupSingleProviderWithRegionalKeys("alibaba");
			await ensureRegionalMapping(
				"deepseek-v4-flash-0731",
				"alibaba",
				"singapore",
			);
			await ensureRegionalMapping(
				"deepseek-v4-flash-0731",
				"alibaba",
				"cn-beijing",
			);

			reportTrackedKeyError(
				"alibaba-key-singapore",
				500,
				undefined,
				"deepseek-v4-flash-0731",
			);
			reportTrackedKeyError(
				"alibaba-key-singapore",
				500,
				undefined,
				"deepseek-v4-flash-0731",
			);
			reportTrackedKeyError(
				"alibaba-key-singapore",
				500,
				undefined,
				"deepseek-v4-flash-0731",
			);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "alibaba/deepseek-v4-flash-0731",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs[0].usedModel).toBe(
				"alibaba/deepseek-v4-flash-0731:cn-beijing",
			);
			expect(logs[0].routingMetadata?.routing).toEqual([
				expect.objectContaining({
					provider: "alibaba",
					model: "deepseek-v4-flash-0731",
					region: "cn-beijing",
					status_code: 200,
					succeeded: true,
				}),
			]);
		});

		test("provider-agnostic routing keeps regional mappings aggregated", async () => {
			await setupKeys("alibaba");

			await setRoutingMetrics("qwen3.8-27b", "alibaba", 99, {
				routingLatency: 950,
				routingThroughput: 15,
			});
			await setRoutingMetrics("qwen3.8-27b", "alibaba", 100, {
				region: "singapore",
				routingLatency: 1200,
				routingThroughput: 10,
			});
			await setRoutingMetrics("qwen3.8-27b", "alibaba", 100, {
				region: "cn-beijing",
				routingLatency: 900,
				routingThroughput: 20,
			});

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "qwen3.8-27b",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs[0].routingMetadata?.providerScores).toContainEqual(
				expect.objectContaining({
					providerId: "alibaba",
					region: "cn-beijing",
					score: expect.any(Number),
				}),
			);
			expect(
				logs[0].routingMetadata?.providerScores?.some(
					(score) =>
						score.providerId === "alibaba" && score.region === "singapore",
				),
			).toBe(false);
		});

		test("successful request stores routing metadata with selection reason in DB log", async () => {
			await setupKeys("openai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			// When a provider is directly specified, routing metadata should be set
			expect(log.routingMetadata).toBeTruthy();
			expect(log.routingMetadata).toHaveProperty("selectionReason");
			expect(log.routingMetadata).toHaveProperty("selectedProvider", "openai");
		});

		test("error request stores routing metadata along with error details in DB log", async () => {
			await setupKeys("openai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "TRIGGER_STATUS_500" }],
				}),
			});

			expect(res.status).toBe(500);

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			// Both routing metadata and error details should be present
			expect(log.routingMetadata).toBeTruthy();
			expect(log.routingMetadata).toHaveProperty("selectionReason");
			expect(log.errorDetails).toBeTruthy();
			expect(log.errorDetails?.statusCode).toBe(500);
			expect(log.hasError).toBe(true);
			expect(log.finishReason).toBe("upstream_error");
		});

		test("X-No-Fallback header is recorded in routing metadata", async () => {
			await setupKeys("openai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"X-No-Fallback": "true",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.routingMetadata).toBeTruthy();
			expect(log.routingMetadata).toHaveProperty("noFallback", true);
			expect(log.routingMetadata).toHaveProperty("xNoFallbackHeaderSet", true);
		});

		test("content filter hit reroutes away from content-filter providers and records it in routing metadata", async () => {
			await setupMultiProviderKeys();

			const togetherProvider = getProviderDefinition("together-ai");
			expect(togetherProvider).toBeDefined();
			if (!togetherProvider) {
				throw new Error("Missing together-ai provider fixture");
			}

			const originalContentFilterFlag = togetherProvider.contentFilter;
			const previousContentFilterMode = process.env.LLM_CONTENT_FILTER_MODE;
			const previousContentFilterMethod = process.env.LLM_CONTENT_FILTER_METHOD;
			const previousContentFilterModels = process.env.LLM_CONTENT_FILTER_MODELS;
			const previousContentFilterKeywords =
				process.env.LLM_CONTENT_FILTER_KEYWORDS;

			togetherProvider.contentFilter = true;
			process.env.LLM_CONTENT_FILTER_MODE = "enabled";
			process.env.LLM_CONTENT_FILTER_METHOD = "keywords";
			process.env.LLM_CONTENT_FILTER_MODELS = "glm-4.7";
			process.env.LLM_CONTENT_FILTER_KEYWORDS = "blocked";

			try {
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "glm-4.7",
						messages: [{ role: "user", content: "this request is blocked" }],
					}),
				});

				expect(res.status).toBe(200);

				const logs = await waitForLogs(1);
				expect(logs.length).toBe(1);

				const log = logs[0];
				expect(log.usedProvider).toBe("novita");
				expect(log.internalContentFilter).toBe(true);
				expect(log.routingMetadata).toMatchObject({
					selectedProvider: "novita",
					contentFilterMatched: true,
					contentFilterRerouted: true,
					contentFilterExcludedProviders: ["together-ai"],
				});
				expect(log.routingMetadata?.providerScores).not.toContainEqual(
					expect.objectContaining({ providerId: "together-ai" }),
				);
				expect(log.routingMetadata?.filteredProviders).toContainEqual({
					providerId: "together-ai",
					reasons: ["excluded by content-filter routing"],
					codes: ["content_filter"],
				});
			} finally {
				if (originalContentFilterFlag === undefined) {
					delete togetherProvider.contentFilter;
				} else {
					togetherProvider.contentFilter = originalContentFilterFlag;
				}

				if (previousContentFilterMode === undefined) {
					delete process.env.LLM_CONTENT_FILTER_MODE;
				} else {
					process.env.LLM_CONTENT_FILTER_MODE = previousContentFilterMode;
				}

				if (previousContentFilterMethod === undefined) {
					delete process.env.LLM_CONTENT_FILTER_METHOD;
				} else {
					process.env.LLM_CONTENT_FILTER_METHOD = previousContentFilterMethod;
				}

				if (previousContentFilterModels === undefined) {
					delete process.env.LLM_CONTENT_FILTER_MODELS;
				} else {
					process.env.LLM_CONTENT_FILTER_MODELS = previousContentFilterModels;
				}

				if (previousContentFilterKeywords === undefined) {
					delete process.env.LLM_CONTENT_FILTER_KEYWORDS;
				} else {
					process.env.LLM_CONTENT_FILTER_KEYWORDS =
						previousContentFilterKeywords;
				}
			}
		});

		test("content filter monitor mode does not reroute away from content-filter providers", async () => {
			await setupMultiProviderKeys();

			const togetherProvider = getProviderDefinition("together-ai");
			expect(togetherProvider).toBeDefined();
			if (!togetherProvider) {
				throw new Error("Missing together-ai provider fixture");
			}

			const originalContentFilterFlag = togetherProvider.contentFilter;
			const previousContentFilterMode = process.env.LLM_CONTENT_FILTER_MODE;
			const previousContentFilterMethod = process.env.LLM_CONTENT_FILTER_METHOD;
			const previousContentFilterModels = process.env.LLM_CONTENT_FILTER_MODELS;
			const previousContentFilterKeywords =
				process.env.LLM_CONTENT_FILTER_KEYWORDS;

			togetherProvider.contentFilter = true;
			process.env.LLM_CONTENT_FILTER_MODE = "monitor";
			process.env.LLM_CONTENT_FILTER_METHOD = "keywords";
			process.env.LLM_CONTENT_FILTER_MODELS = "glm-4.7";
			process.env.LLM_CONTENT_FILTER_KEYWORDS = "blocked";

			try {
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "glm-4.7",
						messages: [{ role: "user", content: "this request is blocked" }],
					}),
				});

				expect(res.status).toBe(200);

				const logs = await waitForLogs(1);
				expect(logs.length).toBe(1);

				const log = logs[0];
				expect(log.usedProvider).toBe("together-ai");
				expect(log.internalContentFilter).toBe(true);
				expect(log.routingMetadata).toMatchObject({
					selectedProvider: "together-ai",
					contentFilterMatched: true,
					contentFilterRerouted: false,
				});
				expect(
					log.routingMetadata?.contentFilterExcludedProviders,
				).toBeUndefined();
				expect(log.routingMetadata?.providerScores).not.toContainEqual(
					expect.objectContaining({
						providerId: "together-ai",
						excludedByContentFilter: true,
					}),
				);
			} finally {
				if (originalContentFilterFlag === undefined) {
					delete togetherProvider.contentFilter;
				} else {
					togetherProvider.contentFilter = originalContentFilterFlag;
				}

				if (previousContentFilterMode === undefined) {
					delete process.env.LLM_CONTENT_FILTER_MODE;
				} else {
					process.env.LLM_CONTENT_FILTER_MODE = previousContentFilterMode;
				}

				if (previousContentFilterMethod === undefined) {
					delete process.env.LLM_CONTENT_FILTER_METHOD;
				} else {
					process.env.LLM_CONTENT_FILTER_METHOD = previousContentFilterMethod;
				}

				if (previousContentFilterModels === undefined) {
					delete process.env.LLM_CONTENT_FILTER_MODELS;
				} else {
					process.env.LLM_CONTENT_FILTER_MODELS = previousContentFilterModels;
				}

				if (previousContentFilterKeywords === undefined) {
					delete process.env.LLM_CONTENT_FILTER_KEYWORDS;
				} else {
					process.env.LLM_CONTENT_FILTER_KEYWORDS =
						previousContentFilterKeywords;
				}
			}
		});
	});

	describe("unified finish reason in DB log entries", () => {
		test("successful request has completed unified finish reason", async () => {
			await setupKeys("openai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.unifiedFinishReason).toBe("completed");
		});

		test("500 error has upstream_error unified finish reason", async () => {
			await setupCustomKeys();

			await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_500" }],
				}),
			});

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.unifiedFinishReason).toBe("upstream_error");
		});

		test("429 rate limit has upstream_error unified finish reason", async () => {
			await setupCustomKeys();

			await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_429" }],
				}),
			});

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.unifiedFinishReason).toBe("upstream_error");
		});

		test("401 auth error has gateway_error unified finish reason", async () => {
			await setupCustomKeys();

			await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "llmgateway/custom",
					messages: [{ role: "user", content: "TRIGGER_STATUS_401" }],
				}),
			});

			const logs = await waitForLogs(1);
			expect(logs.length).toBe(1);

			const log = logs[0];
			expect(log.unifiedFinishReason).toBe("gateway_error");
		});
	});

	describe("retry with fallback to alternate provider", () => {
		test.each([false, true])(
			"retries Anthropic account access restrictions (stream: %s)",
			async (stream) => {
				await setupMultiProviderKeys();

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "glm-4.7",
						stream,
						messages: [
							{ role: "user", content: "TRIGGER_FAIL_ONCE_ANTHROPIC_ACCESS" },
						],
					}),
				});

				expect(res.status).toBe(200);
				if (stream) {
					expect(await readAll(res.body)).toMatchObject({
						hasError: false,
						hasContent: true,
					});
				} else {
					expect(await res.json()).toHaveProperty([
						"choices",
						0,
						"message",
						"content",
					]);
				}

				const logs = await waitForLogs(2);
				const failedLog = logs.find((log) => log.hasError);
				const successLog = logs.find((log) => !log.hasError);
				expect(successLog).toBeDefined();
				expect(failedLog).toMatchObject({
					finishReason: "upstream_error",
					unifiedFinishReason: "upstream_error",
					errorDetails: { statusCode: 400 },
					retried: true,
					retriedByLogId: successLog?.id,
				});
				expect(successLog?.usedProvider).not.toBe(failedLog?.usedProvider);
			},
		);

		test("returns an upstream error for Anthropic account restrictions when fallback is disabled", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"X-No-Fallback": "true",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [
						{ role: "user", content: "TRIGGER_FAIL_ONCE_ANTHROPIC_ACCESS" },
					],
				}),
			});

			expect(res.status).toBe(500);
			expect(await res.json()).toMatchObject({
				error: { type: "upstream_error" },
			});
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				finishReason: "upstream_error",
				errorDetails: { statusCode: 400 },
				retried: false,
			});
		});

		test.each([false, true])(
			"times only the successful fallback attempt (stream: %s)",
			async (stream) => {
				await setupMultiProviderKeys();
				const start = Date.now();
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "glm-4.7",
						stream,
						messages: [
							{
								role: "user",
								content: "TRIGGER_FAIL_ONCE_SLOW TRIGGER_REASONING",
							},
						],
					}),
				});
				expect(res.status).toBe(200);
				await res.text();
				const elapsed = Date.now() - start;
				const logs = await waitForLogs(2);
				const failed = logs.find((row) => row.retried)!;
				const success = logs.find((row) => !row.hasError)!;
				expect(failed.duration).toBeGreaterThanOrEqual(390);
				expect(success.duration).toBeLessThanOrEqual(elapsed - failed.duration);
				if (stream) {
					expect(success.timeToFirstToken).toBeLessThanOrEqual(
						success.duration,
					);
					expect(success.timeToFirstReasoningToken).toBeLessThanOrEqual(
						success.duration,
					);
				}
			},
		);

		test("non-streaming: retries on 500 and succeeds on fallback provider with failed_attempts in metadata", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					// No provider prefix - auto-routing required for retry
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();

			// Should have a successful response
			expect(json).toHaveProperty(["choices", 0, "message", "content"]);

			// Check metadata includes routing info with all attempts
			expect(json).toHaveProperty("metadata");
			expect(json.metadata).toHaveProperty("used_provider");
			expect(json.metadata.routing).toBeDefined();
			expect(json.metadata.routing.length).toBeGreaterThanOrEqual(2);
			// First attempt should be the failed one
			expect(json.metadata.routing[0]).toHaveProperty("provider");
			expect(json.metadata.routing[0]).toHaveProperty("status_code", 500);
			expect(json.metadata.routing[0]).toHaveProperty("error_type");
			expect(json.metadata.routing[0]).toHaveProperty("succeeded", false);
			// Last attempt should be the successful one
			const lastAttempt =
				json.metadata.routing[json.metadata.routing.length - 1];
			expect(lastAttempt).toHaveProperty("succeeded", true);

			// DB should have 2 logs: the failed attempt and the successful one
			const logs = await waitForLogs(2);
			expect(logs.length).toBeGreaterThanOrEqual(2);

			// Find the successful log (the last one should be the final attempt)
			const successLog = logs.find(
				(l: Log) => l.finishReason === "stop" || !l.hasError,
			);
			expect(successLog).toBeDefined();
			expect(successLog!.hasError).toBe(false);
			// The routing metadata should contain all attempts
			expect(successLog!.routingMetadata?.routing).toBeDefined();
			expect(
				successLog!.routingMetadata!.routing!.length,
			).toBeGreaterThanOrEqual(2);
			expect(successLog!.routingMetadata!.routing![0]).toHaveProperty(
				"status_code",
				500,
			);
			expect(successLog!.routingMetadata!.routing![0]).toHaveProperty(
				"succeeded",
				false,
			);
			// Last attempt should be successful
			const lastDbAttempt =
				successLog!.routingMetadata!.routing![
					successLog!.routingMetadata!.routing!.length - 1
				];
			expect(lastDbAttempt).toHaveProperty("succeeded", true);

			// Find the failed log - it should be marked as retried
			const failedLog = logs.find((l: Log) => l.hasError);
			expect(failedLog).toBeDefined();
			expect(failedLog!.retried).toBe(true);
			expect(failedLog!.retriedByLogId).toBe(successLog!.id);
		});

		test("non-streaming: does not retry when X-No-Fallback is set", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"X-No-Fallback": "true",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			// Should fail since retry is disabled
			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
		});

		test("non-streaming: retries on 403 and succeeds on fallback provider", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE_403 hello" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();

			expect(json).toHaveProperty(["choices", 0, "message", "content"]);
			expect(json.metadata.routing).toBeDefined();
			expect(json.metadata.routing.length).toBeGreaterThanOrEqual(2);
			expect(json.metadata.routing[0]).toMatchObject({
				status_code: 403,
				error_type: "gateway_error",
				succeeded: false,
			});
			expect(
				json.metadata.routing[json.metadata.routing.length - 1],
			).toMatchObject({
				succeeded: true,
			});
		});

		describe.each([
			["NO_QUOTA", 400, "gateway_error"],
			["408", 408, "upstream_error"],
			["424", 424, "upstream_error"],
		] as const)("upstream condition %s", (trigger, statusCode, reason) => {
			test.each([false, true])(
				"falls back to another provider (stream: %s)",
				async (stream) => {
					await setupMultiProviderKeys();

					const res = await app.request("/v1/chat/completions", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer real-token",
						},
						body: JSON.stringify({
							model: "glm-4.7",
							stream,
							messages: [
								{ role: "user", content: `TRIGGER_FAIL_ONCE_${trigger} hello` },
							],
						}),
					});

					expect(res.status).toBe(200);
					if (stream) {
						expect(await readAll(res.body)).toMatchObject({
							hasError: false,
							hasContent: true,
						});
					} else {
						expect(await res.json()).toHaveProperty([
							"choices",
							0,
							"message",
							"content",
						]);
					}

					const logs = await waitForLogs(2);
					const failedLog = logs.find((log) => log.hasError);
					const successLog = logs.find((log) => !log.hasError);
					expect(successLog).toBeDefined();
					expect(failedLog).toMatchObject({
						finishReason: reason,
						errorDetails: { statusCode },
						retried: true,
						retriedByLogId: successLog?.id,
					});
					expect(successLog?.usedProvider).not.toBe(failedLog?.usedProvider);
				},
			);

			test("retries another key of a pinned provider", async () => {
				await setupSingleProviderWithMultipleKeys("together-ai");

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "together-ai/glm-4.7",
						messages: [
							{ role: "user", content: `TRIGGER_FAIL_ONCE_${trigger} hello` },
						],
					}),
				});

				expect(res.status).toBe(200);
				const json = await res.json();
				expect(json.metadata.routing).toMatchObject([
					{
						provider: "together-ai",
						status_code: statusCode,
						succeeded: false,
					},
					{ provider: "together-ai", succeeded: true },
				]);
				expect(json.metadata.routing[0].apiKeyHash).not.toBe(
					json.metadata.routing[1].apiKeyHash,
				);
			});
		});

		describe("after the gateway reroutes a pinned provider", () => {
			async function setupRerouted(reroute: "cap" | "uptime") {
				await setupMultiProviderKeys();
				await db.insert(tables.providerKey).values({
					id: "provider-key-zai",
					...encryptProviderKeyForStorage(
						"sk-zai-key",
						"provider-key-zai",
						"org-id",
					),
					provider: "zai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				});
				if (reroute === "cap") {
					// How an operator switches a provider off.
					await db.insert(tables.rateLimit).values({
						id: "rate-limit-together",
						organizationId: "org-id",
						provider: "together-ai",
						maxRpd: 0,
					});
				} else {
					await ensureProviders(["together-ai", "novita", "zai"]);
					await setRoutingMetrics("glm-4.7", "together-ai", 0);
					await setRoutingMetrics("glm-4.7", "novita", 100);
					await setRoutingMetrics("glm-4.7", "zai", 100);
				}
			}

			const pinned = (
				content: string,
				stream = false,
				headers = {},
				path = "/v1/chat/completions",
			) =>
				app.request(path, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
						...headers,
					},
					body: JSON.stringify({
						model: "together-ai/glm-4.7",
						stream,
						...(path === "/v1/responses"
							? { input: content }
							: {
									max_tokens: 100,
									messages: [{ role: "user", content }],
								}),
					}),
				});

			test.each([
				["cap", false],
				["cap", true],
				["uptime", false],
				["uptime", true],
			] as const)(
				"a failing substitute falls back again (%s, stream: %s)",
				async (reroute, stream) => {
					await setupRerouted(reroute);

					const res = await pinned("TRIGGER_FAIL_ONCE_NO_QUOTA hello", stream);
					expect(res.status).toBe(200);
					if (stream) {
						expect(await readAll(res.body)).toMatchObject({
							hasError: false,
							hasContent: true,
						});
					} else {
						expect(await res.json()).toHaveProperty([
							"choices",
							0,
							"message",
							"content",
						]);
					}

					const logs = await waitForLogs(2);
					const failedLog = logs.find((log) => log.hasError);
					const successLog = logs.find((log) => !log.hasError);
					expect(failedLog).toMatchObject({
						retried: true,
						retriedByLogId: successLog?.id,
					});
					expect(successLog?.routingMetadata).toMatchObject({
						selectionReason:
							reroute === "cap" ? "rate-limit-fallback" : "low-uptime-fallback",
						originalProvider: "together-ai",
					});
					expect(
						[failedLog?.usedProvider, successLog?.usedProvider].sort(),
					).toEqual(["novita", "zai"]);
				},
			);

			describe("when the pinned provider has no key either", () => {
				beforeEach(async () => {
					await setupRerouted("cap");
					await db
						.delete(tables.providerKey)
						.where(eq(tables.providerKey.provider, "together-ai"));
				});

				test("a failing substitute falls back again", async () => {
					const res = await pinned("TRIGGER_FAIL_ONCE_NO_QUOTA hello");
					expect(res.status).toBe(200);

					const logs = await waitForLogs(2);
					expect(logs.map((log) => log.usedProvider).sort()).toEqual([
						"novita",
						"zai",
					]);
					expect(logs.find((log) => log.hasError)).toMatchObject({
						requestedProvider: "together-ai",
						retried: true,
					});
				});

				test("the error names it when every substitute fails", async () => {
					const res = await pinned("TRIGGER_NO_QUOTA_400");
					expect(res.status).toBeGreaterThanOrEqual(500);
					const body = await res.text();
					expect(body).toContain(
						"Provider together-ai is currently unavailable for glm-4.7",
					);
					expect(body).not.toContain("Insufficient quota");
				});
			});

			test.each([
				["/v1/chat/completions", false],
				["/v1/chat/completions", true],
				["/v1/messages", false],
				["/v1/messages", true],
				["/v1/responses", false],
				["/v1/responses", true],
			] as const)(
				"names the pinned provider when every substitute fails (%s, stream: %s)",
				async (path, stream) => {
					await setupRerouted("cap");

					const res = await pinned("TRIGGER_NO_QUOTA_400", stream, {}, path);
					if (stream) {
						expect(res.status).toBe(200);
					} else {
						expect(res.status).toBeGreaterThanOrEqual(500);
					}
					const body = await res.text();
					expect(body).toContain(
						"Provider together-ai is currently unavailable for glm-4.7",
					);
					expect(body).not.toContain("Insufficient quota");
					expect(body).not.toContain("Error from provider");

					const logs = await waitForLogs(2);
					expect(logs.map((log) => log.usedProvider).sort()).toEqual([
						"novita",
						"zai",
					]);
					// Our logs keep what each substitute answered.
					for (const log of logs) {
						expect(log.errorDetails?.responseText).toContain(
							"Insufficient quota",
						);
					}
				},
			);

			test("a substitute's genuine client error is passed through", async () => {
				await setupRerouted("cap");

				const res = await pinned("TRIGGER_STATUS_400");
				expect(res.status).toBe(400);
				expect(await res.text()).not.toContain("currently unavailable");
			});

			test.each(["/v1/chat/completions", "/v1/messages", "/v1/responses"])(
				"X-No-Fallback answers a switched-off pin with a 503 that names it (%s)",
				async (path) => {
					await setupRerouted("cap");

					const res = await pinned(
						"hello",
						false,
						{ "X-No-Fallback": "true" },
						path,
					);
					expect(res.status).toBe(503);
					expect(await res.text()).toContain(
						"Provider together-ai is currently unavailable for glm-4.7. X-No-Fallback is set",
					);
					const [log] = await waitForLogs(1);
					expect(log).toMatchObject({
						finishReason: "gateway_error",
						requestedProvider: "together-ai",
					});
				},
			);

			test("X-No-Fallback answers a used-up cap with a 429", async () => {
				await setupRerouted("cap");
				await db
					.update(tables.rateLimit)
					.set({ maxRpd: 1 })
					.where(eq(tables.rateLimit.id, "rate-limit-together"));

				const headers = { "X-No-Fallback": "true" };
				expect((await pinned("hello", false, headers)).status).toBe(200);
				expect((await pinned("hello", false, headers)).status).toBe(429);
			});

			test.each(["/v1/chat/completions", "/v1/messages", "/v1/responses"])(
				"a switched-off pin without a substitute answers 503 (%s)",
				async (path) => {
					await setupRerouted("cap");
					await db
						.delete(tables.providerKey)
						.where(ne(tables.providerKey.provider, "together-ai"));

					const res = await pinned("hello", false, {}, path);
					expect(res.status).toBe(503);
					expect(await res.text()).toContain(
						"Provider together-ai is currently unavailable for glm-4.7. No other provider",
					);
				},
			);
		});

		test.each(["/v1/chat/completions", "/v1/messages", "/v1/responses"])(
			"a pin whose provider only lacks a key is refused, not rerouted (%s)",
			async (path) => {
				// Two other providers could serve the model, and no cap applies.
				await setupMultiProviderKeys();
				await db
					.delete(tables.providerKey)
					.where(eq(tables.providerKey.provider, "together-ai"));
				await db.insert(tables.providerKey).values({
					id: "provider-key-zai",
					...encryptProviderKeyForStorage(
						"sk-zai-key",
						"provider-key-zai",
						"org-id",
					),
					provider: "zai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				});

				const res = await app.request(path, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "together-ai/glm-4.7",
						...(path === "/v1/responses"
							? { input: "hello" }
							: {
									max_tokens: 100,
									messages: [{ role: "user", content: "hello" }],
								}),
					}),
				});

				expect(res.status).toBe(400);
				expect(await res.text()).toContain(
					"No API key set for provider: together-ai",
				);
			},
		);

		test("a pin the gateway did not reroute stays on its provider", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_NO_QUOTA_400" }],
				}),
			});

			expect(res.status).toBe(500);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
		});

		test("does not retry a genuine client 400", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_STATUS_400" }],
				}),
			});

			expect(res.status).toBe(400);
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				finishReason: "client_error",
				retried: false,
			});
		});

		test("non-streaming: retries on 404 and succeeds on fallback provider", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE_404 hello" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();

			expect(json).toHaveProperty(["choices", 0, "message", "content"]);
			expect(json.metadata.routing).toBeDefined();
			expect(json.metadata.routing.length).toBeGreaterThanOrEqual(2);
			expect(json.metadata.routing[0]).toMatchObject({
				status_code: 404,
				error_type: "upstream_error",
				succeeded: false,
			});
			expect(
				json.metadata.routing[json.metadata.routing.length - 1],
			).toMatchObject({
				succeeded: true,
			});

			const logs = await waitForLogs(2);
			const successLog = logs.find(
				(l: Log) => l.finishReason === "stop" || !l.hasError,
			);
			const failedLog = logs.find((l: Log) => l.hasError);
			const successRouting = successLog?.routingMetadata?.routing;
			const lastSuccessAttempt = successRouting?.at(-1);

			expect(successRouting?.[0]).toMatchObject({
				status_code: 404,
				error_type: "upstream_error",
				succeeded: false,
			});
			expect(successRouting?.[0]?.logId).toBe(failedLog?.id);
			expect(lastSuccessAttempt).toMatchObject({
				succeeded: true,
			});
			expect(lastSuccessAttempt?.logId).toBe(successLog?.id);
			expect(failedLog?.retried).toBe(true);
			expect(failedLog?.retriedByLogId).toBe(successLog?.id);
		});

		test("non-streaming: retries after random exploration selects a bad provider", async () => {
			await setupMultiProviderKeys();

			// An exploration rate of 1 always trips the epsilon-greedy branch, so the
			// test does not depend on the value the secure RNG happens to produce.
			// The mock fails the first upstream call regardless of which provider
			// exploration lands on, so the retry assertions stay deterministic.
			const originalExplorationRate = process.env.EXPLORATION_RATE;
			const originalArgv = process.argv;
			const originalNodeEnv = process.env.NODE_ENV;
			const originalVitest = process.env.VITEST;
			process.env.EXPLORATION_RATE = "1";
			delete process.env.NODE_ENV;
			delete process.env.VITEST;
			process.argv = ["node", "/tmp/not-a-test-run.mjs"];

			try {
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "glm-4.7",
						messages: [
							{ role: "user", content: "TRIGGER_FAIL_ONCE_404 hello" },
						],
					}),
				});

				expect(res.status).toBe(200);
				const json = await res.json();

				expect(json.metadata.routing).toBeDefined();
				expect(json.metadata.routing.length).toBeGreaterThanOrEqual(2);
				expect(json.metadata.routing[0]).toMatchObject({
					status_code: 404,
					error_type: "upstream_error",
					succeeded: false,
				});
				expect(
					json.metadata.routing[json.metadata.routing.length - 1],
				).toMatchObject({
					succeeded: true,
				});

				const logs = await waitForLogs(2);
				const successLog = logs.find(
					(l: Log) => l.finishReason === "stop" || !l.hasError,
				);
				const failedLog = logs.find((l: Log) => l.hasError);

				expect(successLog?.routingMetadata?.selectionReason).toBe(
					"random-exploration",
				);
				expect(
					successLog?.routingMetadata?.providerScores?.length,
				).toBeGreaterThan(1);
				expect(successLog?.routingMetadata?.routing?.[0]?.logId).toBe(
					failedLog?.id,
				);
				expect(successLog?.routingMetadata?.routing?.at(-1)?.logId).toBe(
					successLog?.id,
				);
				expect(failedLog?.retried).toBe(true);
			} finally {
				if (originalExplorationRate !== undefined) {
					process.env.EXPLORATION_RATE = originalExplorationRate;
				} else {
					delete process.env.EXPLORATION_RATE;
				}
				process.argv = originalArgv;
				if (originalNodeEnv !== undefined) {
					process.env.NODE_ENV = originalNodeEnv;
				} else {
					delete process.env.NODE_ENV;
				}
				if (originalVitest !== undefined) {
					process.env.VITEST = originalVitest;
				} else {
					delete process.env.VITEST;
				}
			}
		});

		test("non-streaming: does not retry when specific provider is requested", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					// Explicit provider prefix - retry disabled
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			// Should fail since retry is disabled for explicit provider
			expect(res.status).toBe(500);
			const json = await res.json();
			expect(json).toHaveProperty("error");
		});

		test("non-streaming: retries another key for the same explicit provider before provider fallback", async () => {
			await setupSingleProviderWithMultipleKeys("together-ai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();

			expect(json.metadata.used_provider).toBe("together-ai");
			expect(json.metadata.routing).toBeDefined();
			expect(json.metadata.routing).toHaveLength(2);
			expect(json.metadata.routing[0]).toMatchObject({
				provider: "together-ai",
				status_code: 500,
				succeeded: false,
			});
			expect(json.metadata.routing[1]).toMatchObject({
				provider: "together-ai",
				succeeded: true,
			});

			const logs = await waitForLogs(2);
			const successLog = logs.find(
				(l: Log) => l.finishReason === "stop" || !l.hasError,
			);
			expect(successLog?.routingMetadata?.routing).toHaveLength(2);
			expect(successLog?.routingMetadata?.routing?.[0]?.provider).toBe(
				"together-ai",
			);
			expect(successLog?.routingMetadata?.routing?.[1]?.provider).toBe(
				"together-ai",
			);
		});

		test("non-streaming: retries another key for the same provider when X-No-Fallback is set", async () => {
			await setupSingleProviderWithMultipleKeys("together-ai");
			const primaryKeyHash = getApiKeyFingerprint("together-ai-primary-token");
			const secondaryKeyHash = getApiKeyFingerprint(
				"together-ai-secondary-token",
			);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"X-No-Fallback": "true",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();

			expect(json.metadata.used_provider).toBe("together-ai");
			expect(json.metadata.routing).toBeDefined();
			expect(json.metadata.routing).toHaveLength(2);
			const jsonRoutingHashes = json.metadata.routing.map(
				(attempt: { apiKeyHash?: string }) => attempt.apiKeyHash,
			);
			expect(new Set(jsonRoutingHashes)).toEqual(
				new Set([primaryKeyHash, secondaryKeyHash]),
			);
			expect(json.metadata.routing[0]).toMatchObject({
				provider: "together-ai",
				status_code: 500,
				succeeded: false,
			});
			expect(json.metadata.routing[1]).toMatchObject({
				provider: "together-ai",
				succeeded: true,
			});

			const logs = await waitForLogs(2);
			const successLog = logs.find(
				(l: Log) => l.finishReason === "stop" || !l.hasError,
			);
			expect(successLog?.routingMetadata?.noFallback).toBe(true);
			expect(successLog?.routingMetadata?.usedApiKeyHash).toBe(
				successLog?.routingMetadata?.routing?.[1]?.apiKeyHash,
			);
			expect(successLog?.routingMetadata?.routing).toHaveLength(2);
			expect(
				new Set(
					successLog?.routingMetadata?.routing?.map(
						(attempt) => attempt.apiKeyHash,
					),
				),
			).toEqual(new Set([primaryKeyHash, secondaryKeyHash]));
			expect(successLog?.routingMetadata?.routing?.[0]).toMatchObject({
				provider: "together-ai",
			});
			expect(successLog?.routingMetadata?.routing?.[1]).toMatchObject({
				provider: "together-ai",
			});
		});

		test.each([false, true])(
			"retries another key for auth failures on the same explicit provider (stream=%s)",
			async (stream) => {
				await setupSingleProviderWithMultipleKeys("together-ai");
				const primaryKeyHash = getApiKeyFingerprint(
					"together-ai-primary-token",
				);
				const secondaryKeyHash = getApiKeyFingerprint(
					"together-ai-secondary-token",
				);

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "together-ai/glm-4.7",
						messages: [{ role: "user", content: "TRIGGER_STATUS_401" }],
						stream,
					}),
				});

				if (stream) {
					expect(await res.text()).toContain("gateway_error");
				} else {
					expect(res.status).toBe(500);
					const json = await res.json();
					expect(json.error.type).toBe("gateway_error");
				}

				const logs = await waitForLogs(2);
				const authLogs = logs.filter(
					(log: Log) => log.errorDetails?.statusCode === 401,
				);
				expect(authLogs).toHaveLength(2);
				const retriedLog = authLogs.find((log: Log) => log.retried);
				const terminalLog = authLogs.find((log: Log) => !log.retried);
				// The retry link must resolve to the terminal attempt's log.
				expect(retriedLog?.retriedByLogId).toBe(terminalLog?.id);
				// The terminal attempt's routing lists every key that was tried.
				expect(terminalLog?.routingMetadata?.routing).toEqual([
					expect.objectContaining({
						succeeded: false,
						status_code: 401,
						logId: retriedLog?.id,
					}),
					expect.objectContaining({
						succeeded: false,
						status_code: 401,
						logId: terminalLog?.id,
					}),
				]);
				expect(
					new Set(
						terminalLog?.routingMetadata?.routing?.map(
							(attempt) => attempt.apiKeyHash,
						),
					),
				).toEqual(new Set([primaryKeyHash, secondaryKeyHash]));
				expect(isTrackedKeyHealthy("together-ai-key-primary", "glm-4.7")).toBe(
					false,
				);
				expect(
					isTrackedKeyHealthy("together-ai-key-secondary", "glm-4.7"),
				).toBe(false);
			},
		);

		test("non-streaming: retries another key for invalid API key payloads", async () => {
			await setupSingleProviderWithMultipleKeys("together-ai");

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "together-ai/glm-4.7",
					messages: [
						{ role: "user", content: "TRIGGER_FAIL_ONCE_INVALID_KEY" },
					],
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.metadata.routing).toHaveLength(2);
			expect(json.metadata.routing[0]).toMatchObject({
				provider: "together-ai",
				status_code: 400,
				succeeded: false,
			});
			expect(json.metadata.routing[1]).toMatchObject({
				provider: "together-ai",
				succeeded: true,
			});

			const logs = await waitForLogs(2);
			const failedLog = logs.find(
				(log: Log) => log.errorDetails?.statusCode === 400,
			);
			const successLog = logs.find(
				(log: Log) => log.finishReason === "stop" || !log.hasError,
			);
			expect(failedLog?.finishReason).toBe("gateway_error");
			expect(failedLog?.retried).toBe(true);
			expect(successLog?.routingMetadata?.routing).toHaveLength(2);
			expect(isTrackedKeyHealthy("together-ai-key-primary", "glm-4.7")).toBe(
				false,
			);
			expect(isTrackedKeyHealthy("together-ai-key-secondary", "glm-4.7")).toBe(
				true,
			);
		});

		test("non-streaming: retries the same env key when a single-key provider fails transiently", async () => {
			const originalApiKey = process.env.LLM_GOOGLE_AI_STUDIO_API_KEY;
			const originalBaseUrl = process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
			// Single value → no alternate key to rotate to; the only recovery
			// path is retrying the same key.
			process.env.LLM_GOOGLE_AI_STUDIO_API_KEY = "google-env-single-key";
			process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = mockServerUrl;
			try {
				await ensureBaseFixtures();
				await ensureProviders(["google-ai-studio"]);
				await db
					.update(tables.project)
					.set({ mode: "credits" })
					.where(eq(tables.project.id, "project-id"));
				await db.insert(tables.apiKey).values({
					id: "token-id",
					...hashApiKeyForStorage("real-token"),
					projectId: "project-id",
					description: "Test API Key",
					createdBy: "user-id",
				});

				const startedAt = Date.now();
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "google-ai-studio/gemini-3.1-flash-lite",
						messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
					}),
				});

				expect(res.status).toBe(200);
				// One same-key retry → one fixed delay before the second attempt.
				expect(Date.now() - startedAt).toBeGreaterThanOrEqual(
					SAME_KEY_RETRY_DELAY_MS,
				);
				const json = await res.json();
				expect(json.metadata.used_provider).toBe("google-ai-studio");
				expect(json.metadata.routing).toHaveLength(2);

				// Both attempts used the same provider AND the same key.
				const envKeyHash = getApiKeyFingerprint("google-env-single-key");
				expect(json.metadata.routing[0]).toMatchObject({
					provider: "google-ai-studio",
					status_code: 500,
					succeeded: false,
					apiKeyHash: envKeyHash,
				});
				expect(json.metadata.routing[1]).toMatchObject({
					provider: "google-ai-studio",
					succeeded: true,
					apiKeyHash: envKeyHash,
				});

				const logs = await waitForLogs(2);
				const failedLog = logs.find((log: Log) => log.hasError);
				const successLog = logs.find((log: Log) => !log.hasError);
				expect(failedLog?.retried).toBe(true);
				expect(failedLog?.retriedByLogId).toBeTruthy();
				expect(successLog?.routingMetadata?.routing).toHaveLength(2);
			} finally {
				if (originalApiKey !== undefined) {
					process.env.LLM_GOOGLE_AI_STUDIO_API_KEY = originalApiKey;
				} else {
					delete process.env.LLM_GOOGLE_AI_STUDIO_API_KEY;
				}
				if (originalBaseUrl !== undefined) {
					process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = originalBaseUrl;
				} else {
					delete process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
				}
			}
		});

		test("non-streaming: labels the BYOK attempt and the credits fallback that follows it", async () => {
			const originalApiKey = process.env.LLM_OPENAI_API_KEY;
			const originalBaseUrl = process.env.LLM_OPENAI_BASE_URL;
			process.env.LLM_OPENAI_API_KEY = "openai-env-platform-key";
			process.env.LLM_OPENAI_BASE_URL = mockServerUrl;
			try {
				await ensureBaseFixtures();
				await ensureProviders(["openai"]);
				// Hybrid: the organization's own key is preferred, and when it fails
				// the retry falls back to the platform credential — the two attempts
				// this test exists to tell apart.
				await db
					.update(tables.project)
					.set({ mode: "hybrid" })
					.where(eq(tables.project.id, "project-id"));
				await db.insert(tables.apiKey).values({
					id: "token-id",
					...hashApiKeyForStorage("real-token"),
					projectId: "project-id",
					description: "Test API Key",
					createdBy: "user-id",
				});
				await db.insert(tables.providerKey).values({
					id: "openai-byok-key",
					...encryptProviderKeyForStorage(
						"openai-byok-token",
						"openai-byok-key",
						"org-id",
					),
					provider: "openai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				});

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "openai/gpt-4o-mini",
						messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
					}),
				});

				expect(res.status).toBe(200);
				const json = await res.json();
				expect(json.metadata.routing).toHaveLength(2);
				expect(json.metadata.routing[0]).toMatchObject({
					provider: "openai",
					succeeded: false,
					credentialSource: "byok",
					apiKeyHash: getApiKeyFingerprint("openai-byok-token"),
				});
				expect(json.metadata.routing[1]).toMatchObject({
					provider: "openai",
					succeeded: true,
					credentialSource: "platform",
					apiKeyHash: getApiKeyFingerprint("openai-env-platform-key"),
				});

				const logs = await waitForLogs(2);
				const failedLog = logs.find((log: Log) => log.hasError);
				const successLog = logs.find((log: Log) => !log.hasError);
				// The credential label always agrees with how the attempt was billed.
				expect(failedLog?.usedMode).toBe("api-keys");
				expect(successLog?.usedMode).toBe("credits");
				expect(successLog?.routingMetadata?.usedCredentialSource).toBe(
					"platform",
				);
				expect(
					successLog?.routingMetadata?.routing?.map(
						(attempt) => attempt.credentialSource,
					),
				).toEqual(["byok", "platform"]);
			} finally {
				if (originalApiKey !== undefined) {
					process.env.LLM_OPENAI_API_KEY = originalApiKey;
				} else {
					delete process.env.LLM_OPENAI_API_KEY;
				}
				if (originalBaseUrl !== undefined) {
					process.env.LLM_OPENAI_BASE_URL = originalBaseUrl;
				} else {
					delete process.env.LLM_OPENAI_BASE_URL;
				}
			}
		});

		test("non-streaming: names both of the org's own keys, never the platform one", async () => {
			const originalApiKey = process.env.LLM_OPENAI_API_KEY;
			const originalBaseUrl = process.env.LLM_OPENAI_BASE_URL;
			process.env.LLM_OPENAI_API_KEY = "openai-env-platform-key";
			process.env.LLM_OPENAI_BASE_URL = mockServerUrl;
			try {
				await ensureBaseFixtures();
				await ensureProviders(["openai"]);
				await db
					.update(tables.project)
					.set({ mode: "hybrid" })
					.where(eq(tables.project.id, "project-id"));
				await db.insert(tables.apiKey).values({
					id: "token-id",
					...hashApiKeyForStorage("real-token"),
					projectId: "project-id",
					description: "Test API Key",
					createdBy: "user-id",
				});
				// Two of the organization's own keys, both pointed at a closed port
				// so each fails and rotates to the next credential: primary key →
				// secondary key → LLM Gateway's own credential (the env one, which
				// does reach the mock server).
				await db.insert(tables.providerKey).values([
					{
						id: "openai-byok-primary",
						...encryptProviderKeyForStorage(
							"openai-byok-primary-token",
							"openai-byok-primary",
							"org-id",
						),
						tokenMasked: maskToken("openai-byok-primary-token"),
						provider: "openai",
						organizationId: "org-id",
						baseUrl: "http://127.0.0.1:9",
						sortOrder: 0,
					},
					{
						id: "openai-byok-secondary",
						...encryptProviderKeyForStorage(
							"openai-byok-secondary-token",
							"openai-byok-secondary",
							"org-id",
						),
						tokenMasked: maskToken("openai-byok-secondary-token"),
						// A named key, which is how its owner recognizes it.
						name: "billing-team-key",
						provider: "openai",
						organizationId: "org-id",
						baseUrl: "http://127.0.0.1:9",
						sortOrder: 1,
					},
				]);

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "openai/gpt-4o-mini",
						messages: [{ role: "user", content: "Hello!" }],
					}),
				});

				expect(res.status).toBe(200);
				const json = await res.json();
				expect(json.metadata.routing).toHaveLength(3);

				// Each of the caller's own attempts names the key it used, the way
				// the provider-keys page names it.
				expect(json.metadata.routing[0]).toMatchObject({
					succeeded: false,
					credentialSource: "byok",
					providerKeyId: "openai-byok-primary",
					providerKeyLabel: maskToken("openai-byok-primary-token"),
				});
				expect(json.metadata.routing[1]).toMatchObject({
					succeeded: false,
					credentialSource: "byok",
					providerKeyId: "openai-byok-secondary",
					providerKeyLabel: "billing-team-key",
				});

				// The platform attempt is labelled as LLM Gateway's, and carries no
				// identity at all: naming the credential that serves credits traffic
				// would leak platform infrastructure to every tenant that falls back
				// onto it.
				expect(json.metadata.routing[2]).toMatchObject({
					succeeded: true,
					credentialSource: "platform",
				});
				expect(json.metadata.routing[2].providerKeyId).toBeUndefined();
				expect(json.metadata.routing[2].providerKeyLabel).toBeUndefined();

				const logs = await waitForLogs(3);
				const successLog = logs.find((log: Log) => !log.hasError);
				expect(successLog?.routingMetadata?.usedCredentialSource).toBe(
					"platform",
				);
				expect(successLog?.routingMetadata?.usedProviderKeyId).toBeUndefined();
				expect(
					successLog?.routingMetadata?.usedProviderKeyLabel,
				).toBeUndefined();

				// Both of the organization's keys were candidates, in selection
				// order; the platform credential is not one of "your keys".
				expect(successLog?.routingMetadata?.eligibleProviderKeys).toEqual([
					{
						id: "openai-byok-primary",
						label: maskToken("openai-byok-primary-token"),
					},
					{ id: "openai-byok-secondary", label: "billing-team-key" },
				]);
			} finally {
				if (originalApiKey !== undefined) {
					process.env.LLM_OPENAI_API_KEY = originalApiKey;
				} else {
					delete process.env.LLM_OPENAI_API_KEY;
				}
				if (originalBaseUrl !== undefined) {
					process.env.LLM_OPENAI_BASE_URL = originalBaseUrl;
				} else {
					delete process.env.LLM_OPENAI_BASE_URL;
				}
			}
		});

		test("non-streaming: your-keys list skips a key the model is not allowed on", async () => {
			await ensureBaseFixtures();
			await ensureProviders(["openai"]);
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			// The second key is restricted to a different model, so it could never
			// have served this request. It must not show up as one of the keys the
			// gateway had to choose from — on the very first attempt, not only
			// after a retry re-resolved the candidate set.
			await db.insert(tables.providerKey).values([
				{
					id: "openai-key-general",
					...encryptProviderKeyForStorage(
						"openai-general-token",
						"openai-key-general",
						"org-id",
					),
					tokenMasked: maskToken("openai-general-token"),
					provider: "openai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
					sortOrder: 0,
				},
				{
					id: "openai-key-restricted",
					...encryptProviderKeyForStorage(
						"openai-restricted-token",
						"openai-key-restricted",
						"org-id",
					),
					tokenMasked: maskToken("openai-restricted-token"),
					name: "embeddings-only-key",
					provider: "openai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
					allowedModels: ["text-embedding-3-small"],
					sortOrder: 1,
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					messages: [{ role: "user", content: "Hello!" }],
				}),
			});

			expect(res.status).toBe(200);

			const logs = await waitForLogs(1);
			expect(logs[0]?.routingMetadata?.eligibleProviderKeys).toEqual([
				{
					id: "openai-key-general",
					label: maskToken("openai-general-token"),
				},
			]);
		});

		test("streaming: labels the BYOK attempt and the credits fallback that follows it", async () => {
			const originalApiKey = process.env.LLM_OPENAI_API_KEY;
			const originalBaseUrl = process.env.LLM_OPENAI_BASE_URL;
			process.env.LLM_OPENAI_API_KEY = "openai-env-platform-key";
			process.env.LLM_OPENAI_BASE_URL = mockServerUrl;
			try {
				await ensureBaseFixtures();
				await ensureProviders(["openai"]);
				await db
					.update(tables.project)
					.set({ mode: "hybrid" })
					.where(eq(tables.project.id, "project-id"));
				await db.insert(tables.apiKey).values({
					id: "token-id",
					...hashApiKeyForStorage("real-token"),
					projectId: "project-id",
					description: "Test API Key",
					createdBy: "user-id",
				});
				await db.insert(tables.providerKey).values({
					id: "openai-byok-key",
					...encryptProviderKeyForStorage(
						"openai-byok-token",
						"openai-byok-key",
						"org-id",
					),
					provider: "openai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				});

				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "openai/gpt-4o-mini",
						messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
						stream: true,
						stream_options: { include_usage: true },
					}),
				});

				expect(res.status).toBe(200);
				const streamResult = await readAll(res.body);
				expect(streamResult.hasError).toBe(false);

				// Streaming carries the routing array on the final usage chunk.
				const routingChunk = streamResult.chunks.find(
					(chunk) => chunk?.metadata?.routing !== undefined,
				);
				expect(routingChunk).toBeDefined();
				expect(
					routingChunk.metadata.routing.map(
						(attempt: { credentialSource?: string }) =>
							attempt.credentialSource,
					),
				).toEqual(["byok", "platform"]);

				const logs = await waitForLogs(2);
				const successLog = logs.find((log: Log) => !log.hasError);
				expect(successLog?.routingMetadata?.usedCredentialSource).toBe(
					"platform",
				);
			} finally {
				if (originalApiKey !== undefined) {
					process.env.LLM_OPENAI_API_KEY = originalApiKey;
				} else {
					delete process.env.LLM_OPENAI_API_KEY;
				}
				if (originalBaseUrl !== undefined) {
					process.env.LLM_OPENAI_BASE_URL = originalBaseUrl;
				} else {
					delete process.env.LLM_OPENAI_BASE_URL;
				}
			}
		});

		test("non-streaming: same-key retries stop after the retry budget is exhausted", async () => {
			const originalApiKey = process.env.LLM_GOOGLE_AI_STUDIO_API_KEY;
			const originalBaseUrl = process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
			process.env.LLM_GOOGLE_AI_STUDIO_API_KEY = "google-env-single-key";
			process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = mockServerUrl;
			try {
				await ensureBaseFixtures();
				await ensureProviders(["google-ai-studio"]);
				await db
					.update(tables.project)
					.set({ mode: "credits" })
					.where(eq(tables.project.id, "project-id"));
				await db.insert(tables.apiKey).values({
					id: "token-id",
					...hashApiKeyForStorage("real-token"),
					projectId: "project-id",
					description: "Test API Key",
					createdBy: "user-id",
				});

				// TRIGGER_ERROR fails on every call: initial attempt + 2 same-key
				// retries (default retry.maxRetries = 2), then the error is
				// returned to the client.
				const startedAt = Date.now();
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model: "google-ai-studio/gemini-3.1-flash-lite",
						messages: [{ role: "user", content: "TRIGGER_ERROR" }],
					}),
				});

				expect(res.status).toBe(500);
				// Two same-key retries → two fixed delays before giving up.
				expect(Date.now() - startedAt).toBeGreaterThanOrEqual(
					2 * SAME_KEY_RETRY_DELAY_MS,
				);
				const json = await res.json();
				expect(json).toHaveProperty("error");

				const logs = await waitForLogs(3);
				const errorLogs = logs.filter((log: Log) => log.hasError);
				expect(errorLogs).toHaveLength(3);
				// The first two attempts are marked as retried; the final one is
				// returned to the client unretried.
				expect(errorLogs.filter((log: Log) => log.retried)).toHaveLength(2);
				expect(errorLogs.filter((log: Log) => !log.retried)).toHaveLength(1);
			} finally {
				if (originalApiKey !== undefined) {
					process.env.LLM_GOOGLE_AI_STUDIO_API_KEY = originalApiKey;
				} else {
					delete process.env.LLM_GOOGLE_AI_STUDIO_API_KEY;
				}
				if (originalBaseUrl !== undefined) {
					process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = originalBaseUrl;
				} else {
					delete process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
				}
			}
		});

		test("streaming: retries on 500 and delivers response on fallback provider", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
					stream: true,
				}),
			});

			// Streaming always returns 200 initially
			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			// The mock server doesn't return SSE format, so the gateway may
			// treat the response differently. The key assertion is that
			// the stream does NOT contain an unrecovered error event,
			// meaning the retry succeeded rather than giving up.
			expect(streamResult.hasError).toBe(false);

			// DB should have 2 logs: the failed streaming attempt and the successful one
			const logs = await waitForLogs(2);
			expect(logs.length).toBeGreaterThanOrEqual(2);

			// Verify routing metadata in log shows all attempts
			// Failed attempts carry partial histories; row order is not guaranteed.
			const logWithRouting = logs.find(
				(l: Log) => !l.hasError && l.routingMetadata?.routing,
			);
			expect(logWithRouting).toBeDefined();
			expect(
				logWithRouting!.routingMetadata!.routing!.length,
			).toBeGreaterThanOrEqual(2);
			expect(logWithRouting!.routingMetadata!.routing![0]).toHaveProperty(
				"status_code",
				500,
			);
			expect(logWithRouting!.routingMetadata!.routing![0]).toHaveProperty(
				"succeeded",
				false,
			);
			const lastStreamAttempt =
				logWithRouting!.routingMetadata!.routing![
					logWithRouting!.routingMetadata!.routing!.length - 1
				];
			expect(lastStreamAttempt).toHaveProperty("succeeded", true);

			// Find the failed log - it should be marked as retried
			const successLog = logs.find((l: Log) => !l.hasError);
			const failedLog = logs.find((l: Log) => l.hasError);
			expect(failedLog).toBeDefined();
			expect(failedLog!.retried).toBe(true);
			expect(failedLog!.retriedByLogId).toBe(successLog!.id);
		});

		test("streaming: retries when provider sends immediate 404 SSE error", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [
						{ role: "user", content: "TRIGGER_STREAM_FAIL_ONCE_404 hello" },
					],
					stream: true,
				}),
			});

			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			expect(streamResult.hasError).toBe(false);
			expect(streamResult.hasContent).toBe(true);

			const logs = await waitForLogs(2);
			expect(logs.length).toBeGreaterThanOrEqual(2);

			const failedLog = logs.find(
				(log: Log) =>
					log.hasError === true && log.errorDetails?.statusCode === 404,
			);
			expect(failedLog).toBeDefined();
			expect(failedLog!.retried).toBe(true);

			const successLog = logs.find(
				(log: Log) =>
					log.hasError === false &&
					log.routingMetadata?.routing &&
					log.content?.includes("mock response from the test server"),
			);
			expect(successLog).toBeDefined();
			expect(successLog!.routingMetadata!.routing).toHaveLength(2);
			expect(successLog!.routingMetadata!.routing![0]).toMatchObject({
				status_code: 404,
				error_type: "upstream_error",
				succeeded: false,
			});
			expect(successLog!.routingMetadata!.routing![1]).toMatchObject({
				succeeded: true,
			});
			expect(failedLog!.retriedByLogId).toBe(successLog!.id);
		});

		test("streaming: retries another key for the same provider after timeout", async () => {
			await setupSingleProviderWithMultipleKeys("together-ai");
			const primaryKeyHash = getApiKeyFingerprint("together-ai-primary-token");
			const secondaryKeyHash = getApiKeyFingerprint(
				"together-ai-secondary-token",
			);
			const originalStreamingTimeout = process.env.AI_STREAMING_TIMEOUT_MS;
			process.env.AI_STREAMING_TIMEOUT_MS = "75";

			try {
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
						"X-No-Fallback": "true",
					},
					body: JSON.stringify({
						model: "together-ai/glm-4.7",
						messages: [{ role: "user", content: "TRIGGER_TIMEOUT_FAIL_ONCE" }],
						stream: true,
					}),
				});

				expect(res.status).toBe(200);

				const streamResult = await readAll(res.body);
				expect(streamResult.hasError).toBe(false);
				expect(streamResult.hasContent).toBe(true);

				const logs = await waitForLogs(2);
				const failedLog = logs.find(
					(log: Log) => log.hasError && log.errorDetails?.statusCode === 0,
				);
				const successLog = logs.find(
					(log: Log) => !log.hasError && log.routingMetadata?.routing,
				);

				expect(failedLog?.retried).toBe(true);
				expect(successLog?.routingMetadata?.noFallback).toBe(true);
				expect(successLog?.routingMetadata?.routing).toHaveLength(2);
				expect(
					new Set(
						successLog?.routingMetadata?.routing?.map(
							(attempt) => attempt.apiKeyHash,
						),
					),
				).toEqual(new Set([primaryKeyHash, secondaryKeyHash]));
				expect(successLog?.routingMetadata?.routing?.[0]).toMatchObject({
					provider: "together-ai",
					status_code: 0,
					succeeded: false,
				});
				expect(successLog?.routingMetadata?.routing?.[1]).toMatchObject({
					provider: "together-ai",
					succeeded: true,
				});
			} finally {
				if (originalStreamingTimeout === undefined) {
					delete process.env.AI_STREAMING_TIMEOUT_MS;
				} else {
					process.env.AI_STREAMING_TIMEOUT_MS = originalStreamingTimeout;
				}
			}
		});

		test.each([false, true])(
			"records every key on the final log when all keys time out (stream=%s)",
			async (stream) => {
				await setupSingleProviderWithMultipleKeys("together-ai");
				const primaryKeyHash = getApiKeyFingerprint(
					"together-ai-primary-token",
				);
				const secondaryKeyHash = getApiKeyFingerprint(
					"together-ai-secondary-token",
				);
				const timeoutVar = stream ? "AI_STREAMING_TIMEOUT_MS" : "AI_TIMEOUT_MS";
				const originalTimeout = process.env[timeoutVar];
				process.env[timeoutVar] = "75";

				try {
					const res = await app.request("/v1/chat/completions", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer real-token",
							"X-No-Fallback": "true",
						},
						body: JSON.stringify({
							model: "together-ai/glm-4.7",
							messages: [{ role: "user", content: "TRIGGER_TIMEOUT_300" }],
							stream,
						}),
					});
					await res.text();

					const logs = await waitForLogs(2);
					const terminalLog = logs.find((log: Log) => !log.retried);
					const retriedLogs = logs.filter((log: Log) => log.retried);
					expect(terminalLog?.hasError).toBe(true);
					expect(retriedLogs.length).toBeGreaterThan(0);
					for (const log of retriedLogs) {
						expect(log.retriedByLogId).toBe(terminalLog?.id);
					}
					const routing = terminalLog?.routingMetadata?.routing ?? [];
					expect(routing).toHaveLength(logs.length);
					expect(routing.every((attempt) => !attempt.succeeded)).toBe(true);
					expect(routing.at(-1)?.logId).toBe(terminalLog?.id);
					expect(new Set(routing.map((attempt) => attempt.apiKeyHash))).toEqual(
						new Set([primaryKeyHash, secondaryKeyHash]),
					);
					expect(
						terminalLog?.routingMetadata?.providerScores?.find(
							(score) => score.providerId === "together-ai",
						)?.failed,
					).toBe(true);
				} finally {
					if (originalTimeout === undefined) {
						Reflect.deleteProperty(process.env, timeoutVar);
					} else {
						process.env[timeoutVar] = originalTimeout;
					}
				}
			},
		);

		test("streaming: retries when immediate SSE error omits status fields", async () => {
			await setupMultiProviderKeys();

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [
						{ role: "user", content: "TRIGGER_STREAM_FAIL_ONCE_NO_STATUS" },
					],
					stream: true,
				}),
			});

			expect(res.status).toBe(200);

			const streamResult = await readAll(res.body);
			expect(streamResult.hasError).toBe(false);
			expect(streamResult.hasContent).toBe(true);

			const logs = await waitForLogs(2);
			const failedLog = logs.find(
				(log: Log) => log.hasError && log.errorDetails?.statusCode === 500,
			);
			const successLog = logs.find(
				(log: Log) =>
					!log.hasError &&
					log.routingMetadata?.routing &&
					log.content?.includes("mock response from the test server"),
			);

			expect(failedLog).toBeDefined();
			expect(failedLog?.retried).toBe(true);
			expect(successLog?.routingMetadata?.routing).toHaveLength(2);
			expect(successLog?.routingMetadata?.routing?.[0]).toMatchObject({
				status_code: 500,
				error_type: "upstream_error",
				succeeded: false,
			});
			expect(successLog?.routingMetadata?.routing?.[1]).toMatchObject({
				succeeded: true,
			});
		});

		test("non-streaming: IAM allow_providers prevents retry fallback to a different provider", async () => {
			await setupMultiProviderKeys();
			await insertIamRules([
				{
					id: "iam-retry-allow-together",
					ruleType: "allow_providers",
					providers: ["together-ai"],
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			expect(res.status).toBe(502);

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
			expect(logs.some((log) => log.usedProvider === "novita")).toBe(false);
		});

		test("non-streaming: IAM deny_providers prevents retry fallback to a denied provider", async () => {
			await setupMultiProviderKeys();
			await insertIamRules([
				{
					id: "iam-retry-deny-novita",
					ruleType: "deny_providers",
					providers: ["novita"],
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			expect(res.status).toBe(500);

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
			expect(logs.some((log) => log.usedProvider === "novita")).toBe(false);
		});

		test("non-streaming: combined IAM allow and deny rules prevent retry fallback to any disallowed provider", async () => {
			await setupMultiProviderKeys();
			await insertIamRules([
				{
					id: "iam-retry-allow-together-combo",
					ruleType: "allow_providers",
					providers: ["together-ai"],
				},
				{
					id: "iam-retry-deny-novita-combo",
					ruleType: "deny_providers",
					providers: ["novita"],
				},
			]);

			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "glm-4.7",
					messages: [{ role: "user", content: "TRIGGER_FAIL_ONCE hello" }],
				}),
			});

			expect(res.status).toBe(502);

			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0].usedProvider).toBe("together-ai");
			expect(logs.some((log) => log.usedProvider === "novita")).toBe(false);
		});
	});
});
