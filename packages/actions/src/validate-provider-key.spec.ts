import { afterEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";
import {
	models,
	providers,
	type ProviderModelMapping,
} from "@llmgateway/models";
import { getProviderModelKind } from "@llmgateway/shared";

import { probeProviderKeyModel } from "./probe-provider-key-model.js";
import { managedCredentialValidationOptions } from "./provider-key/managed.js";
import {
	getPinnedValidationModel,
	getValidationModel,
	getWebSearchValidationModel,
	pickCheapestRecentModel,
	validateProviderKey,
} from "./validate-provider-key.js";

describe("getPinnedValidationModel", () => {
	it("identifies each supported verification surface", () => {
		expect(getPinnedValidationModel("openai", "gpt-image-2")?.kind).toBe(
			"image",
		);
		expect(
			getPinnedValidationModel("openai", "text-embedding-3-small")?.kind,
		).toBe("embedding");
		expect(
			getPinnedValidationModel("mistral", "mistral-ocr-latest")?.kind,
		).toBe("ocr");
		expect(getPinnedValidationModel("typesafe", "jev-1.13.0")?.kind).toBe(
			"decision",
		);
		expect(getPinnedValidationModel("aws-bedrock", "rerank-v1")?.kind).toBe(
			"rerank",
		);
	});
});

describe("getValidationModel", () => {
	it("selects text models, falling back to decision models", () => {
		for (const provider of providers) {
			const selected = getValidationModel(provider.id);
			if (!selected) {
				continue;
			}
			expect(
				getPinnedValidationModel(provider.id, selected.modelId)?.kind,
				provider.id,
			).toBe(selected.kind);
			expect(["text", "decision"], provider.id).toContain(selected.kind);
		}
		expect(getValidationModel("typesafe")?.kind).toBe("decision");
	});

	it("never selects an OCR model for provider key validation", () => {
		// The OCR model has zero token prices, which would otherwise make it the
		// cheapest (first) candidate. It must be excluded so key validation calls
		// the chat-completions endpoint with a real chat model.
		const selected = getValidationModel("mistral");
		expect(selected).not.toBeNull();
		expect(selected?.modelId).not.toBe("mistral-ocr-latest");

		const selectedDef = models.find((m) => m.id === selected?.modelId);
		const usesOcr = selectedDef?.providers.some(
			(p) => p.providerId === "mistral" && (p as { ocr?: boolean }).ocr,
		);
		expect(usesOcr).toBeFalsy();
	});

	// Providers whose whole catalog is a single free preview model are unstable
	// by design. Filtering them out left no probe model, so saving a key for
	// such a provider failed with "No suitable validation model found".
	it("falls back to unstable models when a provider has no stable one", () => {
		for (const provider of providers) {
			const hasProbeableMapping = models.some((model) =>
				model.providers.some(
					(p) =>
						p.providerId === provider.id &&
						["text", "decision"].includes(
							getProviderModelKind(model, p) ?? "",
						) &&
						!(
							"deprecatedAt" in p &&
							p.deprecatedAt &&
							new Date() >= p.deprecatedAt
						) &&
						!(
							"deactivatedAt" in p &&
							p.deactivatedAt &&
							new Date() >= p.deactivatedAt
						),
				),
			);
			if (hasProbeableMapping) {
				expect(getValidationModel(provider.id), provider.id).not.toBeNull();
			}
		}
	});

	it("selects a model from the newer half of the provider's text releases", () => {
		const now = new Date();
		const selected = getValidationModel("openai");
		expect(selected).not.toBeNull();

		const selectedDef = models.find((m) => m.id === selected?.modelId);
		const releasedAt =
			selectedDef && "releasedAt" in selectedDef
				? (selectedDef.releasedAt as Date | undefined)
				: undefined;
		expect(releasedAt).toBeDefined();

		const datedReleases = models
			.filter((m) => "releasedAt" in m && m.releasedAt !== undefined)
			.filter((m) =>
				m.providers.some(
					(p) =>
						p.providerId === "openai" &&
						getProviderModelKind(m, p) === "text" &&
						!("deprecatedAt" in p && p.deprecatedAt && now >= p.deprecatedAt) &&
						!(
							"deactivatedAt" in p &&
							p.deactivatedAt &&
							now >= p.deactivatedAt
						),
				),
			)
			.map((m) => (m.releasedAt as Date).getTime());
		const olderOrSame = datedReleases.filter(
			(t) => t <= releasedAt!.getTime(),
		).length;
		// The pick must not be in the older half of the catalog
		expect(olderOrSame * 2).toBeGreaterThanOrEqual(datedReleases.length);
	});
});

describe("pickCheapestRecentModel", () => {
	it("returns undefined for an empty list", () => {
		expect(pickCheapestRecentModel([])).toBeUndefined();
	});

	it("picks the cheapest recent model over a cheaper outdated one", () => {
		const picked = pickCheapestRecentModel([
			{ id: "old-cheap", price: 0.1, releasedAt: new Date("2024-01-01") },
			{ id: "older", price: 0.5, releasedAt: new Date("2023-06-01") },
			{ id: "new-cheap", price: 0.3, releasedAt: new Date("2025-05-01") },
			{ id: "new-pricey", price: 2, releasedAt: new Date("2025-06-01") },
		]);
		expect(picked?.id).toBe("new-cheap");
	});

	it("falls back to the cheapest model when release dates are unknown", () => {
		const picked = pickCheapestRecentModel([
			{ id: "pricey", price: 2 },
			{ id: "cheap", price: 0.1 },
		]);
		expect(picked?.id).toBe("cheap");
	});

	it("ignores undated models when dated candidates exist", () => {
		const picked = pickCheapestRecentModel([
			{ id: "undated-cheap", price: 0.01 },
			{ id: "new", price: 1, releasedAt: new Date("2025-05-01") },
			{ id: "old", price: 0.5, releasedAt: new Date("2023-01-01") },
		]);
		expect(picked?.id).toBe("new");
	});
});

describe("validateProviderKey error reporting", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function mockUpstream(status: number, body: unknown) {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(body), {
				status,
				headers: { "Content-Type": "application/json" },
			}),
		);
	}

	// A provider can answer 401 for a perfectly valid key that simply lacks
	// entitlement to the validation model (AWS Bedrock does exactly this). The
	// reason must reach the caller instead of being flattened into a generic
	// "invalid API key", which sends users chasing the wrong problem.
	it("forwards the upstream message on a 401", async () => {
		const message =
			"openai.gpt-5.6-luna is not available for this account. You can explore other available models on Amazon Bedrock.";
		mockUpstream(401, { error: { message } });

		const result = await validateProviderKey(
			"aws-mantle",
			"ABSKtest",
			undefined,
			false,
		);

		expect(result.valid).toBe(false);
		expect(result.statusCode).toBe(401);
		expect(result.error).toBe(message);
	});

	it("still forwards the upstream message on non-401 failures", async () => {
		mockUpstream(429, { error: { message: "Rate limit exceeded" } });

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
		);

		expect(result.valid).toBe(false);
		expect(result.statusCode).toBe(429);
		expect(result.error).toBe("Rate limit exceeded");
	});

	// An Azure resource name that does not resolve is bad tenant input, not a
	// gateway fault: it used to surface as a bare "fetch failed" and page us via
	// an error-level log. It must read as an unreachable endpoint and log at warn.
	it("explains a connectivity failure instead of 'fetch failed'", async () => {
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new TypeError("fetch failed", {
				cause: Object.assign(
					new Error("getaddrinfo ENOTFOUND api.openai.com"),
					{ code: "ENOTFOUND" },
				),
			}),
		);

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
		);

		expect(result.valid).toBe(false);
		expect(result.unreachable).toBe(true);
		expect(result.error).toContain("api.openai.com");
		expect(result.error).not.toBe("fetch failed");
		expect(errorSpy).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalled();
	});

	it("returns malformed key settings at warn level without calling upstream", async () => {
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const result = await validateProviderKey(
			"cloudflare",
			"cf-test",
			undefined,
			false,
			{ cloudflare_account_id: "not-an-account-id" },
		);

		expect(result.valid).toBe(false);
		expect(result.error).toContain("Cloudflare account ID is invalid");
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalled();
	});

	it("reads only the start of an error that never ends", async () => {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			pull: (controller) => controller.enqueue(new Uint8Array(65_536)),
			cancel,
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(body, { status: 401, statusText: "Unauthorized" }),
		);
		const result = await validateProviderKey("openai", "sk-test");
		expect(result).toMatchObject({
			valid: false,
			error: expect.stringContaining("401 Unauthorized"),
		});
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("falls back to status text when the body carries no message", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("not json", { status: 401, statusText: "Unauthorized" }),
		);

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
		);

		expect(result.valid).toBe(false);
		expect(result.error).toBe("401 Unauthorized");
	});
});

