import { UptimeVisualization } from "@/components/enterprise/uptime";
import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { ReliabilityCTA } from "@/components/reliability/cta";
import { ReliabilityFailover } from "@/components/reliability/failover";
import { ReliabilityFeatures } from "@/components/reliability/features";
import { ReliabilityHero } from "@/components/reliability/hero";

import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "Reliability & Provider Failover",
	description:
		"Learn how provider health, routing policies, and automatic retries affect availability and latency on LLM Gateway.",
	alternates: { canonical: "/reliability" },
	openGraph: {
		title: "Reliability & Provider Failover | LLM Gateway",
		description:
			"Learn how provider health, routing policies, and automatic retries affect availability and latency on LLM Gateway.",
		url: "https://llmgateway.io/reliability",
		type: "website",
	},
};

export default function ReliabilityPage() {
	return (
		<div>
			<HeroRSC />
			<ReliabilityHero />
			<UptimeVisualization />
			<ReliabilityFailover />
			<ReliabilityFeatures />
			<ReliabilityCTA />
			<Footer />
		</div>
	);
}
