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
});
