import { afterEach, describe, expect, it, vi } from "vitest";

import { getProviderDefinition } from "@llmgateway/models";

import {
	assertEuResidentUpstreamUrl,
	assertGatewayRegionConfig,
	EuResidencyError,
	getLogGatewayRegion,
	isEuBedrockModelId,
	isEuGatewayMode,
	isEuResidentUpstreamRequest,
	isEuResidentUpstreamUrl,
} from "./eu-residency.js";
import {
	getProviderEndpoint,
	getVertexLocationBaseUrl,
	ProviderConfigError,
} from "./get-provider-endpoint.js";

import type { ProviderKeyOptions } from "@llmgateway/db";

afterEach(() => {
	vi.unstubAllEnvs();
});

function euMode() {
	vi.stubEnv("GATEWAY_REGION", "eu");
}

function bedrock(
	region: string | undefined,
	options?: ProviderKeyOptions,
	baseUrl?: string,
) {
	return getProviderEndpoint(
		"aws-bedrock",
		baseUrl,
		"anthropic.claude-haiku-4-5-20251001-v1:0",
		undefined,
		false,
		undefined,
		undefined,
		options,
		undefined,
		undefined,
		region,
		true,
	);
}

function mantle(region: string) {
	return getProviderEndpoint(
		"aws-mantle",
		undefined,
		"gpt-oss-120b",
		undefined,
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		region,
		true,
		"gpt-oss-120b",
		undefined,
		undefined,
		"openai-chat-completions",
	);
}

function gemini(region: string | undefined, options?: ProviderKeyOptions) {
	return getProviderEndpoint(
		"google-vertex",
		undefined,
		"gemini-3.5-flash",
		"token",
		false,
		undefined,
		undefined,
		{ google_vertex_project_id: "p", ...options },
		undefined,
		undefined,
		region,
		true,
		undefined,
		"oauth",
	);
}

function claude(
	model: string,
	region: string | undefined,
	options?: ProviderKeyOptions,
) {
	return getProviderEndpoint(
		"vertex-anthropic",
		undefined,
		model,
		JSON.stringify({ project_id: "p" }),
		false,
		undefined,
		undefined,
		options,
		undefined,
		undefined,
		region,
		true,
	);
}

function alibaba(region: string | undefined, options?: ProviderKeyOptions) {
	return getProviderEndpoint(
		"alibaba",
		undefined,
		"qwen3.7-max",
		undefined,
		false,
		undefined,
		undefined,
		options,
		undefined,
		undefined,
		region,
		true,
	);
}

describe("isEuGatewayMode", () => {
	it("is on only for GATEWAY_REGION=eu", () => {
		vi.stubEnv("GATEWAY_REGION", "");
		expect(isEuGatewayMode()).toBe(false);
		expect(getLogGatewayRegion()).toBeNull();
		vi.stubEnv("GATEWAY_REGION", "us");
		expect(isEuGatewayMode()).toBe(false);
		euMode();
		expect(isEuGatewayMode()).toBe(true);
		expect(getLogGatewayRegion()).toBe("eu");
	});
});

