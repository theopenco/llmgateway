/**
 * What the two image endpoints check before they ask a chat (`image-constraints.ts` and `images.ts`): per model that draws, what each
 * of its mappings takes. `src/images_catalogue.blood` explains the fields. Regions are no mappings of their own here.
 */
import { readFileSync } from "node:fs";

const listed = (values) => (values?.length ? values : undefined);

const describe = (mapping) => ({
	providerId: mapping.providerId,
	deactivatedAtMs: mapping.deactivatedAt?.getTime(),
	resolutions: listed(mapping.supportedImageResolutions),
	sizes: listed(mapping.supportedImageSizes),
	anySize: mapping.supportsCustomImageSize ? true : undefined,
	aspectRatios: listed(mapping.supportedAspectRatios),
	qualities: listed(mapping.supportedImageQualities),
	most: mapping.maxImagesPerRequest,
	mostInputs: mapping.maxInputImages,
	takesNoInput: mapping.supportsImageEdit === false ? true : undefined,
	svg: mapping.svgOutput === true ? true : undefined,
	svgOnly: mapping.svgOnly === true ? true : undefined,
	encodes:
		(mapping.providerId === "meta" &&
			mapping.imageGenerations === true &&
			mapping.supportsResponsesApi !== true) ||
		undefined,
});

const source = readFileSync(
	new URL("../../../gateway/dist/images/images.js", import.meta.url),
	"utf8",
);
/** What the source keeps to itself, by a pattern that has it in its group. */
function found(pattern) {
	const match = source.match(pattern);
	if (!match) {
		throw new Error(`images.ts no longer has ${pattern}`);
	}
	return match[1];
}

export const imageEndpoints = (models) => ({
	standIn: found(/"llmgateway\/auto"\s*\?\s*"([^"]+)"/),
	nothingDrawn: found(/"(The model did not generate any images[^"]+)"/),
	models: models
		.filter(
			(model) =>
				model.output?.includes("image") ||
				model.providers.some((mapping) => mapping.svgOutput === true),
		)
		.map((model) => ({
			id: model.id,
			mappings: model.providers.map(describe),
		})),
});
