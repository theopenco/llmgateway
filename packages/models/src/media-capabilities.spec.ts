import { describe, expect, it } from "vitest";

import { models } from "./models.js";

import type { ModelDefinition, ProviderModelMapping } from "./models.js";

const now = new Date();

function activeMappings(
	predicate: (model: ModelDefinition, mapping: ProviderModelMapping) => boolean,
) {
	return (models as readonly ModelDefinition[]).flatMap((model) =>
		model.providers
			.filter(
				(mapping) =>
					(!mapping.deactivatedAt || mapping.deactivatedAt > now) &&
					predicate(model, mapping),
			)
			.map((mapping) => ({
				key: `${mapping.providerId}/${model.id}`,
				mapping,
			})),
	);
}

const imageMappings = activeMappings(
	(model, mapping) =>
		mapping.imageGenerations === true ||
		(model.output?.includes("image") ?? false),
);

const videoMappings = activeMappings(
	(_, mapping) => mapping.videoGenerations === true,
);

describe("image mapping capabilities", () => {
	it.each(imageMappings)(
		"$key declares its input image limits",
		({ mapping }) => {
			expect(mapping.supportsImageEdit).toBeTypeOf("boolean");
			expect(mapping.maxInputImages).toBeTypeOf("number");
			expect(mapping.supportsTransparentBackground).toBeTypeOf("boolean");
			// Routing only sends image input to vision mappings.
			expect(mapping.supportsImageEdit).toBe(mapping.vision === true);
			expect(mapping.maxInputImages! > 0).toBe(mapping.supportsImageEdit);
		},
	);

	it.each(imageMappings)("$key declares how it is sized", ({ mapping }) => {
		const sized =
			(mapping.supportedImageSizes?.length ?? 0) > 0 ||
			(mapping.supportedImageResolutions?.length ?? 0) > 0 ||
			mapping.supportsCustomImageSize === true;
		expect(sized).toBe(true);
		for (const size of mapping.supportedImageSizes ?? []) {
			expect(size).toMatch(/^\d+x\d+$/);
		}
		for (const resolution of mapping.supportedImageResolutions ?? []) {
			expect(resolution).toMatch(/^\d+(\.\d+)?K$/);
		}
		for (const ratio of mapping.supportedAspectRatios ?? []) {
			expect(ratio).toMatch(/^(auto|\d+(\.\d+)?:\d+(\.\d+)?)$/);
		}
		if (mapping.maxImagesPerRequest !== undefined) {
			expect(mapping.maxImagesPerRequest).toBeGreaterThanOrEqual(1);
		}
	});
});

describe("video mapping capabilities", () => {
	it.each(videoMappings)("$key declares its image inputs", ({ mapping }) => {
		expect(mapping.supportsVideoStartFrame).toBeTypeOf("boolean");
		expect(mapping.supportsVideoEndFrame).toBeTypeOf("boolean");
		expect(mapping.maxInputImages).toBeTypeOf("number");
		if (mapping.supportsVideoEndFrame) {
			expect(mapping.supportsVideoStartFrame).toBe(true);
		}
		// Image-to-video mappings list image as an input modality.
		const acceptsImages =
			mapping.supportsVideoStartFrame === true || mapping.maxInputImages! > 0;
		expect(mapping.vision === true).toBe(acceptsImages);
	});
});
