import {
	BadgeCheck,
	Bot,
	Code,
	FileCheck2,
	Gauge,
	KeyRound,
	PlaneTakeoff,
	Radar,
	ShieldCheck,
	SlidersHorizontal,
	Stamp,
} from "lucide-react";
import Link from "next/link";

import { DepartureBoard } from "@/components/DepartureBoard";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { HeroScene } from "@/components/HeroScene";
import { Button } from "@/components/ui/button";

import { JsonLd } from "@llmgateway/shared/json-ld";
import { DEFAULT_ROUTING_WEIGHTS } from "@llmgateway/shared/routing-defaults";

import type { Metadata } from "next";

export const metadata: Metadata = {
	alternates: { canonical: "/" },
};

const SITE_URL = "https://airside.llmgateway.io";

const LEGEND = [
	{ term: "Passengers", meaning: "developers" },
	{ term: "Carriers", meaning: "model providers" },
	{ term: "Passports", meaning: "coding agents" },
	{ term: "Visas", meaning: "reset limits" },
];

const STEPS = [
	{
		icon: ShieldCheck,
		title: "Verify your domain",
		body: "Sign up with your company email. Verify ownership through your API or website domain. Settle the one-time $5,000 listing fee — or a partner invite code — then submit your carrier claim for review.",
	},
	{
		icon: PlaneTakeoff,
		title: "Register your fleet",
		body: "List your models, capabilities and prices. Preflight uses the same provider key as live traffic; new listings enter service after review.",
	},
	{
		icon: Stamp,
		title: "File your fares",
		body: "Every price change is a tariff filing you can look up later. A new model's first price always waits for our review. For later changes, we decide per provider whether they need one too.",
	},
	{
		icon: Radar,
		title: "Win traffic",
		body: "Watch your routes fill. File a landing fee or discount change, and once cleared, the updated settings affect how dispatch evaluates your routes.",
	},
];

const DISPATCH_WEIGHTS = [
	{
		label: "Fares",
		detail: "price after your discount & landing fee",
		weight: DEFAULT_ROUTING_WEIGHTS.price,
	},
	{
		label: "On-time performance",
		detail: "availability & uptime",
		weight: DEFAULT_ROUTING_WEIGHTS.uptime,
	},
	{
		label: "Runway capacity",
		detail: "throughput",
		weight: DEFAULT_ROUTING_WEIGHTS.throughput,
	},
	{
		label: "Taxi time",
		detail: "latency to first token",
		weight: DEFAULT_ROUTING_WEIGHTS.latency,
	},
	{
		label: "Cache",
		detail: "prompt-cache support",
		weight: DEFAULT_ROUTING_WEIGHTS.cache,
	},
].filter((w) => w.weight > 0);

const MAX_DISPATCH_WEIGHT = Math.max(...DISPATCH_WEIGHTS.map((w) => w.weight));

const OWN_SYSTEMS = [
	{
		icon: Code,
		title: "Airside API",
		body: "Change models, file prices and landing fees, run preflight, and read traffic, incidents and payouts.",
	},
	{
		icon: Bot,
		title: "MCP server for agents",
		body: "An agent looks up your listing and prepares the filing. It has to confirm a preview before a price is filed or a model leaves service.",
	},
	{
		icon: KeyRound,
		title: "Keys you control",
		body: "Give each system its own key: read, or read and write. Revoke one and only that system stops.",
	},
];

const PRICE_REQUEST = `AIRSIDE="https://internal.llmgateway.io/v1/airside"

curl -X POST "$AIRSIDE/models/$LISTING_ID/price-filings" \\
  -H "Authorization: Bearer $AIRSIDE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "inputPerMillion": "0.4", "outputPerMillion": "1.2" }'`;

const PRICE_ANSWER = `"status": "pending",
"statusReason": "review_required"`;