describe("validateProviderKey model-specific probes", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function mockSuccess() {
		return vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response("{}", { status: 200 }));
	}

	it("uses the embeddings endpoint for an embedding model", async () => {
		const fetchMock = mockSuccess();
		const abortController = new AbortController();

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			"https://api.openai.com////",
			false,
			undefined,
			"text-embedding-3-small",
			abortController.signal,
		);

		expect(result.valid).toBe(true);
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://api.openai.com/v1/embeddings",
		);
		expect(fetchMock.mock.calls[0][1]?.signal).toBe(abortController.signal);
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
			input: "Hello",
			model: "text-embedding-3-small",
		});
	});

	it.each([
		{
			name: "resource",
			baseUrl: undefined,
			options: { azure_resource: "my-resource" },
			expected: "https://my-resource.openai.azure.com/openai/v1/embeddings",
		},
		{
			name: "managed base URL over resource",
			baseUrl: undefined,
			options: {
				env_config: {
					baseUrl: "https://proxy.example.com/",
					resource: "my-resource",
				},
			},
			expected: "https://proxy.example.com/openai/v1/embeddings",
		},
		{
			name: "key base URL over resource",
			baseUrl: "https://byok.example.com",
			options: { azure_resource: "my-resource" },
			expected: "https://byok.example.com/openai/v1/embeddings",
		},
	])(
		"probes Azure embeddings on the v1 API from the $name",
		async ({ baseUrl, options, expected }) => {
			const fetchMock = mockSuccess();

			const result = await validateProviderKey(
				"azure",
				"azure-test",
				baseUrl,
				false,
				options,
				"text-embedding-3-small",
			);

			expect(result.valid).toBe(true);
			expect(fetchMock.mock.calls[0][0]).toBe(expected);
		},
	);

	it("probes an explicit OpenAI-compatible custom model", async () => {
		const fetchMock = mockSuccess();
		const abortController = new AbortController();

		const result = await validateProviderKey(
			"custom",
			"custom-token",
			"https://carrier.example.com",
			false,
			undefined,
			"upstream-chat-v1",
			abortController.signal,
		);

		expect(result).toEqual({ valid: true, model: "upstream-chat-v1" });
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://carrier.example.com/v1/chat/completions",
		);
		expect(fetchMock.mock.calls[0][1]).toMatchObject({
			signal: abortController.signal,
			headers: expect.objectContaining({
				Authorization: "Bearer custom-token",
			}),
		});
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
			model: "upstream-chat-v1",
		});
	});

	it("cancels a successful response body", async () => {
		const response = new Response("generated output", { status: 200 });
		const cancel = vi.spyOn(response.body!, "cancel");
		vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
			undefined,
			"gpt-image-2",
		);

		expect(result.valid).toBe(true);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("keeps a successful probe valid when body cancellation fails", async () => {
		const response = new Response("generated output", { status: 200 });
		vi.spyOn(response.body!, "cancel").mockRejectedValue(
			new Error("cleanup failed"),
		);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
			undefined,
			"gpt-image-2",
		);

		expect(result).toEqual({ valid: true, model: "gpt-image-2" });
		expect(warn).toHaveBeenCalledWith(
			"Could not cancel provider key validation response body",
			expect.objectContaining({ error: "cleanup failed" }),
		);
	});

	it("probes a decision-only provider via System One", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey("typesafe", "ts-test");

		expect(result).toEqual({ valid: true, model: "jev-1.16.0" });
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://api.typesafe.ai/v1/systemone",
		);
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
			model: "jev-1.16.0",
			state: "Hello",
			questions: {
				greeting: { type: "noul", instructions: "Is this a greeting?" },
			},
		});
	});

	it("probes a key restricted to Clef on its Cloudflare account", async () => {
		const fetchMock = mockSuccess();
		const accountId = "0123456789abcdef".repeat(2);

		const result = await validateProviderKey(
			"cloudflare",
			"cf-test",
			undefined,
			false,
			{ cloudflare_account_id: accountId },
			"clef-2",
		);

		expect(result).toEqual({ valid: true, model: "clef-2" });
		expect(fetchMock.mock.calls[0][0]).toBe(
			`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/clef-2`,
		);
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
			model: "clef-2",
			state: "Hello",
			questions: {
				greeting: { type: "noul", instructions: "Is this a greeting?" },
			},
		});
	});

	it("validates a key restricted to Gemini Decision with a native authenticated predicate", async () => {
		const fetchMock = mockSuccess();
		const token = crypto.randomUUID();
		const result = await validateProviderKey(
			"google-ai-studio",
			token,
			undefined,
			false,
			undefined,
			"gemini-decision-2",
		);
		expect(result).toEqual({ valid: true, model: "gemini-decision-2" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/decisions",
		);
		expect(new Headers(init?.headers).get("x-goog-api-key") === token).toBe(
			true,
		);
		expect(init?.redirect).toBe("error");
		expect(JSON.parse(String(init?.body))).toEqual({
			model: "gemini-decision-2",
			input: "Hello",
			questions: {
				greeting: { type: "noul", instructions: "Is this a greeting?" },
			},
		});
	});

	it("probes an OpenAI decision model via the Decisions API", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
			undefined,
			"gpt-6-luna-decisions",
		);

		expect(result).toEqual({ valid: true, model: "gpt-6-luna-decisions" });
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://api.openai.com/v1/decisions",
		);
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
			model: "gpt-6-luna",
			input: "Hello",
			questions: [
				{
					type: "predicate",
					name: "greeting",
					instructions: "Is this a greeting?",
				},
			],
		});
	});

	it("probes Microsoft-Decision-1.1 on the Azure resource's Foundry host", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey(
			"azure",
			"azure-test",
			undefined,
			false,
			{ azure_resource: "my-resource" },
			"microsoft-decision-1.1",
		);

		expect(result).toEqual({ valid: true, model: "microsoft-decision-1.1" });
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://my-resource.services.ai.azure.com/providers/microsoft/v1/systemone",
		);
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
			model: "Decision-1.1",
			state: "Hello",
			questions: {
				greeting: { type: "noul", instructions: "Is this a greeting?" },
			},
		});
	});

	it("sends a minimal inline image to the OCR endpoint", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey(
			"mistral",
			"mistral-test",
			undefined,
			false,
			undefined,
			"mistral-ocr-latest",
		);

		expect(result.valid).toBe(true);
		expect(fetchMock.mock.calls[0][0]).toBe("https://api.mistral.ai/v1/ocr");
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body.document.type).toBe("image_url");
		expect(body.document.image_url).toMatch(/^data:image\/png;base64,/);
		expect(body.include_image_base64).toBe(false);
	});

	it("uses the lowest configured image size and quality", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey(
			"openai",
			"sk-test",
			undefined,
			false,
			undefined,
			"gpt-image-2",
		);

		expect(result.valid).toBe(true);
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://api.openai.com/v1/images/generations",
		);
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
			model: "gpt-image-2",
			size: "1024x1024",
			quality: "low",
			n: 1,
		});
	});

	it("keeps unsupported size controls off legacy Grok image probes", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey(
			"xai",
			"xai-test",
			undefined,
			false,
			undefined,
			"grok-imagine-image",
		);

		expect(result.valid).toBe(true);
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body).not.toHaveProperty("resolution");
		expect(body.n).toBe(1);
	});

	it("enables low-resolution image output for a Gemini image model", async () => {
		const fetchMock = mockSuccess();

		const result = await validateProviderKey(
			"google-ai-studio",
			"google-test",
			undefined,
			false,
			undefined,
			"gemini-3.1-flash-image",
		);

		expect(result.valid).toBe(true);
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body.generationConfig.responseModalities).toEqual(["TEXT", "IMAGE"]);
		expect(body.generationConfig.imageConfig.imageSize).toBe("512");
	});

	it("includes a reference image for image-edit mappings", async () => {
		const fetchMock = mockSuccess();

		// Alibaba retired its last image-edit mappings on 2026-10-10; pin the
		// clock before that so the probe shape stays covered.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
		let result: Awaited<ReturnType<typeof validateProviderKey>>;
		try {
			result = await validateProviderKey(
				"alibaba",
				"alibaba-test",
				undefined,
				false,
				{ env_config: { region: "singapore" } },
				"qwen-image-edit-plus",
			);
		} finally {
			vi.useRealTimers();
		}

		expect(result.valid).toBe(true);
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body.input.messages[0].content[0].image).toMatch(
			/^data:image\/png;base64,/,
		);
		expect(body.parameters.size).toBe("1024*1024");
	});

	it.each([undefined, "global", "eu"] as const)(
		"probes Titan embeddings in the model's region for a key in region %s",
		async (region) => {
			const fetchMock = mockSuccess();

			const result = await validateProviderKey(
				"aws-bedrock",
				"test-token",
				undefined,
				false,
				region ? { aws_bedrock_region: region } : undefined,
				"titan-embed-text-v2",
			);

			expect(result.valid).toBe(true);
			expect(fetchMock.mock.calls[0][0]).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-embed-text-v2:0/invoke",
			);
			expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
				inputText: "Hello",
			});
		},
	);

	it("constructs probes for every active image, OCR, embedding, and decision mapping", async () => {
		const fetchMock = mockSuccess();
		const supportedKinds = new Set(["image", "ocr", "embedding", "decision"]);
		const seen = new Set<string>();

		for (const model of models) {
			for (const mapping of model.providers) {
				if (
					"deactivatedAt" in mapping &&
					mapping.deactivatedAt &&
					new Date() >= mapping.deactivatedAt
				) {
					continue;
				}
				const kind = getProviderModelKind(model, mapping);
				const key = `${mapping.providerId}/${model.id}`;
				if (!kind || !supportedKinds.has(kind) || seen.has(key)) {
					continue;
				}
				seen.add(key);

				const result = await validateProviderKey(
					mapping.providerId,
					"test-token",
					undefined,
					false,
					{
						env_config: {
							baseUrl: "https://validation.example.com",
							...(mapping.providerId === "alibaba"
								? { region: "singapore" }
								: {}),
							...(mapping.providerId === "google-vertex" ||
							mapping.providerId === "quartz"
								? { project: "test-project", region: "global" }
								: {}),
						},
					},
					model.id,
				);

				expect(result, key).toMatchObject({ valid: true, model: model.id });
			}
		}

		expect(seen.size).toBeGreaterThan(0);
		expect(fetchMock).toHaveBeenCalledTimes(seen.size);
	});
});

