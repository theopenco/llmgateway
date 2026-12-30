import { describe, expect, test } from "vitest";

import {
	buildProviderDirectory,
	indexableProviderIds,
	liveProviderCountries,
} from "./providers-catalog";

import type { ApiProvider } from "@llmgateway/shared/components";

function provider(id: string, headquarters: string): ApiProvider {
	return {
		id,
		name: id,
		status: "active",
		createdAt: "2026-01-01",
		description: null,
		cancellation: null,
		color: null,
		website: null,
		announcement: null,
		airsideProfile: {
			headquarters,
			website: null,
			statusPageUrl: null,
			termsUrl: null,
			privacyPolicyUrl: null,
			legalEntity: null,
			dataPolicy: null,
		},
	};
}

const mapping = (providerId: string) => ({
	providerId,
	status: "active" as const,
	deprecatedAt: null,
	deactivatedAt: null,
});

const providers = [
	provider("openai", "US"),
	provider("demo-east", "US"),
	provider("demo-west", "CA"),
];
const models = [
	{
		id: "shared",
		mappings: [
			mapping("openai"),
			mapping("openai"),
			mapping("demo-east"),
			mapping("demo-west"),
		],
	},
	{ id: "local", mappings: [mapping("demo-west")] },
];

describe("provider directory", () => {
	test("counts a model once across providers, regions and duplicate records", () => {
		const directory = buildProviderDirectory(providers, [...models, ...models]);
		expect(directory.modelCount).toBe(2);
		expect(directory.providers.map((p) => [p.id, p.modelsCount])).toEqual([
			["openai", 1],
			["demo-east", 1],
			["demo-west", 2],
		]);
	});

	test("counts the union for the requested headquarters, including DB-only carriers", () => {
		const us = buildProviderDirectory(providers, models, "US");
		expect(us.modelCount).toBe(1);
		expect(us.providers.map((p) => p.id)).toEqual(["openai", "demo-east"]);
		expect(buildProviderDirectory(providers, models, "CA").modelCount).toBe(2);
	});

	test("ignores internal, inactive and retired offers without resurrecting static counts", () => {
		const directory = buildProviderDirectory(
			[...providers, { ...provider("offline", "US"), status: "inactive" }],
			[
				{
					id: "hidden",
					mappings: [
						mapping("llmgateway"),
						mapping("custom"),
						mapping("quartz"),
						mapping("offline"),
						{ ...mapping("openai"), deactivatedAt: "2020-01-01" },
						{ ...mapping("demo-east"), deprecatedAt: "2020-01-01" },
						{ ...mapping("demo-west"), status: "inactive" },
					],
				},
			],
		);
		expect(directory.providers).toEqual([]);
		expect(directory.modelCount).toBe(0);
	});
});

describe("live provider countries", () => {
	const codes = (list: ApiProvider[]) =>
		liveProviderCountries(list, models).map((country) => country.code);

	test("follow the live directory, not every headquarters in the catalogue", () => {
		expect(codes(providers)).toEqual(["CA", "US"]);
	});

	test("ignore a declared code that is not a country", () => {
		expect(codes([providers[0], provider("demo-west", "UK")])).toEqual(["US"]);
	});
});

describe("provider pages in the sitemap", () => {
	const ids = indexableProviderIds(providers, models);

	test("keep catalogue providers that the directory leaves out", () => {
		expect(ids).toEqual(expect.arrayContaining(["nebius", "atria", "quartz"]));
	});

	test("add Airside carriers only while they have an active model", () => {
		expect(ids).toContain("demo-west");
		expect(
			indexableProviderIds([...providers, provider("demo-idle", "US")], models),
		).not.toContain("demo-idle");
	});

	test("leave out the placeholders and repeat nothing", () => {
		expect(ids).not.toContain("custom");
		expect(ids).not.toContain("llmgateway");
		expect(new Set(ids).size).toBe(ids.length);
	});
});
