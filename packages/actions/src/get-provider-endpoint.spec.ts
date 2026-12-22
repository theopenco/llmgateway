import { afterEach, describe, expect, it, vi } from "vitest";

import {
	getDecisionsUpstreamPath,
	getOpenAiV1Prefix,
	getProviderDefaultBaseUrl,
	getProviderEndpoint,
	resolveAzureBaseUrl,
} from "./get-provider-endpoint.js";

const originalAiStudioBaseUrl = process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
const originalVertexBaseUrl = process.env.LLM_GOOGLE_VERTEX_BASE_URL;
const originalVertexProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
const originalVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
const originalVertexTokenType = process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE;
const originalXiaomiBaseUrl = process.env.LLM_XIAOMI_BASE_URL;
const originalRunpodBaseUrl = process.env.LLM_RUNPOD_BASE_URL;
const originalOpenaiBaseUrl = process.env.LLM_OPENAI_BASE_URL;
const originalBedrockBaseUrl = process.env.LLM_AWS_BEDROCK_BASE_URL;
const originalBedrockRegion = process.env.LLM_AWS_BEDROCK_REGION;
const originalMantleRegion = process.env.LLM_AWS_MANTLE_REGION;

afterEach(() => {
	delete process.env.LLM_ALIBABA_WORKSPACE_ID__EU_FRANKFURT;
	delete process.env.LLM_ALIBABA_WORKSPACE_ID__ENTERPRISE__EU_FRANKFURT;

	if (originalAiStudioBaseUrl === undefined) {
		delete process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
	} else {
		process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = originalAiStudioBaseUrl;
	}

	if (originalVertexBaseUrl === undefined) {
		delete process.env.LLM_GOOGLE_VERTEX_BASE_URL;
	} else {
		process.env.LLM_GOOGLE_VERTEX_BASE_URL = originalVertexBaseUrl;
	}

	if (originalVertexProject === undefined) {
		delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
	} else {
		process.env.LLM_GOOGLE_CLOUD_PROJECT = originalVertexProject;
	}

	if (originalVertexRegion === undefined) {
		delete process.env.LLM_GOOGLE_VERTEX_REGION;
	} else {
		process.env.LLM_GOOGLE_VERTEX_REGION = originalVertexRegion;
	}

	if (originalVertexTokenType === undefined) {
		delete process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE;
	} else {
		process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = originalVertexTokenType;
	}

	if (originalXiaomiBaseUrl === undefined) {
		delete process.env.LLM_XIAOMI_BASE_URL;
	} else {
		process.env.LLM_XIAOMI_BASE_URL = originalXiaomiBaseUrl;
	}

	if (originalRunpodBaseUrl === undefined) {
		delete process.env.LLM_RUNPOD_BASE_URL;
	} else {
		process.env.LLM_RUNPOD_BASE_URL = originalRunpodBaseUrl;
	}

	if (originalOpenaiBaseUrl === undefined) {
		delete process.env.LLM_OPENAI_BASE_URL;
	} else {
		process.env.LLM_OPENAI_BASE_URL = originalOpenaiBaseUrl;
	}

	if (originalBedrockBaseUrl === undefined) {
		delete process.env.LLM_AWS_BEDROCK_BASE_URL;
	} else {
		process.env.LLM_AWS_BEDROCK_BASE_URL = originalBedrockBaseUrl;
	}

	if (originalBedrockRegion === undefined) {
		delete process.env.LLM_AWS_BEDROCK_REGION;
	} else {
		process.env.LLM_AWS_BEDROCK_REGION = originalBedrockRegion;
	}

	if (originalMantleRegion === undefined) {
		delete process.env.LLM_AWS_MANTLE_REGION;
	} else {
		process.env.LLM_AWS_MANTLE_REGION = originalMantleRegion;
	}
});

