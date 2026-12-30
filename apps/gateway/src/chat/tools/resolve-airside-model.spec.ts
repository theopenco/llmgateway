import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	findAirsidePairsByBareName,
	findAirsideCustomProvider,
} from "@/lib/cached-queries.js";

import { getVirtualModelTarget } from "@llmgateway/models";

import { resolveAirsideModel } from "./resolve-airside-model.js";

import type { AirsideListedModel } from "@/lib/cached-queries.js";

vi.mock("@/lib/cached-queries.js", () => ({
	findAirsideCustomProvider: vi.fn(),
	findAirsidePairsByBareName: vi.fn(),
}));

describe("resolveAirsideModel for a retired catalogue model", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// A listing taken out of service still owns its provider's pair.
		vi.mocked(findAirsidePairsByBareName).mockResolvedValue({
			listings: [],
			unlisted: [{ modelId: "deepseek-v4.1-flash", providerId: "acme" }],
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("answers 410 with the latest alias once every mapping is past its date", async () => {
		vi.setSystemTime(new Date("2027-01-21T16:00:01Z"));
		const error: unknown = await resolveAirsideModel(
			"deepseek-v4.1-flash",
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HTTPException);
		expect((error as HTTPException).status).toBe(410);
		expect((error as HTTPException).message).toContain(
			'Use "deepseek-v4.1-flash-latest" instead',
		);
	});

	it("keeps routing to the catalogue mappings before the date", async () => {
		vi.setSystemTime(new Date("2027-01-21T15:59:59Z"));
		const resolution = await resolveAirsideModel("deepseek-v4.1-flash");
		expect(resolution?.modelInfoResult.activeProviders.length).toBeGreaterThan(
			0,
		);
	});
});

describe("resolveAirsideModel for a mapping with a replacement", () => {
	async function messageFor(model: string, siblings: string[]) {
		// Listings taken out of service own these providers' pairs.
		vi.mocked(findAirsidePairsByBareName).mockResolvedValue({
			listings: [],
			unlisted: siblings.map((providerId) => ({
				modelId: "hy4-flash",
				providerId,
			})),
		});
		const error: unknown = await resolveAirsideModel(model).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(HTTPException);
		expect((error as HTTPException).status).toBe(410);
		return (error as HTTPException).message;
	}

	it("names it for a pin whose own listing was taken out of service", async () => {
		expect(await messageFor("tencent/hy4-flash", ["tencent"])).toBe(
			'Provider tencent no longer serves model hy4-flash: the mapping has been deactivated. Use "tencent/hy4.1-flash" instead. The older model "hy4-flash" is still available from another provider when requested without a provider prefix.',
		);
	});

	it("does not offer the older model once every provider is out of service", async () => {
		expect(
			await messageFor("tencent/hy4-flash", [
				"tencent",
				"deepinfra",
				"fireworks",
			]),
		).toBe(
			'Provider tencent no longer serves model hy4-flash: the mapping has been deactivated. Use "tencent/hy4.1-flash" instead.',
		);
	});

	it("names it for a pin while another provider's listing is out of service", async () => {
		expect(await messageFor("tencent/hy4-flash", ["deepinfra"])).toContain(
			'Use "tencent/hy4.1-flash" instead.',
		);
	});

	it("names it without a prefix once no provider serves the model", async () => {
		expect(await messageFor("hy4-flash", ["deepinfra", "fireworks"])).toBe(
			'Model hy4-flash has been deactivated and is no longer available. Use "hy4.1-flash" instead.',
		);
	});
});

describe("virtual alias with only Airside mappings", () => {
	const alias = "deepseek-v4.1-flash-abliterated-latest";
	const canonical = "deepseek-v4.1-flash-1214-abliterated";
	const mappings = [
		{ providerId: "morph", externalId: "morph-cut", inputPrice: "0.1e-6" },
		{
			providerId: "consensusprotocol",
			externalId: "consensus-cut",
			inputPrice: "0.2e-6",
		},
	];

	it.each([undefined, "morph", "consensusprotocol"])(
		"routes through the dated listings with provider %s",
		async (provider) => {
			expect(getVirtualModelTarget(alias)?.providers).toEqual([]);
			vi.mocked(findAirsideCustomProvider).mockImplementation(
				async (providerId) => ({
					providerId,
					name: providerId,
					baseUrl: "https://example.invalid",
				}),
			);
			vi.mocked(findAirsidePairsByBareName).mockImplementation(async (id) => ({
				listings:
					id === canonical
						? mappings.map(
								(mapping) =>
									({
										model: { id: canonical },
										mapping: { ...mapping, modelId: canonical },
									}) as AirsideListedModel,
							)
						: [],
				unlisted: [],
			}));
			const resolved = await resolveAirsideModel(
				provider ? `${provider}/${alias}` : alias,
			);
			expect(resolved?.parseResult).toMatchObject({
				requestedModel: canonical,
				requestedProvider: provider,
			});
			expect(resolved?.modelInfoResult.activeProviders).toMatchObject(mappings);
			expect(resolved?.pricingMappings).toMatchObject(mappings);
		},
	);
});
