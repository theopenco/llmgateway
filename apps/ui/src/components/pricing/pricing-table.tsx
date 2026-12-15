import { Check, Minus } from "lucide-react";
import Link from "next/link";

import { AuthLink } from "@/components/shared/auth-link";
import { Button } from "@/lib/components/button";
import { cn } from "@/lib/utils";

import { MARKETING_STATS } from "@llmgateway/shared";
import { LOG_RETENTION_DAYS } from "@llmgateway/shared/log-retention";

type FeatureValue = boolean | string;

interface PricingFeature {
	name: string;
	description?: string;
	learnMoreLink?: string;
	learnMoreText?: string;
	free: FeatureValue;
	enterprise: FeatureValue;
}

const pricingFeatures: PricingFeature[] = [
	{
		name: "Platform Fees",
		free: `${MARKETING_STATS.platformFee} on credit purchases; non-US card fee may apply`,
		enterprise: "Volume discounts",
	},
	{
		name: "Getting started",
		free: "No subscription",
		enterprise: "30-day production pilot",
	},
	{
		name: "Models",
		description: `${MARKETING_STATS.models} models across ${MARKETING_STATS.providers} providers`,
		learnMoreLink: "/models",
		learnMoreText: "Browse all models →",
		free: "Standard catalog",
		enterprise: "Includes Enterprise-only models",
	},
	{
		name: "Provider Choice",
		description: "Same model, multiple provider options",
		learnMoreLink: "/providers",
		learnMoreText: "View all providers →",
		free: "Full control + BYOK",
		enterprise: "Custom routing rules",
	},

	{
		name: "Chat and API Access",
		description: "Access via API and Lounge",
		learnMoreLink: "/guides",
		learnMoreText: "View integration guides →",
		free: true,
		enterprise: true,
	},
	{
		name: "Activity Logs & Export",
		free: true,
		enterprise: true,
	},
	{
		name: "Data Retention",
		description: `Metadata-only logs on Free; full request & response payloads are Enterprise-only, billed at ${MARKETING_STATS.dataStoragePrice}`,
		learnMoreLink:
			"https://docs.llmgateway.io/features/data-retention#storage-pricing",
		learnMoreText: "See storage pricing →",
		free: "Metadata only",
		enterprise: `Optional full payloads for ${LOG_RETENTION_DAYS} days`,
	},
	{
		name: "Auto-routing & Vendor Selection",
		description: "Automatic provider routing",
		learnMoreLink: "/features/routing",
		free: true,
		enterprise: true,
	},
	{
		name: "Budgets & Spend Controls",
		free: true,
		enterprise: true,
	},
	{
		name: "Prompt Caching",
		description: "Cache prompts for faster responses",
		free: true,
		enterprise: true,
	},
	{
		name: "Bring Your Own Keys (BYOK)",
		description: "Use your own provider API keys",
		free: "Included",
		enterprise: "Custom limits",
	},
	{
		name: "Team Management",
		free: true,
		enterprise: true,
	},
	{
		name: "Advanced Analytics",
		free: true,
		enterprise: true,
	},
	{
		name: "Admin Controls",
		description: "Enterprise-level admin features",
		free: false,
		enterprise: true,
	},
	{
		name: "Enterprise Audit Logs",
		description: "Immutable, SIEM-ready audit trails",
		learnMoreLink: "/enterprise/audit-logs",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Enterprise Guardrails",
		description: "Prompt injection, PII & secret detection",
		learnMoreLink: "/enterprise/guardrails",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Per-Project Routing Overrides",
		description: "Region pinning, fallback & cost ceilings per project",
		learnMoreLink: "/enterprise/routing-overrides",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Dynamic Routes",
		description: "Versioned routing flows with conditions and A/B splits",
		learnMoreLink: "/enterprise/dynamic-routes",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Provider Compliance Policies",
		description: "Route only to SOC 2 / ISO 27001 / GDPR providers",
		learnMoreLink: "/enterprise/compliance",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Zero Data Retention",
		description:
			"No payloads in request logs or response cache. A separate child safety exception can apply.",
		learnMoreLink: "/enterprise/zero-data-retention",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Data Streams",
		description: "Audit and request logs to your SIEM or warehouse",
		learnMoreLink: "/enterprise/data-streams",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Discord & Slack Alerts",
		description: "Real-time webhook alerts to your channels",
		learnMoreLink: "/enterprise/discord-notifications",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "SSO/SAML",
		description: "SAML 2.0 & OIDC with SCIM provisioning",
		learnMoreLink: "/enterprise/sso-saml",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Teams & Directory Sync",
		description: "Shared team policy with Entra SCIM group sync",
		learnMoreLink: "/enterprise/organization-teams",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Master Keys API",
		description: "Provision projects and API keys programmatically",
		learnMoreLink: "/enterprise/master-keys",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Organization Skills",
		description: "Shared agent skills for every developer",
		learnMoreLink: "/enterprise/organization-skills",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Shared Sessions",
		description: "Coding agents continue each other's sessions",
		learnMoreLink: "/enterprise/shared-sessions",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Contractual SLAs",
		free: false,
		enterprise: true,
	},
	{
		name: "Chat App (Whitelabel)",
		description: "Ship the chat app under your own brand & domain",
		learnMoreLink: "/enterprise/white-label",
		learnMoreText: "Learn more →",
		free: false,
		enterprise: true,
	},
	{
		name: "Payment Options",
		free: "Credit card",
		enterprise: "Invoicing options",
	},
	{
		name: "Rate Limits",
		description:
			"Request and concurrency limits vary by endpoint and account tier.",
		free: "Tier-based limits",
		enterprise: "Custom limits",
	},
	{
		name: "Token Pricing",
		description:
			"Token prices depend on the model and provider. Platform fees apply to credit purchases, not individual tokens.",
		learnMoreLink: "/models",
		learnMoreText: "See model prices →",
		free: "Provider rates",
		enterprise: "Volume discounts",
	},
	{
		name: "Support",
		free: "Discord Community",
		enterprise: "24/7 SLA + Slack channel",
	},
];

