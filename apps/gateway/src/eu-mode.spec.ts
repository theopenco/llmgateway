import { generateKeyPairSync } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	encryptProviderKeyForStorage,
	GOOGLE_OAUTH_TOKEN_URI,
} from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const TOKEN = "eu-mode-token";
// A DevPass coding model served only by US or global deployments.
const NON_EU_CODING_MODEL = "gpt-5.5";

interface ErrorBody {
	error: { message: string; type: string; code: string | null };
}

describe("EU gateway mode", () => {
	const harness = createGatewayApiTestHarness();
	const realFetch = globalThis.fetch;
	let upstreamUrls: string[] = [];
	let upstreamBodies: Record<string, unknown>[] = [];
	let upstreamAuthorizations: (string | null)[] = [];

	beforeEach(async () => {
		upstreamUrls = [];
		upstreamBodies = [];
		upstreamAuthorizations = [];
		vi.stubGlobal(
			"fetch",
			async (input: string | URL | Request, init?: RequestInit) => {
				const url =
					input instanceof Request ? input.url : new URL(input).toString();
				const { hostname } = new URL(url);
				if (url === GOOGLE_OAUTH_TOKEN_URI) {
					return Response.json({
						access_token: "vertex-access-token",
						expires_in: 3600,
					});
				}
				// OpenAI-compatible upstreams.
				const openAiCompatible =
					hostname === "inference.hetzner.com" ||
					hostname === "api.mistral.ai" ||
					hostname === "api.us.mistral.ai";
				if (
					!openAiCompatible &&
					!hostname.endsWith(".amazonaws.com") &&
					!hostname.endsWith(".googleapis.com") &&
					!hostname.endsWith(".example.com")
				) {
					return await realFetch(input, init);
				}
				upstreamUrls.push(url);
				upstreamBodies.push(
					JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
				);
				upstreamAuthorizations.push(
					new Headers(init?.headers).get("authorization"),
				);
				if (url.includes(":generateContent")) {
					return Response.json({
						candidates: [
							{
								content: { role: "model", parts: [{ text: "Hallo" }] },
								finishReason: "STOP",
							},
						],
						usageMetadata: {
							promptTokenCount: 9,
							candidatesTokenCount: 4,
							totalTokenCount: 13,
						},
					});
				}
				if (openAiCompatible) {
					return new Response(
						JSON.stringify({
							id: "chatcmpl-eu-1",
							object: "chat.completion",
							created: 1765200000,
							model: "zai-org/GLM-5.3",
							choices: [
								{
									index: 0,
									message: {
										role: "assistant",
										content: "Hallo aus Falkenstein",
									},
									finish_reason: "stop",
								},
							],
							usage: {
								prompt_tokens: 9,
								completion_tokens: 4,
								total_tokens: 13,
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						id: "msg_eu_1",
						type: "message",
						role: "assistant",
						model: "claude-opus-5-5",
						content: [{ type: "text", text: "Hallo aus Frankfurt" }],
						stop_reason: "end_turn",
						usage: {
							input_tokens: 9,
							cache_creation_input_tokens: 0,
							cache_read_input_tokens: 0,
							output_tokens: 4,
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		);
		await db.insert(tables.apiKey).values({
			id: `${TOKEN}-id`,
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "EU mode test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	async function addBedrockKey(options: Record<string, string>) {
		await harness.setProjectMode("api-keys");
		await db.insert(tables.providerKey).values({
			id: "eu-bedrock-key-id",
			...encryptProviderKeyForStorage(
				"bedrock-api-key",
				"eu-bedrock-key-id",
				"org-id",
			),
			provider: "aws-bedrock",
			organizationId: "org-id",
			options,
		});
	}

	async function chat(model: string, extra: Record<string, unknown> = {}) {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: "Sag hallo" }],
				...extra,
			}),
		});
	}

	test("US mode sends no data-region header", async () => {
		const res = await app.request("/");
		expect(res.headers.get("x-llmgateway-data-region")).toBeNull();
	});

	test("tags every response with the data-region header", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		for (const path of ["/", "/v1/models", "/v1/does-not-exist"]) {
			const res = await app.request(path);
			expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");
		}
	});

	test("/v1/models lists only EU deployments", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		const res = await app.request("/v1/models");
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			data: {
				id: string;
				providers: {
					providerId: string;
					inference_locations: string[];
					regions?: { id: string; inference_location: string }[];
				}[];
			}[];
		};
		const providers = json.data.flatMap((model) => model.providers);
		expect(providers.length).toBeGreaterThan(0);
		expect(providers.some((p) => p.providerId === "openai")).toBe(false);
		for (const provider of providers) {
			expect(provider.inference_locations).toEqual(["eu"]);
			for (const region of provider.regions ?? []) {
				expect(region.inference_location).toBe("eu");
			}
		}
		const regionsOf = (modelId: string, providerId: string) =>
			json.data
				.find((model) => model.id === modelId)
				?.providers.find((p) => p.providerId === providerId)
				?.regions?.map((region) => region.id);
		expect(regionsOf("gemini-3.5-flash", "google-vertex")).toEqual(["eu"]);
		expect(regionsOf("claude-opus-4-7", "vertex-anthropic")).toEqual(["eu"]);
		expect(regionsOf("claude-sonnet-4-6", "vertex-anthropic")).toEqual([
			"europe-west1",
		]);
		for (const modelId of ["mistral-small-2603", "mistral-ocr-latest"]) {
			expect(
				json.data
					.find((model) => model.id === modelId)
					?.providers.map((p) => p.providerId),
			).toContain("mistral");
		}
	});

	test.each([
		"/v1/videos",
		"/v1/batches",
		"/v1/files",
		"/v1/realtime/client_secrets",
		"/v1/search",
	])("answers %s with 404 endpoint_not_available_in_region", async (path) => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		const res = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: "{}",
		});
		expect(res.status).toBe(404);
		expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");
		const json = (await res.json()) as ErrorBody;
		expect(json.error.code).toBe("endpoint_not_available_in_region");
	});

	test.each([
		"openai/gpt-4o-mini",
		"gpt-4o-mini",
		// Has an EU deployment, but not on the requested provider or region.
		"anthropic/claude-opus-5-5",
		"aws-bedrock/claude-opus-5-5:global",
	])("rejects %s without an EU deployment", async (model) => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		const res = await chat(model);
		expect(res.status).toBe(400);
		expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");
		const json = (await res.json()) as ErrorBody;
		expect(json.error).toMatchObject({
			type: "invalid_request_error",
			code: "model_not_available_in_region",
		});
		expect(upstreamUrls).toEqual([]);
	});

	test("rejects an explicit non-EU region", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await addBedrockKey({ aws_bedrock_region: "eu" });
		const res = await chat("aws-bedrock/claude-opus-5-5:us-east-1");
		expect(res.status).toBe(400);
		const json = (await res.json()) as ErrorBody;
		expect(json.error.code).toBe("model_not_available_in_region");
		expect(upstreamUrls).toEqual([]);
	});

	test("denies a BYOK Bedrock key with a non-EU profile prefix", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await addBedrockKey({
			aws_bedrock_region: "eu",
			aws_bedrock_region_prefix: "global.",
		});
		const res = await chat("aws-bedrock/claude-opus-5-5");
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(upstreamUrls).toEqual([]);
	});

	test("serves Bedrock from the EU, stores no content and tags the log", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await addBedrockKey({ aws_bedrock_region: "eu" });
		const res = await chat("aws-bedrock/claude-opus-5-5");
		expect(res.status).toBe(200);
		expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");

		expect(upstreamUrls).toHaveLength(1);
		expect(new URL(upstreamUrls[0]).hostname).toMatch(
			/^bedrock-runtime\.eu-(central|north|west)-\d\.amazonaws\.com$/,
		);
		expect(String(upstreamBodies[0].model)).toMatch(/^(eu\.)?anthropic\./);

		const [log] = await waitForLogs(1);
		expect(log.gatewayRegion).toBe("eu");
		expect(log.inferenceLocation).toBe("eu");
		// The seeded organization retains data; EU mode never does.
		expect(log.messages).toBeNull();
		expect(log.content).toBeNull();
	});

	test.each(["claude-opus-5-5", "auto"])(
		"routes %s only to the EU deployment",
		async (model) => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await addBedrockKey({ aws_bedrock_region: "eu" });
			const res = await chat(model);
			expect(res.status).toBe(200);
			expect(upstreamUrls).toHaveLength(1);
			expect(new URL(upstreamUrls[0]).hostname).toMatch(
				/^bedrock-runtime\.eu-(central|north|west)-\d\.amazonaws\.com$/,
			);
		},
	);

	test("routes smart only to the EU deployment", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await addBedrockKey({ aws_bedrock_region: "eu" });
		await db
			.update(tables.project)
			.set({
				smartRoutingConfig: { classifier: "none", models: ["claude-opus-5-5"] },
			})
			.where(eq(tables.project.id, "project-id"));
		const res = await chat("smart");
		expect(res.status).toBe(200);
		expect(upstreamUrls).toHaveLength(1);
		expect(new URL(upstreamUrls[0]).hostname).toMatch(
			/^bedrock-runtime\.eu-(central|north|west)-\d\.amazonaws\.com$/,
		);
	});

	test("does not call a live model without an EU deployment deactivated", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await addBedrockKey({ aws_bedrock_region: "eu" });
		await db
			.update(tables.project)
			.set({
				smartRoutingConfig: {
					classifier: "none",
					models: [NON_EU_CODING_MODEL],
				},
			})
			.where(eq(tables.project.id, "project-id"));
		const res = await chat("smart");
		expect(res.status).toBe(400);
		const { error } = (await res.json()) as ErrorBody;
		expect(error.message).not.toContain("deactivated");
		expect(upstreamUrls).toHaveLength(0);
	});

	test.each(["hetzner/glm-5.3", "glm-5.3"])(
		"serves %s with a customer's Hetzner key",
		async (model) => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await harness.setProjectMode("api-keys");
			await db.insert(tables.providerKey).values({
				id: "eu-hetzner-key-id",
				...encryptProviderKeyForStorage(
					"hetzner-byok-token",
					"eu-hetzner-key-id",
					"org-id",
				),
				provider: "hetzner",
				organizationId: "org-id",
			});
			const res = await chat(model);
			expect(res.status).toBe(200);
			expect(upstreamUrls).toEqual([
				"https://inference.hetzner.com/v1/chat/completions",
			]);
			expect(upstreamAuthorizations).toEqual(["Bearer hetzner-byok-token"]);

			const [log] = await waitForLogs(1);
			expect(log.usedProvider).toBe("hetzner");
			expect(log.gatewayRegion).toBe("eu");
			expect(log.inferenceLocation).toBe("eu");
		},
	);

	test("serves Hetzner with the managed key", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		vi.stubEnv("LLM_HETZNER_API_KEY", "hetzner-managed-token");
		await harness.setProjectMode("credits");
		const res = await chat("hetzner/glm-5.3");
		expect(res.status).toBe(200);
		expect(upstreamUrls).toEqual([
			"https://inference.hetzner.com/v1/chat/completions",
		]);
		expect(upstreamAuthorizations).toEqual(["Bearer hetzner-managed-token"]);

		const [log] = await waitForLogs(1);
		expect(log.inferenceLocation).toBe("eu");
	});

	test.each(["mistral/mistral-small-2603", "mistral-small-2603"])(
		"serves %s with a customer's Mistral key on the EEA host",
		async (model) => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await harness.setProjectMode("api-keys");
			await db.insert(tables.providerKey).values({
				id: "eu-mistral-key-id",
				...encryptProviderKeyForStorage(
					"mistral-byok-token",
					"eu-mistral-key-id",
					"org-id",
				),
				provider: "mistral",
				organizationId: "org-id",
			});
			const res = await chat(model);
			expect(res.status).toBe(200);
			expect(upstreamUrls).toEqual([
				"https://api.mistral.ai/v1/chat/completions",
			]);
			expect(upstreamAuthorizations).toEqual(["Bearer mistral-byok-token"]);

			const [log] = await waitForLogs(1);
			expect(log.usedProvider).toBe("mistral");
			expect(log.gatewayRegion).toBe("eu");
			expect(log.inferenceLocation).toBe("eu");
		},
	);

	test("rejects a customer's Mistral key with a base URL override", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await harness.setProjectMode("api-keys");
		await db.insert(tables.providerKey).values({
			id: "eu-mistral-us-key-id",
			...encryptProviderKeyForStorage(
				"mistral-us-token",
				"eu-mistral-us-key-id",
				"org-id",
			),
			provider: "mistral",
			organizationId: "org-id",
			baseUrl: "https://api.us.mistral.ai",
		});
		const res = await chat("mistral/mistral-small-2603");
		// The key is filtered out, so the project has no usable Mistral key.
		expect(res.status).toBe(400);
		expect(upstreamUrls).toEqual([]);
	});

	test("refuses gateway-run web search on Mistral", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await harness.setProjectMode("api-keys");
		await db.insert(tables.providerKey).values({
			id: "eu-mistral-search-key-id",
			...encryptProviderKeyForStorage(
				"mistral-search-token",
				"eu-mistral-search-key-id",
				"org-id",
			),
			provider: "mistral",
			organizationId: "org-id",
		});
		const res = await chat("mistral/mistral-small-2603", {
			tools: [{ type: "web_search" }],
		});
		expect(res.status).toBe(400);
		const json = (await res.json()) as ErrorBody;
		expect(json.error.code).toBe("endpoint_not_available_in_region");
		expect(upstreamUrls).toEqual([]);
	});

	test("routes /v1/messages only to the EU deployment", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		await addBedrockKey({ aws_bedrock_region: "eu" });
		const res = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify({
				model: "claude-opus-5-5",
				max_tokens: 64,
				messages: [{ role: "user", content: "Sag hallo" }],
			}),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");
		expect(upstreamUrls).toHaveLength(1);
		expect(new URL(upstreamUrls[0]).hostname).toMatch(
			/^bedrock-runtime\.eu-(central|north|west)-\d\.amazonaws\.com$/,
		);
	});

	describe("DevPass", () => {
		beforeEach(async () => {
			await harness.setProjectMode("credits");
			await harness.setDevPlan({ devPlan: "pro" });
		});

		test.each(["hetzner", "mistral"])(
			"serves glm-5.3 on a DevPass plan from %s in the EU",
			async (provider) => {
				vi.stubEnv("GATEWAY_REGION", "eu");
				vi.stubEnv(
					provider === "hetzner"
						? "LLM_HETZNER_API_KEY"
						: "LLM_MISTRAL_API_KEY",
					"eu-managed-token",
				);
				const res = await chat("glm-5.3");
				expect(res.status).toBe(200);
				expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");
				expect(upstreamUrls).toHaveLength(1);
				expect(new URL(upstreamUrls[0]).hostname).toBe(
					provider === "hetzner" ? "inference.hetzner.com" : "api.mistral.ai",
				);

				const [log] = await waitForLogs(1);
				expect(log.usedProvider).toBe(provider);
				expect(log.gatewayRegion).toBe("eu");
				expect(log.inferenceLocation).toBe("eu");
				expect(log.messages).toBeNull();
				expect(log.content).toBeNull();
			},
		);

		test("serves Claude Code's /v1/messages from the Bedrock EU profile", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await cdb.insert(tables.providerKey).values({
				id: "eu-devpass-bedrock",
				provider: "aws-bedrock",
				...encryptProviderKeyForStorage(
					"bedrock-managed-key",
					"eu-devpass-bedrock",
					null,
				),
				managed: true,
				organizationId: null,
				config: {},
				sortOrder: 1,
			});
			const res = await app.request("/v1/messages", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-api-key": TOKEN,
				},
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					max_tokens: 64,
					messages: [{ role: "user", content: "Sag hallo" }],
				}),
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("x-llmgateway-data-region")).toBe("eu");
			expect(upstreamUrls).toHaveLength(1);
			expect(new URL(upstreamUrls[0]).hostname).toMatch(
				/^bedrock-runtime\.eu-(central|north|west)-\d\.amazonaws\.com$/,
			);
			expect(String(upstreamBodies[0].model)).toMatch(/^eu\.anthropic\./);
		});

		test("keeps DevPass routing rules on the EU endpoint", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			vi.stubEnv("LLM_HETZNER_API_KEY", "eu-managed-token");
			const res = await chat("hetzner/glm-5.3");
			expect(res.status).toBe(403);
			expect(upstreamUrls).toEqual([]);
		});

		test("rejects a coding model without an EU deployment", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			const res = await chat(NON_EU_CODING_MODEL);
			expect(res.status).toBe(400);
			const body = (await res.json()) as ErrorBody;
			expect(body.error.code).toBe("model_not_available_in_region");
			expect(upstreamUrls).toEqual([]);
		});
	});

	describe("platform-managed credentials", () => {
		// A primary credential that calls a non-EU proxy, as the US gateway may
		// use; EU mode has to skip it for its EU-capable sibling.
		const PROXY_CONFIG = { baseUrl: "https://llm-proxy.example.com" };
		function serviceAccountJson(): string {
			const { privateKey } = generateKeyPairSync("rsa", {
				modulusLength: 2048,
				privateKeyEncoding: { type: "pkcs8", format: "pem" },
				publicKeyEncoding: { type: "spki", format: "pem" },
			});
			return JSON.stringify({
				type: "service_account",
				project_id: "managed-project",
				client_email: "managed@managed-project.iam.gserviceaccount.test",
				private_key: privateKey,
			});
		}

		async function addManagedKey(
			provider: string,
			token: string,
			config: Record<string, string>,
			sortOrder = 1,
		) {
			const id = `eu-managed-${provider}-${sortOrder}`;
			await harness.setProjectMode("credits");
			await cdb.insert(tables.providerKey).values({
				id,
				provider,
				...encryptProviderKeyForStorage(token, id, null),
				managed: true,
				organizationId: null,
				config,
				sortOrder,
			});
		}

		async function addManagedKeys(provider: string, token: string) {
			await addManagedKey(provider, token, PROXY_CONFIG, 0);
			await addManagedKey(
				provider,
				token,
				provider === "aws-bedrock" ? {} : { project: "managed-project" },
			);
		}

		test.each(["gemini-3.5-flash", "google-vertex/gemini-3.5-flash:eu"])(
			"serves %s from the Vertex EU multi-region",
			async (model) => {
				vi.stubEnv("GATEWAY_REGION", "eu");
				await addManagedKeys("google-vertex", "vertex-managed-key");
				const res = await chat(model);
				expect(res.status).toBe(200);
				expect(upstreamUrls).toHaveLength(1);
				const url = new URL(upstreamUrls[0]);
				expect(url.hostname).toBe("aiplatform.eu.rep.googleapis.com");
				expect(url.pathname).toContain("/locations/eu/");
			},
		);

		test.each(["claude-haiku-4-5", "vertex-anthropic/claude-haiku-4-5"])(
			"serves %s from Vertex europe-west1",
			async (model) => {
				vi.stubEnv("GATEWAY_REGION", "eu");
				await addManagedKeys("vertex-anthropic", serviceAccountJson());
				const res = await chat(model);
				expect(res.status).toBe(200);
				expect(upstreamUrls).toHaveLength(1);
				const url = new URL(upstreamUrls[0]);
				expect(url.hostname).toBe("europe-west1-aiplatform.googleapis.com");
				expect(url.pathname).toContain("/locations/europe-west1/");
			},
		);

		test.each([
			"aws-bedrock/claude-haiku-4-5:eu",
			"aws-bedrock/claude-haiku-4-5",
		])("serves %s from the Bedrock eu profile", async (model) => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await addManagedKeys("aws-bedrock", "bedrock-managed-key");
			const res = await chat(model);
			expect(res.status).toBe(200);
			expect(upstreamUrls).toHaveLength(1);
			expect(new URL(upstreamUrls[0]).hostname).toMatch(
				/^bedrock-runtime\.eu-(central|north|west)-\d\.amazonaws\.com$/,
			);
			expect(String(upstreamBodies[0].model)).toMatch(/^eu\.anthropic\./);
		});

		test.each([
			// Control: outside EU mode the first credential, on the US host, wins.
			["us", "https://api.us.mistral.ai", "mistral-us-managed"],
			["eu", "https://api.mistral.ai", "mistral-eu-managed"],
		])(
			"picks the managed Mistral credential on %s mode",
			async (region, host, token) => {
				vi.stubEnv("GATEWAY_REGION", region);
				await addManagedKey(
					"mistral",
					"mistral-us-managed",
					{ baseUrl: "https://api.us.mistral.ai" },
					0,
				);
				await addManagedKey("mistral", "mistral-eu-managed", {});
				const res = await chat("mistral/mistral-small-2603");
				expect(res.status).toBe(200);
				expect(upstreamUrls).toEqual([`${host}/v1/chat/completions`]);
				expect(upstreamAuthorizations).toEqual([`Bearer ${token}`]);
			},
		);

		test("never calls a managed credential's non-EU base URL", async () => {
			vi.stubEnv("GATEWAY_REGION", "eu");
			await addManagedKey("google-vertex", "vertex-managed-key", PROXY_CONFIG);
			const res = await chat("google-vertex/gemini-3.5-flash:eu");
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(upstreamUrls).toEqual([]);
		});
	});
});
