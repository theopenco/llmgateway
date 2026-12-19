import { beforeEach, describe, expect, test } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { resetFailOnceCounter } from "@/test-utils/mock-openai-server.js";
import { readAll, waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, metricsKey, tables } from "@llmgateway/db";
import { models } from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { preferredPerformanceRoutes } from "./tools/performance-targets.js";

import type { DynamicRouteGraph } from "@llmgateway/shared/dynamic-route";

describe("chat routing targets", () => {
	const harness = createGatewayApiTestHarness();
	const model = "glm-4.7";
	const ceiling = { input: 0.45e-6, output: 2e-6 };

	beforeEach(async () => {
		resetFailOnceCounter();
		await db.insert(tables.apiKey).values({
			id: "routing-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Routing test",
		});
		await db.insert(tables.providerKey).values(
			["together-ai", "novita", "openai", "alibaba", "anthropic"].map(
				(provider) => ({
					id: provider,
					provider,
					organizationId: "org-id",
					baseUrl: harness.mockServerUrl,
					...encryptProviderKeyForStorage("test-token", provider, "org-id"),
				}),
			),
		);
	});

	async function chat(
		params: Record<string, unknown>,
		content = "Hello",
		session?: string,
	) {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-cache": "true",
				...(session ? { "x-session-id": session } : {}),
			},
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content }],
				...params,
			}),
		});
	}

	async function served(params: Record<string, unknown>, session?: string) {
		const response = await chat(params, "Hello", session);
		expect(response.status).toBe(200);
		return (await response.json()).metadata.used_provider;
	}

	test.each([
		{ max_price: {} },
		{ max_price: { prompt: 1 } },
		{ max_price: { input: -1 } },
		{ max_price: { output: "0" } },
		{ max_price: { input: null } },
		{ preferred_max_latency: 0 },
		{ preferred_max_latency: -1 },
		{ preferred_max_latency: { p90: 2 } },
		{ preferred_min_throughput: "50" },
	])("rejects invalid targets %j", async (params) => {
		expect((await chat(params)).status).toBe(400);
	});

	test("applies inclusive USD/token ceilings even when a more expensive provider is pinned in the session", async () => {
		expect(await served({ model: `novita/${model}` }, "price-session")).toBe(
			"novita",
		);
		expect(await served({ max_price: ceiling }, "price-session")).toBe(
			"together-ai",
		);
		const logs = await waitForLogs(2);
		const routed = logs.find((log) => log.usedProvider === "together-ai");
		expect(
			routed?.routingMetadata?.providerScores?.map((p) => p.providerId),
		).toEqual(["together-ai"]);
		expect(routed?.upstreamRequest).not.toHaveProperty("max_price");
	});

	test.each([
		{ model: `novita/${model}`, max_price: { input: ceiling.input } },
		{ model: `novita/${model}`, max_price: { output: ceiling.output } },
		{ model: "openai/gpt-5.4", max_price: { input: 1 } },
		{
			model: "openai/gpt-5.1",
			service_tier: "priority",
			max_price: { input: 1.25e-6 },
		},
		{ model: "alibaba/qwen3.8-27b:singapore", max_price: { output: 2e-6 } },
		{ model: "auto", max_price: { input: 0, output: 0 } },
	])(
		"blocks an unpriceable or over-cap route before dispatch: %j",
		async (params) => {
			const response = await chat(params);
			expect(response.status).toBe(400);
			expect(await response.text()).toContain("max_price");
			const [log] = await waitForLogs(1);
			expect(log.unifiedFinishReason).toBe("client_error");
			expect(log.cost).toBe(0);
		},
	);

	test("a bare model keeps a provider whose concrete region fits", async () => {
		const response = await chat({
			model: "qwen3.8-27b",
			max_price: { output: 2e-6 },
		});
		expect(response.status).toBe(200);
		const { metadata } = await response.json();
		expect(metadata.used_provider).toBe("alibaba");
		expect(metadata.used_region).toBe("cn-beijing");
	});

	test("a key locked to an over-cap region returns the price error", async () => {
		await harness.setProjectMode("api-keys");
		await db
			.update(tables.providerKey)
			.set({ options: { alibaba_region: "singapore" } })
			.where(eq(tables.providerKey.id, "alibaba"));
		const response = await chat({
			model: "qwen3.8-27b",
			max_price: { output: 2e-6 },
		});
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("max_price");
	});

	test("a provider pin can still use a cheaper concrete region", async () => {
		const response = await chat({
			model: "alibaba/qwen3.8-27b",
			max_price: { output: 2e-6 },
		});
		expect(response.status).toBe(200);
		expect((await response.json()).metadata.used_region).toBe("cn-beijing");
	});

	test("uncatalogued custom routes cannot use synthetic zero pricing", async () => {
		await harness.setOrganizationPlan("enterprise");
		await db.insert(tables.providerKey).values({
			id: "custom-key",
			provider: "custom",
			name: "local-test",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
			...encryptProviderKeyForStorage("test-token", "custom-key", "org-id"),
		});
		const response = await chat({
			model: "local-test/unpriced",
			max_price: { output: 1 },
		});
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("max_price");
	});

	test("smart routing checks the resolved model before provider selection", async () => {
		await db
			.update(tables.project)
			.set({ smartRoutingConfig: { classifier: "none", models: [model] } })
			.where(eq(tables.project.id, "project-id"));
		expect(await served({ model: "smart", max_price: ceiling })).toBe(
			"together-ai",
		);
		expect(
			(await chat({ model: "smart", max_price: { output: 0 } })).status,
		).toBe(400);
	});

	test("a dynamic provider order cannot choose an over-cap provider", async () => {
		await harness.setOrganizationPlan("enterprise");
		const graph: DynamicRouteGraph = {
			entry: "model",
			nodes: [
				{
					id: "model",
					type: "model",
					model,
					providers: ["novita", "together-ai"],
				},
			],
		};
		await db.insert(tables.dynamicRoute).values({
			id: "price-route",
			projectId: "project-id",
			name: "price-route",
			enabled: true,
			draftGraph: graph,
		});
		await db.insert(tables.dynamicRouteVersion).values({
			id: "price-version",
			routeId: "price-route",
			version: 1,
			graph,
		});
		await db
			.update(tables.dynamicRoute)
			.set({ publishedVersionId: "price-version" })
			.where(eq(tables.dynamicRoute.id, "price-route"));
		expect(
			await served({ model: "dynamic/price-route", max_price: ceiling }),
		).toBe("together-ai");
	});

	test("DevPass rejects performance targeting", async () => {
		await harness.setDevPlan({ devPlan: "pro" });
		const response = await chat({ preferred_min_throughput: 40 });
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("coding plans");
	});

	test("an output ceiling leaves IAM base input pricing intact", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "routing-key",
			ruleType: "allow_pricing",
			ruleValue: { maxInputPrice: 5e-6 },
		});
		const pinned = "anthropic/claude-opus-4-7";
		expect(await served({ model: pinned, max_price: { output: 25e-6 } })).toBe(
			"anthropic",
		);
		expect(
			(await chat({ model: pinned, max_price: { input: 5e-6 } })).status,
		).toBe(400);
	});

	test("a nonbinding ceiling preserves the streaming choice error", async () => {
		const mapping = models
			.find((m) => m.id === model)!
			.providers.find((p) => p.providerId === "novita")!;
		const original = { ...mapping };
		Object.assign(mapping, { supportsN: true, supportsNStreaming: false });
		try {
			const response = await chat({
				n: 2,
				stream: true,
				max_price: { output: 1 },
			});
			expect(response.status).toBe(400);
			expect(await response.text()).toContain(
				"multiple choices with streaming",
			);
		} finally {
			Reflect.deleteProperty(mapping, "supportsN");
			Reflect.deleteProperty(mapping, "supportsNStreaming");
			Object.assign(mapping, original);
		}
	});

	test("an unaffordable route without credentials does not mask missing keys", async () => {
		await db
			.delete(tables.providerKey)
			.where(eq(tables.providerKey.organizationId, "org-id"));
		const response = await chat({ max_price: ceiling });
		expect(response.status).toBe(400);
		const body = await response.text();
		expect(body).toMatch(/No (API|provider) key set/);
		expect(body).not.toContain("max_price");
	});

	test("caller ceilings never widen IAM pricing permissions", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "routing-key",
			ruleType: "allow_pricing",
			ruleValue: { maxOutputPrice: 1e-6 },
		});
		expect(
			(await chat({ model: `novita/${model}`, max_price: { output: 1 } }))
				.status,
		).toBe(403);
	});

	test("an IAM-denied cheaper route cannot rescue an otherwise impossible ceiling", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "routing-key",
			ruleType: "allow_providers",
			ruleValue: { providers: ["novita"] },
		});
		expect((await chat({ max_price: ceiling })).status).toBe(400);
	});

	test.each([false, true])(
		"cannot retry outside a price ceiling (stream=%s)",
		async (stream) => {
			const response = await chat(
				{ stream, max_price: ceiling },
				"TRIGGER_FAIL_ONCE capped",
			);
			if (stream) {
				expect((await readAll(response.body)).hasError).toBe(true);
			} else {
				expect(response.ok).toBe(false);
			}
			const logs = await waitForLogs(1);
			expect(logs.map((log) => log.usedProvider)).toEqual(["together-ai"]);
			expect(logs[0].retried).toBeFalsy();
		},
	);

	async function seedMetrics(
		providerId: string,
		{
			latencyMs,
			tokensPerSecond,
			errors = 0,
		}: {
			latencyMs: number;
			tokensPerSecond: number;
			errors?: number;
		},
	) {
		await db.insert(tables.modelProviderMappingHistory).values({
			modelId: model,
			providerId,
			modelProviderMappingId: `${model}::${providerId}`,
			usedMode: "credits",
			minuteTimestamp: new Date(Math.floor(Date.now() / 60000) * 60000),
			logsCount: 100,
			errorsCount: errors,
			clientErrorsCount: 0,
			gatewayErrorsCount: 0,
			upstreamErrorsCount: errors,
			cachedCount: 0,
			totalOutputTokens: tokensPerSecond * 10,
			totalDuration: 10_000,
			totalTimeToFirstToken: latencyMs * 100,
			totalTimeToFirstReasoningToken: 0,
			timeToFirstTokenCount: 100,
			timeToFirstReasoningTokenCount: 0,
		});
	}

	test("preferredPerformanceRoutes reads only the given metrics", () => {
		const metrics = new Map(
			[
				["fast", 200, 100],
				["slow", 3000, 10],
				["unmeasured", undefined, undefined],
			].map(([providerId, averageLatency, throughput]) => [
				metricsKey(model, String(providerId)),
				{
					modelId: model,
					providerId: String(providerId),
					averageLatency: averageLatency as number | undefined,
					throughput: throughput as number | undefined,
					totalRequests: 100,
				},
			]),
		);
		expect(preferredPerformanceRoutes(metrics, undefined, undefined)).toBe(
			undefined,
		);
		expect([...preferredPerformanceRoutes(metrics, 1, undefined)!]).toEqual([
			metricsKey(model, "fast"),
		]);
		expect([...preferredPerformanceRoutes(metrics, 5, 50)!]).toEqual([
			metricsKey(model, "fast"),
		]);
		expect(preferredPerformanceRoutes(metrics, 0.1, undefined)?.size).toBe(0);
	});

	test("prefers routes whose recent averages meet every target", async () => {
		await seedMetrics("together-ai", { latencyMs: 3000, tokensPerSecond: 10 });
		await seedMetrics("novita", { latencyMs: 200, tokensPerSecond: 100 });
		expect(await served({ routing: "price" })).toBe("together-ai");
		expect(await served({ routing: "price", preferred_max_latency: 1 })).toBe(
			"novita",
		);
		expect(
			await served({ routing: "price", preferred_min_throughput: 50 }),
		).toBe("novita");
		// No route meets both targets, so normal ranking applies.
		expect(
			await served({
				routing: "price",
				preferred_max_latency: 0.1,
				preferred_min_throughput: 50,
			}),
		).toBe("together-ai");
		const logs = await waitForLogs(4);
		const preferred = logs.find(
			(log) =>
				log.usedProvider === "novita" &&
				log.routingMetadata?.providerScores?.some(
					(score) => score.meetsPerformanceTargets,
				),
		);
		expect(
			preferred?.routingMetadata?.providerScores
				?.filter((score) => score.meetsPerformanceTargets)
				.map((score) => score.providerId),
		).toEqual(["novita"]);
	});

	test("a low-uptime route gets no preference", async () => {
		await seedMetrics("together-ai", { latencyMs: 3000, tokensPerSecond: 10 });
		await seedMetrics("novita", {
			latencyMs: 200,
			tokensPerSecond: 100,
			errors: 99,
		});
		expect(
			await served({ routing: "price", preferred_min_throughput: 50 }),
		).toBe("together-ai");
	});

	test("missed targets remain available for provider fallback", async () => {
		await seedMetrics("together-ai", { latencyMs: 3000, tokensPerSecond: 10 });
		await seedMetrics("novita", { latencyMs: 200, tokensPerSecond: 100 });
		const response = await chat(
			{ routing: "price", preferred_min_throughput: 50 },
			"TRIGGER_FAIL_ONCE preferred",
		);
		expect(response.status).toBe(200);
		expect((await response.json()).metadata.used_provider).toBe("together-ai");
		const logs = await waitForLogs(2);
		expect(logs.find((log) => log.retried)?.usedProvider).toBe("novita");
	});
});
