import { afterEach, describe, expect, it, vi } from "vitest";

import { applyPinnedDefaultRegions } from "@/chat/tools/pin-default-regions.js";

import {
	expandAllProviderRegions,
	models,
	type ProviderModelMapping,
} from "@llmgateway/models";

import {
	filterEuResidentCandidates,
	isEuCompliantProviderKey,
	isEuResidentCandidate,
	isEuResidentProviderKey,
	isEuUnavailableRoute,
	type EuProviderKeyLike,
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
		[{ provider: "azure", options: {} }, false],
		[{ provider: "openai", options: {} }, false],
		[{ provider: "custom", options: {} }, false],
	] as [EuProviderKeyLike, boolean][])("%o → %s", (key, expected) => {
		expect(isEuCompliantProviderKey(key)).toBe(expected);
	});
});

describe("isEuResidentProviderKey", () => {
	it("passes every key outside EU mode", () => {
		expect(isEuResidentProviderKey({ provider: "openai" })).toBe(true);
	});

	it("passes managed keys and checks organization keys in EU mode", () => {
		euMode();
		expect(isEuResidentProviderKey({ provider: "openai", managed: true })).toBe(
			true,
		);
		expect(isEuResidentProviderKey({ provider: "openai" })).toBe(false);
	});
});

describe("isEuResidentCandidate", () => {
	it("is identity outside EU mode", () => {
		expect(isEuResidentCandidate({ providerId: "openai" })).toBe(true);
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
		[{ providerId: "openai" }, false],
		[{ providerId: "custom", customProviderName: "mine" }, false],
	])("%o → %s in EU mode", (mapping, expected) => {
		euMode();
		expect(isEuResidentCandidate(mapping)).toBe(expected);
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
		const filtered = filterEuResidentCandidates(expanded);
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
		expect(filterEuResidentCandidates(expanded)).toBe(expanded);
		expect(
			applyPinnedDefaultRegions(expanded).some(
				(m) => m.providerId === "aws-bedrock" && m.region === "global",
			),
		).toBe(true);
	});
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
