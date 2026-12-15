import { AI_CRAWLER_USER_AGENTS } from "@llmgateway/shared/ai-crawlers";

import type { MetadataRoute } from "next";

const disallow = ["/dashboard", "/api/"];

export default function robots(): MetadataRoute.Robots {
	return {
		rules: [
			{
				userAgent: "*",
				allow: ["/", "/dashboard$", "/dashboard/billing$"],
				disallow,
			},
			{ userAgent: AI_CRAWLER_USER_AGENTS, allow: "/", disallow },
		],
		sitemap: "https://devpass.llmgateway.io/sitemap.xml",
	};
}
