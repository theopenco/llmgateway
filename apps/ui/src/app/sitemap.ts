import { getBlogAuthors } from "@/lib/blog-authors";
import { changelogPath, changelogTags } from "@/lib/changelog";
import { enterpriseFeatures } from "@/lib/enterprise-features";
import { isEuEndpointEnabled } from "@/lib/eu-endpoint";
import { features } from "@/lib/features";
import { GLOSSARY_UPDATED_AT, glossaryTerms } from "@/lib/glossary";
import {
	comparisonPath,
	indexableComparisonSlugs,
} from "@/lib/model-comparisons";
import { isRedirectedModelId } from "@/lib/model-redirects";
import { listedProviders } from "@/lib/providers-catalog";
import { slugify } from "@/lib/slugify";
import { STATE_OF_AI_2026_UPDATED } from "@/lib/state-of-ai-2026";
import { USAGE_REPORT_PATH, usageReportYears } from "@/lib/usage-report";

import {
	getProviderCountries,
	models as modelDefinitions,
	providers as providerDefinitions,
	type ModelDefinition,
} from "@llmgateway/models";
import { isMappingDeactivated } from "@llmgateway/shared/components";

import type { MetadataRoute } from "next";

// Most recent provider release date across the catalog. Used as the timeline
// page's `lastModified` so it reflects real content freshness (a new model)
// rather than the deploy time.
const latestModelReleaseDate = (() => {
	let latest = new Date(0);
	for (const model of modelDefinitions) {
		if ("releasedAt" in model && model.releasedAt) {
			const date = new Date(model.releasedAt);
			if (!Number.isNaN(date.getTime()) && date.getTime() > latest.getTime()) {
				latest = date;
			}
		}
	}
	return latest.getTime() === 0 ? undefined : latest;
})();

