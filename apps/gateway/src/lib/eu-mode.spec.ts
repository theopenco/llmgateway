import { afterEach, describe, expect, it, vi } from "vitest";

import { applyPinnedDefaultRegions } from "@/chat/tools/pin-default-regions.js";

import {
	expandAllProviderRegions,
	models,
	type ProviderModelMapping,
} from "@llmgateway/models";

import {
	filterResidentCandidates,
	isEuCompliantProviderKey,
	isResidentCandidate,
	isResidentProviderKey,
	isEuUnavailableRoute,
	type RegionalProviderKey,
	assertRegionalGatewayInfraConfig,
} from "./eu-mode.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

function euMode() {
	vi.stubEnv("GATEWAY_REGION", "eu");
}

describe("isEuCompliantProviderKey", () => {
	it.each([
		[{ provider: "aws-bedrock", options: { aws_bedrock_region: "eu" } }, true],
		[
			{
				provider: "aws-bedrock",
				options: {
					aws_bedrock_region: "eu-central-1",
					aws_bedrock_region_prefix: "eu.",
				},
			},
			true,
		],
		[
			{
				provider: "aws-bedrock",
				options: {
					aws_bedrock_region: "eu",
					aws_bedrock_region_prefix: "global.",
				},
			},
			false,
		],
		[
			{
				provider: "aws-bedrock",
				options: {
					aws_bedrock_region: "eu-central-1",
					aws_bedrock_region_prefix: "",
				},
			},
			true,
		],
		[{ provider: "aws-bedrock", options: { aws_bedrock_region: "us" } }, false],
		[{ provider: "aws-bedrock", options: {} }, false],
		[
			{
				provider: "aws-bedrock",
				options: { aws_bedrock_region: "eu" },
				baseUrl: "https://proxy.example.com",
			},
			false,
		],
		[
			{
				provider: "alibaba",
				options: {
					alibaba_region: "eu-frankfurt",
					alibaba_workspace_id: "ws-abc",
				},
			},
			// The workspace's deployment scope may be Global.
			false,
		],
		[
			{ provider: "alibaba", options: { alibaba_region: "eu-frankfurt" } },
			false,
		],
		[
			{
				provider: "vertex-anthropic",
				options: { vertex_anthropic_region: "europe-west4" },
			},
			true,
		],
		[
			{
				provider: "vertex-anthropic",
				options: { vertex_anthropic_region: "us-east5" },
			},
			false,
		],
		[
			{
				provider: "vertex-anthropic",
				options: { vertex_anthropic_region: "eu" },
			},
			true,
		],
		[
			{
				provider: "vertex-anthropic",
				options: { vertex_anthropic_region: "global" },
			},
			false,
		],
		[{ provider: "vertex-anthropic", options: {} }, false],
		[
			{ provider: "google-vertex", options: { google_vertex_region: "eu" } },
			true,
		],
		[
			{
				provider: "google-vertex",
				options: { google_vertex_region: "global" },
			},
			false,
		],
		[{ provider: "google-vertex", options: {} }, false],
		[{ provider: "azure", options: {} }, false],
		[{ provider: "openai", options: {} }, false],
		[{ provider: "custom", options: {} }, false],
		// Provider-level EU location; Hetzner keys have no region or scope.
		[{ provider: "hetzner", options: {} }, true],
		[{ provider: "hetzner" }, true],
		[
			{
				provider: "hetzner",
				options: {},
				baseUrl: "https://proxy.example.com",
			},
			false,
		],
		// Customer Mistral keys call the default EEA host, api.mistral.ai.
		[{ provider: "mistral" }, true],
		[{ provider: "mistral", baseUrl: "https://api.us.mistral.ai" }, false],
		[{ provider: "mistral", baseUrl: "https://api.mistral.ai" }, false],
	] as [RegionalProviderKey, boolean][])("%o → %s", (key, expected) => {
		expect(isEuCompliantProviderKey(key)).toBe(expected);
	});
});

