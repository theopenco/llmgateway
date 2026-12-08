import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const TOKEN = "eu-mode-token";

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
				const hetzner = hostname === "inference.hetzner.com";
				if (!hetzner && !hostname.endsWith(".amazonaws.com")) {
					return await realFetch(input, init);
				}
				upstreamUrls.push(url);
				upstreamBodies.push(
					JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
				);
				upstreamAuthorizations.push(
					new Headers(init?.headers).get("authorization"),
				);
				if (hetzner) {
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
});
