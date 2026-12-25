import { join } from "path";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
	outputFileTracingRoot: join(__dirname, "../../"),
	distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
	output: "standalone",
	reactStrictMode: true,
	productionBrowserSourceMaps: true,
	reactCompiler: true,
	transpilePackages: ["shiki"],
	// bundle-barrel-imports: Optimize package imports to avoid loading entire libraries
	// This transforms barrel imports to direct imports at build time (15-70% faster dev boot)
	experimental: {
		agentUpgrade: "latest",
		optimizePackageImports: [
			"lucide-react",
			"@radix-ui/react-icons",
			"date-fns",
			"@llmgateway/models",
			"@llmgateway/shared",
			"@llmgateway/shared/components",
		],
		serverSourceMaps: true,
	},
	serverExternalPackages: [
		"@resvg/resvg-js",
		"@react-pdf/renderer",
		"@json-render/react-pdf",
		"@json-render/image",
	],
	async headers() {
		return [
			{
				// The author of a shared chat must not learn who reads it, so nothing in
				// it loads from another site: images, players, diagrams or their styles.
				source: "/share/:shareId",
				headers: [
					{
						key: "Content-Security-Policy",
						value: [
							"img-src 'self' data: blob:",
							"media-src 'self' data: blob:",
							"font-src 'self' data:",
							"style-src 'self' 'unsafe-inline'",
						].join("; "),
					},
				],
			},
		];
	},
	async rewrites() {
		return [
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
		];
	},
	typescript: {
		ignoreBuildErrors: true,
	},
};

export default nextConfig;