describe("rerank model probe", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const query = "What is the capital of France?";
	const documents = [
		"Berlin is the capital of Germany.",
		"Paris is the capital of France.",
	];
	const ranking = {
		results: [
			{ index: 1, relevance_score: 0.9 },
			{ index: 0, relevance_score: 0 },
		],
	};
	const mockAnswer = (body: string, status = 200) =>
		vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(body, { status }));

	it.each([
		{
			provider: "aws-bedrock" as const,
			model: "rerank-v1",
			answer: ranking,
			url: "https://bedrock-runtime.us-west-2.amazonaws.com/model/amazon.rerank-v1:0/invoke",
			body: { query, documents },
		},
		{
			provider: "cohere" as const,
			model: "rerank-v5.0-fast",
			answer: ranking,
			url: "https://api.cohere.com/v1/rerank",
			body: { model: "rerank-v5.0-fast", query, documents },
		},
		{
			provider: "deepinfra" as const,
			model: "nemotron-3.5-rerank-8b",
			answer: { scores: [-4.2, 3.1] },
			url: "https://api.deepinfra.com/v1/inference/nvidia/Nemotron-3.5-Rerank-8B-BF16",
			body: { queries: [query], documents },
		},
		{
			provider: "prime-intellect" as const,
			model: "qwen3-reranker-8b",
			answer: ranking,
			url: "https://api.pinference.ai/api/v1/rerank",
			body: { model: "qwen/qwen3-reranker-8b", query, documents },
		},
	])(
		"passes $provider when it ranks every document",
		async ({ provider, model, answer, url, body }) => {
			const fetchMock = mockAnswer(JSON.stringify(answer));

			expect(
				await probeProviderKeyModel({
					provider,
					token: "test-token",
					modelId: model,
				}),
			).toEqual({
				model,
				inCatalog: true,
				valid: true,
				statusCode: undefined,
				error: undefined,
			});
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [calledUrl, init] = fetchMock.mock.calls[0];
			expect(calledUrl).toBe(url);
			expect(JSON.parse(String(init?.body))).toEqual(body);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer test-token",
			);
		},
	);

	it("probes the model's own region for a Bedrock key in another region", async () => {
		const fetchMock = mockAnswer(JSON.stringify(ranking));

		await probeProviderKeyModel({
			provider: "aws-bedrock",
			token: "test-token",
			modelId: "rerank-v1",
			validationOptions: { aws_bedrock_region: "eu" },
		});

		expect(fetchMock.mock.calls[0][0]).toContain("bedrock-runtime.us-west-2.");
	});

	it.each([
		["an empty body", "aws-bedrock", "rerank-v1", ""],
		["no results", "aws-bedrock", "rerank-v1", "{}"],
		[
			"a missing document",
			"aws-bedrock",
			"rerank-v1",
			JSON.stringify({ results: ranking.results.slice(1) }),
		],
		[
			"a repeated document",
			"aws-bedrock",
			"rerank-v1",
			JSON.stringify({ results: [ranking.results[0], ranking.results[0]] }),
		],
		[
			"every document plus a repeated one",
			"aws-bedrock",
			"rerank-v1",
			JSON.stringify({ results: [...ranking.results, ranking.results[0]] }),
		],
		[
			"a score that is no number",
			"deepinfra",
			"qwen3-reranker-8b",
			JSON.stringify({ scores: [null, 1] }),
		],
		[
			"a missing score",
			"aws-bedrock",
			"rerank-v1",
			JSON.stringify({ results: [{ index: 0 }, { index: 1 }] }),
		],
		[
			"too few scores",
			"deepinfra",
			"qwen3-reranker-8b",
			JSON.stringify({ scores: [0.5] }),
		],
	])("fails on %s", async (_name, provider, modelId, body) => {
		mockAnswer(body);

		expect(
			await probeProviderKeyModel({ provider, token: "test-token", modelId }),
		).toMatchObject({
			valid: false,
			statusCode: 200,
			error: "The provider answered without a valid ranking",
		});
	});

	it.each([
		["aws-bedrock", "rerank-v1", "model/amazon.rerank-v1:0/invoke"],
		["deepinfra", "qwen3-reranker-4b", "v1/inference/Qwen/Qwen3-Reranker-4B"],
		["cohere", "rerank-v5.0-pro", "v1/rerank"],
	])("probes %s at the key's own base URL", async (provider, modelId, path) => {
		const fetchMock = mockAnswer(JSON.stringify(ranking));

		await probeProviderKeyModel({
			provider,
			token: "test-token",
			modelId,
			validationOptions: {
				env_config: { baseUrl: "https://rerank.example.com/base/" },
			},
		});

		expect(fetchMock.mock.calls[0][0]).toBe(
			`https://rerank.example.com/base/${path}`,
		);
	});

	it("tries once and logs neither the key nor the answer", async () => {
		const logs = (["debug", "info", "warn", "error"] as const).map((level) =>
			vi.spyOn(logger, level).mockImplementation(() => {}),
		);
		const fetchMock = mockAnswer('{"results":"answer for secret-test-token"}');

		await probeProviderKeyModel({
			provider: "cohere",
			token: "secret-test-token",
			modelId: "rerank-v5.0-pro",
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
		expect(logged).toContain("no valid ranking");
		expect(logged).not.toContain("secret-test-token");
		expect(logged).not.toContain("answer for");
	});

	it("reports a probe that ran out of time as failed", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async (_url, init) =>
				await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason as Error),
					);
				}),
		);

		const result = await probeProviderKeyModel({
			provider: "aws-bedrock",
			token: "test-token",
			modelId: "rerank-v1",
			abortSignal: AbortSignal.timeout(10),
		});

		expect(result).toMatchObject({ inCatalog: true, valid: false });
		expect(result.error).toMatch(/time|answer/i);
	});

	it("reports the provider's own error, without the key", async () => {
		mockAnswer(
			JSON.stringify({ message: "Key secret-test-token has no access" }),
			403,
		);

		const result = await probeProviderKeyModel({
			provider: "aws-bedrock",
			token: "secret-test-token",
			modelId: "rerank-v1",
		});

		expect(result).toMatchObject({ valid: false, statusCode: 403 });
		expect(result.error).toContain("has no access");
		expect(result.error).not.toContain("secret-test-token");
	});

	it("probes every active rerank mapping", async () => {
		mockAnswer(JSON.stringify({ ...ranking, scores: [0, 0.9] }));
		const probed: string[] = [];

		for (const model of models) {
			for (const mapping of model.providers as readonly ProviderModelMapping[]) {
				if (
					!mapping.rerank ||
					(mapping.deactivatedAt && new Date() >= mapping.deactivatedAt)
				) {
					continue;
				}
				const key = `${mapping.providerId}/${model.id}`;
				const result = await probeProviderKeyModel({
					provider: mapping.providerId,
					token: "test-token",
					modelId: model.id,
				});
				expect(result, key).toMatchObject({ valid: true });
				probed.push(key);
			}
		}

		expect(probed.length).toBeGreaterThan(0);
	});
});