describe("isEuResidentUpstreamUrl", () => {
	it.each([
		"https://bedrock-runtime.eu-central-1.amazonaws.com/model/eu.anthropic.claude/converse",
		"https://bedrock-runtime.eu-west-3.amazonaws.com/model/anthropic.claude/converse",
		"https://bedrock-mantle.eu-north-1.api.aws/v1/chat/completions",
		"https://ws-abc.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
		"https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/europe-west4/publishers/google/models/m:generateContent",
		"https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/publishers/google/models/m:generateContent",
		// Provider-level EU location (PROVIDER_INFERENCE_LOCATIONS).
		"https://inference.hetzner.com/v1/chat/completions",
		"https://inference.hetzner.com/v1/embeddings",
		// Mistral's default (EEA) host: chat, FIM and OCR.
		"https://api.mistral.ai/v1/chat/completions",
		"https://api.mistral.ai/v1/fim/completions",
		"https://api.mistral.ai/v1/ocr",
	])("accepts %s", (url) => {
		expect(isEuResidentUpstreamUrl(url)).toBe(true);
	});

	it.each([
		// Global and US hosts.
		"https://bedrock-runtime.us-east-1.amazonaws.com/model/eu.anthropic.claude/converse",
		"https://bedrock-mantle.us-west-2.api.aws/v1/chat/completions",
		"https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/m:generateContent",
		"https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
		"https://api.openai.com/v1/chat/completions",
		// UK / Switzerland are not EU.
		"https://bedrock-runtime.eu-west-2.amazonaws.com/model/anthropic.claude/converse",
		"https://europe-west2-aiplatform.googleapis.com/v1/projects/p/locations/europe-west2/x",
		// EU host, non-EU inference profile or location.
		"https://bedrock-runtime.eu-central-1.amazonaws.com/model/global.anthropic.claude/converse",
		"https://bedrock-runtime.eu-central-1.amazonaws.com/model/us.anthropic.claude/converse",
		"https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/x",
		// Alibaba shared trial host.
		"https://trial.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
		// Azure is not EU in v1.
		"https://my-resource.openai.azure.com/openai/deployments/x/chat/completions",
		// Plain HTTP and junk.
		"http://bedrock-runtime.eu-central-1.amazonaws.com/model/anthropic.claude/converse",
		"http://inference.hetzner.com/v1/chat/completions",
		"http://api.mistral.ai/v1/chat/completions",
		// Mistral's US endpoint and any other Mistral host.
		"https://api.us.mistral.ai/v1/chat/completions",
		"https://codestral.mistral.ai/v1/fim/completions",
		"https://mistral.ai/v1/chat/completions",
		"https://api.mistral.ai.example.com/v1/chat/completions",
		"not a url",
	])("rejects %s", (url) => {
		expect(isEuResidentUpstreamUrl(url)).toBe(false);
	});
});

describe("isEuResidentUpstreamRequest", () => {
	const messages =
		"https://bedrock-mantle.eu-central-1.api.aws/anthropic/v1/messages";

	it.each([
		["anthropic.claude-opus-5-5", true],
		["eu.anthropic.claude-opus-5-5", true],
		["global.anthropic.claude-opus-5-5", false],
		["us.anthropic.claude-opus-5-5", false],
		["GLOBAL.anthropic.claude-opus-5-5", false],
	])("checks the Bedrock body model %s", (model, expected) => {
		expect(
			isEuResidentUpstreamRequest(messages, JSON.stringify({ model })),
		).toBe(expected);
	});

	it("accepts a Bedrock body without a model", () => {
		expect(
			isEuResidentUpstreamRequest(
				"https://bedrock-runtime.eu-central-1.amazonaws.com/model/eu.anthropic.claude/invoke",
				JSON.stringify({ anthropic_version: "bedrock-2023-05-31" }),
			),
		).toBe(true);
	});

	it.each(["not json", JSON.stringify({ model: 42 })])(
		"rejects an unreadable Bedrock body model: %s",
		(body) => {
			expect(isEuResidentUpstreamRequest(messages, body)).toBe(false);
		},
	);

	it("ignores the body outside Bedrock and still checks the URL", () => {
		const body = JSON.stringify({ model: "global.x" });
		expect(
			isEuResidentUpstreamRequest(
				"https://ws-abc.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
				body,
			),
		).toBe(true);
		expect(
			isEuResidentUpstreamRequest(
				"https://bedrock-mantle.us-west-2.api.aws/anthropic/v1/messages",
				JSON.stringify({ model: "anthropic.claude" }),
			),
		).toBe(false);
	});
});