describe("getProviderEndpoint", () => {
	it("routes Runpod through its serverless OpenAI endpoint", () => {
		delete process.env.LLM_RUNPOD_BASE_URL;

		expect(getProviderDefaultBaseUrl("runpod")).toBe("https://api.runpod.ai");
		expect(getProviderEndpoint("runpod", undefined, "kimi-k3")).toBe(
			"https://api.runpod.ai/v2/moonshot-kimi/openai/v1/chat/completions",
		);
	});

	it("uses the Runpod base URL override unless a key URL is provided", () => {
		process.env.LLM_RUNPOD_BASE_URL = "https://runpod-override.example";

		expect(getProviderEndpoint("runpod", undefined, "kimi-k3")).toBe(
			"https://runpod-override.example/v2/moonshot-kimi/openai/v1/chat/completions",
		);
		expect(
			getProviderEndpoint(
				"runpod",
				"https://proxy.example.com/runpod/",
				"kimi-k3",
			),
		).toBe(
			"https://proxy.example.com/runpod/v2/moonshot-kimi/openai/v1/chat/completions",
		);
	});

	it("routes Tencent image generation to the Hy Image endpoint", () => {
		const base = "https://tokenhub-intl.tencentcloudmaas.com";
		const endpoint = (imageGenerations: boolean, model: string) =>
			getProviderEndpoint(
				"tencent",
				base,
				model,
				undefined,
				false,
				false,
				false,
				undefined,
				undefined,
				imageGenerations,
			);

		expect(endpoint(true, "hy-image-v3.5-preview")).toBe(
			`${base}/v1/wand/hunyuan-image/v35-generation`,
		);
		expect(endpoint(false, "hy3")).toBe(`${base}/v1/chat/completions`);
	});

	it("routes AtlasCloud chat to its OpenAI-compatible endpoint", () => {
		vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", "");
		try {
			expect(getProviderEndpoint("atlascloud", undefined, "xai/grok-4.5")).toBe(
				"https://api.atlascloud.ai/v1/chat/completions",
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("routes MiniMax image generation to the images endpoint", () => {
		const endpoint = (imageGenerations: boolean, model: string) =>
			getProviderEndpoint(
				"minimax",
				undefined,
				model,
				undefined,
				false,
				false,
				false,
				undefined,
				undefined,
				imageGenerations,
			);

		expect(endpoint(true, "MiniMax-H3-Image")).toBe(
			"https://api.minimax.io/v1/images/generations",
		);
		expect(endpoint(false, "MiniMax-M3")).toBe(
			"https://api.minimax.io/v1/chat/completions",
		);
	});

	it("routes Muse Image 2 to the Images API and Muse Image 1 to Responses", () => {
		const endpoint = (model: string) =>
			getProviderEndpoint(
				"meta",
				undefined,
				model,
				undefined,
				false,
				false,
				false,
				undefined,
				undefined,
				true,
			);

		expect(endpoint("muse-image-2.0")).toBe(
			"https://api.meta.ai/v1/images/generations",
		);
		expect(endpoint("muse-image-1.0")).toBe("https://api.meta.ai/v1/responses");
	});

	it("routes QuiverAI to its Responses API", () => {
		expect(getProviderEndpoint("quiver", undefined, "arrow-2.5")).toBe(
			"https://api.quiver.ai/v1/responses",
		);
	});

	it("rejects unsupported Runpod models", () => {
		expect(() =>
			getProviderEndpoint("runpod", undefined, "unregistered-model"),
		).toThrow("Unsupported Runpod model: unregistered-model");
	});

	function getCustomEndpoint(
		apiFormat: "openai-chat-completions" | "openai-responses" | "google-vertex",
		options: { stream?: boolean; token?: string } = {},
	) {
		return getProviderEndpoint(
			"custom",
			"https://carrier.example/api",
			"gpt-5.6-luna",
			options.token,
			options.stream ?? false,
			false,
			false,
			undefined,
			undefined,
			false,
			undefined,
			true,
			"gpt-5.6-luna",
			apiFormat === "google-vertex" ? "api-key" : undefined,
			undefined,
			apiFormat,
		);
	}

	it("keeps a custom base URL that already ends in /chat/completions", () => {
		const fullEndpoint =
			"https://carrier.example/v2/ai/openai/chat/completions";

		expect(getProviderEndpoint("custom", fullEndpoint, "custom")).toBe(
			fullEndpoint,
		);
		expect(getProviderEndpoint("custom", `${fullEndpoint}/`, "custom")).toBe(
			`${fullEndpoint}/`,
		);
		expect(
			getProviderEndpoint("custom", `${fullEndpoint}?region=eu`, "custom"),
		).toBe(`${fullEndpoint}?region=eu`);
	});

	it("drops trailing slashes from a base URL before adding the path", () => {
		expect(
			getProviderEndpoint("custom", "https://api.example.com/", "custom"),
		).toBe("https://api.example.com/v1/chat/completions");
		expect(
			getProviderEndpoint("custom", "https://api.example.com/llm//", "custom"),
		).toBe("https://api.example.com/llm/v1/chat/completions");
	});

	it("drops trailing slashes from env and catalogue provider base URLs", () => {
		process.env.LLM_OPENAI_BASE_URL = "https://proxy.example.com/openai/";

		expect(getProviderEndpoint("openai", undefined, "gpt-4o")).toBe(
			"https://proxy.example.com/openai/v1/chat/completions",
		);
		expect(
			getProviderEndpoint("anthropic", "https://proxy.example.com//"),
		).toBe("https://proxy.example.com/v1/messages");
		expect(
			getProviderEndpoint(
				"google-ai-studio",
				"https://proxy.example.com/",
				"gemini-2.5-flash",
				"provider-key",
				true,
			),
		).toBe(
			"https://proxy.example.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?key=provider-key&alt=sse",
		);
	});

	it("honors an explicit OpenAI Chat Completions format", () => {
		expect(getCustomEndpoint("openai-chat-completions")).toBe(
			"https://carrier.example/api/v1/chat/completions",
		);
	});

	it("honors an explicit OpenAI Responses format", () => {
		expect(getCustomEndpoint("openai-responses")).toBe(
			"https://carrier.example/api/v1/responses",
		);
	});

	it("honors an explicit Google Vertex format", () => {
		expect(
			getCustomEndpoint("google-vertex", {
				stream: true,
				token: "provider-key",
			}),
		).toBe(
			"https://carrier.example/api/v1/publishers/google/models/gpt-5.6-luna:streamGenerateContent?key=provider-key&alt=sse",
		);
	});

	it("uses the OpenAI base URL override when configured", () => {
		process.env.LLM_OPENAI_BASE_URL = "http://localhost:8787/openai";

		const endpoint = getProviderEndpoint("openai", undefined, "gpt-4o");

		expect(endpoint).toBe("http://localhost:8787/openai/v1/chat/completions");
	});

	it("defaults to api.openai.com when no OpenAI base URL is configured", () => {
		delete process.env.LLM_OPENAI_BASE_URL;

		const endpoint = getProviderEndpoint("openai", undefined, "gpt-4o");

		expect(endpoint).toBe("https://api.openai.com/v1/chat/completions");
	});

	it("uses the AI Studio base URL override when configured", () => {
		process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL =
			"https://studio-override.example";

		const endpoint = getProviderEndpoint(
			"google-ai-studio",
			undefined,
			"gemini-2.5-flash",
		);

		expect(endpoint).toBe(
			"https://studio-override.example/v1beta/models/gemini-2.5-flash:generateContent",
		);
	});

	it("uses the first AI Studio base URL when multiple values are configured without a config slot", () => {
		process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL =
			"https://studio-1.example, https://studio-2.example";

		const endpoint = getProviderEndpoint(
			"google-ai-studio",
			undefined,
			"gemini-2.5-flash",
		);

		expect(endpoint).toBe(
			"https://studio-1.example/v1beta/models/gemini-2.5-flash:generateContent",
		);
	});

	it("uses the indexed AI Studio base URL for the selected config slot", () => {
		process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL =
			"https://studio-1.example, https://studio-2.example, https://studio-3.example";

		const endpoint = getProviderEndpoint(
			"google-ai-studio",
			undefined,
			"gemini-2.5-flash",
			undefined,
			true,
			undefined,
			undefined,
			undefined,
			2,
		);

		expect(endpoint).toBe(
			"https://studio-3.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
	});

	it("uses the Vertex base URL override", () => {
		process.env.LLM_GOOGLE_VERTEX_BASE_URL = "https://vertex-override.example";
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";

		const endpoint = getProviderEndpoint(
			"google-vertex",
			undefined,
			"gemini-2.5-flash-lite",
		);

		expect(endpoint).toBe(
			"https://vertex-override.example/v1/projects/project-a/locations/global/publishers/google/models/gemini-2.5-flash-lite:generateContent",
		);
	});

	it("uses the projectless Vertex endpoint for API-key auth", () => {
		process.env.LLM_GOOGLE_VERTEX_BASE_URL = "https://vertex-override.example";
		delete process.env.LLM_GOOGLE_CLOUD_PROJECT;

		const endpoint = getProviderEndpoint(
			"google-vertex",
			undefined,
			"gemini-2.5-flash",
			"vertex-api-key",
			true,
		);

		expect(endpoint).toBe(
			"https://vertex-override.example/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?key=vertex-api-key&alt=sse",
		);
	});

	it("requires a Vertex project for OAuth auth", () => {
		delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
		process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = "oauth";

		expect(() =>
			getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-flash",
				"oauth-token",
			),
		).toThrow(/LLM_GOOGLE_CLOUD_PROJECT/);
	});

	it("uses the first Vertex base URL when multiple values are configured without a config slot", () => {
		process.env.LLM_GOOGLE_VERTEX_BASE_URL =
			"https://vertex-1.example, https://vertex-2.example";
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a, project-b";
		process.env.LLM_GOOGLE_VERTEX_REGION = "global, us-central1";

		const endpoint = getProviderEndpoint(
			"google-vertex",
			undefined,
			"gemini-2.5-pro",
		);

		expect(endpoint).toBe(
			"https://vertex-1.example/v1/projects/project-a/locations/global/publishers/google/models/gemini-2.5-pro:generateContent",
		);
	});

	it("uses the indexed Vertex base URL for the selected config slot", () => {
		process.env.LLM_GOOGLE_VERTEX_BASE_URL =
			"https://vertex-1.example, https://vertex-2.example";
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a, project-b";
		process.env.LLM_GOOGLE_VERTEX_REGION = "global, us-central1";

		const endpoint = getProviderEndpoint(
			"google-vertex",
			undefined,
			"gemini-2.5-pro",
			undefined,
			true,
			undefined,
			undefined,
			undefined,
			1,
		);

		expect(endpoint).toBe(
			"https://vertex-2.example/v1/projects/project-b/locations/us-central1/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
		);
	});

	describe("vertex oauth token type", () => {
		it.each(["environment", "provider options", "managed credential"])(
			"preserves OAuth from %s with an explicit Vertex format",
			(source) => {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
				process.env.LLM_GOOGLE_VERTEX_REGION = "global";
				process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE =
					source === "environment" ? "oauth" : "api-key";

				const endpoint = getProviderEndpoint(
					"google-vertex",
					"https://aiplatform.googleapis.com",
					"gemini-2.5-pro",
					"provider-token",
					true,
					undefined,
					undefined,
					source === "provider options"
						? { google_vertex_token_type: "oauth" }
						: source === "managed credential"
							? { env_config: { tokenType: "oauth" } }
							: undefined,
					undefined,
					undefined,
					undefined,
					false,
					undefined,
					undefined,
					undefined,
					"google-vertex",
				);

				expect(endpoint).toBe(
					"https://aiplatform.googleapis.com/v1/projects/project-a/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
				);
			},
		);

		it("omits ?key= when token type is oauth via env var", () => {
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
			process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";
			process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = "oauth";

			const endpoint = getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-pro",
				"ya29.oauth-token",
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/project-a/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent",
			);
		});

		it("includes ?key= when token type is api-key (default)", () => {
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
			process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";

			const endpoint = getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-pro",
				"AIzaSyExample",
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/project-a/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent?key=AIzaSyExample",
			);
		});

		it("uses the multi-region host for an env or credential `eu` region", () => {
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
			process.env.LLM_GOOGLE_VERTEX_REGION = "eu";
			process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = "oauth";

			expect(
				getProviderEndpoint("google-vertex", undefined, "gemini-2.5-pro"),
			).toBe(
				"https://aiplatform.eu.rep.googleapis.com/v1/projects/project-a/locations/eu/publishers/google/models/gemini-2.5-pro:generateContent",
			);

			delete process.env.LLM_GOOGLE_VERTEX_REGION;
			expect(
				getProviderEndpoint(
					"google-vertex",
					undefined,
					"gemini-2.5-pro",
					undefined,
					false,
					false,
					false,
					{ env_config: { project: "project-b", region: "eu" } },
				),
			).toBe(
				"https://aiplatform.eu.rep.googleapis.com/v1/projects/project-b/locations/eu/publishers/google/models/gemini-2.5-pro:generateContent",
			);
		});

		it("honors per-key providerKeyOptions over env var", () => {
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
			process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = "api-key";

			const endpoint = getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-pro",
				"ya29.oauth-token",
				false,
				undefined,
				undefined,
				{ google_vertex_token_type: "oauth" },
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/project-a/locations/global/publishers/google/models/gemini-2.5-pro:generateContent",
			);
		});

		it("uses a pre-resolved vertexTokenType over options and env var", () => {
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
			process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = "api-key";

			const endpoint = getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-pro",
				"ya29.oauth-token",
				false,
				undefined,
				undefined,
				{ google_vertex_token_type: "api-key" },
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"oauth", // vertexTokenType override
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/project-a/locations/global/publishers/google/models/gemini-2.5-pro:generateContent",
			);
		});
	});

	describe("azure", () => {
		it("builds the Azure OpenAI endpoint from a key's resource", () => {
			const endpoint = getProviderEndpoint(
				"azure",
				undefined,
				"gpt-4o-mini",
				undefined,
				undefined,
				undefined,
				undefined,
				{ azure_resource: "my-resource" },
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toContain("https://my-resource.openai.azure.com/");
		});

		it("prefers a credential's base URL over its resource and trims trailing slashes", () => {
			expect(
				resolveAzureBaseUrl({
					providerKeyOptions: {
						azure_resource: "byok-resource",
						env_config: {
							baseUrl: "https://proxy.example.com/azure/",
							resource: "managed-resource",
						},
					},
					skipEnvVars: true,
				}),
			).toBe("https://proxy.example.com/azure");
		});

		it("prefers LLM_AZURE_BASE_URL over LLM_AZURE_RESOURCE on the env path", () => {
			vi.stubEnv("LLM_AZURE_BASE_URL", "https://proxy.example.com");
			vi.stubEnv("LLM_AZURE_RESOURCE", "env-resource");
			try {
				expect(resolveAzureBaseUrl({})).toBe("https://proxy.example.com");
				expect(resolveAzureBaseUrl({ skipEnvVars: true })).toBeUndefined();
			} finally {
				vi.unstubAllEnvs();
			}
		});

		it("builds the chat URL on a configured base URL", () => {
			const chat = getProviderEndpoint(
				"azure",
				undefined,
				"gpt-4o-mini",
				undefined,
				undefined,
				undefined,
				undefined,
				{ env_config: { baseUrl: "https://proxy.example.com/" } },
				undefined,
				undefined,
				undefined,
				true,
			);
			expect(chat.startsWith("https://proxy.example.com/openai/")).toBe(true);
		});

		it.each([
			"evil.com/path",
			"resource.evil.com",
			"resource:8080",
			"https://evil.com",
			"a/b",
			"a b",
			"",
		])("rejects a resource that smuggles a host (%s)", (resource) => {
			expect(() =>
				getProviderEndpoint(
					"azure",
					undefined,
					"gpt-4o-mini",
					undefined,
					undefined,
					undefined,
					undefined,
					{ azure_resource: resource },
					undefined,
					undefined,
					undefined,
					true, // skipEnvVars
				),
			).toThrow(/Azure (resource is invalid|requires a resource)/);
		});
	});

	describe("cloudflare", () => {
		const accountId = "0123456789abcdef0123456789abcdef";
		const endpointFor = (cloudflare_account_id?: string) =>
			getProviderEndpoint(
				"cloudflare",
				undefined,
				"glm-5.3-flash",
				undefined,
				false,
				true,
				false,
				cloudflare_account_id ? { cloudflare_account_id } : undefined,
				undefined,
				false,
				undefined,
				true,
			);

		it("builds the account-scoped Workers AI endpoint from key options", () => {
			expect(endpointFor(accountId)).toBe(
				`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`,
			);
		});

		it("throws when no account id is configured", () => {
			expect(() => endpointFor()).toThrow(/Cloudflare requires an account ID/);
		});

		it.each(["../evil", "0123456789ABCDEF0123456789ABCDEF", "abc", "a/b"])(
			"rejects an invalid account id (%s)",
			(id) => {
				expect(() => endpointFor(id)).toThrow(
					/Cloudflare account ID is invalid/,
				);
			},
		);
	});

	describe("anthropic-messages api format", () => {
		it("targets DeepSeek's Anthropic-compatible API", () => {
			const endpoint = getProviderEndpoint(
				"deepseek",
				undefined,
				"deepseek-flash",
				undefined,
				false,
				false,
				false,
				undefined,
				undefined,
				false,
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				"anthropic-messages",
			);

			expect(endpoint).toBe("https://api.deepseek.com/anthropic/v1/messages");
		});
	});

	describe("azure-anthropic", () => {
		it("builds the Microsoft Foundry Anthropic Messages endpoint", () => {
			process.env.LLM_AZURE_ANTHROPIC_RESOURCE = "llmg-us-east-2";

			const endpoint = getProviderEndpoint(
				"azure-anthropic",
				undefined,
				"claude-opus-4-8",
			);

			expect(endpoint).toBe(
				"https://llmg-us-east-2.services.ai.azure.com/anthropic/v1/messages",
			);
		});

		it("uses the same messages endpoint for streaming requests", () => {
			process.env.LLM_AZURE_ANTHROPIC_RESOURCE = "llmg-us-east-2";

			const endpoint = getProviderEndpoint(
				"azure-anthropic",
				undefined,
				"claude-sonnet-5",
				undefined,
				true,
			);

			expect(endpoint).toBe(
				"https://llmg-us-east-2.services.ai.azure.com/anthropic/v1/messages",
			);
		});

		it("prefers the resource from provider key options", () => {
			process.env.LLM_AZURE_ANTHROPIC_RESOURCE = "env-resource";

			const endpoint = getProviderEndpoint(
				"azure-anthropic",
				undefined,
				"claude-opus-5",
				undefined,
				false,
				undefined,
				undefined,
				{ azure_anthropic_resource: "byok-resource" },
			);

			expect(endpoint).toBe(
				"https://byok-resource.services.ai.azure.com/anthropic/v1/messages",
			);
		});

		it("uses the managed credential resource", () => {
			delete process.env.LLM_AZURE_ANTHROPIC_RESOURCE;

			const endpoint = getProviderEndpoint(
				"azure-anthropic",
				undefined,
				"claude-sonnet-5",
				undefined,
				false,
				undefined,
				undefined,
				{ env_config: { resource: "managed-resource" } },
				undefined,
				undefined,
				undefined,
				true,
			);

			expect(endpoint).toBe(
				"https://managed-resource.services.ai.azure.com/anthropic/v1/messages",
			);
		});

		it("throws when no resource is configured", () => {
			delete process.env.LLM_AZURE_ANTHROPIC_RESOURCE;

			expect(() =>
				getProviderEndpoint("azure-anthropic", undefined, "claude-opus-4-8"),
			).toThrow(/Azure Anthropic resource is required/);
		});

		it.each([
			"evil.com/path",
			"resource.evil.com",
			"resource:8080",
			"https://evil.com",
			"a/b",
			"a b",
			"",
		])("rejects an invalid resource name (%s)", (resource) => {
			process.env.LLM_AZURE_ANTHROPIC_RESOURCE = resource;

			expect(() =>
				getProviderEndpoint("azure-anthropic", undefined, "claude-opus-4-8"),
			).toThrow(/Azure Anthropic resource (is invalid|is required)/);
		});
	});

	describe("xiaomi", () => {
		it("builds the default Xiaomi endpoint", () => {
			delete process.env.LLM_XIAOMI_BASE_URL;

			const endpoint = getProviderEndpoint(
				"xiaomi",
				undefined,
				"mimo-v2.6-pro",
			);

			expect(endpoint).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		});

		it("uses custom base URL when provided", () => {
			const endpoint = getProviderEndpoint(
				"xiaomi",
				"https://custom-xiaomi.example.com",
				"mimo-v2-flash",
			);

			expect(endpoint).toBe(
				"https://custom-xiaomi.example.com/v1/chat/completions",
			);
		});

		it("builds streaming endpoint", () => {
			delete process.env.LLM_XIAOMI_BASE_URL;

			const endpoint = getProviderEndpoint(
				"xiaomi",
				undefined,
				"mimo-v2.6-flash",
				undefined,
				true,
			);

			expect(endpoint).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		});
	});

	describe("vertex-openai", () => {
		const originalProject = process.env.LLM_VERTEX_OPENAI_PROJECT;
		const originalRegion = process.env.LLM_VERTEX_OPENAI_REGION;

		afterEach(() => {
			if (originalProject === undefined) {
				delete process.env.LLM_VERTEX_OPENAI_PROJECT;
			} else {
				process.env.LLM_VERTEX_OPENAI_PROJECT = originalProject;
			}
			if (originalRegion === undefined) {
				delete process.env.LLM_VERTEX_OPENAI_REGION;
			} else {
				process.env.LLM_VERTEX_OPENAI_REGION = originalRegion;
			}
		});

		it("derives the project from the service-account JSON token", () => {
			delete process.env.LLM_VERTEX_OPENAI_PROJECT;
			delete process.env.LLM_VERTEX_OPENAI_REGION;

			const endpoint = getProviderEndpoint(
				"vertex-openai",
				undefined,
				"grok-4.6",
				JSON.stringify({ project_id: "sa-project" }),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"grok-4-6",
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/sa-project/locations/global/endpoints/openapi/chat/completions",
			);
		});

		it("pins the mapping region over the credential region", () => {
			process.env.LLM_VERTEX_OPENAI_PROJECT = "env-project";
			process.env.LLM_VERTEX_OPENAI_REGION = "us-central1";

			const endpoint = getProviderEndpoint(
				"vertex-openai",
				undefined,
				"grok-4.6",
				undefined,
				undefined,
				undefined,
				undefined,
				{ env_config: { region: "us-central1" } },
				undefined,
				undefined,
				"global",
				undefined,
				"grok-4-6",
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/env-project/locations/global/endpoints/openapi/chat/completions",
			);
		});

		it("ignores the server project in BYOK mode", () => {
			process.env.LLM_VERTEX_OPENAI_PROJECT = "env-project";

			expect(() =>
				getProviderEndpoint(
					"vertex-openai",
					undefined,
					"grok-4.6",
					"not-service-account-json",
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					true,
					"grok-4-6",
				),
			).toThrow("LLM_VERTEX_OPENAI_PROJECT");
		});

		it("sends Responses API mappings to the model's publisher", () => {
			delete process.env.LLM_VERTEX_OPENAI_PROJECT;
			delete process.env.LLM_VERTEX_OPENAI_REGION;

			const endpoint = getProviderEndpoint(
				"vertex-openai",
				undefined,
				"muse-wonder-1.0",
				JSON.stringify({ project_id: "sa-project" }),
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"global",
				undefined,
				"muse-wonder-1.0",
				undefined,
				undefined,
				"openai-responses",
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/sa-project/locations/global/publishers/meta/v1/responses",
			);
		});
	});

	describe("skipEnvVars (BYOK mode)", () => {
		it("uses hardcoded default for google-ai-studio instead of env var", () => {
			process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL =
				"https://studio-override.example";

			const endpoint = getProviderEndpoint(
				"google-ai-studio",
				undefined, // no baseUrl
				"gemini-2.5-flash",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe(
				"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
			);
		});

		it("ignores LLM_GOOGLE_VERTEX_TOKEN_TYPE env var when skipEnvVars is true", () => {
			process.env.LLM_GOOGLE_CLOUD_PROJECT = "project-a";
			process.env.LLM_GOOGLE_VERTEX_TOKEN_TYPE = "oauth";

			const endpoint = getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-pro",
				"AIzaSyExample",
				false,
				undefined,
				undefined,
				undefined, // no providerKeyOptions
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toContain("?key=AIzaSyExample");
		});

		it("uses hardcoded default for openai regardless of skipEnvVars", () => {
			process.env.LLM_OPENAI_BASE_URL = "http://localhost:8787/openai";

			const endpoint = getProviderEndpoint(
				"openai",
				undefined,
				"gpt-4o",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe("https://api.openai.com/v1/chat/completions");
		});

		it("uses hardcoded default for google-vertex base URL in skipEnvVars mode", () => {
			process.env.LLM_GOOGLE_VERTEX_BASE_URL =
				"https://vertex-override.example";

			const endpoint = getProviderEndpoint(
				"google-vertex",
				undefined,
				"gemini-2.5-flash-lite",
				undefined,
				undefined,
				undefined,
				undefined,
				{ google_vertex_project_id: "byok-project" },
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe(
				"https://aiplatform.googleapis.com/v1/projects/byok-project/locations/global/publishers/google/models/gemini-2.5-flash-lite:generateContent",
			);
		});

		it("uses hardcoded default for aws-bedrock base URL in skipEnvVars mode", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-3-5-sonnet-20241022-v2:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/model/global.anthropic.claude-3-5-sonnet-20241022-v2:0/converse",
			);
		});

		it("honors an anthropic credential base URL override", () => {
			const endpoint = getProviderEndpoint(
				"anthropic",
				undefined,
				"claude-opus-5",
				undefined,
				undefined,
				undefined,
				undefined,
				{ env_config: { baseUrl: "https://anthropic.example" } },
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe("https://anthropic.example/v1/messages");
		});

		it("honors a credential base URL for a provider without a base URL env var", () => {
			const endpoint = getProviderEndpoint(
				"meta",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ env_config: { baseUrl: "https://meta-proxy.example/" } },
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe("https://meta-proxy.example/v1/chat/completions");
		});

		it("falls back to the anthropic default when no base URL is configured", () => {
			const endpoint = getProviderEndpoint(
				"anthropic",
				undefined,
				"claude-opus-5",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe("https://api.anthropic.com/v1/messages");
		});

		it("still uses explicit baseUrl even when skipEnvVars is true", () => {
			const endpoint = getProviderEndpoint(
				"google-ai-studio",
				"https://my-custom-base.example",
				"gemini-2.5-flash",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe(
				"https://my-custom-base.example/v1beta/models/gemini-2.5-flash:generateContent",
			);
		});
	});

	describe("aws-bedrock regions", () => {
		it.each([undefined, "https://carrier.example/openai/v1"])(
			"preserves Mantle routing with an explicit Chat Completions format and base URL %s",
			(baseUrl) => {
				const endpoint = getProviderEndpoint(
					"aws-bedrock",
					baseUrl,
					"grok-4-3",
					undefined,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					"us-west-2",
					true,
					"grok-4-3",
					undefined,
					undefined,
					"openai-chat-completions",
				);

				expect(endpoint).toBe(
					`${baseUrl ?? "https://bedrock-mantle.us-west-2.api.aws/openai/v1"}/chat/completions`,
				);
			},
		);

		it("defaults to us-east-1 endpoint with global. prefix when no region is set", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/model/global.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
			);
		});

		it("routes to eu-central-1 with eu. prefix when region is 'eu'", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"eu",
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.eu-central-1.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
			);
		});

		it("routes to ap-northeast-1 with apac. prefix when region is 'apac'", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"apac",
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.ap-northeast-1.amazonaws.com/model/apac.anthropic.claude-haiku-4-5-20251001-v1:0/converse-stream",
			);
		});

		it("uses us-east-1 endpoint with us. prefix when region is 'us'", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"us",
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
			);
		});

		it("routes to a specific AWS region with no inference profile prefix (data residency)", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-3-5-sonnet-20241022-v2:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"us-east-2",
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.us-east-2.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2:0/converse",
			);
		});

		it("routes to eu-west-1 with no prefix for EU data residency", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-3-5-sonnet-20241022-v2:0",
				undefined,
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"eu-west-1",
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2:0/converse-stream",
			);
		});

		it("lets aws_bedrock_region_prefix provider-key option override the region-derived prefix", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				false,
				undefined,
				undefined,
				{ aws_bedrock_region_prefix: "global." },
				undefined,
				undefined,
				"eu",
				true,
			);

			// Endpoint URL still follows the region, but the prefix is overridden
			expect(endpoint).toBe(
				"https://bedrock-runtime.eu-central-1.amazonaws.com/model/global.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
			);
		});

		it("keeps an explicit env base URL over the region-derived endpoint", () => {
			process.env.LLM_AWS_BEDROCK_BASE_URL = "https://bedrock.proxy.internal";

			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"eu",
				false, // not BYOK — env vars apply
			);

			// Proxy/private base URL wins; the region only drives the model prefix.
			expect(endpoint).toBe(
				"https://bedrock.proxy.internal/model/eu.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
			);
		});

		it("does not read LLM_AWS_BEDROCK_REGION for the prefix in BYOK mode", () => {
			process.env.LLM_AWS_BEDROCK_REGION = "us.";

			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				undefined,
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // skipEnvVars (BYOK) — env region must be ignored
			);

			// Falls back to the hardcoded "global." prefix, not the env "us."
			expect(endpoint).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/model/global.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
			);
		});

		it.each([undefined, "anthropic-messages" as const])(
			"sends a Claude Messages API mapping to the regional /anthropic route (apiFormat %s)",
			(apiFormat) => {
				const endpoint = getProviderEndpoint(
					"aws-bedrock",
					undefined,
					"claude-opus-5-5",
					undefined,
					true,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					"eu",
					true,
					"claude-opus-5-5",
					undefined,
					undefined,
					apiFormat,
				);

				expect(endpoint).toBe(
					"https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic/v1/messages",
				);
			},
		);

		it.each([
			{
				region: undefined,
				endpoint:
					"https://bedrock-mantle.us-west-2.api.aws/openai/v1/chat/completions",
			},
			{
				region: "global",
				endpoint:
					"https://bedrock-mantle.us-west-2.api.aws/openai/v1/chat/completions",
			},
			{
				region: "us",
				endpoint:
					"https://bedrock-mantle.us-west-2.api.aws/openai/v1/chat/completions",
			},
			{
				region: "us-west-2",
				endpoint:
					"https://bedrock-mantle.us-west-2.api.aws/openai/v1/chat/completions",
			},
		])(
			"routes Grok 4.3 through the Bedrock Mantle OpenAI endpoint for $region",
			({ region, endpoint: expectedEndpoint }) => {
				const endpoint = getProviderEndpoint(
					"aws-bedrock",
					undefined,
					"grok-4-3",
					undefined,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					region,
					true,
					"grok-4-3",
				);

				expect(endpoint).toBe(expectedEndpoint);
			},
		);

		it.each([
			{
				region: undefined,
				endpoint:
					"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
			},
			{
				region: "global",
				endpoint:
					"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
			},
			{
				region: "us",
				endpoint:
					"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
			},
			{
				region: "us-west-2",
				endpoint:
					"https://bedrock-mantle.us-west-2.api.aws/openai/v1/chat/completions",
			},
		])(
			"routes Grok 4.6 cross-region profiles through Bedrock Runtime for $region",
			({ region, endpoint: expectedEndpoint }) => {
				const endpoint = getProviderEndpoint(
					"aws-bedrock",
					undefined,
					"grok-4-6",
					undefined,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					region,
					true,
					"grok-4-6",
				);

				expect(endpoint).toBe(expectedEndpoint);
			},
		);

		it("keeps a custom Grok 4.3 Bedrock Mantle base URL", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				"https://bedrock-proxy.internal/openai/v1",
				"grok-4-3",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"us-west-2",
				true,
				"grok-4-3",
			);

			expect(endpoint).toBe(
				"https://bedrock-proxy.internal/openai/v1/chat/completions",
			);
		});

		it("normalizes a long run of trailing base URL slashes", () => {
			const endpoint = getProviderEndpoint(
				"aws-bedrock",
				`https://bedrock-proxy.internal/openai/v1${"/".repeat(100_000)}`,
				"grok-4-3",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"us-west-2",
				true,
				"grok-4-3",
			);

			expect(endpoint).toBe(
				"https://bedrock-proxy.internal/openai/v1/chat/completions",
			);
		});
	});

	describe("alibaba regions", () => {
		const callAlibaba = (
			region: string | undefined,
			providerKeyOptions?: Parameters<typeof getProviderEndpoint>[7],
		) =>
			getProviderEndpoint(
				"alibaba",
				undefined,
				"qwen3.7-max",
				undefined,
				false,
				undefined,
				undefined,
				providerKeyOptions,
				undefined,
				undefined,
				region,
				true, // skipEnvVars
			);

		it.each([
			{
				region: undefined,
				host: "https://dashscope-intl.aliyuncs.com",
			},
			{ region: "singapore", host: "https://dashscope-intl.aliyuncs.com" },
			{ region: "us-virginia", host: "https://dashscope-us.aliyuncs.com" },
			{ region: "cn-beijing", host: "https://dashscope.aliyuncs.com" },
		])("routes $region to its DashScope host", ({ region, host }) => {
			expect(callAlibaba(region)).toBe(
				`${host}/compatible-mode/v1/chat/completions`,
			);
		});

		it.each([
			{ region: "eu-frankfurt", zone: "eu-central-1" },
			{ region: "cn-hongkong", zone: "cn-hongkong" },
			{ region: "ap-tokyo", zone: "ap-northeast-1" },
		])(
			"builds the workspace-dedicated host for $region",
			({ region, zone }) => {
				expect(
					callAlibaba(region, { alibaba_workspace_id: "llm-abc123" }),
				).toBe(
					`https://llm-abc123.${zone}.maas.aliyuncs.com/compatible-mode/v1/chat/completions`,
				);
			},
		);

		it.each([
			{ region: "eu-frankfurt", zone: "eu-central-1" },
			{ region: "cn-hongkong", zone: "cn-hongkong" },
			{ region: "ap-tokyo", zone: "ap-northeast-1" },
		])(
			"falls back to the shared entry point for $region without a workspace id",
			({ region, zone }) => {
				expect(callAlibaba(region)).toBe(
					`https://trial.${zone}.maas.aliyuncs.com/compatible-mode/v1/chat/completions`,
				);
			},
		);

		it("rejects a workspace id that is not a bare hostname label", () => {
			expect(() =>
				callAlibaba("eu-frankfurt", {
					alibaba_workspace_id: "evil.example.com/x",
				}),
			).toThrow(/workspace id is invalid/);
		});

		it("reads the workspace id from the region-specific env var", () => {
			process.env.LLM_ALIBABA_WORKSPACE_ID__EU_FRANKFURT = "llm-from-env";

			const endpoint = getProviderEndpoint(
				"alibaba",
				undefined,
				"qwen3.7-max",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"eu-frankfurt",
			);

			expect(endpoint).toBe(
				"https://llm-from-env.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
			);
		});

		it("prefers the variant-regional workspace id for matching orgs", () => {
			process.env.LLM_ALIBABA_WORKSPACE_ID__EU_FRANKFURT = "llm-shared";
			process.env.LLM_ALIBABA_WORKSPACE_ID__ENTERPRISE__EU_FRANKFURT =
				"llm-enterprise";

			const endpoint = getProviderEndpoint(
				"alibaba",
				undefined,
				"qwen3.7-max",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"eu-frankfurt",
				undefined,
				undefined,
				undefined,
				"enterprise",
			);

			expect(endpoint).toBe(
				"https://llm-enterprise.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
			);
		});

		it("selects the regional workspace id matching configIndex", () => {
			process.env.LLM_ALIBABA_WORKSPACE_ID__EU_FRANKFURT =
				"llm-first,llm-second";

			const endpoint = getProviderEndpoint(
				"alibaba",
				undefined,
				"qwen3.7-max",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				1, // configIndex
				undefined,
				"eu-frankfurt",
			);

			expect(endpoint).toBe(
				"https://llm-second.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
			);
		});
	});

	describe("aws-mantle regions", () => {
		it.each([
			{ model: "gpt-oss-120b", region: "us-east-1" },
			{ model: "gpt-oss-20b", region: "eu-west-2" },
			{ model: "gpt-oss-20b", region: "ap-northeast-1" },
		])(
			"routes $model to Mantle /v1 chat completions in $region",
			({ model, region }) => {
				const endpoint = getProviderEndpoint(
					"aws-mantle",
					undefined,
					model,
					undefined,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					region,
					true,
					model,
					undefined,
					undefined,
					"openai-chat-completions",
				);

				expect(endpoint).toBe(
					`https://bedrock-mantle.${region}.api.aws/v1/chat/completions`,
				);
			},
		);

		it.each(["global", "us"])("routes %s through Bedrock Runtime", (region) => {
			const endpoint = getProviderEndpoint(
				"aws-mantle",
				undefined,
				"gpt-6-astra",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				region,
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
			);
		});

		it("resolves the global endpoint from the region environment variable", () => {
			process.env.LLM_AWS_MANTLE_REGION = "global";
			expect(getProviderEndpoint("aws-mantle", undefined, "gpt-6-astra")).toBe(
				"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
			);
		});

		it.each([
			{ region: "us-east-1" },
			{ region: "us-east-2" },
			{ region: "us-west-2" },
		])("routes to the $region Mantle endpoint", ({ region }) => {
			const endpoint = getProviderEndpoint(
				"aws-mantle",
				undefined,
				"openai.gpt-5.6-terra",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				region,
				true,
			);

			expect(endpoint).toBe(
				`https://bedrock-mantle.${region}.api.aws/openai/v1/responses`,
			);
		});

		it("falls back to us-east-1 when no region is selected", () => {
			const endpoint = getProviderEndpoint(
				"aws-mantle",
				undefined,
				"openai.gpt-5.6-sol",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
			);

			expect(endpoint).toBe(
				"https://bedrock-mantle.us-east-1.api.aws/openai/v1/responses",
			);
		});

		it("prefers the selected region over LLM_AWS_MANTLE_REGION", () => {
			// The env var is a deployment-level default; a region resolved from the
			// request or from a provider key's options must still win.
			process.env.LLM_AWS_MANTLE_REGION = "us-east-1";

			const endpoint = getProviderEndpoint(
				"aws-mantle",
				undefined,
				"openai.gpt-5.6-terra",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"us-west-2",
				false, // read env vars
			);

			expect(endpoint).toBe(
				"https://bedrock-mantle.us-west-2.api.aws/openai/v1/responses",
			);
		});

		it("falls back to LLM_AWS_MANTLE_REGION when no region is selected", () => {
			process.env.LLM_AWS_MANTLE_REGION = "us-east-2";

			const endpoint = getProviderEndpoint(
				"aws-mantle",
				undefined,
				"openai.gpt-5.6-terra",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false, // read env vars
			);

			expect(endpoint).toBe(
				"https://bedrock-mantle.us-east-2.api.aws/openai/v1/responses",
			);
		});

		it("keeps an explicit base URL over the region-derived endpoint", () => {
			const endpoint = getProviderEndpoint(
				"aws-mantle",
				"https://mantle-proxy.internal",
				"openai.gpt-5.6-luna",
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"us-west-2",
				true,
			);

			expect(endpoint).toBe(
				"https://mantle-proxy.internal/openai/v1/responses",
			);
		});
	});
	describe("perplexity", () => {
		it("routes the Agent API mapping to /v1/agent", () => {
			expect(
				getProviderEndpoint("perplexity", undefined, "sonar", undefined, false),
			).toBe("https://api.perplexity.ai/v1/agent");
		});

		it("keeps mappings still on Sonar chat/completions", () => {
			expect(
				getProviderEndpoint(
					"perplexity",
					undefined,
					"sonar-pro",
					undefined,
					false,
				),
			).toBe("https://api.perplexity.ai/chat/completions");
		});
	});
});