function FeatureCell({ value }: { value: FeatureValue }) {
	if (typeof value === "boolean") {
		return value ? (
			<Check className="size-5 text-green-500 mx-auto" />
		) : (
			<Minus className="size-5 text-muted-foreground/50 mx-auto" />
		);
	}
	return (
		<span className="text-sm text-center block text-muted-foreground">
			{value}
		</span>
	);
}

export function PricingTable() {
	return (
		<section className="w-full pb-16 md:pb-24">
			<div className="container mx-auto px-4 md:px-6">
				<h2 className="text-2xl md:text-3xl font-bold tracking-tight text-center mb-8">
					Compare plans
				</h2>
				<div className="overflow-x-auto">
					<table className="w-full border-collapse min-w-[600px]">
						{/* Header */}
						<thead>
							<tr>
								<th scope="col" className="text-left p-4 w-1/3">
									<span className="sr-only">Feature</span>
								</th>
								<th
									scope="col"
									className="p-4 text-center w-1/3 bg-blue-600/10 rounded-t-xl border-x border-t border-blue-600/20"
								>
									<div className="font-semibold text-lg text-blue-600 dark:text-blue-400">
										Free
									</div>
									<div className="text-2xl font-bold mt-1">$0</div>
									<div className="text-sm text-muted-foreground">forever</div>
								</th>
								<th scope="col" className="p-4 text-center w-1/3">
									<div className="font-semibold text-lg">Enterprise</div>
									<div className="text-2xl font-bold mt-1">Custom</div>
									<div className="text-sm text-muted-foreground">
										Contact us
									</div>
									<div className="mt-1 text-xs font-medium text-blue-600 dark:text-blue-400">
										30-day production pilot
									</div>
								</th>
							</tr>
						</thead>
						<tbody>
							{pricingFeatures.map((feature, index) => (
								<tr
									key={feature.name}
									className={cn(
										"border-b border-border/50",
										index % 2 === 0 ? "bg-muted/30" : "",
									)}
								>
									<th scope="row" className="p-4 text-left font-normal">
										<div className="font-medium">{feature.name}</div>
										{feature.description && (
											<div className="text-sm text-muted-foreground">
												{feature.description}
											</div>
										)}
										{feature.learnMoreLink && (
											<Link
												href={feature.learnMoreLink as any}
												className="text-xs text-blue-700 underline underline-offset-2 dark:text-blue-400"
											>
												{feature.learnMoreText ?? feature.name}
											</Link>
										)}
									</th>
									<td className="p-4 text-center bg-blue-600/5 border-x border-blue-600/20">
										<FeatureCell value={feature.free} />
									</td>
									<td className="p-4 text-center">
										<FeatureCell value={feature.enterprise} />
									</td>
								</tr>
							))}
							{/* CTA Row */}
							<tr>
								<th scope="row" className="p-4 text-left font-normal">
									<span className="sr-only">Get started</span>
								</th>
								<td className="p-6 text-center bg-blue-600/5 border-x border-b border-blue-600/20 rounded-b-xl">
									<AuthLink href="/signup">
										<Button className="w-full max-w-[200px]">
											Get Started Free
										</Button>
									</AuthLink>
								</td>
								<td className="p-6 text-center">
									<Link href="/enterprise">
										<Button variant="outline" className="w-full max-w-[200px]">
											Contact Sales
										</Button>
									</Link>
								</td>
							</tr>
						</tbody>
					</table>
				</div>

				{/* Additional info */}
				<div className="mt-12 text-center">
					<p className="text-muted-foreground">
						All plans include access to our API, documentation, and community
						support.
						<br />
						Need a custom solution?{" "}
						<Link
							href="/enterprise"
							className="text-blue-700 underline underline-offset-2 dark:text-blue-400"
						>
							Contact our team
						</Link>
						.
					</p>
				</div>
			</div>
		</section>
	);
}