describe("assertEuResidentUpstreamUrl", () => {
	it("is a no-op outside EU mode", () => {
		expect(() =>
			assertEuResidentUpstreamUrl("https://api.openai.com/v1/chat/completions"),
		).not.toThrow();
	});

	it("throws EuResidencyError in EU mode", () => {
		euMode();
		expect(() =>
			assertEuResidentUpstreamUrl("https://api.openai.com/v1/chat/completions"),
		).toThrow(EuResidencyError);
	});

	it("checks the Bedrock body model in EU mode", () => {
		euMode();
		const url =
			"https://bedrock-mantle.eu-central-1.api.aws/anthropic/v1/messages";
		const body = (model: string) => JSON.stringify({ model });
		expect(() =>
			assertEuResidentUpstreamUrl(url, body("global.anthropic.claude")),
		).toThrow(EuResidencyError);
		expect(() =>
			assertEuResidentUpstreamUrl(
				url,
				new TextEncoder().encode(body("us.anthropic.claude")),
			),
		).toThrow(EuResidencyError);
		expect(() =>
			assertEuResidentUpstreamUrl(url, body("eu.anthropic.claude")),
		).not.toThrow();
		expect(() => assertEuResidentUpstreamUrl(url)).not.toThrow();
	});
});

describe("isEuBedrockModelId", () => {
	it.each([
		["anthropic.claude-opus-5-5", true],
		["eu.anthropic.claude-opus-5-5", true],
		["global.anthropic.claude-opus-5-5", false],
		[
			"arn:aws:bedrock:eu-central-1:123456789012:inference-profile/eu.anthropic.claude-opus-5-5",
			true,
		],
		[
			"arn:aws:bedrock:eu-central-1:123456789012:inference-profile/global.anthropic.claude-opus-5-5",
			false,
		],
		[
			"arn:aws:bedrock:eu-central-1::foundation-model/anthropic.claude-opus-5-5",
			true,
		],
		[
			"arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-5-5",
			false,
		],
		[
			"arn:aws:bedrock:eu-central-1:123456789012:application-inference-profile/abc123",
			false,
		],
		["arn:aws:bedrock:eu-central-1", false],
	])("%s → %s", (modelId, expected) => {
		expect(isEuBedrockModelId(modelId)).toBe(expected);
	});

	it("checks an ARN in the URL path and the body", () => {
		const arn =
			"arn:aws:bedrock:eu-central-1:123456789012:inference-profile/global.anthropic.claude-opus-5-5";
		expect(
			isEuResidentUpstreamUrl(
				`https://bedrock-runtime.eu-central-1.amazonaws.com/model/${encodeURIComponent(arn)}/converse`,
			),
		).toBe(false);
		expect(
			isEuResidentUpstreamRequest(
				"https://bedrock-mantle.eu-central-1.api.aws/anthropic/v1/messages",
				JSON.stringify({ model: arn }),
			),
		).toBe(false);
	});
});

describe("getProviderEndpoint in EU mode", () => {
	it("keeps US behaviour byte-identical outside EU mode", () => {
		expect(bedrock(undefined)).toBe(
			"https://bedrock-runtime.us-east-1.amazonaws.com/model/global.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
		);
		expect(alibaba("eu-frankfurt")).toBe(
			"https://trial.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
		);
	});

	it("resolves the Bedrock eu profile from eu-central-1", () => {
		euMode();
		expect(bedrock("eu")).toBe(
			"https://bedrock-runtime.eu-central-1.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1:0/converse",
		);
	});

	it.each([undefined, "global", "us", "eu-west-2"])(
		"refuses Bedrock region %s",
		(region) => {
			euMode();
			expect(() => bedrock(region)).toThrow(EuResidencyError);
		},
	);

	it("refuses a non-EU Bedrock prefix override on an EU region", () => {
		euMode();
		expect(() =>
			bedrock("eu-central-1", { aws_bedrock_region_prefix: "global." }),
		).toThrow(EuResidencyError);
		expect(() =>
			bedrock("eu-central-1", { aws_bedrock_region_prefix: "us." }),
		).toThrow(EuResidencyError);
	});

	it("refuses a Bedrock base URL outside the EU", () => {
		euMode();
		expect(() =>
			bedrock("eu", undefined, "https://bedrock.proxy.example.com"),
		).toThrow(EuResidencyError);
	});

	it.each(["eu-central-1", "eu-north-1", "eu-west-1"])(
		"resolves Mantle in %s",
		(region) => {
			euMode();
			expect(mantle(region)).toBe(
				`https://bedrock-mantle.${region}.api.aws/v1/chat/completions`,
			);
		},
	);

	it.each(["us-east-1", "eu-west-2", "ap-northeast-1"])(
		"refuses Mantle in %s",
		(region) => {
			euMode();
			expect(() => mantle(region)).toThrow(EuResidencyError);
		},
	);

	it("resolves the Alibaba Frankfurt workspace host", () => {
		euMode();
		expect(alibaba("eu-frankfurt", { alibaba_workspace_id: "ws-abc" })).toBe(
			"https://ws-abc.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
		);
	});

	it("never falls back to the Alibaba trial host", () => {
		euMode();
		expect(() => alibaba("eu-frankfurt")).toThrow(EuResidencyError);
	});

	it.each([undefined, "singapore", "us-virginia"])(
		"refuses Alibaba region %s",
		(region) => {
			euMode();
			expect(() => alibaba(region)).toThrow(EuResidencyError);
		},
	);
});

