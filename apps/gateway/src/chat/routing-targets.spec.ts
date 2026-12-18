import { setTimeout as delay } from "node:timers/promises";

import { beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import {
	createSessionProviderStore,
	setPreferredProvider,
} from "@/lib/preferred-provider.js";
import { peekProviderRateLimit } from "@/lib/provider-rate-limit.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { resetFailOnceCounter } from "@/test-utils/mock-openai-server.js";
import { readAll, waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables, eq } from "@llmgateway/db";
import { models } from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import {
	preferredPerformanceRoutes,
	recordRoutePerformance,
} from "./tools/performance-targets.js";

import type { DynamicRouteGraph } from "@llmgateway/shared/dynamic-route";

describe("chat routing targets", () => {
	const harness = createGatewayApiTestHarness();
	const model = "glm-4.7";
	const ceiling = { input: 0.45e-6, output: 2e-6 };
	const route = (providerId: string) => ({ modelId: model, providerId });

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
		{ preferred_max_latency: {} },
		{ preferred_max_latency: { p90: -1 } },
		{ preferred_min_throughput: { p91: 50 } },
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
		const response = await chat({ preferred_min_throughput: { p90: 40 } });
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

	test("an over-cap provider pin preserves the missing API key error", async () => {
		await db
			.delete(tables.providerKey)
			.where(eq(tables.providerKey.provider, "novita"));
		const response = await chat({
			model: `novita/${model}`,
			max_price: { output: ceiling.output },
		});
		expect(response.status).toBe(400);
		expect(await response.text()).toContain(
			"No API key set for provider: novita",
		);
	});

	test("an unaffordable route without credentials does not mask missing keys", async () => {
		await db
			.delete(tables.providerKey)
			.where(eq(tables.providerKey.organizationId, "org-id"));
		const response = await chat({ max_price: ceiling });
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("No provider key set");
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

	async function limitRequests(provider: string, maxRpm: number) {
		await db.insert(tables.rateLimit).values({
			id: "retry-limit",
			provider,
			enforcement: "global",
			mode: "strict",
			maxRpm,
		});
		return async () =>
			(await peekProviderRateLimit("org-id", provider, model)).limits.rpm;
	}

	test.each([false, true])(
		"links a terminal rejection when fallback pricing changes (stream=%s)",
		async (stream) => {
			const quota = await limitRequests("novita", 1);
			const fallback = models
				.find((m) => m.id === model)!
				.providers.find((p) => p.providerId === "novita")!;
			const original = fallback.outputPrice;
			const fetch = globalThis.fetch;
			let attempts = 0;
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (url, init) => {
					if (String(url).startsWith(harness.mockServerUrl)) {
						attempts++;
						Object.assign(fallback, { outputPrice: "3e-6" });
					}
					return await fetch(url, init);
				});
			try {
				const response = await chat(
					{ stream, routing: "price", max_price: { output: 2.2e-6 } },
					"TRIGGER_FAIL_ONCE repriced",
				);
				const body = await response.text();
				expect(attempts).toBe(1);
				expect(response.status).toBe(stream ? 200 : 400);
				expect(body).toContain("max_price");
				expect(await quota()).toMatchObject({ currentCount: 0, remaining: 1 });
				if (stream) {
					expect(body).toContain("[DONE]");
				}
				const logs = await waitForLogs(2);
				expect(logs).toHaveLength(2);
				const terminal = logs.find((log) => !log.retried);
				expect(terminal?.unifiedFinishReason).toBe("client_error");
				expect(terminal?.cost).toBe(0);
				expect(logs.find((log) => log.retried)?.retriedByLogId).toBe(
					terminal?.id,
				);
			} finally {
				spy.mockRestore();
				Object.assign(fallback, { outputPrice: original });
			}
		},
	);

	test.each([false, true])(
		"a rejected alternate key still permits affordable provider fallback (stream=%s)",
		async (stream) => {
			const quota = await limitRequests("together-ai", 2);
			await db.insert(tables.providerKey).values({
				id: "other-key",
				provider: "together-ai",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
				...encryptProviderKeyForStorage("other-token", "other-key", "org-id"),
			});
			const first = models
				.find((m) => m.id === model)!
				.providers.find((p) => p.providerId === "together-ai")!;
			const original = first.outputPrice;
			const fetch = globalThis.fetch;
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (url, init) => {
					if (String(url).startsWith(harness.mockServerUrl)) {
						Object.assign(first, { outputPrice: "3e-6" });
					}
					return await fetch(url, init);
				});
			try {
				const response = await chat(
					{ stream, routing: "price", max_price: { output: 2.2e-6 } },
					"TRIGGER_FAIL_ONCE alternate",
				);
				const body = await response.text();
				expect(response.status).toBe(200);
				expect(body).not.toContain("max_price");
				const logs = await waitForLogs(2);
				expect(logs.find((log) => log.retried)?.usedProvider).toBe(
					"together-ai",
				);
				expect(logs.find((log) => !log.retried)?.usedProvider).toBe("novita");
				expect(await quota()).toMatchObject({ currentCount: 1, remaining: 1 });
			} finally {
				spy.mockRestore();
				Object.assign(first, { outputPrice: original });
			}
		},
	);

	test.each([false, true])(
		"same-key retries recheck the ceiling after backoff (stream=%s)",
		async (stream) => {
			await harness.setProjectMode("credits");
			const quota = await limitRequests("together-ai", 2);
			vi.stubEnv("LLM_TOGETHER_AI_API_KEY", "test-token");

			const first = models
				.find((m) => m.id === model)!
				.providers.find((p) => p.providerId === "together-ai")!;
			const original = first.outputPrice;
			let attempts = 0;
			const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
				attempts++;
				Object.assign(first, { outputPrice: "3e-6" });
				return Response.json(
					{
						error: {
							message: "Temporary upstream failure",
							type: "server_error",
						},
					},
					{ status: 500 },
				);
			});
			try {
				const response = await chat(
					{ model: `together-ai/${model}`, stream, max_price: ceiling },
					"TRIGGER_FAIL_ONCE backoff",
				);
				expect(await response.text()).toContain("max_price");
				expect(response.status).toBe(stream ? 200 : 400);
				expect(attempts).toBe(1);
				expect(await quota()).toMatchObject({ currentCount: 1, remaining: 1 });
			} finally {
				spy.mockRestore();
				Object.assign(first, { outputPrice: original });
				vi.unstubAllEnvs();
			}
		},
	);

	test("uses observed p90 rather than means, requires every target, and falls back when none match", async () => {
		for (let i = 0; i < 10; i++) {
			await recordRoutePerformance(
				route("together-ai"),
				null,
				1000,
				30,
				i < 8 ? 10 : 800,
			);
			await recordRoutePerformance(
				route("novita"),
				null,
				1000,
				i < 8 ? 10 : 100,
				500,
				250,
			);
		}
		const targets = {
			preferred_max_latency: { p90: 0.3 },
			preferred_min_throughput: { p90: 80 },
		};
		expect(await served({ routing: "price" })).toBe("together-ai");
		expect(
			await served({
				routing: "price",
				preferred_max_latency: targets.preferred_max_latency,
			}),
		).toBe("novita");
		expect(
			await served({
				routing: "price",
				preferred_min_throughput: targets.preferred_min_throughput,
			}),
		).toBe("novita");
		expect(await served({ routing: "price", ...targets })).toBe("novita");
		expect(
			await served({
				routing: "price",
				...targets,
				preferred_min_throughput: { p50: 20, p90: 80 },
			}),
		).toBe("together-ai");
		expect(await served({ ...targets, max_price: ceiling })).toBe(
			"together-ai",
		);
	});

	test.each(["qwen3.8-27b", "smart"])(
		"regional targets preserve a healthy %s session pin",
		async (requested) => {
			const modelId = "qwen3.8-27b";
			await db
				.update(tables.project)
				.set({ smartRoutingConfig: { classifier: "none", models: [modelId] } })
				.where(eq(tables.project.id, "project-id"));
			const session = "regional-session";
			await createSessionProviderStore("org-id", modelId, session, 60).set(
				"alibaba",
				"cn-beijing",
			);
			for (let i = 0; i < 10; i++) {
				await recordRoutePerformance(
					{ modelId, providerId: "alibaba", region: "singapore" },
					null,
					1000,
					80,
				);
			}
			const params = { model: requested, preferred_min_throughput: 40 };
			const natural = await chat(params);
			expect((await natural.json()).metadata.used_region).toBe("singapore");
			const pinned = await chat(params, "Hello", session);
			expect((await pinned.json()).metadata.used_region).toBe("cn-beijing");
		},
	);

	test("low-uptime-only matches preserve normal sticky selection", async () => {
		await db.insert(tables.modelProviderMappingHistory).values({
			modelId: model,
			providerId: "novita",
			modelProviderMappingId: `${model}::novita`,
			usedMode: "credits",
			minuteTimestamp: new Date(Math.floor(Date.now() / 60000) * 60000),
			logsCount: 100,
			errorsCount: 99,
			clientErrorsCount: 0,
			gatewayErrorsCount: 0,
			upstreamErrorsCount: 99,
			cachedCount: 0,
			totalOutputTokens: 80,
			totalDuration: 1000,
			totalTimeToFirstToken: 100,
			totalTimeToFirstReasoningToken: 0,
			timeToFirstTokenCount: 1,
			timeToFirstReasoningTokenCount: 0,
		});
		for (let i = 0; i < 10; i++) {
			await recordRoutePerformance(route("novita"), null, 1000, 80);
		}
		await setPreferredProvider("org-id", model, "together-ai");
		const normal = await served({ routing: "price" });
		expect(
			await served({ routing: "price", preferred_min_throughput: 40 }),
		).toBe(normal);
		const logs = await waitForLogs(2);
		expect(logs.map((log) => log.routingMetadata?.selectionReason)).toEqual([
			"stable-preferred",
			"stable-preferred",
		]);
	});

	test("missed targets remain available for provider fallback", async () => {
		for (let i = 0; i < 10; i++) {
			await recordRoutePerformance(route("novita"), null, 1000, 80);
		}
		const response = await chat(
			{ preferred_min_throughput: 40, max_price: { input: 0.6e-6 } },
			"TRIGGER_FAIL_ONCE preferred",
		);
		expect(response.status).toBe(200);
		expect((await response.json()).metadata.used_provider).toBe("together-ai");
		const logs = await waitForLogs(2);
		expect(logs.find((log) => log.retried)?.usedProvider).toBe("novita");
	});

	test("managed streams change the HTTP route only after enough measured p90 samples", async () => {
		await harness.setProjectMode("credits");
		const providers = ["together-ai", "novita"];
		await db.insert(tables.providerKey).values(
			providers.map((provider) => ({
				id: `managed-${provider}`,
				provider,
				managed: true,
				organizationId: null,
				baseUrl: harness.mockServerUrl,
				config: { baseUrl: harness.mockServerUrl },
				...encryptProviderKeyForStorage(
					"test-token",
					`managed-${provider}`,
					null,
				),
			})),
		);
		const target = { routing: "price", preferred_max_latency: { p90: 0.25 } };
		expect(await served(target)).toBe("together-ai");
		const fetch = globalThis.fetch;
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url, init) => {
				if (
					String(url).startsWith(harness.mockServerUrl) &&
					String(init?.body).includes("slow sample")
				) {
					await delay(350);
				}
				return await fetch(url, init);
			});
		try {
			for (const provider of providers) {
				const speed = provider === "together-ai" ? "slow" : "fast";
				for (let i = 0; i < 10; i++) {
					const response = await chat(
						{ model: `${provider}/${model}`, stream: true },
						`${speed} sample ${i}`,
					);
					expect(response.status).toBe(200);
					expect((await readAll(response.body)).hasError).toBe(false);
				}
			}
		} finally {
			spy.mockRestore();
		}
		await waitForLogs(21);
		expect(await served({ routing: "price" })).toBe("together-ai");
		expect(await served(target)).toBe("novita");
		const logs = await waitForLogs(23);
		expect(logs.some((log) => log.retried)).toBe(false);
	}, 30000);

	test("a BYOK reply cannot complete nine platform samples", async () => {
		for (let i = 0; i < 9; i++) {
			await recordRoutePerformance(route("novita"), null, 1000, 80);
		}
		expect(await served({ model: `novita/${model}` })).toBe("novita");
		await waitForLogs(1);
		const matches = () =>
			preferredPerformanceRoutes([route("novita")], null, undefined, 0.01);
		expect(await matches()).toBeUndefined();
		await recordRoutePerformance(route("novita"), null, 1000, 80);
		expect((await matches())?.size).toBe(1);
	});

	test.each([false, true])(
		"estimates throughput for ten usage-free platform replies (stream=%s)",
		async (stream) => {
			const params = { model: `novita/${model}`, stream };
			const fetch = globalThis.fetch;
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (url, init) => {
					if (!String(url).startsWith(harness.mockServerUrl)) {
						return await fetch(url, init);
					}
					await delay(5);
					const message = {
						role: "assistant",
						content: "A reply without token counts.",
					};
					const reply = {
						id: "sample",
						model,
						choices: [
							{
								index: 0,
								finish_reason: "stop",
								...(stream ? { delta: message } : { message }),
							},
						],
					};
					return stream
						? new Response(
								`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`,
								{ headers: { "Content-Type": "text/event-stream" } },
							)
						: Response.json(reply);
				});
			const sample = async () => {
				const response = await chat(params);
				expect(response.status).toBe(200);
				expect(await response.text()).toContain(
					"A reply without token counts.",
				);
			};
			const matches = () =>
				preferredPerformanceRoutes([route("novita")], null, undefined, 0.01);
			try {
				await harness.setProjectMode("credits");
				await db.insert(tables.providerKey).values({
					id: "managed",
					provider: "novita",
					managed: true,
					organizationId: null,
					baseUrl: harness.mockServerUrl,
					config: { baseUrl: harness.mockServerUrl },
					...encryptProviderKeyForStorage("test-token", "managed", null),
				});
				for (let i = 0; i < 9; i++) {
					await sample();
				}
				await waitForLogs(9);
				expect(await matches()).toBeUndefined();
				await sample();
				await waitForLogs(10);
				await vi.waitFor(async () => expect((await matches())?.size).toBe(1));
			} finally {
				spy.mockRestore();
			}
		},
	);

	test("isolates successful platform measurements by service tier", async () => {
		await harness.setProjectMode("credits");
		await db.insert(tables.providerKey).values({
			id: "managed",
			provider: "openai",
			managed: true,
			organizationId: null,
			baseUrl: harness.mockServerUrl,
			config: { baseUrl: harness.mockServerUrl },
			...encryptProviderKeyForStorage("test-token", "managed", null),
		});
		const candidates = [{ modelId: "gpt-4o-mini", providerId: "openai" }];
		for (let i = 0; i < 10; i++) {
			const response = await chat(
				{ model: "openai/gpt-4o-mini", stream: true },
				`Sample ${i}`,
			);
			expect(response.status).toBe(200);
			expect((await readAll(response.body)).hasError).toBe(false);
		}
		await waitForLogs(10);
		expect(
			(await preferredPerformanceRoutes(candidates, null, { p90: 60 }, 0.01))
				?.size,
		).toBe(1);
		expect(
			await preferredPerformanceRoutes(candidates, "flex", { p90: 60 }, 0.01),
		).toBeUndefined();
	});
});