const FAQ: {
	id: string;
	q: string;
	a: string;
	points?: string[];
}[] = [
	{
		id: "who-can-claim",
		q: "Who can claim a carrier?",
		a: "Anyone with a verified email address on the provider's own domain. If your API is served from api.acme.ai, an @acme.ai address claims the acme carrier — domain verification establishes ownership. Claims are reviewed before activation.",
	},
	{
		id: "listing-cost",
		q: "What does listing cost?",
		a: "A one-time $5,000 listing fee per provider company, paid via Stripe during onboarding and due before your claim is approved — non-refundable, and waived with an invite code if we already work with you. No subscription, no minimum volume: once listed you only share the gateway margin you accept on traffic you win.",
	},
	{
		id: "getting-paid",
		q: "How do we get paid for traffic?",
		a: "We agree one of three billing modes with you and set it up together before your carrier goes live — it is not something you pick in the console. Settings → Billing shows the mode in place; contact us to change it. In every mode we reconcile your charges against our own traffic records each month, including Airside automated test usage.",
		points: [
			"Pay-as-you-go: we open an account on your platform with a card on auto top-up, so usage is charged as it happens.",
			"Payout: you issue us an API key and invoice us on the 1st for the previous month. We pay out your earnings in USD by ACH or wire, weekly or monthly.",
			"Post-billing: we open an account on your platform and you switch it to post-paid. You invoice us on the 1st for the previous month and we pay once a month.",
		],
	},
	{
		id: "provider-key",
		q: "Do we need a separate testing key?",
		a: "No. Airside uses your saved main provider key, managed by you or LLM Gateway, for live traffic and testing. If you previously saved a test key, it is no longer used. You do not need to remove it or resubmit your provider key.",
	},
	{
		id: "test-usage",
		q: "Does automated test usage count toward billing?",
		a: "Yes. Preflight, benchmarks, load tests and scheduled checks when enabled consume real usage on the same provider-key account as live traffic. We record those requests as gateway inference and bill our operator project, so the usage is included on both sides for accounting, billing and reconciliation. Your agreed carrier billing mode does not change.",
	},
	{
		id: "certifications",
		q: "Can we show our SOC 2 and ISO 27001 status?",
		a: "Yes, with proof. Attach the SOC 2 report or ISO 27001 certificate as a PDF and the status goes on your provider page and counts for customers whose policies require it. Only your crew and LLM Gateway can open the file. No report yet? List without it and add it later. GDPR and HIPAA are your own statement.",
	},
	{
		id: "multiple-carriers",
		q: "Can we run more than one carrier?",
		a: "Yes. A company can hold multiple providers — regional deployments, a fast-inference brand and a budget brand — all under one operations console.",
	},
	{
		id: "editing-prices",
		q: "Why can't we edit prices directly?",
		a: "Because your listed price is what developers are billed. Every change goes through a tariff filing, so there is a record of who changed what. We review the first price of every new model and changes to active model metadata. For later price changes, we decide per provider whether they need a review.",
	},
	{
		id: "own-systems",
		q: "Can we manage prices from our own systems?",
		a: "Yes. An owner creates an API key in the console, and your code files the price through the Airside API. It waits for our approval, unless we agreed with you that API filings apply at once. Your current price stays live until then.",
	},
	{
		id: "agent-changes",
		q: "What can an AI agent change?",
		a: "That depends on the key you give it. With a read key it can only look. With a read and write key it can also file prices and pause or delist models, but the server first returns a preview that has to be confirmed. Filed prices then wait for our approval by default.",
	},
	{
		id: "more-traffic",
		q: "How do we get routed more traffic?",
		a: "Dispatch scores every candidate on fares, on-time performance, runway capacity and taxi time. Cutting your fares, offering a discount, or accepting a higher landing fee (20% is standard, 90% is the most) lowers your routing score — and lower scores win.",
	},
	{
		id: "traffic-visibility",
		q: "What do we see about our traffic?",
		a: "Requests, errors, tokens and billed traffic across every gateway tenant that flies with you — aggregated per model and per day, the same rollups our own operations dashboard reads.",
	},
];

