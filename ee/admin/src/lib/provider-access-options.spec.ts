import { describe, expect, it } from "vitest";

import {
	mappingAccessOptions,
	offeredOptions,
	providerAccessOptions,
} from "./provider-access-options";

const providers = [
	{ id: "live", name: "Live", status: "active" as const },
	{ id: "gone", name: "Gone", status: "inactive" as const },
	{ id: "gone-chosen", name: "Gone Chosen", status: "inactive" as const },
];

describe("provider access options", () => {
	it("offers active providers and only the retired ones already chosen", () => {
		const offered = offeredOptions(providerAccessOptions(providers), [
			"gone-chosen",
		]);

		expect(offered).toEqual([
			{ value: "live", label: "Live", hint: "live", retired: false },
			{
				value: "gone-chosen",
				label: "Gone Chosen",
				hint: "gone-chosen",
				retired: true,
			},
		]);
	});

	it("stops offering a retired provider once it is removed", () => {
		expect(
			offeredOptions(providerAccessOptions(providers), []).map(
				(option) => option.value,
			),
		).toEqual(["live"]);
	});

	it("treats the mappings of a retired provider the same way", () => {
		const options = mappingAccessOptions(
			[
				{ providerId: "live", modelId: "m" },
				{ providerId: "gone", modelId: "m" },
				{ providerId: "gone-chosen", modelId: "m" },
			],
			providers,
		);

		expect(offeredOptions(options, ["gone-chosen/m"])).toEqual([
			{ value: "live/m", label: "live/m", retired: false },
			{ value: "gone-chosen/m", label: "gone-chosen/m", retired: true },
		]);
	});
});
