import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { CommittedUse } from "@/components/pricing/committed-use";
import { PricingFaq } from "@/components/pricing/pricing-faq";
import { PricingHero } from "@/components/pricing/pricing-hero";
import { PricingSummary } from "@/components/pricing/pricing-summary";
import { PricingTable } from "@/components/pricing/pricing-table";
import { JsonLd } from "@/components/seo/json-ld";

import { MARKETING_STATS } from "@llmgateway/shared/marketing";

import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "LLM API Pricing — Provider Rates, Free BYOK",
	description: `Pay provider rates. A ${MARKETING_STATS.platformFee} platform fee applies on credit purchases. Non-US card fees may apply. No platform fee on your own keys.`,
	alternates: { canonical: "/pricing" },
	openGraph: {
		title: "LLM API Pricing — Provider Rates, Free BYOK",
		description: `Pay provider rates. A ${MARKETING_STATS.platformFee} platform fee applies on credit purchases. Non-US card fees may apply. No platform fee on your own keys.`,
		type: "website",
		url: "https://llmgateway.io/pricing",
	},
	twitter: {
		card: "summary_large_image",
		title: "LLM API Pricing — Provider Rates, Free BYOK",
		description: `Pay provider rates. A ${MARKETING_STATS.platformFee} platform fee applies on credit purchases. Non-US card fees may apply. No platform fee on your own keys.`,
	},
};

const pricingSchema = {
	"@context": "https://schema.org",
	"@type": "Service",
	name: "LLM Gateway API",
	description: `Unified API for ${MARKETING_STATS.models} models across ${MARKETING_STATS.providers} providers. Pay provider rates, bring your own keys, or self-host under AGPLv3.`,
	brand: {
		"@type": "Brand",
		name: "LLM Gateway",
	},
	url: "https://llmgateway.io/pricing",
	image: "https://llmgateway.io/pricing/opengraph-image",
	offers: [
		{
			"@type": "Offer",
			name: "Free",
			price: "0",
			priceCurrency: "USD",
			description: `No subscription. Credit purchases add a ${MARKETING_STATS.platformFee} platform fee. Direct top-ups with non-US cards add ${MARKETING_STATS.internationalCardFee}. Hosted Stripe Checkout does not add that card fee.`,
			url: "https://llmgateway.io/pricing",
		},
		{
			"@type": "Offer",
			name: "Enterprise",
			description: `Volume discounts, custom routing, optional payload storage at ${MARKETING_STATS.dataStoragePrice}, and a ${MARKETING_STATS.uptimeSla} uptime SLA.`,
			url: "https://llmgateway.io/enterprise",
		},
	],
};

const breadcrumbSchema = {
	"@context": "https://schema.org",
	"@type": "BreadcrumbList",
	itemListElement: [
		{
			"@type": "ListItem",
			position: 1,
			name: "Home",
			item: "https://llmgateway.io",
		},
		{
			"@type": "ListItem",
			position: 2,
			name: "Pricing",
			item: "https://llmgateway.io/pricing",
		},
	],
};

export default function PricingPage() {
	return (
		<>
			<JsonLd data={[pricingSchema, breadcrumbSchema]} />
			<HeroRSC />
			<main>
				<PricingHero />
				<PricingTable />
				<CommittedUse location="pricing_committed_use" />
				<PricingSummary />
				<PricingFaq />
			</main>
			<Footer />
		</>
	);
}