it("routes GPT-6 Astra chat requests through Responses for tool support", () => {
	expect(
		getProviderEndpoint("openai", "https://example.com", "gpt-6-astra"),
	).toBe("https://example.com/v1/responses");
});

it.each([
	["kimi-k3.1-pro", "moonshot-kimi"],
	["kimi-k3.1-pro-highspeed", "moonshot-kimi"],
	["glm-5.3", "b1dd8hy2hqo1nb"],
])("routes Runpod %s to its public endpoint", (model, endpoint) => {
	delete process.env.LLM_RUNPOD_BASE_URL;
	expect(getProviderEndpoint("runpod", undefined, model)).toBe(
		`https://api.runpod.ai/v2/${endpoint}/openai/v1/chat/completions`,
	);
	process.env.LLM_RUNPOD_BASE_URL = "https://runpod-override.example";
	expect(getProviderEndpoint("runpod", undefined, model)).toBe(
		`https://runpod-override.example/v2/${endpoint}/openai/v1/chat/completions`,
	);
	expect(
		getProviderEndpoint("runpod", "https://proxy.example.com/runpod/", model),
	).toBe(
		`https://proxy.example.com/runpod/v2/${endpoint}/openai/v1/chat/completions`,
	);
});
function azureSlashRuns() {
	const path = "https://proxy.example.com/" + "/".repeat(20_000) + "path";
	for (const baseUrl of [path, path + "/".repeat(20_000)]) {
		expect(
			resolveAzureBaseUrl({
				providerKeyOptions: { env_config: { baseUrl } },
				skipEnvVars: true,
			}),
		).toBe(path);
	}
}

