import { describe, expect, it } from "vitest";

import { metaModels } from "./models/meta.js";
import { isLiveMapping } from "./providers.js";

import type { ModelDefinition } from "./models.js";

describe("Meta Contributor-mode retirements", () => {
	const mapping = (modelId: string, providerId: string) =>
		(metaModels as readonly ModelDefinition[])
			.find((entry) => entry.id === modelId)
			?.providers.find((entry) => entry.providerId === providerId);

	const deprecatedAt = new Date("2026-12-13");
	const deactivatedAt = new Date("2026-12-16T16:00:00Z");

	it.each(["muse-spark-1.2-contributor", "muse-spark-1.3-contributor"])(
		"retires meta-contributor/%s on December 16, 2026 at 08:00 PT",
		(modelId) => {
			const contributor = mapping(modelId, "meta-contributor");

			expect(contributor).toBeDefined();
			expect(contributor?.deprecatedAt).toEqual(deprecatedAt);
			expect(contributor?.deactivatedAt).toEqual(deactivatedAt);
			expect(isLiveMapping(contributor!, new Date("2026-12-12"))).toBe(true);
			expect(isLiveMapping(contributor!, deactivatedAt)).toBe(false);
		},
	);

	it.each(["muse-spark-1.2", "muse-spark-1.3"])(
		"keeps meta/%s active",
		(modelId) => {
			const standard = mapping(modelId, "meta");

			expect(standard).toBeDefined();
			expect(standard?.deprecatedAt).toBeUndefined();
			expect(standard?.deactivatedAt).toBeUndefined();
		},
	);
});
