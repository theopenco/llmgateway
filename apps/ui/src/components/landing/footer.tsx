import { GithubIcon } from "lucide-react";
import Link from "next/link";

import Newsletter from "@/components/landing/newsletter";
import { getConfig } from "@/lib/config-server";
import { isEuEndpointEnabled } from "@/lib/eu-endpoint";
import { XIcon } from "@/lib/icons/XIcon";
import { listedProviders } from "@/lib/providers-catalog";

// Server component on purpose: the provider directory below pulls the full
// model catalogue via providers-catalog, which must stay out of the client
// bundle of every marketing page that renders the footer.
export default function Footer() {
	const config = getConfig();

	return (
		<footer className="relative py-12 bg-background">
			{/* Gradient separator */}
			<div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-border to-transparent" />

			<div className="container mx-auto px-4">
				<Newsletter />

				<div className="flex flex-col md:flex-row md:justify-between md:items-start">
					<div className="mb-8 md:mb-0 md:w-48 md:shrink-0">
						<div className="flex items-center gap-2">
							<a
								href={config.githubUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="flex h-9 w-9 items-center justify-center rounded-full border border-border/60 bg-card/40 text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
								aria-label="GitHub"
							>
								<GithubIcon className="h-4 w-4" />
							</a>
							<a
								href={config.twitterUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="flex h-9 w-9 items-center justify-center rounded-full border border-border/60 bg-card/40 text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
								aria-label="X"
							>
								<XIcon className="h-4 w-4" />
							</a>
							<a
								href={config.discordUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="flex h-9 w-9 items-center justify-center rounded-full border border-border/60 bg-card/40 text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
								aria-label="Discord"
							>
								<svg className="h-4 w-4" viewBox="0 0 15 15" aria-hidden="true">
									<use href="/landing-icons.svg#discord" />
								</svg>
							</a>
						</div>
						<a
							href="https://status.llmgateway.io/"
							target="_blank"
							rel="noopener noreferrer"
							className="mt-6 inline-flex items-center gap-2 rounded-full border border-border/60 bg-card/40 px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
						>
							System status
						</a>
						<div className="mt-6 flex items-center gap-3">
							{/* Per AICPA guidelines the SOC logo must link to aicpa.org/soc4so */}
							<a
								href="https://www.aicpa.org/soc4so"
								target="_blank"
								rel="noopener noreferrer"
							>
								<img
									src="/badges/aicpa-soc.png"
									alt="AICPA SOC for Service Organizations badge"
									width={56}
									height={56}
									loading="lazy"
									className="h-14 w-14"
								/>
							</a>
							<a
								href="https://security.llmgateway.io/"
								target="_blank"
								rel="noopener noreferrer"
								className="text-xs leading-snug text-muted-foreground transition-colors hover:text-foreground"
							>
								SOC 2 Type II
								<br />
								compliant
							</a>
						</div>
					</div>

					<div className="w-full md:w-auto grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-8 text-muted-foreground">
						<div>
							<h3 className="font-display text-sm font-semibold mb-4 text-foreground">
								Product
							</h3>
							<ul className="space-y-2">
								<li>
									<a
										href="/#features"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Features
									</a>
								</li>
								<li>
									<Link
										href="/products/ai-gateway"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										AI Gateway
									</Link>
								</li>
								<li>
									<Link
										href="/products/observability"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Observability
									</Link>
								</li>
								<li>
									<Link
										href="/products/image-generation"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Image Generation
									</Link>
								</li>
								<li>
									<Link
										href="/models"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Models
									</Link>
								</li>
								<li>
									<Link
										href="/providers"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Providers
									</Link>
								</li>
								<li>
									<Link
										href="/status"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Provider status
									</Link>
								</li>
								<li>
									<Link
										href="/rankings"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Rankings
									</Link>
								</li>
								<li>
									<Link
										href="/state-of-ai/2026"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										State of AI 2026
									</Link>
								</li>
								<li>
									<Link
										href="/state-of-llm-usage"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										State of LLM Usage
									</Link>
								</li>
								<li>
									<Link
										href="https://airside.llmgateway.io"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Add Provider
									</Link>
								</li>
								<li>
									<Link
										href="/partners"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Partners
									</Link>
								</li>
								<li>
									<Link
										href="/products/lounge"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Lounge
									</Link>
								</li>
								<li>
									<Link
										href="/changelog"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Changelog
									</Link>
								</li>
								<li>
									<Link
										href="/products/devpass"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										DevPass
									</Link>
								</li>
								<li>
									<Link
										href="/models/compare"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Compare Models
									</Link>
								</li>
								<li>
									<Link
										href="/enterprise"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Enterprise
									</Link>
								</li>
								{isEuEndpointEnabled() && (
									<li>
										<Link
											href="/eu"
											className="text-sm hover:underline underline-offset-4 hover:text-foreground"
											prefetch={true}
										>
											EU data residency
										</Link>
									</li>
								)}
							</ul>
						</div>

						<div>
							<h3 className="font-display text-sm font-semibold mb-4 text-foreground">
								Resources
							</h3>
							<ul className="space-y-2">
								<li>
									<Link
										href="/legal"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Legal Overview
									</Link>
								</li>
								<li>
									<Link
										href="/apps"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Apps
									</Link>
								</li>
								<li>
									<Link
										href="/templates"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Templates
									</Link>
								</li>
								<li>
									<Link
										href="/agents"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Agents
									</Link>
								</li>
								<li>
									<Link
										href="/mcp"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										MCP Server
									</Link>
								</li>
								<li>
									<Link
										href="/integrations/slack"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Slack bot
									</Link>
								</li>
								<li>
									<Link
										href="/integrations/discord"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Discord app
									</Link>
								</li>
								<li>
									<Link
										href="/use-cases"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Use Cases
									</Link>
								</li>
								<li>
									<Link
										href="/blog"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Blog
									</Link>
								</li>
								<li>
									<a
										href={config.docsUrl ?? ""}
										target="_blank"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Documentation
									</a>
								</li>
								<li>
									<Link
										href="/developers"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Developer resources
									</Link>
								</li>
								<li>
									<Link
										href="/integrations"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Integrations
									</Link>
								</li>
								<li>
									<Link
										href="/guides"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Guides
									</Link>
								</li>
								<li>
									<Link
										href="/brand"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Brand Assets
									</Link>
								</li>
								<li>
									<Link
										href="/token-cost-calculator"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Token Cost Calculator
									</Link>
								</li>
								<li>
									<Link
										href="/copilot-cost-calculator"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Copilot Cost Calculator
									</Link>
								</li>
								<li>
									<Link
										href="/token-counter"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Token Counter
									</Link>
								</li>
								<li>
									<Link
										href="/context-window-checker"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Context Window Checker
									</Link>
								</li>
								<li>
									<Link
										href="/glossary"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch
									>
										Glossary
									</Link>
								</li>
								<li>
									<Link
										href="/savings-audit"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Savings Audit
									</Link>
								</li>
								<li>
									<Link
										href="/badges"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Status & Pricing Badges
									</Link>
								</li>
								<li>
									<Link
										href="/referrals"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Referral Program
									</Link>
								</li>
								<li>
									<a
										href={config.githubUrl ?? ""}
										target="_blank"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										GitHub
									</a>
								</li>
								<li>
									<a
										href={config.discordUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Discord
									</a>
								</li>
								<li>
									<a
										href={config.twitterUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Twitter
									</a>
								</li>
								<li>
									<Link
										href="/about"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										About
									</Link>
								</li>
								<li>
									<Link
										href="/contact"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Contact Us
									</Link>
								</li>
								<li>
									<Link
										href="/report-abuse"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Report Abuse
									</Link>
								</li>
							</ul>
						</div>

						<div>
							<h3 className="font-display text-sm font-semibold mb-4 text-foreground">
								Compliance
							</h3>
							<ul className="space-y-2">
								<li>
									<a
										href="https://security.llmgateway.io/"
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Trust Center
									</a>
								</li>
								<li>
									<a
										href="https://security.llmgateway.io/"
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Security Portal
									</a>
								</li>
								<li>
									<Link
										href="/legal/terms"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Terms
									</Link>
								</li>
								<li>
									<Link
										href="/legal/privacy"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Privacy Policy
									</Link>
								</li>
								<li>
									<Link
										href="/legal/providers"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Provider Information
									</Link>
								</li>
								<li>
									<Link
										href="/legal/sub-processors"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Sub-processors
									</Link>
								</li>
								<li>
									<a
										href="https://security.llmgateway.io/"
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										SOC 2 Type II
									</a>
								</li>
								<li>
									<a
										href="https://status.llmgateway.io/"
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
									>
										Status
									</a>
								</li>
							</ul>
						</div>

						<div>
							<h3 className="font-display text-sm font-semibold mb-4 text-foreground">
								Compare
							</h3>
							<ul className="space-y-2">
								<li>
									<Link
										href="/compare"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										All Comparisons
									</Link>
								</li>
								<li>
									<Link
										href="/compare/github-copilot"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										GitHub Copilot
									</Link>
								</li>
								<li>
									<Link
										href="/compare/open-router"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										OpenRouter
									</Link>
								</li>
								<li>
									<Link
										href="/compare/litellm"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										LiteLLM
									</Link>
								</li>
								<li>
									<Link
										href="/compare/portkey"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Portkey
									</Link>
								</li>
								<li>
									<Link
										href="/compare/aws-bedrock"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										AWS Bedrock
									</Link>
								</li>
								<li>
									<Link
										href="/compare/azure-ai-foundry"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Microsoft Foundry
									</Link>
								</li>
								<li>
									<Link
										href="/compare/vercel-ai-gateway"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Vercel AI Gateway
									</Link>
								</li>
								<li>
									<Link
										href="/blog/openrouter-alternatives"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										OpenRouter Alternatives
									</Link>
								</li>
								<li>
									<Link
										href="/blog/litellm-alternatives"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										LiteLLM Alternatives
									</Link>
								</li>
								<li>
									<Link
										href="/migration"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Migration Guides
									</Link>
								</li>
							</ul>
						</div>

						<div>
							<h3 className="font-display text-sm font-semibold mb-4 text-foreground">
								Models
							</h3>
							<ul className="space-y-2">
								<li>
									<Link
										href="/models/text"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Text Generation
									</Link>
								</li>
								<li>
									<Link
										href="/models/text-to-image"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Text to Image
									</Link>
								</li>
								<li>
									<Link
										href="/models/image-to-image"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Image to Image
									</Link>
								</li>
								<li>
									<Link
										href="/models/video"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Video Generation
									</Link>
								</li>
								<li>
									<Link
										href="/models/embeddings"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Embeddings
									</Link>
								</li>
								<li>
									<Link
										href="/models/decisions"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Decisions
									</Link>
								</li>
								<li>
									<Link
										href="/models/vision"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Vision
									</Link>
								</li>
								<li>
									<Link
										href="/models/reasoning"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Reasoning
									</Link>
								</li>
								<li>
									<Link
										href="/models/tools"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Tool Calling
									</Link>
								</li>
								<li>
									<Link
										href="/models/web-search"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Web Search
									</Link>
								</li>
								<li>
									<Link
										href="/models/discounted"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Discounted
									</Link>
								</li>
								<li>
									<Link
										href="/models/roleplay"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Roleplay
									</Link>
								</li>
								<li>
									<Link
										href="/models/coding"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Coding
									</Link>
								</li>
								<li>
									<Link
										href="/models/creative-writing"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Creative Writing
									</Link>
								</li>
								<li>
									<Link
										href="/models/translation"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Translation
									</Link>
								</li>
								<li>
									<Link
										href="/models/math"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Math
									</Link>
								</li>
								<li>
									<Link
										href="/models/cyber-security"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Cyber Security
									</Link>
								</li>
								<li>
									<Link
										href="/models/reverse-engineering"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Reverse Engineering
									</Link>
								</li>
								<li>
									<Link
										href="/models/healthcare"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Best for Healthcare
									</Link>
								</li>
								<li>
									<Link
										href="/models/long-context"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Long Context
									</Link>
								</li>
								<li>
									<Link
										href="/models/cheapest"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Cheapest
									</Link>
								</li>
								<li>
									<Link
										href="/models/open-source"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										Open Source
									</Link>
								</li>
								<li>
									<Link
										href="/models/eu"
										className="text-sm hover:underline underline-offset-4 hover:text-foreground"
										prefetch={true}
									>
										EU-hosted
									</Link>
								</li>
							</ul>
						</div>

						<div>
							<h3 className="font-display text-sm font-semibold mb-4 text-foreground">
								Providers
							</h3>
							<ul className="space-y-2">
								{listedProviders.map((provider) => (
									<li key={provider.id}>
										<Link
											href={`/providers/${provider.id}`}
											className="text-sm hover:underline underline-offset-4 hover:text-foreground"
											prefetch={true}
										>
											{provider.name}
										</Link>
									</li>
								))}
							</ul>
						</div>
					</div>
				</div>

				{/* Bottom bar */}
				<div className="border-t border-border/50 pt-8 mt-8 flex flex-col sm:flex-row items-center justify-between gap-4">
					<p className="text-muted-foreground text-sm">
						&copy; {new Date().getFullYear()} LLM Gateway. All rights reserved.
					</p>
				</div>
			</div>
		</footer>
	);
}
