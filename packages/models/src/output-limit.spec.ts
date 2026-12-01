import { describe, expect, it } from "vitest";

import { models, type ProviderModelMapping } from "./models.js";
import {
	boundListedMaxOutput,
	getEffectiveMaxOutput,
	getModelLevelLimits,
	getReferenceMaxOutput,
} from "./output-limit.js";

function mapping(
	contextSize: number | undefined,
	maxOutput: number | undefined,
	extra: Partial<ProviderModelMapping> = {},
): ProviderModelMapping {
	return {
		providerId: "p",
		externalId: "x",
		contextSize,
		maxOutput,
		...extra,
	} as ProviderModelMapping;
}

const UNKNOWN_MODEL = "not-a-catalogue-model";
const PAST = new Date("2000-01-01T00:00:00Z");

describe("getEffectiveMaxOutput", () => {
	it("never exceeds the mapping's own window", () => {
		expect(getEffectiveMaxOutput(mapping(100_000, 200_000))).toBe(100_000);
		expect(getEffectiveMaxOutput(mapping(100_000, 8_000))).toBe(8_000);
		expect(getEffectiveMaxOutput(mapping(undefined, 8_000))).toBe(8_000);
		expect(getEffectiveMaxOutput(mapping(100_000, undefined))).toBeUndefined();
	});
});

describe("getReferenceMaxOutput", () => {
	it("is the largest active catalogue output cap", () => {
		const model = models.find((m) => m.id === "deepseek-v4.1-flash-1017")!;
		const caps = (model.providers as ProviderModelMapping[])
			.filter((p) => !p.deactivatedAt || p.deactivatedAt > new Date())
			.map((p) => getEffectiveMaxOutput(p))
			.filter((cap): cap is number => cap !== undefined);
		expect(getReferenceMaxOutput("deepseek-v4.1-flash-1017")).toBe(
			Math.max(...caps),
		);
		// Aliases resolve to the same model.
		expect(getReferenceMaxOutput("deepseek-v4.1-flash-latest")).toBe(
			Math.max(...caps),
		);
	});

	it("is undefined outside the catalogue", () => {
		expect(getReferenceMaxOutput(UNKNOWN_MODEL)).toBeUndefined();
	});
});

describe("boundListedMaxOutput", () => {
	const modelId = "deepseek-v4.1-flash-1017";
	const reference = getReferenceMaxOutput(modelId)!;

	it("caps a listing that declares its whole window as output", () => {
		expect(reference).toBeLessThan(1_048_576);
		expect(
			boundListedMaxOutput(modelId, {
				maxOutput: 1_048_576,
				contextSize: 1_048_576,
			}),
		).toBe(reference);
	});

	it("gives a listing without a cap the catalogue cap", () => {
		expect(
			boundListedMaxOutput(modelId, {
				maxOutput: undefined,
				contextSize: 1_048_576,
			}),
		).toBe(reference);
	});

	it("keeps a smaller declared cap and never exceeds the listing's window", () => {
		expect(
			boundListedMaxOutput(modelId, {
				maxOutput: 65_536,
				contextSize: 1_048_576,
			}),
		).toBe(65_536);
		expect(
			boundListedMaxOutput(modelId, {
				maxOutput: undefined,
				contextSize: 200_000,
			}),
		).toBe(200_000);
	});

	it("only bounds a model outside the catalogue by its window", () => {
		expect(
			boundListedMaxOutput(UNKNOWN_MODEL, {
				maxOutput: 300_000,
				contextSize: 262_144,
			}),
		).toBe(262_144);
		expect(
			boundListedMaxOutput(UNKNOWN_MODEL, {
				maxOutput: undefined,
				contextSize: 262_144,
			}),
		).toBeUndefined();
	});
});

describe("getModelLevelLimits", () => {
	it("advertises the largest window and output cap among active mappings", () => {
		expect(
			getModelLevelLimits([
				mapping(1_048_576, 131_072),
				mapping(1_000_000, 393_216),
				mapping(262_144, undefined),
				mapping(2_000_000, 1_000_000, { deactivatedAt: PAST }),
			]),
		).toEqual({ contextLength: 1_048_576, maxOutput: 393_216 });
	});

	it("caps each mapping's output by its own window", () => {
		expect(getModelLevelLimits([mapping(32_768, 65_536)]).maxOutput).toBe(
			32_768,
		);
	});

	it("counts a region's own window and cap", () => {
		expect(
			getModelLevelLimits([
				mapping(32_768, 8_192, {
					regions: [
						{ id: "cn-beijing", contextSize: 131_072, maxOutput: 16_384 },
					],
				}),
			]),
		).toEqual({ contextLength: 131_072, maxOutput: 16_384 });
	});

	it("omits limits no mapping declares", () => {
		expect(getModelLevelLimits([mapping(undefined, undefined)])).toEqual({
			contextLength: undefined,
			maxOutput: undefined,
		});
	});

	it("keeps the window of a fully deactivated model, but no output cap", () => {
		expect(
			getModelLevelLimits([mapping(128_000, 4_096, { deactivatedAt: PAST })]),
		).toEqual({ contextLength: 128_000, maxOutput: undefined });
	});
});