describe("isResidentProviderKey", () => {
	it("passes every key outside EU mode", () => {
		expect(isResidentProviderKey({ provider: "openai" })).toBe(true);
	});

	it("passes managed keys and checks organization keys in EU mode", () => {
		euMode();
		expect(isResidentProviderKey({ provider: "openai", managed: true })).toBe(
			true,
		);
		expect(isResidentProviderKey({ provider: "openai" })).toBe(false);
	});

	it("passes managed and customer Hetzner keys in EU mode", () => {
		euMode();
		expect(isResidentProviderKey({ provider: "hetzner", managed: true })).toBe(
			true,
		);
		expect(isResidentProviderKey({ provider: "hetzner" })).toBe(true);
	});

	it.each([
		[{ baseUrl: "https://llm-proxy.example.com" }, null, false],
		[null, "https://llm-proxy.example.com", false],
		[{ baseUrl: "https://aiplatform.googleapis.com" }, null, false],
		[
			{ baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" },
			null,
			false,
		],
		[
			{ baseUrl: "https://bedrock-runtime.eu-central-1.amazonaws.com" },
			null,
			true,
		],
		[{ baseUrl: "https://aiplatform.eu.rep.googleapis.com" }, null, true],
		[{ project: "managed-project" }, null, true],
		[{ baseUrl: "https://api.mistral.ai" }, null, true],
		[{ baseUrl: "https://api.us.mistral.ai" }, null, false],
	])(
		"managed key config %o, base URL %s → %s in EU mode",
		(config, baseUrl, expected) => {
			const key = { provider: "google-vertex", managed: true, config, baseUrl };
			expect(isResidentProviderKey(key)).toBe(true);
			euMode();
			expect(isResidentProviderKey(key)).toBe(expected);
		},
	);
});

describe("isResidentCandidate", () => {
	it("is identity outside EU mode", () => {
		expect(isResidentCandidate({ providerId: "openai" })).toBe(true);
	});

	it.each([
		[{ providerId: "aws-bedrock", region: "eu" }, true],
		[{ providerId: "aws-bedrock", region: "eu-west-3" }, true],
		[{ providerId: "aws-bedrock", region: "eu-west-2" }, false],
		[{ providerId: "aws-bedrock", region: "global" }, false],
		[{ providerId: "aws-bedrock" }, false],
		[{ providerId: "aws-mantle", region: "eu-north-1" }, true],
		[{ providerId: "alibaba", region: "eu-frankfurt" }, true],
		[{ providerId: "alibaba", region: "singapore" }, false],
		[{ providerId: "google-vertex", region: "eu" }, true],
		[{ providerId: "google-vertex", region: "global" }, false],
		[{ providerId: "google-vertex" }, false],
		[{ providerId: "vertex-anthropic", region: "eu" }, true],
		[{ providerId: "vertex-anthropic", region: "europe-west1" }, true],
		[{ providerId: "vertex-anthropic", region: "global" }, false],
		[{ providerId: "openai" }, false],
		[{ providerId: "hetzner" }, true],
		[{ providerId: "mistral" }, true],
		[{ providerId: "custom", customProviderName: "mine" }, false],
	])("%o → %s in EU mode", (mapping, expected) => {
		euMode();
		expect(isResidentCandidate(mapping)).toBe(expected);
	});

	it("accepts Hetzner with a managed or customer key in EU mode", () => {
		euMode();
		const hetzner = { providerId: "hetzner" };
		expect(
			isResidentCandidate(hetzner, { provider: "hetzner", managed: true }),
		).toBe(true);
		expect(isResidentCandidate(hetzner, { provider: "hetzner" })).toBe(true);
		expect(
			isResidentCandidate(hetzner, {
				provider: "hetzner",
				baseUrl: "https://proxy.example.com",
			}),
		).toBe(false);
	});
});

describe("candidate lists in EU mode", () => {
	const bedrockModel = models.find((model) =>
		expandAllProviderRegions(model.providers as ProviderModelMapping[]).some(
			(provider) =>
				provider.providerId === "aws-bedrock" && provider.region === "eu",
		),
	);

	it("finds a Bedrock model with an eu region", () => {
		expect(bedrockModel).toBeDefined();
	});

	it("keeps only EU regional variants after expansion and pinning", () => {
		euMode();
		const expanded = expandAllProviderRegions(
			bedrockModel!.providers as ProviderModelMapping[],
		);
		const filtered = filterResidentCandidates(expanded);
		expect(filtered.length).toBeGreaterThan(0);
		expect(filtered.every((m) => m.region && m.region !== "global")).toBe(true);
		const pinned = applyPinnedDefaultRegions(expanded);
		expect(pinned.map((m) => [m.providerId, m.region])).toEqual(
			filtered.map((m) => [m.providerId, m.region]),
		);
	});

	it("leaves US pinning unchanged", () => {
		const expanded = expandAllProviderRegions(
			bedrockModel!.providers as ProviderModelMapping[],
		);
		expect(filterResidentCandidates(expanded)).toBe(expanded);
		expect(
			applyPinnedDefaultRegions(expanded).some(
				(m) => m.providerId === "aws-bedrock" && m.region === "global",
			),
		).toBe(true);
	});
});

describe("Vertex candidate lists", () => {
	const vertexMappings = (modelId: string) =>
		expandAllProviderRegions(
			models.find((model) => model.id === modelId)!
				.providers as ProviderModelMapping[],
		).filter(
			(m) =>
				m.providerId === "google-vertex" || m.providerId === "vertex-anthropic",
		);

	it.each([
		["gemini-3.5-flash", "eu"],
		["claude-opus-4-7", "eu"],
		["claude-sonnet-4-6", "europe-west1"],
	])("%s keeps only %s in EU mode", (modelId, region) => {
		euMode();
		const pinned = applyPinnedDefaultRegions(vertexMappings(modelId));
		expect(pinned.map((m) => m.region)).toEqual([region]);
	});

	it.each(["gemini-3.5-flash", "claude-opus-4-7", "claude-sonnet-4-6"])(
		"%s keeps the root and global outside EU mode",
		(modelId) => {
			const pinned = applyPinnedDefaultRegions(vertexMappings(modelId));
			expect(pinned.map((m) => m.region)).toEqual([undefined, "global"]);
		},
	);
});

describe("isEuUnavailableRoute", () => {
	it.each([
		["/v1/videos", true],
		["/v1/videos/abc", true],
		["/v1/video-assets/x", true],
		["/v1/files", true],
		["/v1/batches/b", true],
		["/v1/realtime/client_secrets", true],
		["/v1/search", true],
		["/v1/chat/completions", false],
		["/v1/videosx", false],
	])("%s → %s", (path, expected) => {
		expect(isEuUnavailableRoute(path)).toBe(expected);
	});
});

describe("assertRegionalGatewayInfraConfig", () => {
	const base = {
		GATEWAY_REGION: "eu",
		NODE_ENV: "production",
		REDIS_HOST: "redis.eu.internal",
		STORAGE_REDIS_HOST: "storage-redis.eu.internal",
		LLM_CONTENT_FILTER_INTERNAL_URL:
			"http://safety-classifier.default.svc.cluster.local:80",
	};

	it("ignores the US gateway", () => {
		expect(() =>
			assertRegionalGatewayInfraConfig({ NODE_ENV: "production" }),
		).not.toThrow();
	});

	it.each([
		[undefined, undefined],
		["", undefined],
		["off", undefined],
		["disabled", "internal"],
		["monitor", "internal"],
		["enabled", "internal"],
	])("accepts LLM_CONTENT_FILTER_MODE=%s METHOD=%s", (mode, method) => {
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				LLM_CONTENT_FILTER_MODE: mode,
				LLM_CONTENT_FILTER_METHOD: method,
			}),
		).not.toThrow();
	});

	it.each([
		["monitor", undefined],
		["enabled", undefined],
		["openai", undefined],
		["openai", "internal"],
		["unknown", "internal"],
		// The runtime reads both verbatim; this would run as disabled.
		["ENABLED", "internal"],
	])("rejects LLM_CONTENT_FILTER_MODE=%s METHOD=%s", (mode, method) => {
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				LLM_CONTENT_FILTER_MODE: mode,
				LLM_CONTENT_FILTER_METHOD: method,
			}),
		).toThrow(/LLM_CONTENT_FILTER_MODE/);
	});

	it.each(["openai", "jev", "keywords", " internal ", "Internal"])(
		"rejects LLM_CONTENT_FILTER_METHOD=%s even with the filter off",
		(method) => {
			expect(() =>
				assertRegionalGatewayInfraConfig({
					...base,
					LLM_CONTENT_FILTER_METHOD: method,
				}),
			).toThrow(/LLM_CONTENT_FILTER_METHOD/);
		},
	);

	it("requires the internal classifier URL outside test and development", () => {
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				LLM_CONTENT_FILTER_INTERNAL_URL: undefined,
			}),
		).toThrow("LLM_CONTENT_FILTER_INTERNAL_URL must be set");
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				NODE_ENV: "test",
				LLM_CONTENT_FILTER_INTERNAL_URL: undefined,
			}),
		).not.toThrow();
	});

	it.each([
		"http://safety-classifier",
		"http://safety-classifier:8080",
		"http://safety-classifier.default.svc",
		"https://safety-classifier.default.svc.cluster.local/",
		"http://safety-classifier.default.svc.cluster.local./",
	])("accepts the in-cluster classifier URL %s", (url) => {
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				LLM_CONTENT_FILTER_INTERNAL_URL: url,
			}),
		).not.toThrow();
	});

	it.each([
		"https://classifier.example.com",
		"http://classifier.default.svc.cluster.local.example.com",
		"http://ws./",
		"http://safety-classifier.default.svc./",
		"http://10.0.0.5",
		"http://localhost:8080",
		"ftp://safety-classifier",
		"not a url",
	])("rejects the classifier URL %s", (url) => {
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				LLM_CONTENT_FILTER_INTERNAL_URL: url,
			}),
		).toThrow(/LLM_CONTENT_FILTER_INTERNAL_URL/);
	});

	it.each(["REDIS_HOST", "STORAGE_REDIS_HOST"])("requires %s", (name) => {
		expect(() =>
			assertRegionalGatewayInfraConfig({ ...base, [name]: undefined }),
		).toThrow(`${name} must be set`);
		expect(() =>
			assertRegionalGatewayInfraConfig({
				...base,
				NODE_ENV: "test",
				[name]: " ",
			}),
		).toThrow(`${name} must be set`);
	});

	it.each(["localhost", "127.0.0.1", "::1"])(
		"rejects a %s Redis host in production",
		(host) => {
			expect(() =>
				assertRegionalGatewayInfraConfig({ ...base, STORAGE_REDIS_HOST: host }),
			).toThrow("STORAGE_REDIS_HOST must not point at localhost");
		},
	);

	it.each(["test", "development"])(
		"allows localhost when NODE_ENV=%s",
		(env) => {
			expect(() =>
				assertRegionalGatewayInfraConfig({
					...base,
					NODE_ENV: env,
					REDIS_HOST: "localhost",
					STORAGE_REDIS_HOST: "localhost",
				}),
			).not.toThrow();
		},
	);
});