describe("Vertex regions", () => {
	const geminiUrl = (host: string, location: string) =>
		`https://${host}/v1/projects/p/locations/${location}/publishers/google/models/gemini-3.5-flash:generateContent`;
	const claudeUrl = (host: string, location: string, model: string) =>
		`https://${host}/v1/projects/p/locations/${location}/publishers/anthropic/models/${model}:rawPredict`;
	const EU_REP_HOST = "aiplatform.eu.rep.googleapis.com";

	function vertexEnv(anthropicRegion?: string) {
		vi.stubEnv("LLM_VERTEX_ANTHROPIC_REGION", anthropicRegion);
	}

	it.each(["google-vertex", "vertex-anthropic"])(
		"lists %s regions whose hosts match the endpoint builder",
		(providerId) => {
			const regionConfig = getProviderDefinition(providerId)?.regionConfig;
			for (const { id } of regionConfig?.regions ?? []) {
				expect(regionConfig?.endpointMap[id]).toBe(
					getVertexLocationBaseUrl(id),
				);
			}
			expect(regionConfig?.endpointMap.eu).toBe(`https://${EU_REP_HOST}`);
		},
	);

	it("rejects a location that is not a hostname label", () => {
		expect(() => getVertexLocationBaseUrl("evil.example.com/")).toThrow(
			ProviderConfigError,
		);
	});

	it("keeps the default deployments unchanged outside EU mode", () => {
		vertexEnv();
		for (const region of [undefined, "global"]) {
			expect(gemini(region)).toBe(
				geminiUrl("aiplatform.googleapis.com", "global"),
			);
			expect(claude("claude-opus-4-7", region)).toBe(
				claudeUrl("aiplatform.googleapis.com", "global", "claude-opus-4-7"),
			);
		}
	});

	it("keeps the env and credential location for default traffic", () => {
		vertexEnv("us-east5");
		expect(claude("claude-opus-4-7", "global")).toBe(
			claudeUrl(
				"us-east5-aiplatform.googleapis.com",
				"us-east5",
				"claude-opus-4-7",
			),
		);
		vertexEnv();
		expect(
			claude("claude-opus-4-7", "global", {
				env_config: { region: "us-east5" },
			}),
		).toBe(
			claudeUrl(
				"us-east5-aiplatform.googleapis.com",
				"us-east5",
				"claude-opus-4-7",
			),
		);
	});

	it("routes a regional mapping to its location's host", () => {
		vertexEnv("us-east5");
		expect(gemini("eu")).toBe(geminiUrl(EU_REP_HOST, "eu"));
		expect(claude("claude-opus-4-7", "eu")).toBe(
			claudeUrl(EU_REP_HOST, "eu", "claude-opus-4-7"),
		);
		expect(
			claude("claude-sonnet-4-6", "europe-west1", {
				env_config: { region: "us-east5" },
			}),
		).toBe(
			claudeUrl(
				"europe-west1-aiplatform.googleapis.com",
				"europe-west1",
				"claude-sonnet-4-6",
			),
		);
	});

	it("routes a key's region option to its location's host", () => {
		vertexEnv();
		expect(gemini(undefined, { google_vertex_region: "eu" })).toBe(
			geminiUrl(EU_REP_HOST, "eu"),
		);
		expect(
			claude("claude-opus-4-7", undefined, { vertex_anthropic_region: "eu" }),
		).toBe(claudeUrl(EU_REP_HOST, "eu", "claude-opus-4-7"));
	});

	it("resolves EU locations in EU mode", () => {
		euMode();
		vertexEnv();
		expect(gemini("eu")).toBe(geminiUrl(EU_REP_HOST, "eu"));
		expect(claude("claude-opus-4-7", "eu")).toBe(
			claudeUrl(EU_REP_HOST, "eu", "claude-opus-4-7"),
		);
		expect(claude("claude-sonnet-4-6", "europe-west1")).toBe(
			claudeUrl(
				"europe-west1-aiplatform.googleapis.com",
				"europe-west1",
				"claude-sonnet-4-6",
			),
		);
	});

	it.each([undefined, "global"])(
		"never resolves the global endpoint in EU mode (region %s)",
		(region) => {
			euMode();
			vertexEnv();
			expect(() => gemini(region)).toThrow(EuResidencyError);
			expect(() => claude("claude-opus-4-7", region)).toThrow(EuResidencyError);
		},
	);

	it("refuses a non-EU key region in EU mode", () => {
		euMode();
		vertexEnv();
		expect(() =>
			claude("claude-opus-4-7", undefined, {
				vertex_anthropic_region: "us-east5",
			}),
		).toThrow(EuResidencyError);
	});
});

