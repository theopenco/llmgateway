import {
	CircleDollarSign,
	Gauge,
	KeyRound,
	RefreshCw,
	Terminal,
	Wrench,
} from "lucide-react";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import {
	ProductClosingCta,
	ProductFeatureGrid,
	ProductHero,
	ProductScreenshot,
	productJsonLd,
} from "@/components/products/product-sections";

import { MARKETING_STATS } from "@llmgateway/shared/marketing";

import type { Metadata } from "next";

const DEVPASS_URL = "https://devpass.llmgateway.io";

const title = "DevPass — Flat-Price Dev Plans for AI Coding";
const description =
	"DevPass offers flat-price AI coding subscriptions with included model usage. Connect your coding tools with one API key and track usage in one dashboard.";

export const metadata: Metadata = {
	title,
	description,
	alternates: { canonical: "/products/devpass" },
	openGraph: {
		title,
		description,
		url: "https://llmgateway.io/products/devpass",
		type: "website",
	},
};

const features = [
	{
		icon: CircleDollarSign,
		title: "2× usage value",
		description:
			"Every dollar becomes $2 of model usage, metered transparently at provider rates. Lite $29/mo → $58, Pro $79/mo → $158, Max $179/mo → $358.",
	},
	{
		icon: KeyRound,
		title: "One key, every agent",
		description:
			"Use your key with DevPass Code, Claude Code, OpenCode, Grok Build chat and other compatible coding tools.",
	},
	{
		icon: Terminal,
		title: "One coding catalog",
		description: `Choose from ${MARKETING_STATS.codingModels} coding models on every tier. Usage is metered at each model’s provider rate.`,
	},
	{
		icon: Gauge,
		title: "Real-time metering",
		description:
			"A live dashboard shows per-request cost, model breakdowns, and your remaining allowance — no token math required.",
	},
	{
		icon: RefreshCw,
		title: "Reset Passes",
		description:
			"A Reset Pass restores the weekly premium allowance, not daily or monthly credits. Max includes two per cycle. Extra passes are available until you exceed 95% of monthly credits.",
	},
	{
		icon: Wrench,
		title: "No lock-in",
		description:
			"Refund your latest active plan payment within 14 days if you have used less than 10% of its allowance. Refunding ends the plan immediately.",
	},
];

export default function DevPassProductPage() {
	const jsonLd = productJsonLd({
		slug: "devpass",
		name: "DevPass",
		description,
	});

	return (
		<>
			{jsonLd.map((schema, i) => (
				<script
					key={i}
					type="application/ld+json"
					// eslint-disable-next-line @eslint-react/dom/no-dangerously-set-innerhtml
					dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
				/>
			))}
			<Navbar />
			<main className="min-h-screen bg-background">
				<ProductHero
					accent="emerald"
					eyebrow="Product · DevPass"
					title="One key. Three coding plans."
					subtitle="All-access dev plans for AI coding."
					description="DevPass turns every dollar into $2 of model usage at provider rates — metered transparently, with no token math and no lock-in. Best in DevPass Code, our first-party agent, and drop-in for every OpenAI-compatible tool."
					ctas={[
						{ label: "Get DevPass", href: DEVPASS_URL, external: true },
						{
							label: "See pricing",
							href: `${DEVPASS_URL}/pricing`,
							external: true,
							variant: "outline",
						},
					]}
					stats={[
						{ value: MARKETING_STATS.codingModels, label: "Coding models" },
						{ value: "2×", label: "Usage value" },
						{ value: "$29/mo", label: "Starting price" },
					]}
				/>

				<div className="mx-auto max-w-6xl space-y-24 px-6 py-20 md:space-y-36 md:py-28">
					<section className="space-y-24 md:space-y-32">
						<ProductScreenshot
							slug="devpass"
							alt="DevPass landing page with flat-price dev plans"
							title="Flat prices, provider rates"
							description="Lite, Pro, and Max share the same coding catalog. Compare monthly credits, daily pacing, and weekly premium limits."
						/>
						<ProductScreenshot
							slug="devpass-dashboard"
							alt="DevPass dashboard showing usage overview and coding agents"
							title="Your coding usage, live"
							description="Track your allowance, per-agent model usage, and activity heatmap from the DevPass dashboard."
						/>
					</section>

					<ProductFeatureGrid title="Why DevPass" features={features} />
				</div>

				<ProductClosingCta
					accent="emerald"
					title="Stop watching your token balance"
					description="Pick a plan, set two env vars, get back to building."
					ctas={[{ label: "Get DevPass", href: DEVPASS_URL, external: true }]}
				/>
			</main>
			<Footer />
		</>
	);
}