describe("validateProviderKey region resolution", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Covers the whole BYOK chain rather than just the endpoint helper: the
	// region stored on the provider key must reach the Mantle URL. Region-aware
	// providers resolve it from regionConfig.optionsKey, so a break anywhere
	// between the stored option and the request would silently send traffic to
	// the default region.
	it.each([
		{ region: "us-east-1" as const },
		{ region: "us-east-2" as const },
		{ region: "us-west-2" as const },
	])(
		"sends validation to $region when the provider key selects it",
		async ({ region }) => {
			const fetchMock = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("{}", { status: 200 }));

			const result = await validateProviderKey(
				"aws-mantle",
				"ABSKtest",
				undefined,
				false,
				{ aws_mantle_region: region },
			);

			expect(result.valid).toBe(true);
			// The chat probe, then the web search probe these regions offer.
			expect(fetchMock).toHaveBeenCalledTimes(2);
			for (const [url] of fetchMock.mock.calls) {
				expect(url).toBe(
					`https://bedrock-mantle.${region}.api.aws/openai/v1/responses`,
				);
			}
		},
	);

	// Kimi K3 exists on Bedrock only as a cross-region inference profile, so
	// the probe must name the profile; the bare id is rejected upstream.
	it.each([
		{ options: undefined, model: "global.moonshotai.kimi-k3" },
		{
			options: { aws_bedrock_region: "us" as const },
			model: "us.moonshotai.kimi-k3",
		},
		{
			options: managedCredentialValidationOptions(
				"aws-bedrock",
				{ region: "us." },
				null,
			),
			model: "us.moonshotai.kimi-k3",
		},
	])(
		"probes a pinned Bedrock profile model as $model",
		async ({ options, model }) => {
			const fetchMock = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("{}", { status: 200 }));

			const result = await validateProviderKey(
				"aws-bedrock",
				"ABSKtest",
				"https://bedrock-proxy.example.com",
				false,
				options,
				"kimi-k3",
			);

			expect(result.valid).toBe(true);
			expect(fetchMock.mock.calls[0][0]).toBe(
				"https://bedrock-proxy.example.com/openai/v1/chat/completions",
			);
			const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
			expect(body.model).toBe(model);
		},
	);

	// Sol is not deployed to us-west-2, so a key pinned there must validate
	// against a model that actually exists in the region.
	it("picks a us-west-2 model when the key is pinned to us-west-2", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response("{}", { status: 200 }));

		const result = await validateProviderKey(
			"aws-mantle",
			"ABSKtest",
			undefined,
			false,
			{ aws_mantle_region: "us-west-2" },
		);

		expect(result.model).not.toBe("gpt-5.6-sol");
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body.model).not.toBe("openai.gpt-5.6-sol");
	});

	// gpt-oss is the only OpenAI model on Mantle outside the US, and Mantle
	// serves it on `/v1` chat completions rather than the Responses route.
	it.each([undefined, "gpt-oss-20b"])(
		"probes gpt-oss over chat completions (pinned model: %s)",
		async (pinnedModelId) => {
			const fetchMock = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response("{}", { status: 200 }));

			const result = await validateProviderKey(
				"aws-mantle",
				"ABSKtest",
				undefined,
				false,
				{ aws_mantle_region: "eu-west-2" },
				pinnedModelId,
			);

			expect(result.valid).toBe(true);
			expect(fetchMock.mock.calls[0][0]).toBe(
				"https://bedrock-mantle.eu-west-2.api.aws/v1/chat/completions",
			);
			const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
			expect(body.model).toMatch(/^openai\.gpt-oss-(20|120)b$/);
			expect(body.messages).toBeDefined();
		},
	);
});

