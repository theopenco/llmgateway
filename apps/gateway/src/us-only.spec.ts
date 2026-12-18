import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	assertGatewayRegionConfig,
	encryptProviderKeyForStorage,
	isEuGatewayMode,
	UsResidencyError,
} from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { assertRegionalGatewayInfraConfig } from "./lib/eu-mode.js";
import { fetchProvider } from "./lib/fetch-provider.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const regionHeader = "x-llmgateway-data-region";
const token = "us-only-test-token";
const headers = {
	Authorization: `Bearer ${token}`,
	"Content-Type": "application/json",
};
const modelId = "claude-haiku-4-5";
const pinned = `aws-bedrock/${modelId}:us`;
const usUrl =
	"https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages";
const usModel = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const messages = [{ role: "user", content: "Say hello" }];

function post(path: string, body: object) {
	return app.request(path, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

function chat(model: string, extra: Record<string, unknown> = {}) {
	return post("/v1/chat/completions", { model, messages, ...extra });
}

const infra = {
	GATEWAY_REGION: "us-only",
	NODE_ENV: "production",
	REDIS_HOST: "cache",
	STORAGE_REDIS_HOST: "storage",
	LLM_CONTENT_FILTER_INTERNAL_URL:
		"http://classifier.default.svc.cluster.local",
};

test("US-only startup rejects ambiguous regions, cross-boundary overrides and remote classifiers", () => {
	expect(() => assertGatewayRegionConfig(infra)).not.toThrow();
	expect(() => assertRegionalGatewayInfraConfig(infra)).not.toThrow();
	for (const config of [
		{ GATEWAY_REGION: "us_only" },
		{ LLM_AWS_BEDROCK_REGION: "us.,global." },
		{ LLM_AWS_MANTLE_REGION: "eu-west-1" },
		{ LLM_AWS_BEDROCK_BASE_URL: "https://proxy.example.com" },
	]) {
		expect(() => assertGatewayRegionConfig({ ...infra, ...config })).toThrow(
			/GATEWAY_REGION/,
		);
	}
	expect(() =>
		assertRegionalGatewayInfraConfig({
			...infra,
			LLM_CONTENT_FILTER_INTERNAL_URL: "https://classifier.example.com",
		}),
	).toThrow(/in-cluster/);
	expect(() =>
		assertRegionalGatewayInfraConfig({
			...infra,
			LLM_CONTENT_FILTER_METHOD: "openai",
		}),
	).toThrow(/METHOD/);
});

describe("US-only inference", () => {
	const harness = createGatewayApiTestHarness();
	let attempts: { url: string; model: string }[];
	let failures: number;
	beforeEach(async () => {
		vi.stubEnv("GATEWAY_REGION", "us-only");
		attempts = [];
		failures = 0;
		vi.stubGlobal(
			"fetch",
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = input instanceof Request ? input.url : String(input);
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					model: string;
				};
				attempts.push({ url, model: body.model });
				if (attempts.length <= failures) {
					return Response.json(
						{ error: { type: "api_error", message: "Upstream unavailable" } },
						{ status: 500 },
					);
				}
				if (url.endsWith("/chat/completions")) {
					return Response.json({
						id: "chatcmpl-us",
						object: "chat.completion",
						created: 1765200000,
						model: body.model,
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "Hello" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
					});
				}
				return Response.json({
					id: "msg_us",
					type: "message",
					role: "assistant",
					model: modelId,
					content: [{ type: "text", text: "Hello" }],
					stop_reason: "end_turn",
					usage: {
						input_tokens: 9,
						output_tokens: 4,
						cache_creation_input_tokens: 0,
						cache_read_input_tokens: 0,
					},
				});
			},
		);
		await db.insert(tables.apiKey).values({
			id: "us-test-key",
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "US-only test",
			createdBy: "user-id",
		});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	async function customerKey(
		provider: string,
		options: Record<string, string>,
		baseUrl?: string,
	) {
		await harness.setProjectMode("api-keys");
		const id = `us-${provider}`;
		await cdb.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage(`test-${provider}`, id, "org-id"),
			organizationId: "org-id",
			provider,
			options,
			baseUrl,
			name: provider === "custom" ? "my-custom" : null,
		});
	}

	async function managedKey(
		provider: string,
		sortOrder: number,
		config: Record<string, string> = {},
	) {
		const id = `us-managed-${provider}-${sortOrder}`;
		await cdb.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage(`test-${id}`, id, null),
			organizationId: null,
			managed: true,
			provider,
			sortOrder,
			config,
		});
	}

	test("does not publish unrestricted API discovery on a US-only gateway", async () => {
		for (const path of ["/json", "/openapi.json", "/docs"]) {
			const res = await app.request(path);
			expect(res.status, path).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "endpoint_not_available_in_region" },
			});
		}
	});

	test("routes a profile-less Bedrock US alias to the concrete Mantle deployment", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		const res = await chat("aws-bedrock/grok-4-3:us");
		expect(res.status, await res.text()).toBe(200);
		expect(attempts).toEqual([
			{
				url: "https://bedrock-mantle.us-west-2.api.aws/openai/v1/chat/completions",
				model: "xai.grok-4.3",
			},
		]);
		await expect(
			fetchProvider(
				"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
				{ method: "POST", body: JSON.stringify({ model: "us.xai.grok-4.3" }) },
			),
		).rejects.toBeInstanceOf(UsResidencyError);
		expect(attempts).toHaveLength(1);
	});

	test("AI SDK v4 sends one request to the pinned US deployment", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		const res = await app.request("/v4/ai/language-model", {
			method: "POST",
			headers: {
				...headers,
				"ai-language-model-id": pinned,
				"ai-language-model-specification-version": "4",
			},
			body: JSON.stringify({
				prompt: [
					{ role: "user", content: [{ type: "text", text: "Say hello" }] },
				],
			}),
		});
		expect(res.status, await res.text()).toBe(200);
		expect(res.headers.get(regionHeader)).toBe("us");
		expect(attempts).toEqual([{ url: usUrl, model: usModel }]);
	});

	test("BYOK with retention configured needs no storage credit in US-only mode", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		await cdb
			.update(tables.organization)
			.set({ credits: "0", retentionLevel: "retain" })
			.where(eq(tables.organization.id, "org-id"));
		const res = await chat(pinned);
		const body = await res.json();
		expect(res.status, JSON.stringify(body)).toBe(200);
		expect(body).toHaveProperty("usage.cost_details");
		expect(body).not.toHaveProperty("usage.cost_details.data_storage_cost");
		expect((await waitForLogs())[0]).toMatchObject({
			dataStorageCost: "0",
			messages: null,
			content: null,
		});
	});

	test.each([undefined, "us"])(
		"legacy %s remains unrestricted on the very same host",
		async (region) => {
			vi.stubEnv("GATEWAY_REGION", region);
			await customerKey("aws-bedrock", { aws_bedrock_region: "global" });
			const res = await chat(`aws-bedrock/${modelId}:global`);
			expect(res.status, await res.text()).toBe(200);
			expect(res.headers.get(regionHeader)).toBeNull();
			expect(attempts).toEqual([
				{ url: usUrl, model: usModel.replace("us.", "global.") },
			]);
			expect((await waitForLogs())[0].gatewayRegion).toBeNull();
		},
	);

	test.each([modelId, pinned, "auto"])(
		"routes %s via the US profile, preserves usage and strips payloads",
		async (model) => {
			expect(isEuGatewayMode()).toBe(false);
			await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
			const res = await chat(model);
			expect(res.status, await res.text()).toBe(200);
			expect(res.headers.get(regionHeader)).toBe("us");
			expect(attempts).toHaveLength(1);
			expect(attempts[0].url).toBe(usUrl);
			expect(attempts[0].model).toMatch(/^us\.anthropic\./);
			const [log] = await waitForLogs();
			expect(log).toMatchObject({
				gatewayRegion: "us",
				inferenceLocation: "us",
				messages: null,
				content: null,
				promptTokens: "9",
				completionTokens: "4",
			});
		},
	);

	test("supports a concrete US deployment without a profile", async () => {
		await customerKey("aws-mantle", { aws_mantle_region: "us-east-1" });
		const res = await chat("aws-mantle/gpt-oss-120b:us-east-1");
		expect(res.status, await res.text()).toBe(200);
		expect(attempts).toEqual([
			{
				url: "https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions",
				model: "openai.gpt-oss-120b",
			},
		]);
	});

	test("Messages and stateless Responses re-enter restricted chat", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		const anthropic = await post("/v1/messages", {
			model: modelId,
			messages,
			max_tokens: 64,
		});
		expect(anthropic.status, await anthropic.text()).toBe(200);
		const responses = await post("/v1/responses", {
			model: pinned,
			input: "Hi",
			store: false,
			tools: [
				{ type: "function", name: "greet", parameters: { type: "object" } },
			],
		});
		expect(responses.status, await responses.text()).toBe(200);
		expect(attempts).toEqual([
			{ url: usUrl, model: usModel },
			{ url: usUrl, model: usModel },
		]);
	});

	test("retries on US keys, skipping a managed proxy and non-resident siblings", async () => {
		await harness.setProjectMode("credits");
		await managedKey("aws-bedrock", 0, {
			baseUrl: "https://proxy.example.com",
		});
		await managedKey("aws-bedrock", 1);
		await managedKey("aws-bedrock", 2);
		await managedKey("anthropic", 3);
		failures = 1;
		const res = await chat(pinned);
		expect(res.status, await res.text()).toBe(200);
		expect(attempts).toEqual([
			{ url: usUrl, model: usModel },
			{ url: usUrl, model: usModel },
		]);
		const logs = await waitForLogs(2);
		expect(logs.map((log) => log.providerKeyId).sort()).toEqual([
			"us-managed-aws-bedrock-1",
			"us-managed-aws-bedrock-2",
		]);
	});

	test.each([false, true])(
		"exhaustion cannot fail over to global or third-party keys (stream=%s)",
		async (stream) => {
			await harness.setProjectMode("credits");
			await managedKey("aws-bedrock", 0);
			await managedKey("anthropic", 1);
			failures = Number.MAX_SAFE_INTEGER;
			const res = await chat(modelId, { stream });
			const result = await res.text();
			expect(res.status >= 400 || result.includes("error")).toBe(true);
			expect(attempts.length).toBeGreaterThan(0);
			for (const attempt of attempts) {
				expect(attempt).toEqual({ url: usUrl, model: usModel });
			}
		},
	);

	test("denies foreign and global pins, unknown providers, and custom targets", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		await customerKey(
			"custom",
			{},
			"https://bedrock-runtime.us-east-1.amazonaws.com",
		);
		for (const model of [
			"openai/gpt-4o-mini",
			"mistral/mistral-small-2603",
			`anthropic/${modelId}`,
			`aws-bedrock/${modelId}:global`,
			`aws-bedrock/${modelId}:eu`,
			`my-custom/${modelId}`,
		]) {
			const res = await chat(model);
			expect(res.status, model).toBe(400);
			expect(res.headers.get(regionHeader)).toBe("us");
			expect(await res.json(), model).toMatchObject({
				error: { code: "model_not_available_in_region" },
			});
		}
		expect(attempts).toEqual([]);
	});

	test.each(["eu.", "global.", "unknown."])(
		"rejects a BYOK profile override %s",
		async (prefix) => {
			await customerKey("aws-bedrock", {
				aws_bedrock_region: "us",
				aws_bedrock_region_prefix: prefix,
			});
			expect((await chat(pinned)).status).toBeGreaterThanOrEqual(400);
			expect(attempts).toEqual([]);
		},
	);

	test("keeps organization restrictions inside the regional boundary", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		await db
			.update(tables.organization)
			.set({
				providerCompliancePolicy: {
					enabled: true,
					allowedProviders: ["anthropic"],
				},
			})
			.where(eq(tables.organization.id, "org-id"));
		expect((await chat(pinned)).status).toBe(403);
		expect(attempts).toEqual([]);
	});

	test("rejects unsupported Responses tools before conversion or egress", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		for (const type of [
			"code_interpreter",
			"image_generation",
			"computer_use",
			"unknown",
		]) {
			const res = await post("/v1/responses", {
				model: pinned,
				input: "Hi",
				store: false,
				tools: [{ type: "function", name: "greet" }, { type }],
			});
			expect(res.status, type).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "invalid_request" },
			});
		}
		expect(attempts).toEqual([]);
	});

	test("rejects freeform registry tools but keeps namespaced function tools", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		const respond = (tools: unknown[]) =>
			post("/v1/responses", {
				model: pinned,
				store: false,
				input: [
					{ type: "additional_tools", tools },
					{ role: "user", content: "Hi" },
				],
			});
		for (const tools of [
			[{ type: "custom", name: "run" }],
			[
				{
					type: "namespace",
					name: "shell",
					tools: [{ type: "custom", name: "run" }],
				},
			],
		]) {
			const res = await respond(tools);
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "invalid_request" },
			});
		}
		expect(attempts).toEqual([]);
		const res = await respond([
			{
				type: "namespace",
				name: "shell",
				tools: [
					{ type: "function", name: "run", parameters: { type: "object" } },
				],
			},
		]);
		expect(res.status, await res.text()).toBe(200);
	});

	test("denies external tools, media, storage, history, and queued work without egress", async () => {
		await customerKey("aws-bedrock", { aws_bedrock_region: "us" });
		expect(
			(await chat(pinned, { tools: [{ type: "web_search" }] })).status,
		).toBe(400);
		expect(
			(
				await chat(pinned, {
					messages: [
						{
							role: "user",
							content: [
								{
									type: "image_url",
									image_url: { url: "https://media.example.com/fixture" },
								},
							],
						},
					],
				})
			).status,
		).toBe(400);
		const markup = await chat(pinned, {
			image_config: { markup: { image_url: "data:image/png;base64,AQID" } },
		});
		expect(markup.status).toBe(400);
		for (const options of [
			{ store: true },
			{ background: true },
			{ store: false, previous_response_id: "resp_previous" },
		]) {
			const res = await post("/v1/responses", {
				model: pinned,
				input: "Hi",
				...options,
			});
			expect(res.status).toBe(400);
		}
		expect(attempts).toEqual([]);
	});

	test("model and provider price summaries use the US deployment in both views", async () => {
		for (const mapped of [false, true]) {
			const res = await app.request(`/v1/models?mapped=${mapped}`);
			expect(res.status).toBe(200);
			const id = `${mapped ? "aws-bedrock/" : ""}claude-fable-5-2`;
			const pricing = { prompt: "8.8e-6", completion: "44e-6" };
			const { data } = (await res.json()) as { data: { id: string }[] };
			expect(data.filter((model) => model.id === id)).toMatchObject([
				{
					pricing,
					providers: [
						{
							providerId: "aws-bedrock",
							pricing,
							regions: [{ id: "us", pricing }],
						},
					],
				},
			]);
		}
	});

	test("public and mapped catalogues advertise only US deployments", async () => {
		for (const query of ["", "?mapped=true&include_restricted=true"]) {
			const res = await app.request(`/v1/models${query}`);
			expect(res.status).toBe(200);
			const json = (await res.json()) as {
				data: {
					providers: {
						inference_locations: string[];
						regions?: { inference_location: string }[];
					}[];
				}[];
			};
			expect(json.data.length).toBeGreaterThan(0);
			for (const { providers } of json.data) {
				expect(providers.length).toBeGreaterThan(0);
				for (const provider of providers) {
					expect(provider.inference_locations).toEqual(["us"]);
					expect(
						provider.regions?.every(
							(region) => region.inference_location === "us",
						),
					).toBe(true);
				}
			}
		}
	});

	test("refuses unknown wire profiles and destinations at the transport, even on a US host", async () => {
		for (const model of [
			undefined,
			3,
			"global.anthropic.example",
			"eu.anthropic.example",
			"unknown.model",
			"us.unknown.model",
			"arn:aws:bedrock:us-east-1:123:application-inference-profile/x",
		]) {
			await expect(
				fetchProvider(usUrl, {
					method: "POST",
					body: JSON.stringify({ model }),
				}),
			).rejects.toBeInstanceOf(UsResidencyError);
		}
		for (const url of [
			usUrl.replace("us-east-1", "eu-west-1"),
			usUrl.replace("us-east-1", "us-unknown-1"),
			usUrl.replace("https:", "http:"),
			`${usUrl}?model=global`,
			"https://bedrock-runtime.us-east-1.amazonaws.com/model/global.anthropic.example/converse",
		]) {
			await expect(
				fetchProvider(url, {
					method: "POST",
					body: JSON.stringify({ model: usModel }),
				}),
			).rejects.toBeInstanceOf(UsResidencyError);
		}
		expect(attempts).toEqual([]);
	});
});