// Distinct release years across the catalog plus the latest release date within
// each year, used to emit /timeline/{year} hub children. Using the per-year
// latest release as `lastModified` keeps historical year pages from reporting a
// change on every deploy.
const timelineYears = (() => {
	const latestByYear = new Map<number, Date>();
	for (const model of modelDefinitions) {
		if ("releasedAt" in model && model.releasedAt) {
			const date = new Date(model.releasedAt);
			if (Number.isNaN(date.getTime())) {
				continue;
			}
			const year = date.getUTCFullYear();
			const current = latestByYear.get(year);
			if (!current || date.getTime() > current.getTime()) {
				latestByYear.set(year, date);
			}
		}
	}
	return Array.from(latestByYear.entries())
		.map(([year, lastModified]) => ({ year, lastModified }))
		.sort((a, b) => b.year - a.year);
})();

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
	const baseUrl = "https://llmgateway.io";

	const {
		allBlogs,
		allGuides,
		allChangelogs,
		allLegals,
		allMigrations,
		allUseCases,
	} = await import("content-collections");

	// Static pages
	const staticPages: MetadataRoute.Sitemap = [
		{ url: `${baseUrl}/developers`, changeFrequency: "monthly", priority: 0.8 },
		{
			url: baseUrl,
			changeFrequency: "weekly",
			priority: 1,
		},
		{
			url: `${baseUrl}/models`,
			changeFrequency: "daily",
			priority: 0.9,
		},
		{
			url: `${baseUrl}/pricing`,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{
			url: `${baseUrl}/about`,
			changeFrequency: "monthly",
			priority: 0.6,
		},
		{
			url: `${baseUrl}/contact`,
			changeFrequency: "monthly",
			priority: 0.6,
		},
		{
			url: `${baseUrl}/report-abuse`,
			changeFrequency: "yearly",
			priority: 0.3,
		},
		{
			url: `${baseUrl}/blog`,
			changeFrequency: "daily",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/guides`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/changelog`,
			changeFrequency: "weekly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/providers`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/rankings`,
			changeFrequency: "daily",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/state-of-ai/2026`,
			lastModified: new Date(STATE_OF_AI_2026_UPDATED),
			changeFrequency: "yearly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/partners`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/partners/morph`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/partners/corvex`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/enterprise`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/products/ai-gateway`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/products/lounge`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/products/devpass`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/products/observability`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/products/image-generation`,
			changeFrequency: "daily",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/open-source`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/integrations`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/referrals`,
			changeFrequency: "monthly",
			priority: 0.6,
		},
		{
			url: `${baseUrl}/timeline`,
			lastModified: latestModelReleaseDate,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/brand`,
			changeFrequency: "monthly",
			priority: 0.4,
		},
		{
			url: `${baseUrl}/migration`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/si-gateway`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/super-intelligence`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/reliability`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/ship`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/token-cost-calculator`,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{
			url: `${baseUrl}/copilot-cost-calculator`,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{
			url: `${baseUrl}/token-counter`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/context-window-checker`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/glossary`,
			lastModified: new Date(GLOSSARY_UPDATED_AT),
			changeFrequency: "monthly",
			priority: 0.7,
		},
		...glossaryTerms.map((term) => ({
			url: `${baseUrl}/glossary/${term.slug}`,
			lastModified: new Date(GLOSSARY_UPDATED_AT),
			changeFrequency: "monthly" as const,
			priority: 0.6,
		})),
		{
			url: `${baseUrl}/savings-audit`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/badges`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}${USAGE_REPORT_PATH}/${usageReportYears()[0]}`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/nano-banana-simulator/20`,
			changeFrequency: "monthly",
			priority: 0.6,
		},
		{
			url: `${baseUrl}/blog/category`,
			changeFrequency: "weekly",
			priority: 0.5,
		},
		{
			url: `${baseUrl}/models/compare`,
			changeFrequency: "weekly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/models/text`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/vision`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/reasoning`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/web-search`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/image-to-image`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/text-to-image`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/video`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/embeddings`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/decisions`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/tools`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/discounted`,
			changeFrequency: "weekly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/models/roleplay`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/coding`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/creative-writing`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/translation`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/math`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/cyber-security`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/reverse-engineering`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/healthcare`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/long-context`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/cheapest`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/open-source`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/premium`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/models/eu`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		...(isEuEndpointEnabled()
			? [
					{
						url: `${baseUrl}/eu`,
						changeFrequency: "monthly" as const,
						priority: 0.8,
					},
				]
			: []),
		{
			url: `${baseUrl}/integrations/slack`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/integrations/discord`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{ url: `${baseUrl}/mcp`, changeFrequency: "monthly", priority: 0.7 },
		{
			url: `${baseUrl}/agents`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/templates`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/apps`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/compare`,
			changeFrequency: "monthly",
			priority: 0.8,
		},
		{
			url: `${baseUrl}/compare/aws-bedrock`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/compare/azure-ai-foundry`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/compare/github-copilot`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/compare/litellm`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/compare/open-router`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/compare/portkey`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/compare/vercel-ai-gateway`,
			changeFrequency: "monthly",
			priority: 0.7,
		},
		{
			url: `${baseUrl}/use-cases`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
	];

	// DB-only catalogue entries (Airside carriers and their listings) are not
	// in the static definitions, so pull them from the API.
	const { fetchModels, fetchProviders } = await import("@/lib/fetch-models");
	const { publicModelDefinition } =
		await import("@/lib/airside-model-fallback");
	const [apiModels, apiProviders] = await Promise.all([
		fetchModels(),
		fetchProviders(),
	]);
	const apiModelById = new Map(apiModels.map((model) => [model.id, model]));

	// Model pages
	const modelPages: MetadataRoute.Sitemap = [];
	const listedModelIds = new Set<string>();
	for (const model of modelDefinitions as readonly ModelDefinition[]) {
		// Fully deactivated models are hidden from the public directory, so they
		// are not advertised for crawling either (the pages still resolve).
		if (
			model.providers.length > 0 &&
			model.providers.every((p) => isMappingDeactivated(p))
		) {
			continue;
		}
		// Every provider's listing is paused or delisted: the page is a 404.
		const apiModel = apiModelById.get(model.id);
		if (apiModel && !publicModelDefinition(apiModel, model)) {
			continue;
		}

		// Main model page. `lastModified` is when the model entered the
		// catalogue, which is what the IndexNow job reads to find new pages.
		const addedAt = apiModel?.createdAt ?? model.releasedAt;
		modelPages.push({
			url: `${baseUrl}/models/${encodeURIComponent(model.id)}`,
			...(addedAt ? { lastModified: new Date(addedAt) } : {}),
			changeFrequency: "weekly",
			priority: 0.8,
		});
		listedModelIds.add(model.id.toLowerCase());

		// Model uptime pages and model+provider sub-pages are intentionally
		// excluded from the sitemap: uptime pages are thin templates that
		// inflate crawl budget (~300 URLs), and provider sub-pages canonicalize
		// to the base model page. Google still discovers both via internal links.
	}

	const staticProviderIds = new Set(
		providerDefinitions.map((p) => p.id as string),
	);
	for (const model of apiModels) {
		if (
			listedModelIds.has(model.id.toLowerCase()) ||
			isRedirectedModelId(model.id) ||
			!model.mappings.some(
				(mapping) =>
					mapping.status === "active" && !isMappingDeactivated(mapping),
			)
		) {
			continue;
		}
		modelPages.push({
			url: `${baseUrl}/models/${encodeURIComponent(model.id)}`,
			changeFrequency: "weekly",
			priority: 0.8,
		});
		listedModelIds.add(model.id.toLowerCase());
	}

	// Provider pages
	const providerPages: MetadataRoute.Sitemap = providerDefinitions
		.filter((provider) => provider.name !== "LLM Gateway")
		.map((provider) => ({
			url: `${baseUrl}/providers/${provider.id}`,
			changeFrequency: "weekly",
			priority: 0.8,
		}));
	for (const provider of apiProviders) {
		if (
			staticProviderIds.has(provider.id) ||
			!apiModels.some((model) =>
				model.mappings.some(
					(mapping) =>
						mapping.providerId === provider.id && mapping.status === "active",
				),
			)
		) {
			continue;
		}
		providerPages.push({
			url: `${baseUrl}/providers/${provider.id}`,
			changeFrequency: "weekly",
			priority: 0.8,
		});
	}

	const modelComparisonPages: MetadataRoute.Sitemap = Array.from(
		indexableComparisonSlugs,
		(slug) => ({
			url: `${baseUrl}${comparisonPath(slug)}`,
			changeFrequency: "weekly",
			priority: 0.7,
		}),
	);

	const statusPages: MetadataRoute.Sitemap = [
		{ url: `${baseUrl}/status`, changeFrequency: "hourly", priority: 0.7 },
		...listedProviders.map((provider) => ({
			url: `${baseUrl}/status/${provider.id}`,
			changeFrequency: "hourly" as const,
			priority: 0.6,
		})),
	];

	// Per-country provider pages
	const providerCountryPages: MetadataRoute.Sitemap =
		getProviderCountries().map((country) => ({
			url: `${baseUrl}/providers/country/${country.code.toLowerCase()}`,
			changeFrequency: "weekly",
			priority: 0.7,
		}));

	// Feature pages
	const featurePages: MetadataRoute.Sitemap = [
		{
			url: `${baseUrl}/features`,
			changeFrequency: "weekly",
			priority: 0.8,
		},
		...features.map((feature) => ({
			url: `${baseUrl}/features/${feature.slug}`,
			changeFrequency: "monthly" as const,
			priority: 0.7,
		})),
	];

	// Enterprise feature subpages
	const enterpriseFeaturePages: MetadataRoute.Sitemap = enterpriseFeatures.map(
		(feature) => ({
			url: `${baseUrl}/enterprise/${feature.slug}`,
			changeFrequency: "monthly" as const,
			priority: 0.8,
		}),
	);

	// Blog pages
	const blogPages: MetadataRoute.Sitemap = allBlogs
		.filter((blog) => !blog.draft)
		.map((blog) => ({
			url: `${baseUrl}/blog/${blog.slug}`,
			lastModified: new Date(blog.updatedAt ?? blog.date),
			changeFrequency: "monthly" as const,
			priority: 0.6,
		}));

	const blogAuthorPages: MetadataRoute.Sitemap = getBlogAuthors(allBlogs).map(
		(author) => ({
			url: `${baseUrl}/blog/author/${author.slug}`,
			lastModified: new Date(author.posts[0].date),
			changeFrequency: "monthly",
			priority: 0.4,
		}),
	);

	// Blog category pages
	const blogCategorySlugs = new Set<string>();
	for (const blog of allBlogs) {
		if (blog.draft) {
			continue;
		}
		for (const category of blog.categories ?? []) {
			blogCategorySlugs.add(slugify(category));
		}
	}
	const blogCategoryPages: MetadataRoute.Sitemap = Array.from(
		blogCategorySlugs,
	).map((category) => ({
		url: `${baseUrl}/blog/category/${encodeURIComponent(category)}`,
		changeFrequency: "weekly" as const,
		priority: 0.5,
	}));

	// Guide pages
	const guidePages: MetadataRoute.Sitemap = allGuides.map((guide) => ({
		url: `${baseUrl}/guides/${guide.slug}`,
		lastModified: new Date(guide.date),
		changeFrequency: "monthly" as const,
		priority: 0.7,
	}));

	// Changelog pages
	const changelogPages: MetadataRoute.Sitemap = allChangelogs
		.filter((changelog) => !changelog.draft)
		.map((changelog) => ({
			url: `${baseUrl}/changelog/${changelog.slug}`,
			lastModified: new Date(changelog.date),
			changeFrequency: "monthly" as const,
			priority: 0.5,
		}));

	const changelogTagPages: MetadataRoute.Sitemap = changelogTags.flatMap(
		(tag) => {
			const entries = allChangelogs.filter(
				(entry) => !entry.draft && entry.tags.includes(tag),
			);
			if (!entries.length) {
				return [];
			}
			return [
				{
					url: `${baseUrl}${changelogPath(tag)}`,
					lastModified: new Date(
						entries
							.map((entry) => entry.date)
							.sort()
							.at(-1)!,
					),
					changeFrequency: "weekly" as const,
					priority: 0.5,
				},
			];
		},
	);

	// Legal pages
	const legalPages: MetadataRoute.Sitemap = allLegals.map((legal) => ({
		url: `${baseUrl}/legal/${legal.slug}`,
		lastModified: new Date(legal.date),
		changeFrequency: "yearly" as const,
		priority: 0.3,
	}));

	// Migration pages
	const migrationPages: MetadataRoute.Sitemap = allMigrations.map(
		(migration) => ({
			url: `${baseUrl}/migration/${migration.slug}`,
			lastModified: new Date(migration.date),
			changeFrequency: "monthly" as const,
			priority: 0.6,
		}),
	);

	// Use case pages
	const useCasePages: MetadataRoute.Sitemap = allUseCases
		.filter((useCase) => !useCase.draft)
		.map((useCase) => ({
			url: `${baseUrl}/use-cases/${useCase.slug}`,
			lastModified: new Date(useCase.date),
			changeFrequency: "monthly" as const,
			priority: 0.7,
		}));

	// Per-year timeline hub children (/timeline/{year})
	const currentYear = new Date().getUTCFullYear();
	const timelineYearPages: MetadataRoute.Sitemap = timelineYears.map(
		({ year, lastModified }) => ({
			url: `${baseUrl}/timeline/${year}`,
			lastModified,
			changeFrequency: year === currentYear ? "weekly" : "monthly",
			priority: year === currentYear ? 0.7 : 0.6,
		}),
	);

	return [
		...staticPages,
		...timelineYearPages,
		...modelPages,
		...modelComparisonPages,
		...providerPages,
		...statusPages,
		...providerCountryPages,
		...featurePages,
		...enterpriseFeaturePages,
		...blogPages,
		...blogAuthorPages,
		...blogCategoryPages,
		...guidePages,
		...changelogPages,
		...changelogTagPages,
		...legalPages,
		...migrationPages,
		...useCasePages,
	];
}
