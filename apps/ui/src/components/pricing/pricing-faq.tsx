import Link from "next/link";

import { JsonLd } from "@/components/seo/json-ld";

import {
	MARKETING_STATS,
	SELF_REFUND_USAGE_PERCENT,
	SELF_REFUND_WINDOW_DAYS,
	CREDIT_TOP_UP_MIN_AMOUNT,
	CREDIT_TOP_UP_MAX_AMOUNT,
} from "@llmgateway/shared";
import { LOG_RETENTION_DAYS } from "@llmgateway/shared/log-retention";

interface PricingFaqItem {
	question: string;
	/** Plain text — rendered on the page and reused verbatim for FAQPage JSON-LD. */
	answer: string;
	links?: Array<{ href: string; label: string }>;
}

const FAQ_ITEMS: PricingFaqItem[] = [
	{
		question: "How much does LLM Gateway cost?",
		answer: `No subscription is required. Buy $${CREDIT_TOP_UP_MIN_AMOUNT} to $${CREDIT_TOP_UP_MAX_AMOUNT.toLocaleString("en-US")} in credits per top-up, subject to your account limits. We add a ${MARKETING_STATS.platformFee} platform fee. Direct top-ups with non-US cards add ${MARKETING_STATS.internationalCardFee}. Hosted Stripe Checkout does not add that card fee. Usage is metered at provider rates.`,
	},
	{
		question: "Is there a fee when I bring my own API keys?",
		answer: `No platform fee. With your own provider keys (BYOK), routing through LLM Gateway is free — you pay your providers directly and still get unified analytics, caching, and failover. The only optional charge is storage: Enterprise organizations that enable Retain All Data (full request and response payloads) are billed ${MARKETING_STATS.dataStoragePrice}; everyone else has metadata-only logs by default at no cost.`,
		links: [
			{
				href: "https://docs.llmgateway.io/features/data-retention#storage-pricing",
				label: "See storage pricing",
			},
		],
	},
	{
		question: "How much do tokens cost for each model?",
		answer:
			"Check the models directory for rates and billing units by provider. For text models, estimate costs with the token cost calculator.",
		links: [
			{ href: "/models", label: "Browse model pricing" },
			{ href: "/token-cost-calculator", label: "Token cost calculator" },
		],
	},
	{
		question: "Do you offer volume discounts?",
		answer:
			"Yes. Enterprise plans include volume discounts on credits along with custom routing and negotiated terms — talk to us about your expected volume for a quote.",
		links: [{ href: "/enterprise", label: "Learn about Enterprise" }],
	},
	{
		question: "What does the Enterprise plan include?",
		answer: `Enterprise Cloud adds volume discounts, custom routing, optional ${LOG_RETENTION_DAYS}-day payload retention, and a ${MARKETING_STATS.uptimeSla} uptime SLA.`,
		links: [{ href: "/enterprise", label: "Explore Enterprise" }],
	},
	{
		question: "Can I get a refund?",
		answer: `Organization owners can refund their most recent credit purchase within ${SELF_REFUND_WINDOW_DAYS} days if less than ${SELF_REFUND_USAGE_PERCENT}% of those credits have been used. Open Transactions and select Refund on the payment.`,
	},
	{
		question: "Can I self-host LLM Gateway?",
		answer:
			"Yes. LLM Gateway is open source under AGPLv3, so you can self-host the gateway for free — or use the hosted platform and pay only the credit fee.",
		links: [{ href: "/open-source", label: "See the open-source project" }],
	},
];

const faqSchema = {
	"@context": "https://schema.org",
	"@type": "FAQPage",
	mainEntity: FAQ_ITEMS.map((item) => ({
		"@type": "Question",
		name: item.question,
		acceptedAnswer: {
			"@type": "Answer",
			text: item.answer,
		},
	})),
};

export function PricingFaq() {
	return (
		<section className="w-full py-16 md:py-24" id="faq">
			<JsonLd data={faqSchema} />
			<div className="container mx-auto px-4 md:px-6">
				<p className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground mb-10 text-center">
					LLM API pricing, answered
				</p>
				<div className="grid gap-x-12 gap-y-10 md:grid-cols-2 max-w-5xl mx-auto">
					{FAQ_ITEMS.map((item) => (
						<div key={item.question}>
							<h2 className="font-display text-xl font-semibold tracking-tight text-foreground">
								{item.question}
							</h2>
							<p className="mt-3 text-muted-foreground leading-relaxed">
								{item.answer}
							</p>
							{item.links ? (
								<p className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
									{item.links.map((link) => (
										<Link
											key={link.href}
											href={link.href}
											className="text-foreground underline underline-offset-4 hover:text-primary"
										>
											{link.label}
										</Link>
									))}
								</p>
							) : null}
						</div>
					))}
				</div>
			</div>
		</section>
	);
}
