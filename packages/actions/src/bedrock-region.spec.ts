import { describe, expect, it } from "vitest";

import {
	bedrockKeyCanServeRegion,
	bedrockKeyStaysInEurope,
	toBedrockRegionBaseUrl,
} from "./bedrock-region.js";

describe("toBedrockRegionBaseUrl", () => {
	it.each([
		[
			"https://bedrock-runtime.us-east-1.amazonaws.com",
			"https://bedrock-runtime.us-west-2.amazonaws.com/",
		],
		[
			"https://bedrock-runtime-fips.us-east-1.amazonaws.com",
			"https://bedrock-runtime-fips.us-west-2.amazonaws.com/",
		],
		[
			"https://bedrock-mantle.us-east-1.api.aws/openai/v1",
			"https://bedrock-mantle.us-west-2.api.aws/openai/v1",
		],
	])("moves Amazon's address %s", (baseUrl, expected) => {
		expect(toBedrockRegionBaseUrl(baseUrl, "us-west-2")).toBe(expected);
	});

	it.each([
		"https://bedrock-runtime.us-west-2.amazonaws.com",
		"https://bedrock-runtime.us-gov-west-1.amazonaws.com",
		"https://vpce-0a1b.bedrock-runtime.us-east-1.vpce.amazonaws.com",
		"https://bedrock-runtime.us-east-1.amazonaws.com.example.com",
		"https://proxy.example.com/bedrock-runtime.us-east-1.amazonaws.com",
		"not a url",
	])("leaves %s as configured", (baseUrl) => {
		expect(toBedrockRegionBaseUrl(baseUrl, "us-west-2")).toBe(baseUrl);
	});

	it.each([undefined, "global", "us", "eu"])(
		"leaves the address for region %s, which is not a single AWS region",
		(region) => {
			const baseUrl = "https://bedrock-runtime.us-east-1.amazonaws.com";
			expect(toBedrockRegionBaseUrl(baseUrl, region)).toBe(baseUrl);
		},
	);
});

describe("keys set up for Europe", () => {
	const address = (region: string) => ({
		baseUrl: `https://bedrock-runtime.${region}.amazonaws.com`,
	});

	it.each([
		address("eu-central-1"),
		address("eu-west-2"),
		{ config: address("eu-north-1") },
		{ config: { region: "eu." } },
		{ region: "eu-west-1" },
		{ options: { aws_bedrock_region: "eu" as const } },
		{ options: { aws_bedrock_region_prefix: "eu." as const } },
		{
			...address("us-east-1"),
			options: { aws_bedrock_region: "eu" as const },
		},
	])("holds back %o from a region outside the EU", (key) => {
		expect(bedrockKeyStaysInEurope(key, "us-west-2")).toBe(true);
		expect(bedrockKeyCanServeRegion(key, "us-west-2")).toBe(false);
	});

	it.each([
		{
			baseUrl: "https://proxy.example.com",
			options: { aws_bedrock_region: "eu" as const },
		},
		{
			baseUrl:
				"https://vpce-0a1b.bedrock-runtime.eu-central-1.vpce.amazonaws.com",
		},
	])("uses %o at its own address only", (key) => {
		expect(bedrockKeyStaysInEurope(key, "us-west-2")).toBe(true);
		expect(bedrockKeyCanServeRegion(key, "us-west-2")).toBe(true);
	});

	it.each([
		{},
		address("us-east-1"),
		{ options: { aws_bedrock_region: "us-east-1" as const } },
	])("lets %o serve us-west-2", (key) => {
		expect(bedrockKeyStaysInEurope(key, "us-west-2")).toBe(false);
		expect(bedrockKeyCanServeRegion(key, "us-west-2")).toBe(true);
	});

	it.each([
		["eu-central-1", "eu-west-1", true],
		["eu-west-2", "eu-west-2", true],
		["eu-central-1", "eu-west-2", false],
		["eu-central-1", undefined, true],
		["eu-central-1", "global", true],
	])("a key in %s for a model in %s: %s", (keyRegion, region, expected) => {
		expect(bedrockKeyCanServeRegion(address(keyRegion), region)).toBe(expected);
	});
});