describe("web search permission probe", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function respond(status: number, body: unknown = {}) {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}

	it("picks a web search model only where the key's region offers it", () => {
		const probe = getWebSearchValidationModel("aws-mantle", {
			aws_mantle_region: "us-east-1",
		});
		const mapping = models
			.find((m) => m.id === probe?.modelId)
			?.providers.find((p) => p.providerId === "aws-mantle") as
			ProviderModelMapping | undefined;
		expect(mapping?.webSearch).toBe(true);
		expect(probe?.region).toBe("us-east-1");

		expect(
			getWebSearchValidationModel("aws-mantle", {
				aws_mantle_region: "eu-west-2",
			}),
		).toBeNull();
		expect(getWebSearchValidationModel("openai")).toBeNull();
		expect(
			getWebSearchValidationModel(
				"aws-mantle",
				{ aws_mantle_region: "us-east-1" },
				"gpt-oss-20b",
			),
		).toBeNull();
		expect(
			getWebSearchValidationModel(
				"aws-mantle",
				{ aws_mantle_region: "us-east-2" },
				"gpt-5.4",
			)?.modelId,
		).toBe("gpt-5.4");
		// The mapping turns web search off in this region only.
		expect(
			getWebSearchValidationModel(
				"aws-mantle",
				{ aws_mantle_region: "us-east-1" },
				"gpt-5.4",
			),
		).toBeNull();
	});

	it("rejects a key that answers chat but is denied web search", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(respond(200))
			.mockResolvedValueOnce(
				respond(401, {
					error: {
						code: "access_denied",
						message:
							"Access denied: web search is not authorized for this identity.",
					},
				}),
			);

		const result = await validateProviderKey(
			"aws-mantle",
			"ABSKtest",
			undefined,
			false,
			{ aws_mantle_region: "us-east-1" },
		);

		expect(result.valid).toBe(false);
		expect(result.statusCode).toBe(401);
		expect(result.error).toContain("web search is not authorized");
		expect(result.error).toContain("AmazonBedrockExternalWebSearchReadOnly");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[1][0]).toBe(
			"https://bedrock-mantle.us-east-1.api.aws/openai/v1/responses",
		);
		const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
		expect(body.tools).toEqual([{ type: "web_search" }]);
		expect(body.tool_choice).toBe("required");
	});

	// The probe model can be refused although the key works, e.g. when the
	// account has not enabled it.
	it("keeps the key when the probe model is refused for another reason", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(respond(200))
			.mockResolvedValueOnce(
				respond(401, {
					error: {
						message: "openai.gpt-6-luna is not available for this account.",
					},
				}),
			);

		const result = await validateProviderKey(
			"aws-mantle",
			"ABSKtest",
			undefined,
			false,
			{ aws_mantle_region: "us-east-1" },
		);

		expect(result.valid).toBe(true);
	});

	it("keeps the key when the probe fails for another reason", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(respond(200))
			.mockResolvedValueOnce(respond(500, { error: { message: "boom" } }));

		const result = await validateProviderKey(
			"aws-mantle",
			"ABSKtest",
			undefined,
			false,
			{ aws_mantle_region: "us-east-1" },
		);

		expect(result.valid).toBe(true);
	});

	it("skips the probe where web search is not offered", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(respond(200));

		const result = await validateProviderKey(
			"aws-mantle",
			"ABSKtest",
			undefined,
			false,
			{ aws_mantle_region: "eu-west-2" },
		);

		expect(result.valid).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("validateProviderKey credential hygiene", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Google AI Studio and Vertex in api-key mode carry the credential in the
	// query string (`?key=<token>`), so the endpoint string is not safe to log
	// verbatim. The warn/error sites in the same function already run it through
	// redactToken; the debug line did not.
	//
	// Production defaults to `info`, so this did not leak there by default — but
	// development defaults to `debug`, and turning debug on to troubleshoot a
	// failing provider key is exactly when it would have fired.
	it("keeps the api key out of the debug log for google-ai-studio", async () => {
		const token = "AIzaSyTESTKEYdoNotUse0123456789abcdefg";
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response("{}", { status: 200 }));

		await validateProviderKey("google-ai-studio", token);

		// The key really is in the URL — without this the test would pass
		// vacuously if the endpoint ever stopped carrying it.
		expect(String(fetchMock.mock.calls[0][0])).toContain(`key=${token}`);

		const logged = JSON.stringify(debugSpy.mock.calls);
		expect(logged).not.toContain(token);
		expect(logged).toContain("[REDACTED_TOKEN]");
	});
});
async function testAzureEmbeddingDeploymentOverride(
	deploymentName: string | undefined,
	expectedModel: string,
) {
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as { model: string };
			return body.model === expectedModel
				? new Response("{}", { status: 200 })
				: new Response(
						JSON.stringify({ error: { message: "DeploymentNotFound" } }),
						{ status: 404 },
					);
		});
	try {
		const result = await validateProviderKey(
			"azure",
			"azure-test",
			undefined,
			false,
			{ azure_resource: "my-resource", azure_deployment_name: deploymentName },
			"text-embedding-3-small",
		);
		expect(result).toEqual({ valid: true, model: "text-embedding-3-small" });
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			"https://my-resource.openai.azure.com/openai/v1/embeddings",
		);
		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
			input: "Hello",
			model: expectedModel,
		});
	} finally {
		vi.restoreAllMocks();
	}
}

it.each([
	["custom-embedding-deployment", "custom-embedding-deployment"],
	["", "text-embedding-3-small"],
	[undefined, "text-embedding-3-small"],
])(
	"validates the Azure embedding deployment override %s",
	testAzureEmbeddingDeploymentOverride,
);
