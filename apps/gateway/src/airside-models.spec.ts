import { createServer, type Server } from "node:http";

import {
	afterAll,
	beforeAll,
	describe,
	expect,
	test,
	vi,
	onTestFinished,
} from "vitest";

import {
	encryptProviderKeyForStorage,
	syncAirsideModelMetadata,
} from "@llmgateway/actions";
import {
	and,
	cdb,
	db,
	eq,
	tables,
	getEffectiveProviders,
} from "@llmgateway/db";
import {
	getReferenceContextSize,
	getReferenceMaxOutput,
	models,
	providers,
	type ProviderDefinition,
} from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import {
	airsideListingToModelDefinition,
	resolveAirsideModel,
} from "./chat/tools/resolve-airside-model.js";
import { PROVIDER_UNAVAILABLE_MESSAGE } from "./chat/tools/resolve-platform-credential.js";
import {
	findAirsideModel,
	findAirsideRoutingAdjustment,
} from "./lib/cached-queries.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import {
	clearCache,
	waitForLogByRequestId,
} from "./test-utils/test-helpers.js";

import type {
	BaseMessage,
	ModelDefinition,
	ProviderApiFormat,
	ToolChoiceMode,
} from "@llmgateway/models";
import type { DynamicRouteGraph } from "@llmgateway/shared/dynamic-route";

interface CapturedRequest {
	url: string;
	headers: Record<string, string | string[] | undefined>;
	body: Record<string, unknown>;
}

/**
 * Airside carrier listings are routable from their canonical
 * model_provider_mapping rows and billed at the materialized prices. These
 * tests stand up a mock OpenAI-compatible upstream and point the carrier's
 * provider key at it.
 */
