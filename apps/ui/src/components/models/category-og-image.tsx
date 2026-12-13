import { fetchModels } from "@/lib/fetch-models";
import {
	applyCategoryFilter,
	type ModelCategoryFilter,
} from "@/lib/model-category-filters";

import {
	expandAllProviderRegions,
	models as modelDefinitions,
} from "@llmgateway/models";
import { isMappingDeactivated } from "@llmgateway/shared/deactivation";
import { socialCard } from "@llmgateway/shared/social-card";

import type {
	CategoryFilterMapping,
	CategoryFilterModel,
} from "@/lib/model-category-filters";
import type { ModelDefinition } from "@llmgateway/models";

export { ogContentType, ogSize } from "@llmgateway/shared/social-card";
const categoryConfigs: Record<
	ModelCategoryFilter,
	{ title: string; iconSvgPath: string }
> = {
	text: {
		title: "Text Generation",
		iconSvgPath: "M4 7V4h16v3 M9 20h6 M12 4v16",
	},
	"text-to-image": {
		title: "Text to Image",
		iconSvgPath:
			"M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7 M16 5h6 M19 2v6 M21 15l-5-5L5 21",
	},
	"image-to-image": {
		title: "Image to Image",
		iconSvgPath:
			"M17 1l4 4-4 4 M3 11V9a4 4 0 0 1 4-4h14 M7 23l-4-4 4-4 M21 13v2a4 4 0 0 1-4 4H3",
	},
	video: {
		title: "Video Generation",
		iconSvgPath:
			"M22 8l-6 4 6 4V8Z M14 6H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2Z",
	},
	embedding: {
		title: "Embeddings",
		iconSvgPath:
			"M2.97 12.92A2 2 0 0 0 2 14.63v3.24a2 2 0 0 0 .97 1.71l3 1.8a2 2 0 0 0 2.06 0L12 19v-5.5l-5-3-4.03 2.42Z M7 16.5l-4.74-2.85 M7 16.5l5-3 M7 16.5v5.17 M12 13.5V19l3.97 2.38a2 2 0 0 0 2.06 0l3-1.8a2 2 0 0 0 .97-1.71v-3.24a2 2 0 0 0-.97-1.71L17 10.5l-5 3Z M17 16.5l-5-3 M17 16.5l4.74-2.85 M17 16.5v5.17 M7.97 4.42A2 2 0 0 0 7 6.13v4.37l5 3 5-3V6.13a2 2 0 0 0-.97-1.71l-3-1.8a2 2 0 0 0-2.06 0l-3 1.8Z M12 8L7.26 5.15 M12 8l4.74-2.85 M12 8v5.5",
	},
	decisions: {
		title: "Decisions",
		iconSvgPath:
			"M21 4h-7 M10 4H3 M21 12h-9 M8 12H3 M21 20h-5 M12 20H3 M14 2v4 M8 10v4 M16 18v4",
	},
	"web-search": {
		title: "Web Search",
		iconSvgPath:
			"M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z",
	},
	vision: {
		title: "Vision",
		iconSvgPath:
			"M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
	},
	reasoning: {
		title: "Reasoning",
		iconSvgPath:
			"M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z M12 5v13",
	},
	tools: {
		title: "Tool Calling",
		iconSvgPath:
			"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z",
	},
	discounted: {
		title: "Discounted",
		iconSvgPath:
			"M19 5L5 19 M9 6.5a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z M20 17.5a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z",
	},
	roleplay: {
		title: "Roleplay",
		iconSvgPath:
			"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
	},
	coding: { title: "Coding", iconSvgPath: "m16 18 6-6-6-6 M8 6l-6 6 6 6" },
	"creative-writing": {
		title: "Creative Writing",
		iconSvgPath:
			"M12 20h9 M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z",
	},
	translation: {
		title: "Translation",
		iconSvgPath:
			"M5 8l6 6 M4 14l6-6 2-3 M2 5h12 M7 2h1 M22 22l-5-10-5 10 M14 18h6",
	},
	math: {
		title: "Math",
		iconSvgPath:
			"M4 2h16a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z M8 6h8 M16 14v4 M16 10h.01 M12 10h.01 M8 10h.01 M12 14h.01 M8 14h.01 M12 18h.01 M8 18h.01",
	},
	"cyber-security": {
		title: "Cyber Security",
		iconSvgPath:
			"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z M9 12l2 2 4-4",
	},
	"reverse-engineering": {
		title: "Reverse Engineering",
		iconSvgPath:
			"M12 20v2 M12 2v2 M17 20v2 M17 2v2 M2 12h2 M2 17h2 M2 7h2 M20 12h2 M20 17h2 M20 7h2 M7 20v2 M7 2v2 M4 4h16v16H4z M9 9h6v6H9z",
	},
	healthcare: {
		title: "Healthcare",
		iconSvgPath:
			"M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5 M3.22 13H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27",
	},
	"long-context": {
		title: "Long Context",
		iconSvgPath: "M21 6H3 M15 12H3 M17 18H3",
	},
	cheapest: {
		title: "Cheapest",
		iconSvgPath: "M12 2v20 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6",
	},
	"open-source": {
		title: "Open Source",
		iconSvgPath:
			"M7.5 4.27l9 5.15 M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z M3.3 7l8.7 5 8.7-5 M12 22V12",
	},
	eu: {
		title: "EU-hosted LLMs",
		iconSvgPath:
			"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0 M12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
	},
	premium: {
		title: "Premium Models",
		iconSvgPath: "M6 3h12l4 6-10 13L2 9Z M11 3 8 9l4 13 4-13-3-6 M2 9h20",
	},
};
// Discounts are live data that only the API models carry; every other
// category counts the static catalogue so its route stays prerendered.
const LIVE_CATEGORIES: ReadonlySet<ModelCategoryFilter> =
	new Set<ModelCategoryFilter>(["discounted", "premium"]);