// Emitted as separate top-level blocks rather than one @graph: validators and
// AI parsers routinely read only the root @type of each script.
const JSON_LD = [
	{
		"@context": "https://schema.org",
		"@type": "WebSite",
		"@id": `${SITE_URL}#website`,
		name: "Airside by LLM Gateway",
		url: SITE_URL,
		description:
			"Airside is the self-service provider portal for LLM Gateway. Verify your domain, submit models and pricing for approval, and track routed traffic.",
		inLanguage: "en",
		publisher: { "@id": "https://llmgateway.io#organization" },
	},
	{
		"@context": "https://schema.org",
		"@type": "Organization",
		"@id": "https://llmgateway.io#organization",
		name: "LLM Gateway",
		legalName: "Polar Lights LLC",
		url: "https://llmgateway.io",
		email: "contact@llmgateway.io",
		address: {
			"@type": "PostalAddress",
			streetAddress: "16192 Coastal Highway",
			addressLocality: "Lewes",
			addressRegion: "DE",
			postalCode: "19958",
			addressCountry: "US",
		},
		sameAs: ["https://github.com/theopenco/llmgateway"],
	},
	{
		"@context": "https://schema.org",
		"@type": "FAQPage",
		"@id": `${SITE_URL}#faq`,
		mainEntity: FAQ.map((item) => ({
			"@type": "Question",
			name: item.q,
			acceptedAnswer: {
				"@type": "Answer",
				text: [item.a, ...(item.points ?? [])].join(" "),
			},
		})),
	},
];