describe("airside-listed models", () => {
	const harness = createGatewayApiTestHarness();

	let upstream: Server;
	let upstreamUrl = "";
	let captured: CapturedRequest[] = [];

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
				// An endpoint that searched but reports it only through the pages
				// it injected into the prompt, as SCX does with the tool shape.
				const promptTokens = req.url?.startsWith("/search-context/")
					? 60_000
					: 1000;
				captured.push({
					url: req.url ?? "",
					headers: req.headers,
					body: parsed,
				});
				if (req.url?.startsWith("/deepseek-rule/")) {
					const messages = parsed.messages;
					const missingReasoning =
						Array.isArray(messages) &&
						messages.some(
							(message: Record<string, unknown>) =>
								message.role === "assistant" &&
								Array.isArray(message.tool_calls) &&
								message.tool_calls.length > 0 &&
								typeof message.reasoning_content !== "string",
						);
					const duplicateReasoning =
						Array.isArray(messages) &&
						messages.some(
							(message: Record<string, unknown>) =>
								message.reasoning !== undefined &&
								message.reasoning_content !== undefined,
						);
					if (missingReasoning || duplicateReasoning) {
						res.writeHead(400, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								error: {
									message: duplicateReasoning
										? "duplicate field 'reasoning_content'"
										: "The `reasoning_content` in the thinking mode must be passed back to the API.",
									type: "invalid_request_error",
								},
							}),
						);
						return;
					}
				}
				if (req.url?.startsWith("/fail/")) {
					res.writeHead(503, { "content-type": "application/json" });
					res.end(
						JSON.stringify({ error: { message: "Service unavailable" } }),
					);
					return;
				}
				if (req.url?.startsWith("/v1/responses")) {
					if (parsed.stream === true) {
						const response = {
							id: "resp-luna-1",
							object: "response",
							created_at: 1,
							model: "gpt-5.6-luna",
						};
						res.writeHead(200, { "content-type": "text/event-stream" });
						for (const event of [
							{
								type: "response.created",
								response: { ...response, status: "in_progress" },
							},
							{
								type: "response.output_text.delta",
								item_id: "msg-luna-1",
								output_index: 0,
								content_index: 0,
								delta: "Hello from Luna",
							},
							{
								type: "response.output_text.done",
								item_id: "msg-luna-1",
								output_index: 0,
								content_index: 0,
								text: "Hello from Luna",
							},
							{
								type: "response.completed",
								response: {
									...response,
									status: "completed",
									usage: {
										input_tokens: 1000,
										output_tokens: 500,
										total_tokens: 1500,
									},
								},
							},
						]) {
							res.write(`data: ${JSON.stringify(event)}\n\n`);
						}
						res.end();
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							id: "resp-luna-1",
							object: "response",
							model: "gpt-5.6-luna",
							status: "completed",
							output: [
								{
									type: "message",
									role: "assistant",
									content: [{ type: "output_text", text: "Hello from Luna" }],
								},
							],
							usage: {
								input_tokens: 1000,
								output_tokens: 500,
								total_tokens: 1500,
							},
						}),
					);
					return;
				}
				if (req.url?.includes(":generateContent")) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							candidates: [
								{
									content: {
										parts: [{ text: "Hello from Luna" }],
										role: "model",
									},
									finishReason: "STOP",
									index: 0,
								},
							],
							usageMetadata: {
								promptTokenCount: 1000,
								candidatesTokenCount: 500,
								totalTokenCount: 1500,
							},
						}),
					);
					return;
				}
				if (parsed.stream === true) {
					res.writeHead(200, { "content-type": "text/event-stream" });
					for (const chunk of [
						{
							choices: [
								{
									index: 0,
									delta: { role: "assistant", content: "Hello from Luna" },
									finish_reason: null,
								},
							],
						},
						{
							choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							usage: {
								prompt_tokens: promptTokens,
								completion_tokens: 500,
								total_tokens: 1500,
							},
						},
					]) {
						res.write(
							`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", model: parsed.model, ...chunk })}\n\n`,
						);
					}
					res.end("data: [DONE]\n\n");
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "chatcmpl-luna-1",
						object: "chat.completion",
						model: "gpt-5.6-luna",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "Hello from Luna" },
								finish_reason: "stop",
							},
						],
						usage: {
							prompt_tokens: promptTokens,
							completion_tokens: 500,
							total_tokens: 1500,
						},
					}),
				);
			});
		});
		upstreamUrl = await new Promise<string>((resolve) => {
			upstream.listen(0, () => {
				const address = upstream.address();
				resolve(
					`http://localhost:${typeof address === "object" && address ? address.port : 0}`,
				);
			});
		});
	});

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => {
			upstream.close((err) => (err ? reject(err) : resolve()));
		});
	});

	async function materializeTestMapping(options: {
		providerId: string;
		modelId: string;
		inputPrice: string;
		outputPrice: string;
		externalId?: string;
		providerName?: string;
		modelName?: string;
		contextSize?: number;
		maxOutput?: number;
		tools?: boolean;
		supportedToolChoices?: ToolChoiceMode[];
		vision?: boolean;
		requiresBase64Images?: boolean;
		apiFormat?: ProviderApiFormat;
	}) {
		await db
			.insert(tables.provider)
			.values({
				id: options.providerId,
				name: options.providerName ?? options.providerId,
				description: "",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.model)
			.values({
				id: options.modelId,
				name: options.modelName ?? options.modelId,
				family: options.providerId,
			})
			.onConflictDoNothing();
		const mappingValues = {
			externalId: options.externalId ?? options.modelId,
			apiFormat: options.apiFormat ?? null,
			source: "airside" as const,
			inputPrice: options.inputPrice,
			outputPrice: options.outputPrice,
			contextSize: options.contextSize ?? null,
			maxOutput: options.maxOutput ?? null,
			streaming: true,
			tools: options.tools ?? false,
			supportedToolChoices: options.supportedToolChoices ?? null,
			vision: options.vision ?? false,
			requiresBase64Images: options.requiresBase64Images ?? false,
			status: "active" as const,
			deprecatedAt: null,
			deactivatedAt: null,
		};
		const existing = await db.query.modelProviderMapping.findFirst({
			where: {
				modelId: { eq: options.modelId },
				providerId: { eq: options.providerId },
				region: { isNull: true },
			},
		});
		if (existing) {
			await db
				.update(tables.modelProviderMapping)
				.set(mappingValues)
				.where(eq(tables.modelProviderMapping.id, existing.id));
		} else {
			await db.insert(tables.modelProviderMapping).values({
				modelId: options.modelId,
				providerId: options.providerId,
				...mappingValues,
			});
		}
		await clearCache();
	}

	test("retains static-only metadata on imported mappings", async () => {
		await materializeTestMapping({
			providerId: "anthropic",
			modelId: "claude-fable-5-1",
			externalId: "claude-fable-5-1",
			inputPrice: "10e-6",
			outputPrice: "50e-6",
		});
		const listed = await findAirsideModel("anthropic", "claude-fable-5-1");
		expect(listed).toBeTruthy();

		const { mapping } = airsideListingToModelDefinition(listed!);
		expect(mapping).toMatchObject({
			cacheWriteInputPrice: "12.5e-6",
			cacheWriteInputPrice1h: "20.0e-6",
			minCacheableTokens: 512,
			reasoningMode: "adaptive",
			supportedParameters: ["max_tokens", "effort"],
		});
	});

	test.each([true, false])(
		"carries the listing's inline-images flag (%s) into its mapping",
		async (requiresBase64Images) => {
			await materializeTestMapping({
				providerId: "mistral",
				modelId: "inline-carrier-vision",
				inputPrice: "1e-6",
				outputPrice: "2e-6",
				vision: true,
				requiresBase64Images,
			});
			const listed = await findAirsideModel("mistral", "inline-carrier-vision");
			const { mapping } = airsideListingToModelDefinition(listed!);
			expect(mapping.requiresBase64Images).toBe(requiresBase64Images);
		},
	);

	test("keeps inlining images for a listing imported from an inlining catalogue entry", async () => {
		await materializeTestMapping({
			providerId: "meta",
			modelId: "muse-wonder-1.0",
			inputPrice: "4e-6",
			outputPrice: "20e-6",
			vision: true,
			requiresBase64Images: false,
		});
		const listed = await findAirsideModel("meta", "muse-wonder-1.0");
		const { mapping } = airsideListingToModelDefinition(listed!);
		expect(mapping.requiresBase64Images).toBe(true);
	});

	test("does not inherit the retirement dates of a static catalogue entry", async () => {
		const retired = models
			.find((model) => model.id === "deepseek-v4.1-flash")!
			.providers.find((mapping) => mapping.providerId === "novita");
		expect(retired).toHaveProperty("deprecatedAt");
		// The catalogue tables outlive the harness reset, so put back what was there.
		const pair = and(
			eq(tables.modelProviderMapping.modelId, "deepseek-v4.1-flash"),
			eq(tables.modelProviderMapping.providerId, "novita"),
		);
		const before = await db
			.select()
			.from(tables.modelProviderMapping)
			.where(pair);
		try {
			await materializeTestMapping({
				providerId: "novita",
				modelId: "deepseek-v4.1-flash",
				inputPrice: "1e-6",
				outputPrice: "2e-6",
			});
			const listed = await findAirsideModel("novita", "deepseek-v4.1-flash");
			const { mapping } = airsideListingToModelDefinition(listed!);
			expect(mapping.deprecatedAt).toBeUndefined();
			expect(mapping.deactivatedAt).toBeUndefined();
		} finally {
			await db.delete(tables.modelProviderMapping).where(pair);
			if (before.length > 0) {
				await db.insert(tables.modelProviderMapping).values(before);
			}
			await clearCache();
		}
	});

	test("resolves an Airside listing registered under a static alias", async () => {
		await materializeTestMapping({
			providerId: "quartz",
			modelId: "nano banana pro",
			externalId: "gemini-3-pro-image-carrier",
			inputPrice: "2e-6",
			outputPrice: "12e-6",
		});

		const resolution = await resolveAirsideModel("nano banana pro");

		expect(resolution).toBeTruthy();
		expect(resolution?.parseResult).toMatchObject({
			requestedModel: "nano banana pro",
			requestedProvider: undefined,
		});
		expect(resolution?.pricingMappings).toHaveLength(1);
		expect(resolution?.pricingMappings[0]).toMatchObject({
			providerId: "quartz",
			externalId: "gemini-3-pro-image-carrier",
		});
	});

	test("rejects a pin to a deactivated listing instead of rerouting", async () => {
		await materializeTestMapping({
			providerId: "quartz",
			modelId: "nano banana pro",
			externalId: "gemini-3-pro-image-carrier",
			inputPrice: "2e-6",
			outputPrice: "12e-6",
		});
		await db
			.update(tables.modelProviderMapping)
			.set({ deactivatedAt: new Date(Date.now() - 60_000) })
			.where(
				and(
					eq(tables.modelProviderMapping.modelId, "nano banana pro"),
					eq(tables.modelProviderMapping.providerId, "quartz"),
				),
			);
		await clearCache();

		await expect(resolveAirsideModel("quartz/nano banana pro")).rejects.toThrow(
			"Provider quartz no longer serves model",
		);
	});

	test("names the catalogue's replacement for a pin to a deactivated listing", async () => {
		await materializeTestMapping({
			providerId: "tencent",
			modelId: "hy4-flash",
			inputPrice: "1e-6",
			outputPrice: "2e-6",
		});
		await db
			.update(tables.modelProviderMapping)
			.set({ deactivatedAt: new Date(Date.now() - 60_000) })
			.where(
				and(
					eq(tables.modelProviderMapping.modelId, "hy4-flash"),
					eq(tables.modelProviderMapping.providerId, "tencent"),
				),
			);
		await clearCache();

		await expect(resolveAirsideModel("tencent/hy4-flash")).rejects.toThrow(
			'Use "tencent/hy4.1-flash" instead.',
		);
	});

	test("omits the unpinned-retry hint when no listing is active", async () => {
		await materializeTestMapping({
			providerId: "quartz",
			modelId: "solo-carrier-model",
			modelName: "Solo Carrier Model",
			inputPrice: "1e-6",
			outputPrice: "2e-6",
		});
		await db
			.update(tables.modelProviderMapping)
			.set({ deactivatedAt: new Date(Date.now() - 60_000) })
			.where(eq(tables.modelProviderMapping.modelId, "solo-carrier-model"));
		await clearCache();

		const error: unknown = await resolveAirsideModel(
			"quartz/solo-carrier-model",
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(
			"the mapping has been deactivated.",
		);
		expect((error as Error).message).not.toContain("without a provider prefix");
	});

	async function setup(
		token: string,
		options: {
			modelStatus?: "active" | "draft" | "delisted";
			filingStatus?: "approved" | "pending";
			modelName?: string;
			maxOutput?: number;
			vision?: boolean;
			supportedToolChoices?: ToolChoiceMode[];
		} = {},
	) {
		const modelName = options.modelName ?? "gpt-5.6-luna";
		captured = [];
		await clearCache();
		await db.insert(tables.apiKey).values({
			id: `${token}-id`,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Airside test key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: `${token}-mistral-key`,
			...encryptProviderKeyForStorage(
				"mock-mistral-key",
				`${token}-mistral-key`,
				"org-id",
			),
			provider: "mistral",
			organizationId: "org-id",
			baseUrl: upstreamUrl,
		});
		await db.insert(tables.providerCompany).values({
			id: `${token}-company`,
			name: "Mistral AI",
		});
		await db.insert(tables.providerDraftModel).values({
			id: `${token}-model`,
			providerCompanyId: `${token}-company`,
			providerId: "mistral",
			externalId: modelName,
			modelName,
			displayName: "GPT 5.6 Luna",
			contextSize: 128000,
			streaming: true,
			tools: true,
			vision: options.vision ?? true,
			status: options.modelStatus ?? "active",
		});
		await db.insert(tables.providerPriceFiling).values({
			id: `${token}-filing`,
			draftModelId: `${token}-model`,
			providerCompanyId: `${token}-company`,
			kind: "initial",
			inputPrice: "2e-6",
			outputPrice: "1e-5",
			status: options.filingStatus ?? "approved",
		});
		if (
			(options.modelStatus ?? "active") === "active" &&
			(options.filingStatus ?? "approved") === "approved"
		) {
			await materializeTestMapping({
				providerId: "mistral",
				modelId: modelName,
				inputPrice: "2e-6",
				outputPrice: "1e-5",
				providerName: "Mistral AI",
				modelName: "GPT 5.6 Luna",
				contextSize: 128000,
				maxOutput: options.maxOutput,
				tools: true,
				supportedToolChoices: options.supportedToolChoices,
				vision: options.vision ?? true,
			});
		} else {
			const materializedMapping = await db.query.modelProviderMapping.findFirst(
				{
					where: {
						modelId: { eq: modelName },
						providerId: { eq: "mistral" },
						region: { isNull: true },
						source: { eq: "airside" },
					},
				},
			);
			if (materializedMapping) {
				await db
					.delete(tables.modelProviderMapping)
					.where(eq(tables.modelProviderMapping.id, materializedMapping.id));
			}
			await clearCache();
		}
	}

	test("routes an approved listing and bills the filed prices", async () => {
		await setup("airside-luna-token");
		const requestId = "airside-luna-req-1";

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-luna-token",
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "mistral/gpt-5.6-luna",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			choices: { message: { content: string } }[];
			usage: { prompt_tokens: number; completion_tokens: number };
		};
		expect(json.choices[0].message.content).toBe("Hello from Luna");
		expect(json.usage.prompt_tokens).toBe(1000);

		// The upstream got a plain OpenAI-compatible call with the bare model id.
		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe("/v1/chat/completions");
		expect(captured[0].body.model).toBe("gpt-5.6-luna");
		expect(captured[0].headers.authorization).toBe("Bearer mock-mistral-key");

		// The log attributes the traffic to the carrier and bills the filing.
		const log = await waitForLogByRequestId(requestId);
		expect(log).toBeTruthy();
		expect(log!.usedProvider).toBe("mistral");
		expect(log!.usedModel).toBe("mistral/gpt-5.6-luna");
		// 1000 tokens at $2/M in + 500 tokens at $10/M out.
		expect(Number(log!.inputCost)).toBeCloseTo(0.002, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.005, 6);
		expect(Number(log!.cost)).toBeCloseTo(0.007, 6);
	});

	test("shapes requests from the listing's own catalogue metadata", async () => {
		// No static entry exists for this listing, so these fields can only
		// come from its DB row.
		await setup("airside-metadata-token", { modelName: "carrier-metadata" });
		await db
			.update(tables.modelProviderMapping)
			.set({ supportsDeveloperRole: false, maxTemperature: 0.7 })
			.where(
				and(
					eq(tables.modelProviderMapping.modelId, "carrier-metadata"),
					eq(tables.modelProviderMapping.providerId, "mistral"),
				),
			);
		await clearCache();

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-metadata-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "mistral/carrier-metadata",
				temperature: 1.5,
				messages: [
					{ role: "developer", content: "Be brief." },
					{ role: "user", content: "Say hi" },
				],
			}),
		});

		expect(res.status).toBe(200);
		expect(captured).toHaveLength(1);
		const messages = captured[0].body.messages as { role: string }[];
		expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
		expect(captured[0].body.temperature).toBe(0.7);
	});

	test("holds a listing to the carrier's own image limit", async () => {
		await setup("airside-image-limit-token", { modelName: "carrier-images" });
		const [listing] = await db
			.update(tables.providerDraftModel)
			.set({ carrierMaxChatInputImages: 8 })
			.where(eq(tables.providerDraftModel.modelName, "carrier-images"))
			.returning();
		await syncAirsideModelMetadata(listing);
		await clearCache();

		const send = async (count: number) =>
			await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer airside-image-limit-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "mistral/carrier-images",
					messages: [
						{
							role: "user",
							content: Array.from({ length: count }, () => ({
								type: "image_url",
								image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
							})),
						},
					],
				}),
			});

		const over = await send(9);
		expect(over.status).toBe(400);
		expect(await over.text()).toContain("at most 8 images per request");
		expect(captured).toHaveLength(0);

		const atLimit = await send(8);
		expect(atLimit.status).toBe(200);
		expect(captured).toHaveLength(1);
	});

	test("routes a region-pinned listing and bills its regional fare", async () => {
		await setup("airside-region-token");
		await db.insert(tables.modelProviderMapping).values({
			modelId: "gpt-5.6-luna",
			providerId: "mistral",
			region: "au",
			externalId: "gpt-5.6-luna",
			source: "airside",
			inputPrice: "4e-6",
			outputPrice: "2e-5",
			contextSize: 128000,
			streaming: true,
			tools: true,
			vision: true,
			status: "active",
		});
		await clearCache();

		const resolution = await resolveAirsideModel("mistral/gpt-5.6-luna:au");
		expect(resolution).toBeTruthy();
		expect(resolution?.parseResult.requestedRegion).toBe("au");
		const regionalPricing = resolution?.pricingMappings.find(
			(mapping) => mapping.region === "au",
		);
		expect(Number(regionalPricing?.inputPrice)).toBeCloseTo(4e-6);
		expect(Number(regionalPricing?.outputPrice)).toBeCloseTo(2e-5);
		// An unfiled region cannot fall back to catalogue metadata.
		await expect(
			resolveAirsideModel("mistral/gpt-5.6-luna:mars"),
		).rejects.toThrow("Region 'mars' is not available");

		// Unpinned traffic routes to the cheaper default deployment and pays
		// the default fare.
		const defaultRequestId = "airside-region-req-1";
		const defaultRes = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-region-token",
				"x-no-fallback": "true",
				"x-request-id": defaultRequestId,
			},
			body: JSON.stringify({
				model: "mistral/gpt-5.6-luna",
				messages: [{ role: "user", content: "Say hi at the default fare" }],
			}),
		});
		expect(defaultRes.status).toBe(200);
		const defaultLog = await waitForLogByRequestId(defaultRequestId);
		expect(defaultLog!.usedModel).toBe("mistral/gpt-5.6-luna");
		expect(Number(defaultLog!.inputCost)).toBeCloseTo(0.002, 6);
		expect(Number(defaultLog!.outputCost)).toBeCloseTo(0.005, 6);

		const requestId = "airside-region-req-2";
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-region-token",
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "mistral/gpt-5.6-luna:au",
				messages: [{ role: "user", content: "Say hi from down under" }],
			}),
		});
		expect(res.status).toBe(200);
		// 1000 tokens at $4/M in + 500 tokens at $20/M out.
		const log = await waitForLogByRequestId(requestId);
		expect(log!.usedProvider).toBe("mistral");
		expect(Number(log!.inputCost)).toBeCloseTo(0.004, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.01, 6);
	});

	test("expires Airside regions while the listing cache is warm", async () => {
		await setup("airside-expiring-region-token");
		const expiresAt = new Date(Date.now() + 60_000);
		await db.insert(tables.modelProviderMapping).values({
			modelId: "gpt-5.6-luna",
			providerId: "mistral",
			region: "au",
			externalId: "gpt-5.6-luna",
			source: "airside",
			status: "active",
			deactivatedAt: expiresAt,
		});
		await clearCache();
		const active = await resolveAirsideModel("mistral/gpt-5.6-luna:au");
		expect(
			active?.pricingMappings.some((mapping) => mapping.region === "au"),
		).toBe(true);

		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(expiresAt);
			await expect(
				resolveAirsideModel("mistral/gpt-5.6-luna:au"),
			).rejects.toThrow("Region 'au' is not available");
			const bare = await resolveAirsideModel("gpt-5.6-luna");
			expect(
				bare?.pricingMappings.some((mapping) => mapping.region === "au"),
			).toBe(false);
			expect(
				bare?.pricingMappings.some(
					(mapping) =>
						mapping.providerId === "mistral" && mapping.region === undefined,
				),
			).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test.each(["missing", "inactive"])(
		"rejects a %s Airside region instead of reviving the static mapping",
		async (status) => {
			await setup("airside-owned-region-token");
			await materializeTestMapping({
				providerId: "alibaba",
				modelId: "qwen-max",
				inputPrice: "2e-6",
				outputPrice: "1e-5",
			});
			if (status === "inactive") {
				await db.insert(tables.modelProviderMapping).values({
					modelId: "qwen-max",
					providerId: "alibaba",
					region: "cn-beijing",
					externalId: "qwen-max",
					source: "airside",
					status: "inactive",
				});
			}
			await db.insert(tables.providerKey).values({
				id: "airside-owned-region-key",
				...encryptProviderKeyForStorage(
					"mock-region-key",
					"airside-owned-region-key",
					"org-id",
				),
				provider: "alibaba",
				organizationId: "org-id",
				baseUrl: upstreamUrl,
			});
			await clearCache();

			const response = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer airside-owned-region-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "alibaba/qwen-max:cn-beijing",
					messages: [{ role: "user", content: "Say hi" }],
				}),
			});

			expect(response.status).toBe(400);
			expect(await response.text()).toContain(
				"Region 'cn-beijing' is not available",
			);
			expect(captured).toHaveLength(0);
		},
	);

	test("bills an approved Airside discount once", async () => {
		await setup("airside-discount-token");
		await db.insert(tables.providerRoutingSettings).values({
			providerCompanyId: "airside-discount-token-company",
			providerId: "mistral",
			modelId: "gpt-5.6-luna",
			discountPercent: "0.2",
			marginPercent: "0.2",
		});
		await clearCache();
		const requestId = "airside-discount-request";
		const response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-discount-token",
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "mistral/gpt-5.6-luna",
				messages: [{ role: "user", content: "Say hi with a discount" }],
			}),
		});
		expect(response.status).toBe(200);
		const log = await waitForLogByRequestId(requestId);
		expect(Number(log?.inputCost)).toBeCloseTo(0.0016, 6);
		expect(Number(log?.outputCost)).toBeCloseTo(0.004, 6);
		expect(Number(log?.cost)).toBeCloseTo(0.0056, 6);
		await expect(
			findAirsideRoutingAdjustment("mistral", "gpt-5.6-luna"),
		).resolves.toBe(0);
	});

	test("lists the approved listing in /v1/models", async () => {
		await setup("airside-v1models-token");
		const res = await app.request("/v1/models");
		expect(res.status).toBe(200);
		const { data } = (await res.json()) as { data: { id: string }[] };
		expect(data.some((m) => m.id === "gpt-5.6-luna")).toBe(true);

		const mappedRes = await app.request("/v1/models?mapped=true");
		const mapped = (await mappedRes.json()) as { data: { id: string }[] };
		expect(mapped.data.some((m) => m.id === "mistral/gpt-5.6-luna")).toBe(true);
	});

	test("does not route a listing that is still drafted", async () => {
		await setup("airside-draft-token", {
			modelStatus: "draft",
			filingStatus: "pending",
		});
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-draft-token",
			},
			body: JSON.stringify({
				model: "mistral/gpt-5.6-luna",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
		expect(res.status).toBe(400);
		expect(captured).toHaveLength(0);
	});

	test("does not route a delisted model", async () => {
		await setup("airside-delisted-token", { modelStatus: "delisted" });
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-delisted-token",
			},
			body: JSON.stringify({
				model: "mistral/gpt-5.6-luna",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
		expect(res.status).toBe(400);
		expect(captured).toHaveLength(0);
	});

	test("an active listing overrides the static catalogue mapping", async () => {
		// The catalogue-to-DB migration switch: a carrier imports its catalogue
		// models, and from then on its listing — not the hardcoded mapping —
		// serves and prices the pair, so the mapping can be retired later
		// without a routing gap.
		const token = "airside-override-token";
		await setup(token, { modelName: "mistral-small-2506" });
		await clearCache();

		const requestId = "airside-override-req-1";
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "mistral/mistral-small-2506",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		expect(captured).toHaveLength(1);
		expect(captured[0].body.model).toBe("mistral-small-2506");

		// Billed at the filing ($2/M in, $10/M out), not the catalogue mapping's
		// $0.1/M and $0.3/M.
		const log = await waitForLogByRequestId(requestId);
		expect(log).toBeTruthy();
		expect(Number(log!.inputCost)).toBeCloseTo(0.002, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.005, 6);
	});

	/** Mirror the API's pause/delist (inactive) and resume/relist (active). */
	async function setListingServing(
		providerId: string,
		modelId: string,
		serving: boolean,
	) {
		await db
			.update(tables.modelProviderMapping)
			.set({ status: serving ? "active" : "inactive" })
			.where(
				and(
					eq(tables.modelProviderMapping.providerId, providerId),
					eq(tables.modelProviderMapping.modelId, modelId),
					eq(tables.modelProviderMapping.source, "airside"),
				),
			);
		await clearCache();
	}

	async function mappedModelIds(): Promise<string[]> {
		const res = await app.request("/v1/models?mapped=true");
		const { data } = (await res.json()) as { data: { id: string }[] };
		return data.map((model) => model.id);
	}

	test("an unlisted listing is not served by its static catalogue mapping", async () => {
		// mistral-small-2506 is also a static catalogue mapping. Once the carrier
		// owns the pair, taking the listing out of service must not hand the
		// traffic back to the hardcoded mapping.
		const token = "airside-unlisted-token";
		await setup(token, { modelName: "mistral-small-2506" });
		const request = async (model: string) =>
			await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: `Say hi to ${model}` }],
				}),
			});
		expect(await mappedModelIds()).toContain("mistral/mistral-small-2506");

		await setListingServing("mistral", "mistral-small-2506", false);
		captured = [];

		const pinned = await request("mistral/mistral-small-2506");
		expect(pinned.status).toBe(400);
		const bare = await request("mistral-small-2506");
		expect(bare.status).toBe(400);
		expect(captured).toHaveLength(0);
		expect(await findAirsideModel("mistral", "mistral-small-2506")).toBe(
			undefined,
		);
		expect(await mappedModelIds()).not.toContain("mistral/mistral-small-2506");
		const listRes = await app.request("/v1/models");
		const list = (await listRes.json()) as { data: { id: string }[] };
		expect(list.data.some((m) => m.id === "mistral-small-2506")).toBe(false);

		// Relisting puts the pair back in service.
		await setListingServing("mistral", "mistral-small-2506", true);
		const relisted = await request("mistral/mistral-small-2506");
		expect(relisted.status).toBe(200);
		expect(captured).toHaveLength(1);
		expect(await mappedModelIds()).toContain("mistral/mistral-small-2506");
	});

	test("an unlisted listing drops only its own provider from the model", async () => {
		const staticProviderIds = models
			.find((model) => model.id === "deepseek-v4-flash")!
			.providers.map((mapping) => mapping.providerId);
		expect(staticProviderIds).toContain("novita");
		try {
			await materializeTestMapping({
				providerId: "novita",
				modelId: "deepseek-v4-flash",
				inputPrice: "1e-6",
				outputPrice: "2e-6",
			});
			const routedProviderIds = async () =>
				(
					await resolveAirsideModel("deepseek-v4-flash")
				)?.modelInfoResult.modelInfo.providers.map(
					(mapping) => mapping.providerId,
				);
			expect(await routedProviderIds()).toContain("novita");

			await setListingServing("novita", "deepseek-v4-flash", false);

			const unlisted = await routedProviderIds();
			expect(unlisted).not.toContain("novita");
			expect(unlisted).toContain("deepinfra");
			await expect(
				resolveAirsideModel("novita/deepseek-v4-flash"),
			).rejects.toThrow("Provider novita does not support model");
			// Pinning another provider must not fall back onto the unlisted one.
			const sibling = await resolveAirsideModel("deepinfra/deepseek-v4-flash");
			expect(sibling?.parseResult.requestedProvider).toBe("deepinfra");
			expect(
				sibling?.modelInfoResult.allModelProviders.map(
					(mapping) => mapping.providerId,
				),
			).not.toContain("novita");
			const mapped = await mappedModelIds();
			expect(mapped).not.toContain("novita/deepseek-v4-flash");
			expect(mapped).toContain("deepinfra/deepseek-v4-flash");

			await setListingServing("novita", "deepseek-v4-flash", true);
			expect(await routedProviderIds()).toContain("novita");
			expect(await mappedModelIds()).toContain("novita/deepseek-v4-flash");
		} finally {
			// The catalogue tables outlive the harness reset.
			await db
				.delete(tables.modelProviderMapping)
				.where(
					and(
						eq(tables.modelProviderMapping.providerId, "novita"),
						eq(tables.modelProviderMapping.modelId, "deepseek-v4-flash"),
						eq(tables.modelProviderMapping.source, "airside"),
					),
				);
			await clearCache();
		}
	});

	test("downgrades a tool_choice the listing does not accept", async () => {
		// The carrier's deployment mishandles "required" — it answers with the
		// model's raw tool markup instead of tool_calls — so the listing drops
		// that mode and the gateway sends "auto" rather than routing elsewhere.
		const token = "airside-tool-choice-token";
		await setup(token, {
			modelName: "mistral-small-2506",
			supportedToolChoices: ["auto", "none"],
		});
		await clearCache();

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "mistral/mistral-small-2506",
				messages: [{ role: "user", content: "Weather in Berlin?" }],
				tools: [
					{
						type: "function",
						function: {
							name: "get_weather",
							parameters: {
								type: "object",
								properties: { city: { type: "string" } },
							},
						},
					},
				],
				tool_choice: "required",
			}),
		});

		expect(res.status).toBe(200);
		expect(captured).toHaveLength(1);
		expect(captured[0].body.tool_choice).toBe("auto");
	});

	test("validates requests against the carrier's canonical mapping", async () => {
		// The static mapping has no maxOutput; the carrier's row does, and it
		// is the one /v1/models advertises, so it must be the one enforced.
		const token = "airside-limits-token";
		await setup(token, { modelName: "mistral-small-2506", maxOutput: 1000 });
		await clearCache();

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "mistral-small-2506",
				max_tokens: 2000,
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain("(1000)");
		expect(captured).toHaveLength(0);
	});

	test("bounds a listing's self-reported max output by the catalogue cap", async () => {
		// A listing that declares its whole window as output (or no cap) would
		// let clients request `window - prompt estimate` tokens, which overflows
		// the window whenever their estimate is low.
		const modelName = "claude-haiku-4-5";
		const reference = getReferenceMaxOutput(modelName)!;
		expect(reference).toBeLessThan(128000);
		const token = "airside-max-output-token";
		await setup(token, { modelName, maxOutput: 128000 });
		await clearCache();

		const mappedRes = await app.request("/v1/models?mapped=true");
		const mapped = (await mappedRes.json()) as {
			data: { id: string; max_output?: number }[];
		};
		expect(
			mapped.data.find((m) => m.id === `mistral/${modelName}`)?.max_output,
		).toBe(reference);

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: `mistral/${modelName}`,
				max_tokens: reference + 1,
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain(`(${reference})`);
		expect(captured).toHaveLength(0);
	});

	async function createDynamicRoute(
		token: string,
		model = "mistral-small-2506",
		provider: string | string[] = "mistral",
	) {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "org-id"));
		const graph = {
			entry: "m",
			nodes: [
				{
					id: "m",
					type: "model" as const,
					model,
					providers: typeof provider === "string" ? [provider] : provider,
				},
			],
		} as DynamicRouteGraph;
		await db.insert(tables.dynamicRoute).values({
			id: `${token}-route`,
			projectId: "project-id",
			name: "airside-owned",
			enabled: true,
			draftGraph: graph,
		});
		await db.insert(tables.dynamicRouteVersion).values({
			id: `${token}-route-v1`,
			routeId: `${token}-route`,
			version: 1,
			graph,
		});
		await db
			.update(tables.dynamicRoute)
			.set({ publishedVersionId: `${token}-route-v1` })
			.where(eq(tables.dynamicRoute.id, `${token}-route`));
		await clearCache();
	}

	test("bills an Airside-owned pair reached through a dynamic route", async () => {
		// Dynamic routes (like auto and cross-model fallback) pick their target
		// from the static catalogue; the served pair is still Airside-owned.
		const token = "airside-dynamic-token";
		await setup(token, { modelName: "mistral-small-2506" });
		await createDynamicRoute(token);

		const requestId = "airside-dynamic-req-1";
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "dynamic/airside-owned",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		expect(captured).toHaveLength(1);
		const log = await waitForLogByRequestId(requestId);
		expect(log).toBeTruthy();
		expect(Number(log!.inputCost)).toBeCloseTo(0.002, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.005, 6);
	});

	test("filters dynamic routes by Airside-owned capabilities", async () => {
		const token = "airside-dynamic-capabilities-token";
		await setup(token, {
			modelName: "mistral-small-2506",
			vision: false,
		});
		await createDynamicRoute(token);

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "dynamic/airside-owned",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Describe this image" },
							{
								type: "image_url",
								image_url: { url: "data:image/png;base64,A" },
							},
						],
					},
				],
			}),
		});

		expect(res.status).toBe(400);
		expect(captured).toHaveLength(0);
	});

	test.each(["gpt-5.6-luna", "all"])(
		"uses fare overrides for %s without changing the provider default",
		async (modelId) => {
			await db.insert(tables.providerCompany).values({
				id: "fare-company",
				name: "Fare Company",
			});
			await db.insert(tables.providerRoutingSettings).values([
				{
					providerCompanyId: "fare-company",
					providerId: "fare-provider",
					modelId: null,
					discountPercent: "0",
					marginPercent: "0.2",
				},
				{
					providerCompanyId: "fare-company",
					providerId: "fare-provider",
					modelId,
					discountPercent: "0.1",
					marginPercent: "0.15",
				},
			]);
			await clearCache();

			await expect(
				findAirsideRoutingAdjustment("fare-provider"),
			).resolves.toBeCloseTo(0);
			await expect(
				findAirsideRoutingAdjustment("fare-provider", modelId),
			).resolves.toBeCloseTo(0.05);
			await expect(
				findAirsideRoutingAdjustment("fare-provider", "another-model"),
			).resolves.toBeCloseTo(0);
			await expect(
				findAirsideRoutingAdjustment("fare-provider"),
			).resolves.toBeCloseTo(0);
		},
	);

	async function setRoutingUptime(
		modelId: string,
		providerId: string,
		uptimePercent: number,
	) {
		// Routing reads uptime from recent credits-mode history rows.
		const totalRequests = 100;
		const uptimeFraction = uptimePercent / 100;
		const errorsCount = Math.round(totalRequests * (1 - uptimeFraction));
		await db.insert(tables.modelProviderMappingHistory).values({
			modelId,
			providerId,
			modelProviderMappingId: `${modelId}::${providerId}`,
			usedMode: "credits",
			minuteTimestamp: new Date(Math.floor(Date.now() / 60000) * 60000),
			logsCount: totalRequests,
			errorsCount,
			clientErrorsCount: 0,
			gatewayErrorsCount: 0,
			upstreamErrorsCount: errorsCount,
			cachedCount: 0,
			totalOutputTokens: 100,
			totalDuration: 1000,
			totalTimeToFirstToken: 100 * totalRequests,
			totalTimeToFirstReasoningToken: 0,
			timeToFirstTokenCount: totalRequests,
			timeToFirstReasoningTokenCount: 0,
		});
	}

	test("bills an Airside-owned pair reached by cross-provider fallback", async () => {
		// A provider-pinned request only settles Airside ownership for the
		// pinned pair. When routing moves it to a sibling provider whose pair
		// is Airside-owned, the served request is billed at the filed prices.
		// The DeepInfra mapping deactivates on 2026-12-15; pin the clock to
		// when it still served.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const token = "airside-fallback-token";
		captured = [];
		await clearCache();
		await db.insert(tables.apiKey).values({
			id: `${token}-id`,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Airside fallback test key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values(
			(["deepinfra", "novita"] as const).map((provider) => ({
				id: `${token}-${provider}-key`,
				...encryptProviderKeyForStorage(
					`mock-${provider}-key`,
					`${token}-${provider}-key`,
					"org-id",
				),
				provider,
				organizationId: "org-id",
				baseUrl: upstreamUrl,
			})),
		);
		await setRoutingUptime("ling-3.0-flash", "deepinfra", 0);
		await setRoutingUptime("ling-3.0-flash", "novita", 100);
		await materializeTestMapping({
			providerId: "novita",
			modelId: "ling-3.0-flash",
			inputPrice: "2e-6",
			outputPrice: "1e-5",
			// The full window, or bare-id fallback would skip it.
			contextSize: getReferenceContextSize("ling-3.0-flash"),
		});

		const requestId = "airside-fallback-req-1";
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "deepinfra/ling-3.0-flash",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		expect(captured).toHaveLength(1);
		const log = await waitForLogByRequestId(requestId);
		expect(log).toBeTruthy();
		expect(log!.usedProvider).toBe("novita");
		expect(log!.routingMetadata?.selectionReason).toBe("low-uptime-fallback");
		expect(Number(log!.inputCost)).toBeCloseTo(0.002, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.005, 6);
	});

	async function setupCustomCarrier(
		token: string,
		options: {
			managedCredential?: boolean;
			apiFormat?: ProviderApiFormat;
			modelId?: string;
			providerId?: string;
			basePath?: string;
			externalId?: string;
			contextSize?: number;
		} = {},
	) {
		const modelId = options.modelId ?? "sky-large";
		const contextSize = options.contextSize ?? 64000;
		const providerId = options.providerId ?? "acme-sky";
		captured = [];
		await clearCache();
		await db.insert(tables.apiKey).values({
			id: `${token}-id`,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Airside custom carrier test key",
			createdBy: "user-id",
		});
		// Credits mode: custom carriers are served by the platform's managed
		// credential, never by org BYOK keys.
		await db
			.update(tables.project)
			.set({ mode: "credits" })
			.where(eq(tables.project.id, "project-id"));
		await db.insert(tables.providerCompany).values({
			id: `${token}-company`,
			name: "Acme Sky",
		});
		await db.insert(tables.providerClaim).values({
			id: `${token}-claim`,
			providerCompanyId: `${token}-company`,
			providerId,
			kind: "custom",
			matchedDomain: "acme-sky.ai",
			customName: "Acme Sky",
			customBaseUrl: upstreamUrl + (options.basePath ?? ""),
			status: "active",
		});
		await db.insert(tables.providerDraftModel).values({
			id: `${token}-model`,
			providerCompanyId: `${token}-company`,
			providerId,
			modelName: modelId,
			externalId: modelId,
			apiFormat: options.apiFormat ?? "openai-chat-completions",
			displayName: modelId === "gpt-5.6-luna" ? "GPT 5.6 Luna" : "Sky Large",
			contextSize,
			streaming: true,
			status: "active",
		});
		await db.insert(tables.providerPriceFiling).values({
			id: `${token}-filing`,
			draftModelId: `${token}-model`,
			providerCompanyId: `${token}-company`,
			kind: "initial",
			inputPrice: "3e-6",
			outputPrice: "9e-6",
			status: "approved",
		});
		await materializeTestMapping({
			providerId,
			modelId,
			externalId: options.externalId,
			apiFormat: options.apiFormat ?? "openai-chat-completions",
			inputPrice: "3e-6",
			outputPrice: "9e-6",
			providerName: "Acme Sky",
			modelName: "Sky Large",
			contextSize,
		});
		if (options.managedCredential !== false) {
			await db.insert(tables.providerKey).values({
				id: `${token}-managed-key`,
				managed: true,
				organizationId: null,
				provider: providerId,
				...encryptProviderKeyForStorage(
					`mock-${providerId}-key`,
					`${token}-managed-key`,
					null,
				),
			});
		}
	}

	async function restrictCarriers(token: string, providerIds: string[]) {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: `${token}-id`,
			ruleType: "allow_providers",
			ruleValue: { providers: providerIds },
			status: "active",
		});
		await clearCache();
	}

	async function carrierRequest(
		token: string,
		model: string,
		options: { stream?: boolean; noFallback?: boolean; session?: string } = {},
	) {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-request-id": `${token}-request`,
				...(options.noFallback ? { "x-no-fallback": "true" } : {}),
				...(options.session ? { "x-session-id": options.session } : {}),
			},
			body: JSON.stringify({
				model,
				stream: options.stream ?? false,
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
	}

	test.each([
		{ list: "no list", settings: {}, checked: false },
		{
			list: "the provider list",
			settings: { providerIds: ["openai", "acme-sky"] },
			checked: true,
		},
		{
			list: "the blocking list",
			settings: { enforceProviderIds: ["acme-sky"] },
			checked: true,
		},
	])(
		"content filter checks a database-only carrier on $list: $checked",
		async ({ list, settings, checked }) => {
			const token = `airside-filter-${list.replaceAll(" ", "-")}`;
			await setupCustomCarrier(token);
			vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
			const originalFetch = globalThis.fetch;
			let moderationCalls = 0;
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url = input instanceof Request ? input.url : String(input);
					if (url === "https://api.openai.com/v1/moderations") {
						moderationCalls += 1;
						return Response.json({
							id: "modr-carrier",
							model: "omni-moderation-latest",
							results: [{ flagged: false, category_scores: {} }],
						});
					}
					return await originalFetch(input, init);
				});
			onTestFinished(() => {
				fetchSpy.mockRestore();
				vi.unstubAllEnvs();
			});
			await harness.setContentFilterSettings(settings);

			const res = await carrierRequest(token, "acme-sky/sky-large");
			expect(res.status, await res.text()).toBe(200);
			const log = await waitForLogByRequestId(`${token}-request`);
			expect(log?.usedProvider).toBe("acme-sky");
			expect(moderationCalls).toBe(checked ? 1 : 0);
			if (checked) {
				expect(log?.gatewayContentFilterEvaluation).toMatchObject({
					provider: "acme-sky",
				});
			} else {
				expect(log?.gatewayContentFilterEvaluation).toBeNull();
			}
		},
	);

	test.each(["bare", "auto", "smart", "dynamic"])(
		"selects a database-only carrier through %s routing",
		async (mode) => {
			const token = `airside-routing-${mode}`;
			const model = "claude-haiku-4-5";
			await setupCustomCarrier(token, { modelId: model });
			await restrictCarriers(token, ["acme-sky", "llmgateway"]);
			if (mode === "smart") {
				await db
					.update(tables.project)
					.set({ smartRoutingConfig: { classifier: "none", models: [model] } })
					.where(eq(tables.project.id, "project-id"));
			}
			if (mode === "dynamic") {
				await createDynamicRoute(token, model, "acme-sky");
			}
			await clearCache();
			const res = await carrierRequest(
				token,
				mode === "bare"
					? model
					: mode === "dynamic"
						? "dynamic/airside-owned"
						: mode,
			);
			expect(res.status, await res.text()).toBe(200);
			expect(captured).toHaveLength(1);
			expect(
				captured[0].headers.authorization === "Bearer mock-acme-sky-key",
			).toBe(true);
			const log = await waitForLogByRequestId(`${token}-request`);
			expect(log?.usedProvider).toBe("acme-sky");
			expect(Number(log?.inputCost)).toBeCloseTo(0.003, 6);
			expect(log?.routingMetadata?.selectionReason).not.toBe(
				"direct-provider-specified",
			);
		},
	);

	test("scores multiple carriers for a database-only model and retains its session", async () => {
		const token = "airside-multiple";
		await setupCustomCarrier(token);
		await setupCustomCarrier("airside-second", { providerId: "acme-cloud" });
		await materializeTestMapping({
			providerId: "acme-cloud",
			modelId: "sky-large",
			apiFormat: "openai-chat-completions",
			inputPrice: "30e-6",
			outputPrice: "90e-6",
			contextSize: 64000,
		});
		await setRoutingUptime("sky-large", "acme-sky", 100);
		await setRoutingUptime("sky-large", "acme-cloud", 100);
		await clearCache();
		const first = await carrierRequest(token, "sky-large", {
			session: "airside-session",
		});
		expect(first.status, await first.text()).toBe(200);
		const firstLog = await waitForLogByRequestId(`${token}-request`);
		expect(
			firstLog?.routingMetadata?.providerScores
				?.map((score) => score.providerId)
				.sort(),
		).toEqual(["acme-cloud", "acme-sky"]);
		expect(firstLog?.usedProvider).toBe("acme-sky");
		const second = await carrierRequest("airside-second", "sky-large", {
			session: "airside-session",
		});
		expect(second.status, await second.text()).toBe(200);
		const secondLog = await waitForLogByRequestId("airside-second-request");
		expect(secondLog?.usedProvider).toBe("acme-sky");
		expect(secondLog?.routingMetadata?.selectionReason).toBe("session-sticky");
	});

	test.each(["0", "-0.4"])(
		"elects a pricier carrier that accepts a 0.9 margin (multiplier %s)",
		async (scoreMultiplier) => {
			const token = `airside-margin${scoreMultiplier}`;
			await setupCustomCarrier(token);
			await setupCustomCarrier(`${token}-pricier`, {
				providerId: "acme-cloud",
			});
			await materializeTestMapping({
				providerId: "acme-cloud",
				modelId: "sky-large",
				apiFormat: "openai-chat-completions",
				inputPrice: "6e-6",
				outputPrice: "18e-6",
				contextSize: 64000,
			});
			await setRoutingUptime("sky-large", "acme-sky", 100);
			await setRoutingUptime("sky-large", "acme-cloud", 100);
			await db.insert(tables.providerRoutingSettings).values({
				providerCompanyId: `${token}-pricier-company`,
				providerId: "acme-cloud",
				marginPercent: "0.9",
			});
			await db
				.insert(tables.routingScoreMultiplier)
				.values({ provider: "acme-cloud", scoreMultiplier });
			await clearCache();

			const res = await carrierRequest(token, "sky-large");
			expect(res.status, await res.text()).toBe(200);
			const log = await waitForLogByRequestId(`${token}-request`);
			expect(log?.usedProvider).toBe("acme-cloud");
			// Developers still pay the filed price.
			expect(Number(log?.inputCost)).toBeCloseTo(0.006, 6);
		},
	);

	test("bare-id routing skips a listing far below the model's context window", async () => {
		const token = "airside-context-tier";
		await setupCustomCarrier(token);
		await setupCustomCarrier("airside-tier-cloud", {
			providerId: "acme-cloud",
		});
		await setupCustomCarrier("airside-tier-third", {
			providerId: "acme-third",
		});
		for (const providerId of ["acme-cloud", "acme-third"]) {
			await materializeTestMapping({
				providerId,
				modelId: "sky-large",
				apiFormat: "openai-chat-completions",
				inputPrice: "30e-6",
				outputPrice: "90e-6",
				contextSize: 256000,
			});
		}
		for (const providerId of ["acme-sky", "acme-cloud", "acme-third"]) {
			await setRoutingUptime("sky-large", providerId, 100);
		}
		await clearCache();

		const bare = await carrierRequest(token, "sky-large");
		expect(bare.status, await bare.text()).toBe(200);
		const bareLog = await waitForLogByRequestId(`${token}-request`);
		expect(["acme-cloud", "acme-third"]).toContain(bareLog?.usedProvider);
		expect(
			bareLog?.routingMetadata?.filteredProviders?.find(
				(filtered) => filtered.providerId === "acme-sky",
			)?.codes,
		).toContain("context_size");

		const pinned = await carrierRequest(
			"airside-tier-cloud",
			"acme-sky/sky-large",
		);
		expect(pinned.status, await pinned.text()).toBe(200);
		const pinnedLog = await waitForLogByRequestId("airside-tier-cloud-request");
		expect(pinnedLog?.usedProvider).toBe("acme-sky");
	});

	test.each([false, true])(
		"fallback switches Airside endpoints and credentials (stream=%s)",
		async (stream) => {
			const token = `airside-failover-${stream}`;
			await setupCustomCarrier(token, { basePath: "/fail" });
			await setupCustomCarrier(`airside-next-${stream}`, {
				providerId: "acme-cloud",
				basePath: "/second",
			});
			await materializeTestMapping({
				providerId: "acme-cloud",
				modelId: "sky-large",
				apiFormat: "openai-chat-completions",
				inputPrice: "30e-6",
				outputPrice: "90e-6",
				contextSize: 64000,
			});
			await setRoutingUptime("sky-large", "acme-sky", 100);
			await setRoutingUptime("sky-large", "acme-cloud", 100);
			await clearCache();
			const res = await carrierRequest(token, "sky-large", { stream });
			expect(res.status).toBe(200);
			expect(await res.text()).toContain("Hello from Luna");
			expect(
				captured.some(
					(request) =>
						request.url.startsWith("/fail/") &&
						request.headers.authorization === "Bearer mock-acme-sky-key",
				),
			).toBe(true);
			expect(
				captured.some(
					(request) =>
						request.url.startsWith("/second/") &&
						request.headers.authorization === "Bearer mock-acme-cloud-key",
				),
			).toBe(true);
			expect(
				captured.every(
					(request) =>
						request.headers.authorization ===
						(request.url.startsWith("/fail/")
							? "Bearer mock-acme-sky-key"
							: "Bearer mock-acme-cloud-key"),
				),
			).toBe(true);
		},
	);

	test.each([false, true])(
		"honors dynamic provider order for selection and fallback (stream=%s)",
		async (stream) => {
			const token = `airside-ordered-${stream}`;
			const model = "claude-haiku-4-5";
			await setupCustomCarrier(token, {
				modelId: model,
				basePath: "/fail/first",
			});
			await setupCustomCarrier(`${token}-second`, {
				modelId: model,
				providerId: "acme-cloud",
				basePath: "/second",
			});
			await setupCustomCarrier(`${token}-third`, {
				modelId: model,
				providerId: "acme-last",
				basePath: "/third",
			});
			for (const [providerId, price] of [
				["acme-sky", "90e-6"],
				["acme-cloud", "30e-6"],
				["acme-last", "1e-6"],
			]) {
				await materializeTestMapping({
					providerId,
					modelId: model,
					apiFormat: "openai-chat-completions",
					inputPrice: price,
					outputPrice: price,
					contextSize: 64000,
				});
				await setRoutingUptime(model, providerId, 100);
			}
			await createDynamicRoute(token, model, [
				"acme-sky",
				"acme-cloud",
				"acme-last",
			]);
			await clearCache();
			const res = await carrierRequest(token, "dynamic/airside-owned", {
				stream,
			});
			expect(res.status).toBe(200);
			expect(await res.text()).toContain("Hello from Luna");
			expect(captured.map((request) => request.url)).toEqual([
				"/fail/first/v1/chat/completions",
				"/second/v1/chat/completions",
			]);
			expect(
				captured[0].headers.authorization === "Bearer mock-acme-sky-key",
			).toBe(true);
			expect(
				captured[1].headers.authorization === "Bearer mock-acme-cloud-key",
			).toBe(true);
		},
	);

	test("replays reasoning_content on DeepSeek V4 tool turns to a carrier", async () => {
		const token = "airside-deepseek-v4";
		await setupCustomCarrier(token, {
			providerId: "acme-deep",
			modelId: "deepseek-v4.1-flash",
		});
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "acme-deep/deepseek-v4.1-flash",
				messages: [
					{ role: "user", content: "Weather in Paris?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "get_weather",
									arguments: '{"city":"Paris"}',
								},
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "sunny" },
				],
			}),
		});
		expect(res.status, await res.text()).toBe(200);
		expect(captured).toHaveLength(1);
		const messages = captured[0].body.messages as Record<string, unknown>[];
		expect(messages[1].reasoning_content).toBe(" ");
	});

	const deepseekModel = "deepseek-v4.1-flash";
	const deepseekHistory: BaseMessage[] = [
		{ role: "user", content: "Weather in Paris, then Rome?" },
		...["Paris", "Rome"].flatMap<BaseMessage>((city, index) => [
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{
						id: `call_${index}`,
						type: "function",
						function: {
							name: "get_weather",
							arguments: JSON.stringify({ city }),
						},
					},
				],
			},
			{ role: "tool", tool_call_id: `call_${index}`, content: "sunny" },
		]),
		{ role: "assistant", content: "Both cities are sunny." },
		{ role: "user", content: "Thanks!" },
	];

	function deepseekPayload(
		endpoint: string,
		model: string,
		stream: boolean,
		withReasoning = false,
	) {
		const history = deepseekHistory.map((message) =>
			withReasoning && message.tool_calls?.length
				? { ...message, reasoning: "call the weather tool" }
				: message,
		);
		if (endpoint.endsWith("/language-model")) {
			return {
				maxOutputTokens: 128,
				prompt: history.map((message) => ({
					role: message.role,
					content: message.tool_calls?.length
						? [
								...(message.reasoning
									? [{ type: "reasoning", text: message.reasoning }]
									: []),
								...message.tool_calls.map((call) => ({
									type: "tool-call",
									toolCallId: call.id,
									toolName: call.function.name,
									input: JSON.parse(call.function.arguments),
								})),
							]
						: message.tool_call_id
							? [
									{
										type: "tool-result",
										toolCallId: message.tool_call_id,
										toolName: "get_weather",
										output: { type: "text", value: message.content },
									},
								]
							: [{ type: "text", text: message.content }],
				})),
			};
		}
		if (endpoint === "/v1/messages") {
			return {
				model,
				stream,
				max_tokens: 128,
				messages: history.map((message) => {
					if (message.tool_calls?.length) {
						return {
							role: "assistant",
							content: [
								...(message.reasoning
									? [{ type: "thinking", thinking: message.reasoning }]
									: []),
								...message.tool_calls.map((call) => ({
									type: "tool_use",
									id: call.id,
									name: call.function.name,
									input: JSON.parse(call.function.arguments),
								})),
							],
						};
					}
					if (message.tool_call_id) {
						return {
							role: "user",
							content: [
								{
									type: "tool_result",
									tool_use_id: message.tool_call_id,
									content: message.content,
								},
							],
						};
					}
					return message;
				}),
			};
		}
		if (endpoint.startsWith("/v1/responses")) {
			return {
				model,
				stream,
				max_output_tokens: 128,
				store: false,
				input: history.flatMap<Record<string, unknown>>((message) => {
					if (message.tool_calls?.length) {
						return [
							...(message.reasoning
								? [
										{
											type: "reasoning",
											summary: [
												{ type: "summary_text", text: message.reasoning },
											],
										},
									]
								: []),
							...message.tool_calls.map((call) => ({
								type: "function_call",
								call_id: call.id,
								name: call.function.name,
								arguments: call.function.arguments,
							})),
						];
					}
					if (message.tool_call_id) {
						return [
							{
								type: "function_call_output",
								call_id: message.tool_call_id,
								output: message.content,
							},
						];
					}
					return [{ role: message.role, content: message.content }];
				}),
			};
		}
		return { model, stream, max_tokens: 128, messages: history };
	}

	function expectDeepseekReplay(withReasoning = false) {
		for (const request of captured) {
			const messages = request.body.messages as Record<string, unknown>[];
			const toolTurns = messages.filter((message) =>
				Array.isArray(message.tool_calls),
			);
			expect(toolTurns.map((message) => message.reasoning_content)).toEqual([
				withReasoning ? "call the weather tool" : " ",
				withReasoning ? "call the weather tool" : " ",
			]);
			expect(
				toolTurns.every((message) => message.reasoning === undefined),
			).toBe(true);
			expect(
				messages
					.filter((message) => !Array.isArray(message.tool_calls))
					.every((message) => message.reasoning_content === undefined),
			).toBe(true);
			expect(request.body.model).toBe("vendor/deployment");
		}
	}

	describe.each([false, true])(
		"tool reasoning supplied=%s",
		(withReasoning) => {
			test.each([
				["/v1/chat/completions", false],
				["/v1/chat/completions", true],
				["/v1/messages", false],
				["/v1/messages", true],
				["/v1/responses", false],
				["/v1/responses", true],
				["/v4/ai/language-model", false],
				["/v4/ai/language-model", true],
				["/v1/responses/compact", false],
			])(
				"DeepSeek V4 replay passes enforcing carrier from %s (stream=%s)",
				async (endpoint, stream) => {
					const token = "airside-deepseek-entrypoint";
					await setupCustomCarrier(token, {
						providerId: "acme-deep",
						modelId: deepseekModel,
						basePath: "/deepseek-rule",
						externalId: "vendor/deployment",
					});
					const res = await app.request(endpoint, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${token}`,
							"x-no-fallback": "true",
							"ai-language-model-id": `acme-deep/${deepseekModel}`,
							"ai-language-model-specification-version": "4",
							"ai-language-model-streaming": String(stream),
						},
						body: JSON.stringify(
							deepseekPayload(
								endpoint,
								`acme-deep/${deepseekModel}`,
								stream,
								withReasoning,
							),
						),
					});
					const body = await res.text();
					expect(res.status, body).toBe(200);
					expect(body).toContain(
						endpoint.endsWith("/compact")
							? "response.compaction"
							: "Hello from Luna",
					);
					expect(captured).toHaveLength(1);
					expectDeepseekReplay(withReasoning && endpoint !== "/v1/messages");
				},
			);
		},
	);

	test.each(["bare", "auto", "smart", "dynamic", "region", "custom"])(
		"DeepSeek V4 replay honors %s routing",
		async (mode) => {
			const token = "airside-deepseek-routing";
			await setupCustomCarrier(token, {
				providerId: "acme-deep",
				modelId: deepseekModel,
				basePath: "/deepseek-rule",
				externalId: "vendor/deployment",
			});
			await restrictCarriers(token, ["acme-deep", "llmgateway", "custom"]);
			if (mode === "smart") {
				await db
					.update(tables.project)
					.set({
						smartRoutingConfig: { classifier: "none", models: [deepseekModel] },
					})
					.where(eq(tables.project.id, "project-id"));
			}
			if (mode === "dynamic") {
				await createDynamicRoute(token, deepseekModel, "acme-deep");
			}
			if (mode === "region") {
				await db.insert(tables.modelProviderMapping).values({
					modelId: deepseekModel,
					providerId: "acme-deep",
					region: "au",
					source: "airside",
					externalId: "vendor/deployment",
					inputPrice: "3e-6",
					outputPrice: "9e-6",
					streaming: true,
					status: "active",
				});
			}
			if (mode === "custom") {
				await db
					.update(tables.project)
					.set({ mode: "api-keys" })
					.where(eq(tables.project.id, "project-id"));
				const id = `${token}-custom-key`;
				await db.insert(tables.providerKey).values({
					id,
					provider: "custom",
					name: "review-host",
					organizationId: "org-id",
					baseUrl: `${upstreamUrl}/deepseek-rule`,
					...encryptProviderKeyForStorage("mock-custom-key", id, "org-id"),
				});
			}
			await clearCache();
			const model =
				mode === "bare"
					? deepseekModel
					: mode === "dynamic"
						? "dynamic/airside-owned"
						: mode === "region"
							? `acme-deep/${deepseekModel}:au`
							: mode === "custom"
								? `review-host/${deepseekModel}`
								: mode;
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"x-no-fallback": "true",
				},
				body: JSON.stringify(
					deepseekPayload("/v1/chat/completions", model, false),
				),
			});
			if (mode === "auto") {
				expect(res.status, await res.text()).toBe(403);
				expect(captured).toHaveLength(0);
				return;
			}
			expect(res.status, await res.text()).toBe(200);
			expect(captured).toHaveLength(1);
			if (mode === "custom") {
				expect(captured[0].body.model).toBe(deepseekModel);
				const history = captured[0].body.messages as Record<string, unknown>[];
				expect(
					history
						.filter((message) => message.tool_calls)
						.map((message) => message.reasoning_content),
				).toEqual([" ", " "]);
			} else {
				expectDeepseekReplay();
			}
		},
	);

	test.each([false, true])(
		"DeepSeek V4 replay survives provider fallback (stream=%s)",
		async (stream) => {
			const token = "airside-deepseek-fallback";
			await setupCustomCarrier(token, {
				providerId: "acme-deep",
				modelId: deepseekModel,
				basePath: "/fail/first",
				externalId: "vendor/deployment",
			});
			await setupCustomCarrier(`${token}-second`, {
				providerId: "acme-next",
				modelId: deepseekModel,
				basePath: "/deepseek-rule/second",
				externalId: "vendor/deployment",
			});
			await restrictCarriers(token, ["acme-deep", "acme-next", "llmgateway"]);
			await createDynamicRoute(token, deepseekModel, [
				"acme-deep",
				"acme-next",
			]);
			await setRoutingUptime(deepseekModel, "acme-deep", 100);
			await setRoutingUptime(deepseekModel, "acme-next", 100);
			await clearCache();
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify(
					deepseekPayload(
						"/v1/chat/completions",
						"dynamic/airside-owned",
						stream,
					),
				),
			});
			expect(res.status, await res.text()).toBe(200);
			expect(captured.map((request) => request.url)).toEqual([
				"/fail/first/v1/chat/completions",
				"/deepseek-rule/second/v1/chat/completions",
			]);
			expectDeepseekReplay();
		},
	);

	test.each([
		"google-vertex",
		"openai-responses",
	] satisfies ProviderApiFormat[])(
		"DeepSeek V4 replay uses native %s carrier fields",
		async (apiFormat) => {
			const token = "airside-deepseek-wire";
			await setupCustomCarrier(token, {
				providerId: "acme-deep",
				modelId: deepseekModel,
				apiFormat,
			});
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"x-no-fallback": "true",
				},
				body: JSON.stringify(
					deepseekPayload(
						"/v1/chat/completions",
						`acme-deep/${deepseekModel}`,
						false,
					),
				),
			});
			expect(res.status, await res.text()).toBe(200);
			expect(captured).toHaveLength(1);
			expect(captured[0].body).not.toHaveProperty("messages");
			expect(JSON.stringify(captured[0].body)).not.toContain(
				'"reasoning_content"',
			);
			expect(JSON.stringify(captured[0].body)).toContain("get_weather");
		},
	);

	test.each(["pin", "no-fallback"])(
		"keeps the chosen Airside carrier for %s requests",
		async (restriction) => {
			const token = `airside-fixed-${restriction}`;
			await setupCustomCarrier(token, { basePath: "/fail" });
			await setupCustomCarrier(`airside-fixed-next-${restriction}`, {
				providerId: "acme-cloud",
				basePath: "/second",
			});
			await materializeTestMapping({
				providerId: "acme-cloud",
				modelId: "sky-large",
				apiFormat: "openai-chat-completions",
				inputPrice: "30e-6",
				outputPrice: "90e-6",
				contextSize: 64000,
			});
			const res = await carrierRequest(
				token,
				restriction === "pin" ? "acme-sky/sky-large" : "sky-large",
				{ noFallback: restriction === "no-fallback" },
			);
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(captured.length).toBeGreaterThan(0);
			expect(
				captured.every((request) => request.url.startsWith("/fail/")),
			).toBe(true);
		},
	);

	test.each([
		{ fromAirside: true, stream: false },
		{ fromAirside: false, stream: false },
		{ fromAirside: true, stream: true },
		{ fromAirside: false, stream: true },
	])(
		"fallback crosses catalogue and Airside providers ($fromAirside, stream=$stream)",
		async ({ fromAirside, stream }) => {
			const token = `airside-catalogue-${fromAirside}-${stream}`;
			const modelId = "gpt-5.6-luna";
			// Both serve the full window, or bare-id fallback would skip one.
			await setupCustomCarrier(token, {
				modelId,
				basePath: fromAirside ? "/fail" : "/carrier",
				contextSize: getReferenceContextSize(modelId),
			});
			await materializeTestMapping({
				providerId: "openai",
				modelId,
				apiFormat: "openai-chat-completions",
				inputPrice: fromAirside ? "30e-6" : "0.3e-6",
				outputPrice: fromAirside ? "90e-6" : "0.9e-6",
				contextSize: getReferenceContextSize(modelId),
			});
			await db.insert(tables.providerKey).values({
				id: `${token}-openai`,
				provider: "openai",
				managed: true,
				organizationId: null,
				config: {
					baseUrl: upstreamUrl + (fromAirside ? "/catalogue" : "/fail"),
				},
				...encryptProviderKeyForStorage(
					"mock-catalogue-key",
					`${token}-openai`,
					null,
				),
			});
			await restrictCarriers(token, ["acme-sky", "openai"]);
			await setRoutingUptime(modelId, "acme-sky", 100);
			await setRoutingUptime(modelId, "openai", 100);
			await clearCache();
			const res = await carrierRequest(token, modelId, { stream });
			expect(res.status).toBe(200);
			expect(await res.text()).toContain("Hello from Luna");
			expect(captured.some((request) => request.url.startsWith("/fail/"))).toBe(
				true,
			);
			expect(
				captured.some((request) =>
					request.url.startsWith(fromAirside ? "/catalogue/" : "/carrier/"),
				),
			).toBe(true);
			expect(
				captured.every(
					(request) =>
						request.headers.authorization ===
						((request.url.startsWith("/fail/") ? fromAirside : !fromAirside)
							? "Bearer mock-acme-sky-key"
							: "Bearer mock-catalogue-key"),
				),
			).toBe(true);
		},
	);

	test.each(["revoked", "inactive", "credential", "capability", "iam"])(
		"excludes a custom carrier with %s restrictions",
		async (restriction) => {
			const token = `airside-exclusion-${restriction}`;
			await setupCustomCarrier(token, {
				managedCredential: restriction !== "credential",
			});
			if (restriction === "revoked") {
				await db
					.update(tables.providerClaim)
					.set({ status: "revoked" })
					.where(eq(tables.providerClaim.providerId, "acme-sky"));
			}
			if (restriction === "inactive") {
				await db
					.update(tables.modelProviderMapping)
					.set({ status: "inactive" })
					.where(eq(tables.modelProviderMapping.providerId, "acme-sky"));
			}
			if (restriction === "capability") {
				await db
					.update(tables.modelProviderMapping)
					.set({ streaming: false })
					.where(eq(tables.modelProviderMapping.providerId, "acme-sky"));
			}
			if (restriction === "iam") {
				await restrictCarriers(token, ["openai"]);
			}
			await clearCache();
			const res = await carrierRequest(token, "sky-large", {
				stream: restriction === "capability",
			});
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(captured).toHaveLength(0);
		},
	);

	test("routes a streaming Airside model through OpenAI Responses", async () => {
		await setupCustomCarrier("airside-responses-token", {
			apiFormat: "openai-responses",
			modelId: "gpt-5.6-luna",
		});
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-responses-token",
				"x-no-fallback": "true",
				"x-request-id": "airside-responses-req-1",
			},
			body: JSON.stringify({
				model: "acme-sky/gpt-5.6-luna",
				stream: true,
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).toContain("Hello from Luna");
		expect(body).toContain("[DONE]");
		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe("/v1/responses");
		expect(captured[0].body).toMatchObject({
			model: "gpt-5.6-luna",
			stream: true,
			input: expect.any(Array),
		});
		expect(captured[0].body).not.toHaveProperty("messages");
		const log = await waitForLogByRequestId("airside-responses-req-1");
		expect(log?.unifiedFinishReason).toBe("completed");
	});

	test("routes an Airside model through Google Vertex", async () => {
		await setupCustomCarrier("airside-vertex-token", {
			apiFormat: "google-vertex",
			modelId: "gpt-5.6-luna",
		});
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-vertex-token",
				"x-no-fallback": "true",
				"x-request-id": "airside-vertex-req-1",
			},
			body: JSON.stringify({
				model: "acme-sky/gpt-5.6-luna",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			choices: { message: { content: string }; finish_reason: string }[];
		};
		expect(body.choices[0].message.content).toBe("Hello from Luna");
		expect(body.choices[0].finish_reason).toBe("stop");
		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe(
			"/v1/publishers/google/models/gpt-5.6-luna:generateContent?key=mock-acme-sky-key",
		);
		expect(captured[0].body).toMatchObject({
			contents: expect.any(Array),
		});
		expect(captured[0].body).not.toHaveProperty("messages");
		expect(captured[0].headers.authorization).toBeUndefined();
		const log = await waitForLogByRequestId("airside-vertex-req-1");
		expect(log?.unifiedFinishReason).toBe("completed");
	});

	test("routes a custom carrier to its registered endpoint on the managed credential", async () => {
		await setupCustomCarrier("airside-custom-token");
		const requestId = "airside-custom-req-1";

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-custom-token",
				"x-no-fallback": "true",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "acme-sky/sky-large",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});

		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			choices: { message: { content: string } }[];
		};
		expect(json.choices[0].message.content).toBe("Hello from Luna");

		// The claim's base URL got a plain OpenAI-compatible call, authorized
		// with the platform's managed credential for the carrier.
		expect(captured).toHaveLength(1);
		expect(captured[0].url).toBe("/v1/chat/completions");
		expect(captured[0].body.model).toBe("sky-large");
		expect(captured[0].headers.authorization).toBe("Bearer mock-acme-sky-key");

		const log = await waitForLogByRequestId(requestId);
		expect(log).toBeTruthy();
		expect(log!.usedProvider).toBe("acme-sky");
		expect(log!.usedModel).toBe("acme-sky/sky-large");
		// 1000 tokens at $3/M in + 500 tokens at $9/M out.
		expect(Number(log!.inputCost)).toBeCloseTo(0.003, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.0045, 6);

		// The bare id /v1/models advertises resolves too (unique listing).
		const bare = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-custom-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "sky-large",
				messages: [{ role: "user", content: "Say hi again" }],
			}),
		});
		expect(bare.status).toBe(200);
	});

	test.each([false, true])(
		"forwards web search in the listing's declared format and bills only on evidence (stream: %s)",
		async (stream) => {
			const token = `airside-web-search-${stream}`;
			const send = async (requestId: string, body: Record<string, unknown>) => {
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${token}`,
						"x-no-fallback": "true",
						"x-request-id": requestId,
					},
					body: JSON.stringify({
						model: "acme-sky/sky-large",
						stream,
						...body,
					}),
				});
				expect(res.status).toBe(200);
				await res.text();
				return await waitForLogByRequestId(requestId);
			};
			const useBasePath = async (basePath: string) => {
				await db
					.update(tables.providerClaim)
					.set({ customBaseUrl: upstreamUrl + basePath })
					.where(eq(tables.providerClaim.id, `${token}-claim`));
				await clearCache();
			};
			await setupCustomCarrier(token);
			await db
				.update(tables.modelProviderMapping)
				.set({
					webSearch: true,
					webSearchFormat: "web_search_tool",
					webSearchPrice: "0.01",
				})
				.where(
					and(
						eq(tables.modelProviderMapping.providerId, "acme-sky"),
						eq(tables.modelProviderMapping.modelId, "sky-large"),
					),
				);
			await clearCache();

			// OpenAI's web_search_options plus a forced tool_choice arrive as
			// the tool shape with "required"; nothing in the reply shows a
			// search, so none is billed.
			const unsearched = await send(`${token}-1`, {
				messages: [{ role: "user", content: "What is 2+2?" }],
				web_search_options: { search_context_size: "low" },
				tool_choice: { type: "web_search" },
			});
			expect(captured.at(-1)?.body).toMatchObject({
				tools: [{ type: "web_search", search_context_size: "low" }],
				tool_choice: "required",
			});
			expect(captured.at(-1)?.body).not.toHaveProperty("web_search_options");
			expect(Number(unsearched?.webSearchCost ?? 0)).toBe(0);

			// An offered tool goes out without tool_choice; the injected pages
			// in the prompt are the evidence that bills it.
			await useBasePath("/search-context");
			const searched = await send(`${token}-2`, {
				messages: [{ role: "user", content: "Bitcoin price today?" }],
				tools: [{ type: "web_search" }],
			});
			expect(captured.at(-1)?.body.tool_choice).toBeUndefined();
			expect(Number(searched?.webSearchCost)).toBeCloseTo(0.01, 6);

			// Responses API callers reach the same shape.
			const responses = await app.request("/v1/responses", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "acme-sky/sky-large",
					stream,
					input: "Bitcoin price today?",
					tools: [{ type: "web_search_preview" }],
					tool_choice: { type: "web_search_preview" },
				}),
			});
			expect(responses.status).toBe(200);
			await responses.text();
			expect(captured.at(-1)?.body).toMatchObject({
				tools: [{ type: "web_search" }],
				tool_choice: "required",
			});
		},
	);

	test("custom carrier without a managed credential fails with a neutral error", async () => {
		await setupCustomCarrier("airside-nocred-token", {
			managedCredential: false,
		});
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-nocred-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "acme-sky/sky-large",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as { error: { message: string } };
		expect(json.error.message).toBe(PROVIDER_UNAVAILABLE_MESSAGE);
		expect(captured).toHaveLength(0);
	});

	test("a listing takes over a deactivated static-catalogue mapping", async () => {
		// nebius/llama-3.1-8b-instruct is a retired catalogue mapping
		// (deactivated, never deleted). Deactivation hands routing over to an
		// Airside listing — the catalogue -> DB migration switch.
		const token = "airside-takeover-token";
		captured = [];
		await clearCache();
		await db.insert(tables.apiKey).values({
			id: `${token}-id`,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Airside takeover test key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: `${token}-nebius-key`,
			...encryptProviderKeyForStorage(
				"mock-nebius-key",
				`${token}-nebius-key`,
				"org-id",
			),
			provider: "nebius",
			organizationId: "org-id",
			baseUrl: upstreamUrl,
		});
		await db.insert(tables.providerCompany).values({
			id: `${token}-company`,
			name: "Nebius Ops",
		});
		await db.insert(tables.providerDraftModel).values({
			id: `${token}-model`,
			providerCompanyId: `${token}-company`,
			providerId: "nebius",
			modelName: "llama-3.1-8b-instruct",
			externalId: "llama-3.1-8b-instruct",
			streaming: true,
			status: "active",
		});
		await db.insert(tables.providerPriceFiling).values({
			id: `${token}-filing`,
			draftModelId: `${token}-model`,
			providerCompanyId: `${token}-company`,
			kind: "initial",
			inputPrice: "1e-6",
			outputPrice: "4e-6",
			status: "approved",
		});
		await materializeTestMapping({
			providerId: "nebius",
			modelId: "llama-3.1-8b-instruct",
			inputPrice: "1e-6",
			outputPrice: "4e-6",
			providerName: "Nebius",
		});

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-takeover-token",
				"x-no-fallback": "true",
				"x-request-id": "airside-takeover-req-1",
			},
			body: JSON.stringify({
				model: "nebius/llama-3.1-8b-instruct",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
		expect(res.status).toBe(200);
		expect(captured).toHaveLength(1);
		expect(captured[0].body.model).toBe("llama-3.1-8b-instruct");

		const log = await waitForLogByRequestId("airside-takeover-req-1");
		expect(log).toBeTruthy();
		expect(log!.usedProvider).toBe("nebius");
		// Billed at the filing, not the retired static mapping's prices.
		expect(Number(log!.inputCost)).toBeCloseTo(0.001, 6);
		expect(Number(log!.outputCost)).toBeCloseTo(0.002, 6);
	});

	test("merges listings with static models in /v1/models", async () => {
		captured = [];
		await clearCache();
		await db.insert(tables.providerCompany).values({
			id: "merge-company",
			name: "Merge Co",
		});
		// Airside-owned rows replace their provider mapping without duplicating
		// the static model entry.
		await db.insert(tables.providerDraftModel).values([
			{
				id: "merge-static-model",
				providerCompanyId: "merge-company",
				providerId: "mistral",
				modelName: "mistral-large-latest",
				externalId: "mistral-large-latest",
				streaming: true,
				status: "active",
			},
			{
				id: "merge-takeover-model",
				providerCompanyId: "merge-company",
				providerId: "nebius",
				modelName: "llama-3.1-8b-instruct",
				externalId: "llama-3.1-8b-instruct",
				streaming: true,
				status: "active",
			},
		]);
		await db.insert(tables.providerPriceFiling).values([
			{
				id: "merge-static-filing",
				draftModelId: "merge-static-model",
				providerCompanyId: "merge-company",
				kind: "initial",
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				status: "approved",
			},
			{
				id: "merge-takeover-filing",
				draftModelId: "merge-takeover-model",
				providerCompanyId: "merge-company",
				kind: "initial",
				inputPrice: "1e-6",
				outputPrice: "4e-6",
				status: "approved",
			},
		]);
		for (const [modelId, providerId, inputPrice, outputPrice] of [
			["mistral-large-latest", "mistral", "2e-6", "6e-6"],
			["llama-3.1-8b-instruct", "nebius", "1e-6", "4e-6"],
		] as const) {
			await materializeTestMapping({
				providerId,
				modelId,
				inputPrice,
				outputPrice,
			});
		}

		const res = await app.request("/v1/models?include_deactivated=true");
		expect(res.status).toBe(200);
		const { data } = (await res.json()) as {
			data: { id: string }[];
		};
		expect(data.filter((m) => m.id === "mistral-large-latest")).toHaveLength(1);
		expect(data.filter((m) => m.id === "llama-3.1-8b-instruct")).toHaveLength(
			1,
		);

		// The takeover mapping is exposed on the merged entry.
		const mappedRes = await app.request("/v1/models?mapped=true");
		const mapped = (await mappedRes.json()) as { data: { id: string }[] };
		expect(
			mapped.data.some((m) => m.id === "nebius/llama-3.1-8b-instruct"),
		).toBe(true);
	});

	test("enforces a global rate limit set on a carrier listing", async () => {
		await setupCustomCarrier("airside-rate-limit-token");
		await db.insert(tables.rateLimit).values({
			organizationId: null,
			provider: "acme-sky",
			model: "sky-large",
			maxRpm: 1,
			enforcement: "global",
		});
		await clearCache();

		async function send(prompt: string) {
			return await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer airside-rate-limit-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "acme-sky/sky-large",
					messages: [{ role: "user", content: prompt }],
				}),
			});
		}

		expect((await send("first")).status).toBe(200);
		expect((await send("second")).status).toBe(429);
	});

	test.each(["global", "per_org"] as const)(
		"zero global caps block the only provider with %s enforcement",
		async (enforcement) => {
			await setupCustomCarrier("airside-rate-limit-token");
			await db.insert(tables.rateLimit).values({
				organizationId: null,
				provider: "acme-sky",
				maxRpd: 0,
				enforcement,
			});
			await clearCache();

			for (const model of ["sky-large", "acme-sky/sky-large"]) {
				for (const stream of [false, true]) {
					const response = await app.request("/v1/chat/completions", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer airside-rate-limit-token",
						},
						body: JSON.stringify({
							model,
							stream,
							messages: [{ role: "user", content: "Say hi" }],
						}),
					});
					const pinned = model !== "sky-large";
					expect(response.status).toBe(pinned ? 503 : 429);
					expect(await response.text()).toContain(
						pinned
							? "Provider acme-sky is currently unavailable"
							: "maximum 0 requests per day",
					);
				}
			}
			expect(captured).toHaveLength(0);
		},
	);

	test("does not route an unregistered provider prefix", async () => {
		await setupCustomCarrier("airside-unknown-token");
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer airside-unknown-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "nobody-here/sky-large",
				messages: [{ role: "user", content: "Say hi" }],
			}),
		});
		expect(res.status).toBe(400);
		expect(captured).toHaveLength(0);
	});
	test("resolves a pinned canonical alias on an Airside-only carrier", async () => {
		const canonical = (models as readonly ModelDefinition[]).find(
			(model) => model.aliases?.length,
		);
		expect(canonical).toBeDefined();
		await setupCustomCarrier("airside-alias-token", { modelId: canonical!.id });
		const resolution = await resolveAirsideModel(
			`acme-sky/${canonical!.aliases![0]}`,
		);
		expect(resolution?.parseResult).toMatchObject({
			requestedModel: canonical!.id,
			requestedProvider: "acme-sky",
		});
	});

	test("routes BYOK keys for Airside-only carriers to the carrier endpoint unless the key sets one", async () => {
		const token = "airside-byok-endpoint";
		await setupCustomCarrier(token, { basePath: "/carrier" });
		await db
			.update(tables.project)
			.set({ mode: "api-keys" })
			.where(eq(tables.project.id, "project-id"));
		const id = `${token}-byok-key`;
		await db.insert(tables.providerKey).values({
			id,
			provider: "acme-sky",
			organizationId: "org-id",
			...encryptProviderKeyForStorage("byok-carrier-key", id, "org-id"),
		});
		const send = async () => {
			await clearCache();
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "acme-sky/sky-large",
					messages: [{ role: "user", content: "hello" }],
				}),
			});
			expect(res.status, await res.text()).toBe(200);
			return captured.at(-1);
		};
		const carrier = await send();
		expect(carrier?.url).toBe("/carrier/v1/chat/completions");
		expect(carrier?.headers.authorization).toBe("Bearer byok-carrier-key");
		await db
			.update(tables.providerKey)
			.set({ baseUrl: `${upstreamUrl}/byok` })
			.where(eq(tables.providerKey.id, id));
		expect((await send())?.url).toBe("/byok/v1/chat/completions");
	});

	test("keeps identity, billing and compliance across catalogue removal", async () => {
		await setupCustomCarrier("transition-token", {
			providerId: "openai",
			modelId: "transition-model",
		});
		await db
			.update(tables.providerKey)
			.set({ config: { baseUrl: upstreamUrl } })
			.where(eq(tables.providerKey.id, "transition-token-managed-key"));
		await cdb
			.update(tables.providerClaim)
			.set({
				kind: "catalogue",
				apiTraining: false,
				promptLogging: false,
				retentionPeriod: "0 days",
				headquarters: "US",
			})
			.where(eq(tables.providerClaim.id, "transition-token-claim"));
		await cdb
			.update(tables.organization)
			.set({
				providerCompliancePolicy: { enabled: true, blockApiTraining: true },
			})
			.where(eq(tables.organization.id, "org-id"));
		const catalogue = providers as ProviderDefinition[];
		const index = catalogue.findIndex((provider) => provider.id === "openai");
		const definition = catalogue[index];
		await clearCache();
		const send = async (suffix: string) =>
			await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					Authorization: "Bearer transition-token",
					"Content-Type": "application/json",
					"x-no-fallback": "true",
					"x-request-id": `catalogue-removal-${suffix}`,
				},
				body: JSON.stringify({
					model: "openai/transition-model",
					messages: [{ role: "user", content: `hello ${suffix}` }],
				}),
			});
		try {
			const before = await send("before");
			expect(before.status).toBe(200);
			await before.json();
			// Keep caches warm: only this process's catalogue changed.
			catalogue.splice(index, 1);
			const after = await send("after");
			expect(after.status).toBe(200);
			const body = await after.json();
			expect(body.usage).toMatchObject({
				prompt_tokens: 1000,
				completion_tokens: 500,
			});
			expect(captured.at(-1)?.url).toBe("/v1/chat/completions");
			const log = await waitForLogByRequestId("catalogue-removal-after");
			expect(log?.usedProvider).toBe("openai");
			expect(Number(log?.cost)).toBeCloseTo(0.0075, 6);
			expect(
				(await getEffectiveProviders()).find(
					(provider) => provider.id === "openai",
				)?.dataPolicy?.apiTraining,
			).toBe(false);
			await cdb
				.update(tables.providerClaim)
				.set({ apiTraining: true })
				.where(eq(tables.providerClaim.id, "transition-token-claim"));
			expect(
				(await getEffectiveProviders()).find(
					(provider) => provider.id === "openai",
				)?.dataPolicy?.apiTraining,
			).toBe(true);
			expect((await send("profile-edited")).status).toBe(403);
			await cdb
				.update(tables.providerClaim)
				.set({ status: "revoked" })
				.where(eq(tables.providerClaim.id, "transition-token-claim"));
			expect(
				(await getEffectiveProviders()).some(
					(provider) => provider.id === "openai",
				),
			).toBe(false);
			expect(
				await findAirsideModel("openai", "transition-model"),
			).toBeUndefined();
		} finally {
			if (!catalogue.some((provider) => provider.id === "openai")) {
				catalogue.splice(index, 0, definition);
			}
			// Later files sharing this worker's database enumerate openai's
			// Airside listings, so this one must not outlive the test.
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.modelId, "transition-model"));
		}
	});
});
