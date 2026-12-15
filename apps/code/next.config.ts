import { join } from "path";

import { withContentCollections } from "@content-collections/next";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
	outputFileTracingRoot: join(__dirname, "../../"),
	distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
	output: "standalone",
	reactStrictMode: true,
	productionBrowserSourceMaps: true,
	reactCompiler: true,
	experimental: {
		agentUpgrade: "latest",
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
		return [
			{
				source: "/compare/cursor/opengraph-image",
				destination: "/compare/grok-build/opengraph-image",
				permanent: true,
			},
			{
				source: "/compare/cursor",
				destination: "/compare/grok-build",
				permanent: true,
			},
			{
				source: "/dashboard/agents/cursor",
				destination: "/dashboard/agents/grok-build",
				permanent: true,
			},
			{
				source: "/dashboard/agents/anvil",
				destination: "/dashboard/agents/mezair",
				permanent: true,
			},
			// Truncated pricing-toggle URLs picked up by crawlers.
			{
				source: "/mo",
				destination: "/",
				permanent: true,
			},
			{
				source: "/yr",
				destination: "/",
				permanent: true,
			},
		];
	},
	async rewrites() {
		// First-party PostHog ingestion proxy — ad blockers block
		// *.posthog.com directly, silently dropping client events. The
		// client is configured with api_host: "/ingest" (providers.tsx).
		return [
			{
				source: "/ingest/static/:path*",
				destination: "https://us-assets.i.posthog.com/static/:path*",
			},
			{
				source: "/ingest/:path*",
				destination: "https://us.i.posthog.com/:path*",
			},
		];
	},
	typescript: {
		ignoreBuildErrors: true,
	},
};

// withContentCollections must be the outermost plugin
export default withContentCollections(nextConfig);
