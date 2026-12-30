import { describe, expect, it } from "vitest";

import { ibmModels } from "./models/ibm.js";
import { inclusionaiModels } from "./models/inclusionai.js";
import { tencentModels } from "./models/tencent.js";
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

describe("DeepInfra January 2027 retirements", () => {
	it("retires deepinfra/ling-3.2-flash on 2027-01-04 for ling-3.3-flash", () => {
		const deactivatedAt = new Date("2027-01-04");
		const find = (id: string) =>
			(inclusionaiModels as readonly ModelDefinition[])
				.find((model) => model.id === id)
				?.providers.find((entry) => entry.providerId === "deepinfra");
		const mapping = find("ling-3.2-flash");
		const successor = find("ling-3.3-flash");

		expect(mapping).toBeDefined();
		expect(mapping?.externalId).toBe("inclusionAI/Ling-3.2-flash");
		expect(mapping?.deprecatedAt).toEqual(deactivatedAt);
		expect(mapping?.deactivatedAt).toEqual(deactivatedAt);
		expect(mapping?.replacedBy).toBe("ling-3.3-flash");
		expect(isLiveMapping(mapping!, new Date(deactivatedAt.getTime() - 1))).toBe(
			true,
		);
		expect(isLiveMapping(mapping!, deactivatedAt)).toBe(false);
		expect(successor).toBeDefined();
		expect(isLiveMapping(successor!, deactivatedAt)).toBe(true);
	});

	it("retires deepinfra/hy4-flash on 2027-01-05 and keeps fireworks", () => {
		const deactivatedAt = new Date("2027-01-05");
		const find = (id: string, providerId: string) =>
			(tencentModels as readonly ModelDefinition[])
				.find((model) => model.id === id)
				?.providers.find((entry) => entry.providerId === providerId);
		const mapping = find("hy4-flash", "deepinfra");
		const fireworks = find("hy4-flash", "fireworks");
		const successor = find("hy4.1-flash", "deepinfra");

		expect(mapping).toBeDefined();
		expect(mapping?.externalId).toBe("tencent/Hy4-flash");
		expect(mapping?.deprecatedAt).toEqual(deactivatedAt);
		expect(mapping?.deactivatedAt).toEqual(deactivatedAt);
		expect(mapping?.replacedBy).toBe("hy4.1-flash");
		expect(isLiveMapping(mapping!, new Date(deactivatedAt.getTime() - 1))).toBe(
			true,
		);
		expect(isLiveMapping(mapping!, deactivatedAt)).toBe(false);
		expect(fireworks).toBeDefined();
		expect(fireworks?.deactivatedAt).toBeUndefined();
		expect(isLiveMapping(fireworks!, deactivatedAt)).toBe(true);
		expect(successor).toBeDefined();
		expect(isLiveMapping(successor!, deactivatedAt)).toBe(true);
	});
});
