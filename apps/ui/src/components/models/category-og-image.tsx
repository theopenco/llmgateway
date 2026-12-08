import { ImageResponse } from "next/og";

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

import type {
	CategoryFilterMapping,
	CategoryFilterModel,
} from "@/lib/model-category-filters";
import type { ModelDefinition } from "@llmgateway/models";

export const ogSize = {
	width: 1200,
	height: 630,
};
export const ogContentType = "image/png";

interface CategoryOgConfig {
	title: string;
	subtitle: string;
	accentColor: string;
	accentColorDim: string;
	iconSvgPath: string;
}

export const categoryConfigs: Record<ModelCategoryFilter, CategoryOgConfig> = {
	text: {
		title: "Text Generation",
		subtitle: "Chat, code, and content creation models",
		accentColor: "#3B82F6",
		accentColorDim: "#1E3A5F",
		// Lucide "Type" icon path
		iconSvgPath: "M4 7V4h16v3 M9 20h6 M12 4v16",
	},
	"text-to-image": {
		title: "Text to Image",
		subtitle: "Generate images from text prompts",
		accentColor: "#EC4899",
		accentColorDim: "#701A3E",
		// Lucide "ImagePlus" icon path
		iconSvgPath:
			"M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7 M16 5h6 M19 2v6 M21 15l-5-5L5 21",
	},
	"image-to-image": {
		title: "Image to Image",
		subtitle: "Edit and transform images with AI",
		accentColor: "#A855F7",
		accentColorDim: "#4C1D95",
		// Lucide "Repeat2" / arrows icon path
		iconSvgPath:
			"M17 1l4 4-4 4 M3 11V9a4 4 0 0 1 4-4h14 M7 23l-4-4 4-4 M21 13v2a4 4 0 0 1-4 4H3",
	},
	video: {
		title: "Video Generation",
		subtitle: "Generate videos from text prompts",
		accentColor: "#F43F5E",
		accentColorDim: "#881337",
		// Lucide "Video" icon path
		iconSvgPath:
			"M22 8l-6 4 6 4V8Z M14 6H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2Z",
	},
	embedding: {
		title: "Embeddings",
		subtitle: "Vector embeddings for search and RAG",
		accentColor: "#14B8A6",
		accentColorDim: "#134E4A",
		// Lucide "Boxes" icon path
		iconSvgPath:
			"M2.97 12.92A2 2 0 0 0 2 14.63v3.24a2 2 0 0 0 .97 1.71l3 1.8a2 2 0 0 0 2.06 0L12 19v-5.5l-5-3-4.03 2.42Z M7 16.5l-4.74-2.85 M7 16.5l5-3 M7 16.5v5.17 M12 13.5V19l3.97 2.38a2 2 0 0 0 2.06 0l3-1.8a2 2 0 0 0 .97-1.71v-3.24a2 2 0 0 0-.97-1.71L17 10.5l-5 3Z M17 16.5l-5-3 M17 16.5l4.74-2.85 M17 16.5v5.17 M7.97 4.42A2 2 0 0 0 7 6.13v4.37l5 3 5-3V6.13a2 2 0 0 0-.97-1.71l-3-1.8a2 2 0 0 0-2.06 0l-3 1.8Z M12 8L7.26 5.15 M12 8l4.74-2.85 M12 8v5.5",
	},
	decisions: {
		title: "Decisions",
		subtitle: "Typed, probabilistic answers for routing and classification",
		accentColor: "#14B8A6",
		accentColorDim: "#134E4A",
		// Lucide "SlidersHorizontal" icon path
		iconSvgPath:
			"M21 4h-7 M10 4H3 M21 12h-9 M8 12H3 M21 20h-5 M12 20H3 M14 2v4 M8 10v4 M16 18v4",
	},
	"web-search": {
		title: "Web Search",
		subtitle: "Real-time internet-grounded responses",
		accentColor: "#0EA5E9",
		accentColorDim: "#0C4A6E",
		// Lucide "Globe" icon path
		iconSvgPath:
			"M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z",
	},
	vision: {
		title: "Vision",
		subtitle: "Analyze and understand images",
		accentColor: "#22C55E",
		accentColorDim: "#14532D",
		// Lucide "Eye" icon path
		iconSvgPath:
			"M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
	},
	reasoning: {
		title: "Reasoning",
		subtitle: "Advanced chain-of-thought problem solving",
		accentColor: "#F97316",
		accentColorDim: "#7C2D12",
		// Lucide "Brain" icon path
		iconSvgPath:
			"M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z M12 5v13",
	},
	tools: {
		title: "Tool Calling",
		subtitle: "Function calling for agentic applications",
		accentColor: "#8B5CF6",
		accentColorDim: "#3B0764",
		// Lucide "Wrench" icon path
		iconSvgPath:
			"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z",
	},
	discounted: {
		title: "Discounted",
		subtitle: "Models with active pricing discounts",
		accentColor: "#EF4444",
		accentColorDim: "#7F1D1D",
		// Lucide "Percent" icon path
		iconSvgPath:
			"M19 5L5 19 M9 6.5a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z M20 17.5a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z",
	},
	roleplay: {
		title: "Roleplay",
		subtitle: "Character consistency and creative prose",
		accentColor: "#D946EF",
		accentColorDim: "#701A75",
		// Lucide "Users" icon path
		iconSvgPath:
			"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
	},
	coding: {
		title: "Coding",
		subtitle: "Code generation and agentic coding models",
		accentColor: "#6366F1",
		accentColorDim: "#312E81",
		// Lucide "Code" icon path
		iconSvgPath: "m16 18 6-6-6-6 M8 6l-6 6 6 6",
	},
	"creative-writing": {
		title: "Creative Writing",
		subtitle: "Long-form prose and narrative consistency",
		accentColor: "#EAB308",
		accentColorDim: "#713F12",
		// Lucide "PenLine" icon path
		iconSvgPath:
			"M12 20h9 M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z",
	},
	translation: {
		title: "Translation",
		subtitle: "Multilingual models for translation work",
		accentColor: "#06B6D4",
		accentColorDim: "#164E63",
		// Lucide "Languages" icon path
		iconSvgPath:
			"M5 8l6 6 M4 14l6-6 2-3 M2 5h12 M7 2h1 M22 22l-5-10-5 10 M14 18h6",
	},
	math: {
		title: "Math",
		subtitle: "Reasoning models for quantitative problems",
		accentColor: "#84CC16",
		accentColorDim: "#365314",
		// Lucide "Calculator" icon path
		iconSvgPath:
			"M4 2h16a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z M8 6h8 M16 14v4 M16 10h.01 M12 10h.01 M8 10h.01 M12 14h.01 M8 14h.01 M12 18h.01 M8 18h.01",
	},
	"cyber-security": {
		title: "Cyber Security",
		subtitle: "Models for code audits, log triage, and CTFs",
		accentColor: "#EF4444",
		accentColorDim: "#7F1D1D",
		// Lucide "ShieldCheck" icon path
		iconSvgPath:
			"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z M9 12l2 2 4-4",
	},
	"reverse-engineering": {
		title: "Reverse Engineering",
		subtitle: "Models that read binaries and finish the job",
		accentColor: "#A855F7",
		accentColorDim: "#4C1D95",
		// Lucide "Cpu" icon path
		iconSvgPath:
			"M12 20v2 M12 2v2 M17 20v2 M17 2v2 M2 12h2 M2 17h2 M2 7h2 M20 12h2 M20 17h2 M20 7h2 M7 20v2 M7 2v2 M4 4h16v16H4z M9 9h6v6H9z",
	},
	healthcare: {
		title: "Healthcare",
		subtitle: "Models for clinical notes, coding, and research",
		accentColor: "#14B8A6",
		accentColorDim: "#134E4A",
		// Lucide "HeartPulse" icon path
		iconSvgPath:
			"M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5 M3.22 13H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27",
	},
	"long-context": {
		title: "Long Context",
		subtitle: "Context windows from 200K to 2M tokens",
		accentColor: "#F59E0B",
		accentColorDim: "#78350F",
		// Lucide "AlignLeft" icon path
		iconSvgPath: "M21 6H3 M15 12H3 M17 18H3",
	},
	cheapest: {
		title: "Cheapest",
		subtitle: "Low-cost models for high-volume workloads",
		accentColor: "#10B981",
		accentColorDim: "#064E3B",
		// Lucide "DollarSign" icon path
		iconSvgPath: "M12 2v20 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6",
	},
	"open-source": {
		title: "Open Source",
		subtitle: "Open-weight models served through one API",
		accentColor: "#94A3B8",
		accentColorDim: "#334155",
		// Lucide "Package" icon path
		iconSvgPath:
			"M7.5 4.27l9 5.15 M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z M3.3 7l8.7 5 8.7-5 M12 22V12",
	},
	eu: {
		title: "EU-hosted LLMs",
		subtitle: "Models with a deployment in an EU region",
		accentColor: "#3B82F6",
		accentColorDim: "#1E3A8A",
		// Lucide "MapPin" icon path
		iconSvgPath:
			"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0 M12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
	},
	premium: {
		title: "Premium Models",
		subtitle: "High-cost frontier models, classified by price",
		accentColor: "#F59E0B",
		accentColorDim: "#78350F",
		// Lucide "Gem" icon path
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

function isCategoryKey(key: string): key is ModelCategoryFilter {
	return Object.hasOwn(categoryConfigs, key);
}

export async function generateCategoryOgImage(categoryKey: string) {
	if (!isCategoryKey(categoryKey)) {
		return new ImageResponse(
			<div
				style={{
					width: "100%",
					height: "100%",
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					background: "#000000",
					color: "white",
					fontSize: 48,
					fontWeight: 700,
					fontFamily:
						"system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
				}}
			>
				LLM Gateway
			</div>,
			ogSize,
		);
	}

	const config = categoryConfigs[categoryKey];
	const modelCount = await getCategoryModelCount(categoryKey);

	return new ImageResponse(
		<div
			style={{
				width: "100%",
				height: "100%",
				display: "flex",
				flexDirection: "row",
				background: "#000000",
				color: "white",
				fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
				overflow: "hidden",
			}}
		>
			{/* Left accent stripe */}
			<div
				style={{
					width: 8,
					height: "100%",
					backgroundColor: config.accentColor,
					display: "flex",
				}}
			/>

			{/* Main content area */}
			<div
				style={{
					flex: 1,
					display: "flex",
					flexDirection: "column",
					justifyContent: "space-between",
					padding: "56px 56px 56px 48px",
				}}
			>
				{/* Top: Logo bar */}
				<div
					style={{
						display: "flex",
						flexDirection: "row",
						alignItems: "center",
						justifyContent: "space-between",
					}}
				>
					<div
						style={{
							display: "flex",
							flexDirection: "row",
							alignItems: "center",
							gap: 14,
						}}
					>
						<svg
							fill="none"
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 218 232"
							width={36}
							height={36}
						>
							<path
								d="M218 59.4686c0-4.1697-2.351-7.9813-6.071-9.8441L119.973 3.58361s2.926 3.32316 2.926 7.01529V218.833c0 4.081-2.926 7.016-2.926 7.016l15.24-7.468c2.964-2.232 7.187-7.443 7.438-16.006.293-9.976.61-84.847.732-121.0353.487-3.6678 4.096-11.0032 14.63-11.0032 10.535 0 29.262 5.1348 37.309 7.7022 2.439.7336 7.608 4.1812 8.779 12.1036 1.17 7.9223.975 59.0507.731 83.6247 0 2.445.137 7.069 6.653 7.069 6.515 0 6.515-7.069 6.515-7.069V59.4686Z"
								fill="#ffffff"
							/>
							<path
								d="M149.235 86.323c0-5.5921 5.132-9.7668 10.589-8.6132l31.457 6.6495c4.061.8585 6.967 4.4207 6.967 8.5824v81.9253c0 5.868 5.121 9.169 5.121 9.169l-51.9-12.658c-1.311-.32-2.234-1.498-2.234-2.852V86.323ZM99.7535 1.15076c7.2925-3.60996 15.8305 1.71119 15.8305 9.86634V220.983c0 8.155-8.538 13.476-15.8305 9.866L6.11596 184.496C2.37105 182.642 0 178.818 0 174.63v-17.868l49.7128 19.865c4.0474 1.617 8.4447-1.372 8.4449-5.741 0-2.66-1.6975-5.022-4.2142-5.863L0 146.992v-14.305l40.2756 7.708c3.9656.759 7.6405-2.289 7.6405-6.337 0-3.286-2.4628-6.048-5.7195-6.413L0 122.917V108.48l78.5181-3.014c4.1532-.16 7.4381-3.582 7.4383-7.7498 0-4.6256-4.0122-8.2229-8.5964-7.7073L0 98.7098V82.4399l53.447-17.8738c2.3764-.7948 3.9791-3.0254 3.9792-5.5374 0-4.0961-4.0978-6.9185-7.9106-5.4486L0 72.6695V57.3696c.0000304-4.1878 2.37107-8.0125 6.11596-9.8664L99.7535 1.15076Z"
								fill="#ffffff"
							/>
						</svg>
						<span
							style={{
								fontSize: 22,
								fontWeight: 600,
								color: "#9CA3AF",
								letterSpacing: "0.02em",
							}}
						>
							LLM Gateway
						</span>
					</div>

					<span
						style={{
							fontSize: 18,
							color: "#6B7280",
							letterSpacing: "0.05em",
						}}
					>
						llmgateway.io
					</span>
				</div>

				{/* Middle: Main content */}
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: 32,
					}}
				>
					{/* Category icon + label */}
					<div
						style={{
							display: "flex",
							flexDirection: "row",
							alignItems: "center",
							gap: 16,
						}}
					>
						<div
							style={{
								width: 56,
								height: 56,
								borderRadius: 14,
								backgroundColor: config.accentColorDim,
								border: `2px solid ${config.accentColor}`,
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
							}}
						>
							<svg
								xmlns="http://www.w3.org/2000/svg"
								width={28}
								height={28}
								viewBox="0 0 24 24"
								fill="none"
								stroke={config.accentColor}
								strokeWidth={2}
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<path d={config.iconSvgPath} />
							</svg>
						</div>
						<span
							style={{
								fontSize: 20,
								fontWeight: 600,
								color: config.accentColor,
								textTransform: "uppercase",
								letterSpacing: "0.12em",
							}}
						>
							Models
						</span>
					</div>

					{/* Title */}
					<div
						style={{
							display: "flex",
							flexDirection: "column",
							gap: 16,
						}}
					>
						<h1
							style={{
								fontSize: 82,
								fontWeight: 700,
								margin: 0,
								letterSpacing: "-0.03em",
								lineHeight: 1,
								color: "#ffffff",
							}}
						>
							{config.title}
						</h1>
						<p
							style={{
								fontSize: 28,
								margin: 0,
								color: "#9CA3AF",
								lineHeight: 1.3,
							}}
						>
							{config.subtitle}
						</p>
					</div>
				</div>

				{/* Bottom: Model count */}
				<div
					style={{
						display: "flex",
						flexDirection: "row",
						alignItems: "center",
						gap: 16,
					}}
				>
					{modelCount > 0 && (
						<div
							style={{
								display: "flex",
								flexDirection: "row",
								alignItems: "baseline",
								gap: 10,
								backgroundColor: "#0A0A0A",
								border: "1px solid #1F2937",
								borderRadius: 12,
								padding: "12px 24px",
							}}
						>
							<span
								style={{
									fontSize: 36,
									fontWeight: 700,
									color: config.accentColor,
									fontVariantNumeric: "tabular-nums",
								}}
							>
								{modelCount}
							</span>
							<span
								style={{
									fontSize: 20,
									color: "#6B7280",
									fontWeight: 500,
								}}
							>
								{modelCount === 1 ? "model" : "models"} available
							</span>
						</div>
					)}
				</div>
			</div>

			{/* Right: Large decorative icon */}
			<div
				style={{
					width: 300,
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					opacity: 0.06,
				}}
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					width={240}
					height={240}
					viewBox="0 0 24 24"
					fill="none"
					stroke={config.accentColor}
					strokeWidth={1}
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d={config.iconSvgPath} />
				</svg>
			</div>
		</div>,
		ogSize,
	);
}
