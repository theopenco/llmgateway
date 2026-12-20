import {
	BarChart3,
	Database,
	Gauge,
	Headphones,
	Key,
	LayoutDashboard,
	MessageSquare,
	Rocket,
	Shield,
	ShieldCheck,
	Users,
	Wallet,
} from "lucide-react";

import { Card } from "@/lib/components/card";

import { LOG_RETENTION_DAYS } from "@llmgateway/shared/log-retention";
import { MARKETING_STATS } from "@llmgateway/shared/marketing";

const features = [
	{
		icon: Key,
		title: "Use Your Own API Keys",
		description:
			"Bring your own provider API keys without any surcharges. Full control over your costs.",
	},
	{
		icon: Wallet,
		title: "Volume-Discounted Fees",
		description: `Custom volume pricing reduces the standard ${MARKETING_STATS.platformFee} fee on credit purchases.`,
	},
	{
		icon: Gauge,
		title: "No Per-Minute or Spend Caps",
		description:
			"No per-organization requests-per-minute, spend, or top-up limits. Concurrency is capped at 2,000 in-flight requests, with a retryable 429 above that.",
	},
	{
		icon: BarChart3,
		title: "Advanced Analytics",
		description:
			"Deep insights into usage patterns, costs, and performance across all your LLM operations.",
	},
	{
		icon: Users,
		title: "Room for Your Team",
		description:
			"Up to 100 team members included, with higher seat limits available on request.",
	},
	{
		icon: Rocket,
		title: "On-boarding Assistance",
		description:
			"Dedicated support during setup and migration. We ensure a smooth transition for your team.",
	},
	{
		icon: Database,
		title: "Full Data Retention",
		description: `Store full request and response payloads for ${LOG_RETENTION_DAYS} days at ${MARKETING_STATS.dataStoragePrice}. Request logs contain only metadata by default.`,
	},
	{
		icon: Headphones,
		title: "24/7 Premium Support",
		description:
			"Round-the-clock access to our engineering team through a dedicated Slack or Discord channel. Priority response for any issues.",
	},
	{
		icon: MessageSquare,
		title: "Chat App & Whitelabel",
		description:
			"Full-featured chat app included. Customize with your branding for internal or customer use.",
	},
	{
		icon: Shield,
		title: "Single Sign-On (SSO)",
		description:
			"Seamless integration with your identity provider. Support for SAML, OAuth, and OIDC.",
	},
	{
		icon: LayoutDashboard,
		title: "Admin Dashboard",
		description:
			"Full-featured admin panel to manage organizations, monitor providers, track model performance, and control pricing.",
	},
	{
		icon: ShieldCheck,
		title: "SOC 2 Type II Compliant",
		description:
			"LLM Gateway is SOC 2 Type II compliant, independently audited against the highest standards of security, availability, and confidentiality. Request our report at security.llmgateway.io.",
	},
];

export function FeaturesEnterprise() {
	return (
		<section id="features" className="py-20 sm:py-28">
			<div className="container mx-auto px-4 sm:px-6 lg:px-8">
				<div className="mx-auto max-w-2xl text-center mb-16">
					<h2 className="mb-4 text-3xl font-bold tracking-tight sm:text-4xl lg:text-5xl text-balance">
						Built for enterprise scale and security
					</h2>
					<p className="text-lg text-muted-foreground text-balance leading-relaxed">
						Everything you need to deploy and manage LLM infrastructure across
						your organization with confidence.
					</p>
				</div>
				<div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
					{features.map((feature) => (
						<Card
							key={feature.title}
							className="p-6 bg-card border-border hover:border-blue-500/50 transition-colors"
						>
							<div className="mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-blue-500/10">
								<feature.icon className="h-6 w-6 text-blue-500" />
							</div>
							<h3 className="mb-2 text-xl font-semibold">{feature.title}</h3>
							<p className="text-muted-foreground leading-relaxed">
								{feature.description}
							</p>
						</Card>
					))}
				</div>
			</div>
		</section>
	);
}
