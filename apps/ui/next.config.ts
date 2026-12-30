import { join } from "path";

import { withContentCollections } from "@content-collections/next";

import { prerenderedModelOgMappings } from "./src/lib/model-og-params";
import {
	removedModelRedirects,
	renamedModelRedirects,
} from "./src/lib/model-redirects";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
	outputFileTracingRoot: join(__dirname, "../../"),
	distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
	output: "standalone",
	productionBrowserSourceMaps: true,
	typedRoutes: true,
	reactStrictMode: true,
	reactCompiler: true,
	transpilePackages: ["shiki"],
	experimental: {
		agentUpgrade: "security",
		// Barrel entry points re-exporting dozens of modules; rewrite to direct
		// imports so dev compiles and cold starts skip the unused ones.
		optimizePackageImports: [
			"@llmgateway/models",
			"@llmgateway/shared",
			"@llmgateway/shared/components",
		],
		serverSourceMaps: true,
	},
	async redirects() {
		// Docs pages that ended up indexed on llmgateway.io because the proxied
		// llms-full.txt contained relative links. Redirect them to their real
		// home on docs.llmgateway.io.
		const docsFeatureSlugs = [
			"api-keys",
			"caching/gateway-caching",
			"caching/provider-cache-control",
			"coding-agents",
		];
		const apiReferenceSlugs = [
			"v1_audio_speech",
			"v1_chat_completions",
			"v1_embeddings",
			"v1_images_edits",
			"v1_images_generations",
			"v1_messages",
			"v1_models",
			"v1_moderations",
			"v1_ocr",
			"v1_videos_content",
			"v1_videos_create",
			"v1_videos_log_content",
			"v1_videos_retrieve",
		];
		// Providers that were removed entirely; their pages and backlinks are
		// still indexed.
		const removedProviderRedirects: Record<string, string> = {
			"together.ai": "/providers/together-ai",
			sherlock: "/providers/xai",
			cloudrift: "/providers",
			routeway: "/providers",
			"routeway-discount": "/providers",
			"anthropic-discount": "/providers",
			bluestone: "/providers",
			obsidian: "/providers",
			glacier: "/providers",
			granite: "/providers",
			iceberg: "/providers",
			embercloud: "/providers",
			nanogpt: "/providers",
			ranoai: "/providers",
			reve: "/providers",
			runpod: "/providers",
		};
		// REST-style gateway paths that crawlers resolve against this domain.
		const apiPathReferenceSlugs: Record<string, string> = {
			"audio/speech": "v1_audio_speech",
			"audio/transcriptions": "v1_audio_transcriptions",
			"chat/completions": "v1_chat_completions",
			decisions: "v1_decisions",
			embeddings: "v1_embeddings",
			"images/edits": "v1_images_edits",
			"images/generations": "v1_images_generations",
			messages: "v1_messages",
			models: "v1_models",
			moderations: "v1_moderations",
			ocr: "v1_ocr",
			realtime: "v1_realtime_client_secrets",
			rerank: "v1_rerank",
			responses: "v1_chat_completions",
			search: "v1_search",
			systemone: "v1_systemone",
			videos: "v1_videos_create",
		};
		// Pages whose slug changed after they were indexed or linked.
		const renamedContentRedirects: Record<string, string> = {
			"/guides/anvil": "/guides/mezair",
			"/guides/cursor": "/guides/grok-build",
			"/guides/cursor/opengraph-image": "/guides/grok-build/opengraph-image",
			"/integrations/cursor": "/guides/grok-build",
			"/blog/cursor-alternatives": "/blog/grok-build-alternatives",
			"/blog/cursor-alternatives.png": "/blog/grok-build-alternatives.png",
			"/blog/perplexity-sonar-retirement":
				"/blog/perplexity-sonar-api-retirement",
			"/blog/self-host-llm-gateway": "/blog/how-to-self-host-llm-gateway",
			"/blog/how-configure-claude-code-with-llmgateway":
				"/blog/how-to-configure-claude-code-with-llmgateway",
			"/blog/ai-gateway-fees-compared-11": "/blog/ai-gateway-fees-compared",
			"/blog/ai-gateway-fees-compared-14": "/blog/ai-gateway-fees-compared",
			"/blog/ai-gateway-pricing-fees-markups-compared-2026":
				"/blog/ai-gateway-fees-compared",
			"/blog/claude-fable-5-access-suspended":
				"/changelog/claude-fable-5-access-suspended",
			// Neither is a provider anyone can pick: one is the gateway itself, the
			// other stands for an organization's own endpoint.
			"/providers/llmgateway": "/providers",
			"/providers/custom": "/features/custom-providers",
			"/changelog/pro-features-are-now-free":
				"/changelog/pro-features-now-free",
			"/changelog/v1-0": "/changelog/gateway-v1-launch",
			"/changelog/devpass": "/changelog/devpass-product-hunt-launch",
			"/compare/bedrock": "/compare/aws-bedrock",
			"/compare/azure-foundry": "/compare/azure-ai-foundry",
		};
		return [
			{
				source: "/add-provider",
				destination: "https://airside.llmgateway.io",
				permanent: true,
			},
			{
				source: "/blog/embeddable-ai-credits-stripe-for-ai",
				destination: "/blog/embeddable-payments-sdk",
				permanent: true,
			},
			{
				source: "/models/sherlock-dash-alpha",
				destination: "/models/grok-4-1-fast-non-reasoning",
				permanent: true,
			},
			{
				source: "/models/sherlock-think-alpha",
				destination: "/models/grok-4-1-fast-reasoning",
				permanent: true,
			},
			{
				source: "/models/sherlock-dash-alpha/:path+",
				destination: "/models/grok-4-1-fast-non-reasoning",
				permanent: true,
			},
			{
				source: "/models/sherlock-think-alpha/:path+",
				destination: "/models/grok-4-1-fast-reasoning",
				permanent: true,
			},
			{
				source: "/docs",
				destination: "https://docs.llmgateway.io",
				permanent: true,
			},
			{
				source: "/lounge",
				destination: "https://lounge.llmgateway.io",
				permanent: true,
			},
			{
				source: "/chat",
				destination: "https://lounge.llmgateway.io",
				permanent: true,
			},
			{
				source: "/playground",
				destination: "https://lounge.llmgateway.io",
				permanent: true,
			},
			{
				source: "/code",
				destination: "https://devpass.llmgateway.io",
				permanent: true,
			},
			{
				source: "/devpass",
				destination: "https://devpass.llmgateway.io",
				permanent: true,
			},
			{
				source: "/discord",
				destination: "https://discord.gg/3u7jpXf36B",
				permanent: true,
			},
			{
				source: "/github",
				destination: "https://github.com/theopenco/llmgateway",
				permanent: true,
			},
			{
				source: "/twitter",
				destination: "https://twitter.com/llmgateway",
				permanent: true,
			},
			{
				source: "/x",
				destination: "https://x.com/llmgateway",
				permanent: true,
			},
			{
				source: "/cost-simulator",
				destination: "/token-cost-calculator",
				permanent: true,
			},
			{
				source: "/terms",
				destination: "/legal/terms",
				permanent: true,
			},
			{
				source: "/terms-of-use",
				destination: "/legal/terms",
				permanent: true,
			},
			{
				source: "/privacy",
				destination: "/legal/privacy",
				permanent: true,
			},
			{
				source: "/sub-processors",
				destination: "/legal/sub-processors",
				permanent: true,
			},
			{
				source: "/subprocessors",
				destination: "/legal/sub-processors",
				permanent: true,
			},
			{
				source: "/privacy-policy",
				destination: "/legal/privacy",
				permanent: true,
			},
			{
				source: "/models/grok-4.3",
				destination: "/models/grok-4-3",
				permanent: true,
			},
			{
				source: "/models/grok-4.3/xai",
				destination: "/models/grok-4-3/xai",
				permanent: true,
			},
			{
				source: "/models/grok-4.3/aws-bedrock",
				destination: "/models/grok-4-3/aws-bedrock",
				permanent: true,
			},
			{
				source: "/models/grok-4.3/azure-ai-foundry",
				destination: "/models/grok-4-3/azure",
				permanent: true,
			},
			// The azure-ai-foundry provider was removed; azure serves its models.
			{
				source: "/providers/azure-ai-foundry",
				destination: "/providers/azure",
				permanent: true,
			},
			{
				source: "/models/grok-4-1-fast-non-reasoning/azure-ai-foundry",
				destination: "/models/grok-4-1-fast-non-reasoning",
				permanent: true,
			},
			{
				source: "/models/:model/azure-ai-foundry",
				destination: "/models/:model/azure",
				permanent: true,
			},
			// Docs content indexed on the wrong domain (see comment above).
			{
				source: "/quick-start",
				destination: "https://docs.llmgateway.io/quick-start",
				permanent: true,
			},
			{
				source: "/overview",
				destination: "https://docs.llmgateway.io/overview",
				permanent: true,
			},
			{
				source: "/self-host",
				destination: "https://docs.llmgateway.io/self-host",
				permanent: true,
			},
			{
				source: "/self-host/:path*",
				destination: "https://docs.llmgateway.io/self-host/:path*",
				permanent: true,
			},
			{
				source: "/learn/:path*",
				destination: "https://docs.llmgateway.io/learn/:path*",
				permanent: true,
			},
			{
				source: "/resources/:path*",
				destination: "https://docs.llmgateway.io/resources/:path*",
				permanent: true,
			},
			{
				source: "/docs/:path*",
				destination: "https://docs.llmgateway.io/:path*",
				permanent: true,
			},
			{
				source: "/health",
				destination: "https://docs.llmgateway.io/health",
				permanent: true,
			},
			{
				source: "/metrics",
				destination: "https://docs.llmgateway.io/learn/usage-metrics",
				permanent: true,
			},
			{
				source: "/guides/agent-skills",
				destination: "https://docs.llmgateway.io/guides/agent-skills",
				permanent: true,
			},
			{
				source: "/guides/cli",
				destination: "https://docs.llmgateway.io/guides/cli",
				permanent: true,
			},
			{
				source: "/integrations/aws-bedrock",
				destination: "https://docs.llmgateway.io/integrations/aws-bedrock",
				permanent: true,
			},
			{
				source: "/integrations/azure",
				destination: "https://docs.llmgateway.io/integrations/azure",
				permanent: true,
			},
			{
				source: "/integrations/vertex-anthropic",
				destination: "https://docs.llmgateway.io/integrations/vertex-anthropic",
				permanent: true,
			},
			...docsFeatureSlugs.map((slug) => ({
				source: `/features/${slug}`,
				destination: `https://docs.llmgateway.io/features/${slug}`,
				permanent: true,
			})),
			{
				source: "/features/auto-routing",
				destination: "/features/routing",
				permanent: true,
			},
			// API reference pages (fumadocs OpenAPI slugs) indexed on the
			// marketing domain.
			...apiReferenceSlugs.map((slug) => ({
				source: `/${slug}`,
				destination: `https://docs.llmgateway.io/${slug}`,
				permanent: true,
			})),
			{
				source: "/v1",
				destination: "https://docs.llmgateway.io/v1_chat_completions",
				permanent: true,
			},
			{
				source: "/v1_videos",
				destination: "https://docs.llmgateway.io/v1_videos_create",
				permanent: true,
			},
			...Object.entries(apiPathReferenceSlugs).map(([path, slug]) => ({
				source: `/v1/${path}`,
				destination: `https://docs.llmgateway.io/${slug}`,
				permanent: true,
			})),
			...Object.entries(renamedContentRedirects).map(
				([source, destination]) => ({
					source,
					destination,
					permanent: true,
				}),
			),
			// Removed/renamed models and providers.
			...Object.entries(renamedModelRedirects).flatMap(([slug, target]) => [
				{
					source: `/models/${slug}`,
					destination: `/models/${target}`,
					permanent: true,
				},
				{
					source: `/models/${slug}/:path*`,
					destination: `/models/${target}/:path*`,
					permanent: true,
				},
			]),
			...Object.entries(removedModelRedirects).flatMap(
				([slug, destination]) => [
					{
						source: `/models/${slug}`,
						destination,
						permanent: true,
					},
					{
						source: `/models/${slug}/:path*`,
						destination,
						permanent: true,
					},
				],
			),
			...Object.entries(removedProviderRedirects).flatMap(
				([slug, destination]) => [
					{
						source: `/providers/${slug}`,
						destination,
						permanent: true,
					},
					// The model outlives the provider, so its provider sub-page
					// lands on the successor's listing or the model itself.
					{
						source: `/models/:model/${slug}`,
						destination: destination.startsWith("/providers/")
							? `/models/:model/${destination.slice("/providers/".length)}`
							: "/models/:model",
						permanent: true,
					},
				],
			),
			// xAI is often referred to as "SpaceXAI" in external links; the
			// provider id is "xai".
			{
				source: "/providers/spacexai",
				destination: "/providers/xai",
				permanent: true,
			},
			{
				source: "/models/:model/spacexai",
				destination: "/models/:model/xai",
				permanent: true,
			},
			// Misc renamed or truncated URLs that picked up external links.
			{
				source: "/migrations/:path*",
				destination: "/migration/:path*",
				permanent: true,
			},
			{
				source: "/migration/open-router",
				destination: "/migration/openrouter",
				permanent: true,
			},
			{
				source: "/changelog/video-gen-sessions-content-filter",
				destination: "/changelog/video-gen-sessions-and-more",
				permanent: true,
			},
			{
				source: "/changelog/claude-code-50-percent-off",
				destination: "/changelog",
				permanent: true,
			},
			{
				source: "/changelog/routeway-free-models",
				destination: "/changelog",
				permanent: true,
			},
			{
				source: "/mo",
				destination: "/models",
				permanent: true,
			},
			{
				source: "/image",
				destination: "/models/text-to-image",
				permanent: true,
			},
			{
				source: "/connect",
				destination: "/connect/cli",
				permanent: true,
			},
		];
	},
	async rewrites() {
		return {
			beforeFiles: prerenderedModelOgMappings.map(({ name, provider }) => ({
				source: `/models/${name}/${provider}/opengraph-image`,
				destination: `/model-og/${name}/${provider}/opengraph-image`,
			})),
			afterFiles: [
				// /llms.txt is served as a static file from public/ (which takes
				// precedence over rewrites), so it is intentionally not proxied here.
				{
					source: "/llms-full.txt",
					destination: `${process.env.DOCS_URL ?? "https://docs.llmgateway.io"}/llms-full.txt`,
				},
				{
					source: "/docs-health",
					destination: `${process.env.DOCS_URL ?? "https://docs.llmgateway.io"}/health`,
				},
				// OAuth discovery metadata (RFC 8414 / RFC 9728) lives on the
				// gateway, where the MCP server and OAuth endpoints are; mirror it
				// here so agents probing the primary domain find it.
				{
					source: "/.well-known/oauth-authorization-server",
					destination: `${process.env.GATEWAY_URL ?? "https://api.llmgateway.io"}/.well-known/oauth-authorization-server`,
				},
				{
					source: "/.well-known/oauth-protected-resource",
					destination: `${process.env.GATEWAY_URL ?? "https://api.llmgateway.io"}/.well-known/oauth-protected-resource`,
				},
				// First-party PostHog ingestion proxy — ad blockers block
				// *.posthog.com directly, silently dropping client events. The
				// client is configured with api_host: "/ingest" (providers.tsx).
				{
					source: "/ingest/static/:path*",
					destination: "https://us-assets.i.posthog.com/static/:path*",
				},
				{
					source: "/ingest/:path*",
					destination: "https://us.i.posthog.com/:path*",
				},
				{
					source: "/openapi.json",
					destination: `${process.env.GATEWAY_URL ?? "https://api.llmgateway.io"}/openapi.json`,
				},
				{
					source: "/.well-known/oauth-protected-resource/mcp",
					destination: `${process.env.GATEWAY_URL ?? "https://api.llmgateway.io"}/.well-known/oauth-protected-resource/mcp`,
				},
			],
			fallback: [
				{
					source: "/:path*",
					missing: [{ type: "header", key: "accept", value: ".*text/html.*" }],
					destination: "/md/_not-found",
				},
			],
		};
	},
	typescript: {
		ignoreBuildErrors: true,
	},
};

// withContentCollections must be the outermost plugin
export default withContentCollections(nextConfig);
