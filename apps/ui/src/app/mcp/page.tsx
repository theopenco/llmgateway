import Link from "next/link";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { McpContent } from "@/components/mcp/mcp-content";

const title = "MCP Server: Usage, Costs and Model Access";
const description =
	"Ask about LLM Gateway usage and costs. Generate text, images, audio and video from your MCP client, Slack or Discord.";
const url = "https://llmgateway.io/mcp";
export const metadata = {
	title,
	description,
	alternates: { canonical: url },
	openGraph: { title, description, url, type: "website" },
	twitter: { card: "summary_large_image", title, description },
};

export default function McpPage() {
	return (
		<div>
			<HeroRSC />
			<section className="py-20 sm:py-28">
				<div className="container mx-auto px-4 sm:px-6 lg:px-8">
					<div className="mx-auto max-w-2xl text-center mb-16">
						<h1 className="mb-4 text-4xl font-bold tracking-tight sm:text-5xl lg:text-6xl">
							LLM Gateway MCP Server
						</h1>
						<p className="text-lg text-muted-foreground leading-relaxed">
							Ask your AI assistant about your usage, costs, and most-used
							models, providers, and coding apps. Generate text, images, audio
							and video. Use the same tools in{" "}
							<Link className="underline" href="/integrations/slack">
								Slack
							</Link>{" "}
							or{" "}
							<Link className="underline" href="/integrations/discord">
								Discord
							</Link>
							.
						</p>
					</div>
					<McpContent />
				</div>
			</section>
			<Footer />
		</div>
	);
}
