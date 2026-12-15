import { Buffer } from "node:buffer";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchModelsFromApi, fetchModelsResponseFromApi } from "./api-types";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("fetchModelsResponseFromApi", () => {
	it("bypasses Next's data cache for oversized catalogues", async () => {
		const body = JSON.stringify({
			models: [{ id: "large-model", description: "x".repeat(2 * 1024 * 1024) }],
		});
		expect(Buffer.byteLength(body)).toBeGreaterThan(2 * 1024 * 1024);

		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(body));

		const response = await fetchModelsResponseFromApi(
			"https://api.example.com",
		);

		expect(fetchMock).toHaveBeenCalledWith(
			"https://api.example.com/internal/models",
			{ cache: "no-store" },
		);
		expect(await response.text()).toBe(body);
	});
});

describe("fetchModelsFromApi", () => {
	it("keeps only the declared model and mapping fields", async () => {
		const body = JSON.stringify({
			models: [
				{
					id: "spec-model",
					name: "Spec Model",
					status: "active",
					logsCount: 12,
					statsUpdatedAt: "2026-01-01T00:00:00.000Z",
					mappings: [
						{
							id: "spec-mapping",
							providerId: "openai",
							source: "catalogue",
							inputPrice: "0.000001",
							discount: null,
							status: "active",
							avgTimeToFirstToken: 250,
							supportsDeveloperRole: true,
						},
					],
				},
			],
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));

		const [model] = await fetchModelsFromApi("https://pick.example.com");

		expect(Object.keys(model).sort()).toEqual(
			["id", "loungePlan", "mappings", "name", "premium", "status"].sort(),
		);
		expect(model.mappings).toEqual([
			{
				id: "spec-mapping",
				providerId: "openai",
				source: "catalogue",
				inputPrice: "0.000001",
				discount: null,
				status: "active",
			},
		]);
	});
});
