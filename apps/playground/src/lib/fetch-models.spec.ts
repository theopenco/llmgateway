import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchModels } from "./fetch-models";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("fetchModels", () => {
	it("keeps only the declared model and mapping fields", async () => {
		const body = JSON.stringify({
			models: [
				{
					id: "spec-model",
					name: "Spec Model",
					output: ["text"],
					status: "active",
					logsCount: 12,
					unlistedProviderIds: [],
					mappings: [
						{
							id: "spec-mapping",
							providerId: "openai",
							inputPrice: "0.000001",
							speechGenerations: null,
							status: "active",
							avgTimeToFirstToken: 250,
							supportsDeveloperRole: true,
							pricingTiers: null,
						},
					],
				},
			],
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));

		const [model] = await fetchModels();

		expect(Object.keys(model!).sort()).toEqual(
			["id", "mappings", "name", "output", "status"].sort(),
		);
		expect(model!.mappings).toEqual([
			{
				id: "spec-mapping",
				providerId: "openai",
				inputPrice: "0.000001",
				speechGenerations: null,
				status: "active",
			},
		]);
	});

	it("adds a named row for each virtual alias", async () => {
		const target = {
			id: "deepseek-v4.1-flash-1214",
			name: "DeepSeek V4.1 Flash 1214",
			status: "active",
			mappings: [{ id: "spec-mapping", providerId: "deepseek" }],
		};
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ models: [target] })),
		);

		// Step past the memo the previous test filled.
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);

		expect(await fetchModels()).toMatchObject([
			target,
			{
				id: "deepseek-v4.1-flash-latest",
				name: "DeepSeek V4.1 Flash Latest",
				mappings: target.mappings,
			},
		]);
	});
});