it(
	"preserves embedded slash runs while trimming only the Azure URL suffix",
	azureSlashRuns,
);

describe("getOpenAiV1Prefix", () => {
	it("returns each provider's OpenAI-compatible path prefix", () => {
		expect(getOpenAiV1Prefix("openai")).toBe("/v1");
		expect(getOpenAiV1Prefix("azure")).toBe("/openai/v1");
		expect(getOpenAiV1Prefix("cohere")).toBe("/compatibility/v1");
		expect(getProviderDefaultBaseUrl("cohere")).toBe("https://api.cohere.com");
	});
});

describe("getDecisionsUpstreamPath", () => {
	it("routes each decision wire format to its provider path", () => {
		expect(getDecisionsUpstreamPath("openai")).toBe("/v1/decisions");
		expect(getDecisionsUpstreamPath("google-ai-studio")).toBe(
			"/v1beta/decisions",
		);
		expect(getDecisionsUpstreamPath("azure", "openai")).toBe(
			"/openai/v1/decisions",
		);
		expect(getDecisionsUpstreamPath("azure")).toBe(
			"/providers/microsoft/v1/systemone",
		);
		expect(getDecisionsUpstreamPath("typesafe")).toBe("/v1/systemone");
		expect(getDecisionsUpstreamPath("perplexity")).toBe("/v1/decisions");
		expect(getDecisionsUpstreamPath("custom-carrier", "openai")).toBe(
			"/v1/decisions",
		);
	});
});
