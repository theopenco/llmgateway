import type { ModelDefinition } from "@/models.js";

export const recraftModels = [
	{
		id: "recraft-v4.1-flash",
		name: "Recraft V4.1 Flash",
		description:
			"Recraft's fast V4.1 raster image model for photography, illustration, and mixed-media compositions.",
		family: "recraft",
		output: ["image"],
		releasedAt: new Date("2026-09-20"),
		providers: [
			{
				test: "skip",
				providerId: "fal-ai",
				externalId: "recraft/v4.1/flash/text-to-image",
				supportsTransparentBackground: false,
				supportedImageSizes: [
					"1024x1024",
					"1536x1024",
					"1024x1536",
					"1344x768",
					"768x1344",
					"2048x2048",
				],
				maxInputImages: 0,
				maxImagesPerRequest: 1,
				supportsImageEdit: false,
				inputPrice: "0",
				outputPrice: "0",
				requestPrice: "0",
				perImagePrice: {
					default: "0.007",
				},
				streaming: false,
				vision: false,
				tools: false,
				jsonOutput: false,
				imageGenerations: true,
			},
		],
	},
	{
		id: "recraft-v4.1-flash-v2",
		name: "Recraft V4.1 Flash V2",
		description:
			"Recraft's updated fast V4.1 raster image model, with better text and fine detail, for photography, illustration, and mixed-media compositions.",
		family: "recraft",
		output: ["image"],
		releasedAt: new Date("2026-11-13"),
		providers: [
			{
				test: "skip",
				providerId: "fal-ai",
				externalId: "recraft/v4.1/flash/v2/text-to-image",
				supportsTransparentBackground: false,
				supportedImageSizes: [
					"1024x1024",
					"1536x1024",
					"1024x1536",
					"1344x768",
					"768x1344",
					"2048x2048",
				],
				maxInputImages: 0,
				maxImagesPerRequest: 1,
				supportsImageEdit: false,
				inputPrice: "0",
				outputPrice: "0",
				requestPrice: "0",
				perImagePrice: {
					default: "0.007",
				},
				streaming: false,
				vision: false,
				tools: false,
				jsonOutput: false,
				imageGenerations: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