describe("assertGatewayRegionConfig", () => {
	it("accepts unset, us and eu", () => {
		expect(() => assertGatewayRegionConfig({})).not.toThrow();
		expect(() =>
			assertGatewayRegionConfig({ GATEWAY_REGION: "us" }),
		).not.toThrow();
		expect(() =>
			assertGatewayRegionConfig({ GATEWAY_REGION: "eu" }),
		).not.toThrow();
	});

	it("rejects an unknown region", () => {
		expect(() => assertGatewayRegionConfig({ GATEWAY_REGION: "EU" })).toThrow(
			/GATEWAY_REGION/,
		);
	});

	it("ignores US config outside EU mode", () => {
		expect(() =>
			assertGatewayRegionConfig({
				LLM_GOOGLE_VERTEX_REGION: "us-central1",
				LLM_AWS_BEDROCK_REGION: "global.",
			}),
		).not.toThrow();
	});

	it.each([
		{ LLM_GOOGLE_VERTEX_REGION: "us-central1" },
		{ LLM_VERTEX_ANTHROPIC_REGION: "europe-west4,us-east5" },
		{ LLM_AWS_BEDROCK_REGION: "global." },
		{
			LLM_AWS_BEDROCK_BASE_URL:
				"https://bedrock-runtime.us-east-1.amazonaws.com",
		},
	])("rejects non-EU config in EU mode: %o", (env) => {
		expect(() =>
			assertGatewayRegionConfig({ GATEWAY_REGION: "eu", ...env }),
		).toThrow(/GATEWAY_REGION=eu/);
	});

	it("accepts EU config in EU mode", () => {
		expect(() =>
			assertGatewayRegionConfig({
				GATEWAY_REGION: "eu",
				LLM_GOOGLE_VERTEX_REGION: "europe-west4",
				LLM_VERTEX_ANTHROPIC_REGION: "eu",
				LLM_AWS_BEDROCK_REGION: "eu.",
				LLM_AWS_BEDROCK_BASE_URL:
					"https://bedrock-runtime.eu-central-1.amazonaws.com",
			}),
		).not.toThrow();
	});
});
