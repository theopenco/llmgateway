import { describe, expect, it } from "vitest";

import { ibmModels } from "./models/ibm.js";
import { inclusionaiModels } from "./models/inclusionai.js";
import { isLiveMapping } from "./providers.js";

import type { ModelDefinition } from "./models.js";

describe("DeepInfra December 2026 retirements", () => {
	it("retires deepinfra/granite-4.2-8b on 2026-12-03", () => {
		const deactivatedAt = new Date("2026-12-03");
		const mapping = (ibmModels as readonly ModelDefinition[])
			.find((model) => model.id === "granite-4.2-8b")
			?.providers.find((entry) => entry.providerId === "deepinfra");

		expect(mapping).toBeDefined();
		expect(mapping?.deprecatedAt).toBeUndefined();
		expect(mapping?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(mapping!, new Date(deactivatedAt.getTime() - 1))).toBe(
			true,
		);
		expect(isLiveMapping(mapping!, deactivatedAt)).toBe(false);
	});

	it("retires deepinfra/ling-3.0-flash-vl on 2026-12-15", () => {
		const deactivatedAt = new Date("2026-12-15");
		const mapping = (inclusionaiModels as readonly ModelDefinition[])
			.find((model) => model.id === "ling-3.0-flash-vl")
			?.providers.find((entry) => entry.providerId === "deepinfra");

		expect(mapping).toBeDefined();
		expect(mapping?.deprecatedAt).toEqual(new Date("2026-12-08"));
		expect(mapping?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(mapping!, new Date("2026-12-07"))).toBe(true);
		expect(isLiveMapping(mapping!, deactivatedAt)).toBe(false);
	});

	it("retires deepinfra/ling-3.0-flash on 2026-12-15 and keeps novita", () => {
		const deactivatedAt = new Date("2026-12-15");
		const model = (inclusionaiModels as readonly ModelDefinition[]).find(
			(entry) => entry.id === "ling-3.0-flash",
		);
		const mapping = model?.providers.find(
			(entry) => entry.providerId === "deepinfra",
		);
		const novita = model?.providers.find(
			(entry) => entry.providerId === "novita",
		);

		expect(mapping).toBeDefined();
		expect(mapping?.deprecatedAt).toEqual(new Date("2026-12-08"));
		expect(mapping?.deactivatedAt).toEqual(deactivatedAt);
		expect(isLiveMapping(mapping!, new Date("2026-12-07"))).toBe(true);
		expect(isLiveMapping(mapping!, deactivatedAt)).toBe(false);
		expect(novita).toBeDefined();
		expect(novita?.deprecatedAt).toBeUndefined();
		expect(novita?.deactivatedAt).toBeUndefined();
		expect(isLiveMapping(novita!, deactivatedAt)).toBe(true);
	});
});