function toCategoryFilterInput(definition: ModelDefinition): {
	model: CategoryFilterModel;
	mappings: CategoryFilterMapping[];
} {
	const now = new Date();
	return {
		model: {
			id: definition.id,
			family: definition.family,
			free: definition.free ?? null,
			output: definition.output ?? null,
			premium: false,
		},
		// Count the deployments the directory lists: regions expanded,
		// past-deprecated and deactivated mappings dropped.
		mappings: expandAllProviderRegions(definition.providers)
			.filter(
				(mapping) =>
					!(mapping.deprecatedAt && new Date(mapping.deprecatedAt) <= now) &&
					!isMappingDeactivated(mapping, now),
			)
			.map((mapping) => ({
				providerId: mapping.providerId,
				region: mapping.region ?? null,
				vision: mapping.vision ?? null,
				webSearch: mapping.webSearch ?? null,
				reasoning: mapping.reasoning ?? null,
				tools: mapping.tools ?? null,
				discount: null,
				contextSize: mapping.contextSize ?? null,
				inputPrice: mapping.inputPrice ?? null,
				outputPrice: mapping.outputPrice ?? null,
			})),
	};
}

async function getCategoryModelCount(
	categoryKey: ModelCategoryFilter,
): Promise<number> {
	if (!LIVE_CATEGORIES.has(categoryKey)) {
		return modelDefinitions.filter((definition) => {
			const { model, mappings } = toCategoryFilterInput(definition);
			return applyCategoryFilter(categoryKey, model, mappings);
		}).length;
	}
	const models = await fetchModels();
	return models.filter((model) =>
		applyCategoryFilter(categoryKey, model, model.mappings),
	).length;
}

export async function generateCategoryOgImage(
	categoryKey: ModelCategoryFilter,
) {
	const config = categoryConfigs[categoryKey];
	const count = await getCategoryModelCount(categoryKey);
	return await socialCard({
		eyebrow: `${count} ${count === 1 ? "model" : "models"} in directory`,
		title: config.title,
		art: "chip",
		mark: (
			<svg
				viewBox="0 0 24 24"
				stroke="#94edff"
				fill="none"
				width={122}
				height={122}
				strokeWidth="1.7"
				strokeLinecap="round"
				strokeLinejoin="round"
			>
				<path d={config.iconSvgPath} />
			</svg>
		),
	});
}