export default function LandingPage() {
	return (
		<div className="flex min-h-screen flex-col">
			{JSON_LD.map((schema) => (
				<JsonLd key={schema["@id"]} data={schema} />
			))}
			<Header />

			<main className="flex-1">
				{/* Hero */}
				<section className="radar-grid relative overflow-hidden">
					<div className="from-background via-background/60 to-background pointer-events-none absolute inset-0 bg-gradient-to-b" />
					<HeroScene />
					<div className="relative mx-auto grid max-w-6xl gap-12 px-4 pt-20 pb-16 sm:px-6 lg:grid-cols-[1.05fr_1fr] lg:items-center lg:pt-28 lg:pb-24">
						<div>
							<p className="text-primary mb-4 font-mono text-xs tracking-[0.3em] uppercase">
								The carrier console for LLM Gateway
							</p>
							<h1 className="font-display text-4xl leading-[1.05] font-black tracking-tight text-balance sm:text-5xl lg:text-6xl">
								Put your models on the departure board.
							</h1>
							<p className="text-muted-foreground mt-6 max-w-xl text-lg text-pretty">
								Airside is the self-service provider portal for LLM Gateway.
								List your LLM API, submit models and pricing for approval, and
								track the developer traffic routed to your service.
							</p>
							<div className="mt-8 flex flex-wrap items-center gap-3">
								<Button asChild size="lg" className="font-semibold">
									<Link href="/signup">
										Claim your carrier code
										<span
											aria-hidden="true"
											className="border-primary-foreground/40 h-5 w-px border-l border-dashed"
										/>
										<span className="font-mono text-xs font-normal tracking-widest">
											$5,000
										</span>
									</Link>
								</Button>
								<Button asChild size="lg" variant="outline">
									<Link href="/#dispatch">See how dispatch routes</Link>
								</Button>
							</div>
							<p className="text-muted-foreground mt-4 font-mono text-xs">
								Self-serve. Verified by your email domain. One-time $5,000
								listing fee — you're listed once we approve your claim.
							</p>
						</div>
						<DepartureBoard />
					</div>
				</section>

				<div className="runway-line mx-auto max-w-6xl" />

				{/* Metaphor legend */}
				<section className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
					<div className="grid grid-cols-2 gap-6 md:grid-cols-4">
						{LEGEND.map((item) => (
							<div key={item.term} className="text-center">
								<div className="font-display text-lg font-black tracking-tight">
									{item.term}
								</div>
								<div className="text-muted-foreground font-mono text-xs tracking-widest uppercase">
									= {item.meaning}
								</div>
							</div>
						))}
					</div>
					<p className="text-muted-foreground mx-auto mt-6 max-w-2xl text-center text-sm">
						An AI gateway is an airport. Developers land here with their coding
						agents; the gateway routes each of them onto a carrier. Airside is
						the side of the airport where the carriers operate.
					</p>
				</section>

				{/* How it works */}
				<section id="how-it-works" className="border-border/60 border-y">
					<div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
						<h2 className="font-display text-3xl font-black tracking-tight">
							From claim to cleared for takeoff
						</h2>
						<div className="mt-10 grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
							{STEPS.map((step, i) => (
								<div key={step.title} className="relative">
									<div className="text-primary mb-3 flex items-center gap-3">
										<step.icon className="size-5" />
										<span className="font-mono text-xs tracking-[0.25em]">
											{String(i + 1).padStart(2, "0")}
										</span>
									</div>
									<h3 className="font-display text-lg font-bold">
										{step.title}
									</h3>
									<p className="text-muted-foreground mt-2 text-sm">
										{step.body}
									</p>
								</div>
							))}
						</div>
					</div>
				</section>

				{/* Dispatch / routing explainer */}
				<section id="dispatch" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
					<div className="grid gap-10 lg:grid-cols-2 lg:items-center">
						<div>
							<p className="text-primary mb-3 font-mono text-xs tracking-[0.3em] uppercase">
								Dispatch — the smart routing election
							</p>
							<h2 className="font-display text-3xl font-black tracking-tight">
								Routing is an auction you can actually see.
							</h2>
							<p className="text-muted-foreground mt-4">
								For every request, dispatch scores each eligible carrier and the
								lowest score wins the passenger. Your fares carry the most
								weight — the price after your discount and the landing fee (our
								margin) you accept — followed by on-time performance
								(availability), runway capacity (throughput) and taxi time
								(latency).
							</p>
							<p className="text-muted-foreground mt-3">
								That means the controls in this console are not cosmetic:
								cutting a fare, offering a discount, or accepting a higher
								landing fee lowers the price you compete at, which lowers your
								score. That gives you a better chance at each request, but it
								does not guarantee traffic.
							</p>
						</div>
						<div className="border-border bg-card rounded-xl border p-6">
							<div className="text-muted-foreground mb-4 font-mono text-[0.65rem] tracking-[0.25em] uppercase">
								Dispatch scoring weights
							</div>
							<div className="space-y-4">
								{DISPATCH_WEIGHTS.map((w) => (
									<div key={w.label}>
										<div className="mb-1 flex items-baseline justify-between gap-2">
											<span className="text-sm font-medium">{w.label}</span>
											<span className="text-muted-foreground font-mono text-xs">
												{w.detail}
											</span>
										</div>
										<div className="bg-muted h-2 overflow-hidden rounded-full">
											<div
												className="bg-primary h-full rounded-full"
												style={{
													width: `${(w.weight / MAX_DISPATCH_WEIGHT) * 100}%`,
												}}
											/>
										</div>
									</div>
								))}
							</div>
						</div>
					</div>
				</section>

				{/* Regulation / fare filing */}
				<section className="border-border/60 border-y">
					<div className="mx-auto grid max-w-6xl gap-10 px-4 py-16 sm:px-6 lg:grid-cols-3">
						<div className="lg:col-span-1">
							<p className="text-primary mb-3 font-mono text-xs tracking-[0.3em] uppercase">
								Regulated, on purpose
							</p>
							<h2 className="font-display text-3xl font-black tracking-tight">
								Your fleet, our tower.
							</h2>
							<p className="text-muted-foreground mt-4 text-sm">
								Airside exists to bring smaller and local-model providers onto
								the gateway without a sales cycle — and without letting billing
								surprises onto the runway.
							</p>
						</div>
						<div className="grid gap-6 sm:grid-cols-2 lg:col-span-2">
							{[
								{
									icon: BadgeCheck,
									title: "You control the fleet",
									body: "Add models, edit capabilities, delist retired aircraft. New listings and active model metadata changes require review.",
								},
								{
									icon: FileCheck2,
									title: "We clear the tariffs",
									body: "We review every new listing and its first price. For later price changes, we decide per provider whether they wait for our review.",
								},
								{
									icon: SlidersHorizontal,
									title: "You set the economics",
									body: "Slide your discount and the landing fee you accept; once a change is approved, it moves routing. We decide per provider whether that takes a review.",
								},
								{
									icon: Gauge,
									title: "You watch it fly",
									body: "Requests, errors, tokens and billed traffic, per model and per day.",
								},
							].map((card) => (
								<div
									key={card.title}
									className="border-border bg-card rounded-xl border p-5"
								>
									<card.icon className="text-primary mb-3 size-5" />
									<h3 className="font-display font-bold">{card.title}</h3>
									<p className="text-muted-foreground mt-1.5 text-sm">
										{card.body}
									</p>
								</div>
							))}
						</div>
					</div>
				</section>

				{/* API and MCP */}
				<section id="api" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
					<div className="grid gap-10 lg:grid-cols-2 lg:items-center">
						<div className="min-w-0">
							<p className="text-primary mb-3 font-mono text-xs tracking-[0.3em] uppercase">
								Airside API and MCP server
							</p>
							<h2 className="font-display text-3xl font-black tracking-tight">
								File from your own systems.
							</h2>
							<p className="text-muted-foreground mt-4">
								Your prices already live somewhere. Let that system file them
								here, and let your monitoring read your traffic and incidents.
							</p>
							<dl className="mt-6 space-y-5">
								{OWN_SYSTEMS.map((item) => (
									<div key={item.title} className="flex gap-3">
										<item.icon className="text-primary mt-0.5 size-5 shrink-0" />
										<div>
											<dt className="font-display font-bold">{item.title}</dt>
											<dd className="text-muted-foreground mt-1 text-sm">
												{item.body}
											</dd>
										</div>
									</div>
								))}
							</dl>
							<div className="mt-7 flex flex-wrap gap-3">
								<Button asChild variant="outline">
									<a href="https://docs.llmgateway.io/features/airside-api">
										Read the API docs
									</a>
								</Button>
								<Button asChild variant="outline">
									<a href="https://docs.llmgateway.io/features/airside-mcp">
										Connect an agent
									</a>
								</Button>
							</div>
						</div>
						<div className="border-border bg-card min-w-0 rounded-xl border p-6">
							<div className="text-muted-foreground mb-4 font-mono text-[0.65rem] tracking-[0.25em] uppercase">
								File a price
							</div>
							<pre className="font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
								<code>{PRICE_REQUEST}</code>
							</pre>
							<div className="text-muted-foreground border-border mt-5 mb-4 border-t pt-5 font-mono text-[0.65rem] tracking-[0.25em] uppercase">
								From the answer
							</div>
							<pre className="text-primary font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
								<code>{PRICE_ANSWER}</code>
							</pre>
						</div>
					</div>
				</section>

				{/* FAQ */}
				<section id="faq" className="mx-auto max-w-3xl px-4 py-16 sm:px-6">
					<h2 className="font-display text-3xl font-black tracking-tight">
						Pre-flight questions
					</h2>
					<dl className="mt-8 space-y-8">
						{FAQ.map((item) => (
							<div key={item.id} id={item.id} className="scroll-mt-20">
								<dt className="font-display font-bold">
									<a href={`#${item.id}`} className="hover:underline">
										{item.q}
									</a>
								</dt>
								<dd className="text-muted-foreground mt-2 text-sm">
									<p>{item.a}</p>
									{item.points ? (
										<ol className="mt-3 list-decimal space-y-2 pl-5">
											{item.points.map((point) => (
												<li key={point}>{point}</li>
											))}
										</ol>
									) : null}
								</dd>
							</div>
						))}
					</dl>
				</section>

				{/* Final CTA */}
				<section className="border-border/60 border-t">
					<div className="mx-auto max-w-6xl px-4 py-20 text-center sm:px-6">
						<h2 className="font-display text-4xl font-black tracking-tight text-balance">
							The board updates every minute.
							<br />
							Get your fleet on it.
						</h2>
						<div className="mt-8 flex justify-center">
							<Button asChild size="lg" className="font-semibold">
								<Link href="/signup">
									Claim your carrier code
									<span
										aria-hidden="true"
										className="border-primary-foreground/40 h-5 w-px border-l border-dashed"
									/>
									<span className="font-mono text-xs font-normal tracking-widest">
										$5,000
									</span>
								</Link>
							</Button>
						</div>
						<p className="text-muted-foreground mt-4 font-mono text-xs">
							One-time $5,000 listing fee, due before approval — after that you
							only share margin on traffic you win.
						</p>
					</div>
				</section>
			</main>

			<section className="border-border mx-auto w-full max-w-6xl border-t px-4 py-12 sm:px-6">
				<h2 className="font-display text-2xl font-bold">
					Prepare your API for its first route.
				</h2>
				<p className="text-muted-foreground mt-3">
					Work through the listing guide, estimate token costs and check request
					capacity.
				</p>
				<Link
					href="/resources"
					className="text-primary mt-5 inline-block font-semibold hover:underline"
				>
					Explore provider guides and free tools →
				</Link>
			</section>
			<Footer />
		</div>
	);
}
