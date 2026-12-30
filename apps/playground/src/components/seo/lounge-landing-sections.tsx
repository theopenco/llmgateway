import Link from "next/link";

import { BRAND } from "@/lib/brand";

import {
	CHAT_PLAN_PRICES,
	getChatPlanCreditsLimit,
	SELF_REFUND_USAGE_PERCENT,
	SELF_REFUND_WINDOW_DAYS,
} from "@llmgateway/shared";
import { MARKETING_STATS } from "@llmgateway/shared/marketing";

const CHAT_FEATURES = [
	"Model comparison",
	"Group discussions",
	"Projects",
	"Skills",
	"Web search",
	"File uploads",
	"Connectors",
	"Canvas",
];

const STUDIOS = [
	{
		href: "/group",
		name: "Group chat",
		description:
			"A council of models taking turns, challenging arguments, and exploring your topic together.",
	},
	{
		href: "/image",
		name: "Image studio",
		description:
			"Generate images from a prompt or edit a reference image with a compatible model.",
	},
	{
		href: "/video",
		name: "Video studio",
		description:
			"Choose a model, set the duration and resolution it supports, and preview the clip in your browser.",
	},
	{
		href: "/audio",
		name: "Audio studio",
		description: "Choose a voice, generate speech, and download the result.",
	},
	{
		href: "/decisions",
		name: "Decision studio",
		description:
			"Run decision models on text or images and get typed yes/no, pick-one, and rating answers with probabilities.",
	},
	{
		href: "/canvas",
		name: "Canvas",
		description:
			"Generate and edit UI specs as JSON with live preview, then export to PDF or PNG.",
	},
	{
		href: "/compare",
		name: "Comparisons",
		description:
			"How Lounge stacks up against ChatGPT, Claude, Gemini, and the other chat subscriptions.",
	},
];

const USE_CASES = [
	{
		name: "Writing and editing",
		description:
			"Draft, rewrite, and polish anything with the model that suits the job — then switch mid-conversation when another does it better.",
	},
	{
		name: "Coding help",
		description:
			"Debug, review, and explain code with frontier coding models, with files and images attached for context.",
	},
	{
		name: "Research with web search",
		description:
			"Turn on web search and get sourced answers on current events instead of a model's memory alone.",
	},
	{
		name: "Pressure-testing an idea",
		description:
			"Bring an idea to a group chat and let a council of models debate its strengths, tradeoffs, and blind spots.",
	},
];

function formatUsd(value: number): string {
	return value % 1 === 0 ? `$${value}` : `$${value.toFixed(2)}`;
}

const PLANS = [
	{
		name: "Starter",
		price: CHAT_PLAN_PRICES.starter,
		allowance: getChatPlanCreditsLimit("starter"),
		description:
			"Everyday chat models plus image, video, and audio generation.",
	},
	{
		name: "Plus",
		price: CHAT_PLAN_PRICES.plus,
		allowance: getChatPlanCreditsLimit("plus"),
		description: "Adds frontier chat models to the Starter selection.",
		featured: true,
	},
	{
		name: "Pro",
		price: CHAT_PLAN_PRICES.pro,
		allowance: getChatPlanCreditsLimit("pro"),
		description: "The same models as Plus, with the largest monthly allowance.",
	},
];

const FAQ_ITEMS = [
	{
		question: "What is Lounge?",
		answer:
			"Lounge is the chat app from LLM Gateway. Compare answers, start group discussions, create media, or build layouts in Canvas using one credit balance.",
	},
	{
		question: "Which AI models can I chat with?",
		answer: `Lounge offers ${MARKETING_STATS.chatModels} chat models across plans. Check the Lounge Plan filter in the model directory for your tier. You can switch models without starting a new conversation.`,
	},
	{
		question: "How much does a Lounge membership cost?",
		answer: `Starter is $${CHAT_PLAN_PRICES.starter}/month for everyday chat and media generation, Plus is $${CHAT_PLAN_PRICES.plus}/month and adds frontier chat models, and Pro is $${CHAT_PLAN_PRICES.pro}/month for heavy daily use. Every tier includes a credit allowance worth more than the price you pay, refreshed each billing cycle.`,
	},
	{
		question: "Do I still need ChatGPT Plus, Claude Pro, or Gemini Advanced?",
		answer:
			"You can use supported models in Lounge without subscribing to individual providers. Their own app subscriptions and app-specific features are separate.",
	},
	{
		question: "Can Lounge generate images, video, and audio?",
		answer:
			"Yes. All membership tiers cover image, video, and audio generation. Realtime voice calls and live transcription require a separate pay-as-you-go workspace.",
	},
	{
		question: "Are my conversations private?",
		answer:
			"Conversations are private to your account, and a chat is only visible to others if you explicitly create a read-only share link. LLM Gateway does not use your conversations to train models. The LLM Gateway privacy policy covers the full details.",
	},
	{
		question: "What happens to unused credits?",
		answer: `Your full credit allowance refills at the start of each billing cycle, and unspent credits don't roll over. If you've barely used a new membership, you can refund yourself from your billing history for up to ${SELF_REFUND_WINDOW_DAYS} days, as long as you're under ${SELF_REFUND_USAGE_PERCENT}% of your allowance.`,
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

function Kicker({ children }: { children: string }) {
	return (
		<p className="mb-4 flex items-center gap-3 text-[11px] font-semibold uppercase tracking-[0.28em] text-lounge-gold">
			<span aria-hidden className="h-px w-8 bg-lounge-gold/50" />
			{children}
		</p>
	);
}

/**
 * Crawlable landing content rendered below the full-viewport chat app for
 * signed-out visitors (and therefore crawlers). Members get the clean app
 * without a marketing tail — see renderPlaygroundShell.
 */
export function LoungeLandingSections() {
	return (
		<div className="border-t bg-background">
			<script
				type="application/ld+json"
				// eslint-disable-next-line @eslint-react/dom/no-dangerously-set-innerhtml
				dangerouslySetInnerHTML={{
					__html: JSON.stringify(faqSchema).replace(/</g, "\\u003c"),
				}}
			/>

			<div className="mx-auto max-w-6xl px-4 py-20 sm:py-28">
				{/* Definition */}
				<header className="max-w-3xl">
					<Kicker>{`${BRAND.displayName} · Members' AI chat`}</Kicker>
					<h1 className="font-display text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
						Lounge — AI chat and creative studios
					</h1>
					<p className="mt-6 text-lg leading-relaxed text-muted-foreground">
						Lounge is the members&apos; AI chat by{" "}
						<a
							href="https://llmgateway.io"
							className="underline underline-offset-4 hover:text-foreground"
						>
							LLM Gateway
						</a>
						. Use one balance for chat, group discussions, and the image, video,
						audio, and decision studios.
					</p>
				</header>

				{/* Models */}
				<section className="mt-20 grid gap-10 lg:grid-cols-2 lg:gap-16">
					<div>
						<h2 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
							Switch models without losing context
						</h2>
						<p className="mt-4 leading-relaxed text-muted-foreground">
							Lounge offers {MARKETING_STATS.chatModels} chat models across
							plans. Starter includes everyday models and media generation. Plus
							and Pro also include frontier chat models. Check the Lounge Plan
							filter for the current selection.
						</p>
						<p className="mt-4 text-sm text-muted-foreground">
							<a
								href="https://llmgateway.io/models"
								className="underline underline-offset-4 hover:text-foreground"
							>
								Browse the full model catalogue
							</a>
						</p>
					</div>
					<ul className="flex flex-wrap content-start items-start gap-2.5">
						{CHAT_FEATURES.map((feature) => (
							<li
								key={feature}
								className="rounded-full border border-border/70 bg-muted/40 px-4 py-1.5 font-mono text-sm text-foreground"
							>
								{feature}
							</li>
						))}
						<li className="rounded-full border border-lounge-gold/40 bg-lounge-gold/10 px-4 py-1.5 font-mono text-sm text-lounge-gold">
							{MARKETING_STATS.chatModels} chat models in total
						</li>
					</ul>
				</section>

				{/* Studios */}
				<section className="mt-20">
					<Kicker>Inside the Lounge</Kicker>
					<h2 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
						Seven studios, one seat
					</h2>
					<div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
						{STUDIOS.map((studio) => (
							<Link
								key={studio.href}
								href={studio.href}
								className="group rounded-2xl border bg-card p-6 shadow-sm transition-all duration-300 hover:-translate-y-0.5 hover:border-lounge-gold/50 hover:shadow-lg"
							>
								<h3 className="font-display text-lg font-semibold tracking-tight">
									{studio.name}
								</h3>
								<p className="mt-2 text-sm leading-6 text-muted-foreground">
									{studio.description}
								</p>
								<span className="mt-4 inline-block text-sm font-medium text-lounge-gold">
									Step inside →
								</span>
							</Link>
						))}
					</div>
				</section>

				{/* Use cases */}
				<section className="mt-20">
					<h2 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
						What members use the Lounge for
					</h2>
					<dl className="mt-8 grid gap-x-12 gap-y-8 sm:grid-cols-2">
						{USE_CASES.map((useCase) => (
							<div key={useCase.name}>
								<dt className="font-semibold text-foreground">
									{useCase.name}
								</dt>
								<dd className="mt-2 text-sm leading-6 text-muted-foreground">
									{useCase.description}
								</dd>
							</div>
						))}
					</dl>
				</section>

				{/* Membership pricing */}
				<section className="mt-20">
					<Kicker>Membership</Kicker>
					<h2 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
						Membership pricing
					</h2>
					<p className="mt-4 max-w-2xl leading-relaxed text-muted-foreground">
						{BRAND.tagline} Every tier includes a monthly credit allowance worth
						more than the price you pay, refreshed each billing cycle.
					</p>
					<div className="mt-8 grid gap-5 md:grid-cols-3">
						{PLANS.map((plan) => (
							<div
								key={plan.name}
								className={`rounded-2xl border p-6 ${
									plan.featured
										? "border-lounge-gold/60 bg-lounge-gold/5"
										: "bg-card"
								}`}
							>
								<h3 className="font-display text-lg font-semibold tracking-tight">
									{plan.name}
								</h3>
								<p className="mt-2 font-mono text-2xl font-semibold">
									${plan.price}
									<span className="text-sm font-normal text-muted-foreground">
										/month
									</span>
								</p>
								<p className="mt-1 text-xs text-muted-foreground">
									{formatUsd(plan.allowance)} of model usage included
								</p>
								<p className="mt-4 text-sm leading-6 text-muted-foreground">
									{plan.description}
								</p>
							</div>
						))}
					</div>
					<p className="mt-6 text-sm text-muted-foreground">
						Cancel anytime, with a self-serve {SELF_REFUND_WINDOW_DAYS}-day
						money-back guarantee on new memberships.{" "}
						<Link
							href="/pricing"
							className="text-foreground underline underline-offset-4"
						>
							See full membership details
						</Link>
					</p>
				</section>

				{/* Privacy */}
				<section className="mt-20 max-w-3xl">
					<h2 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
						Private by default
					</h2>
					<ul className="mt-6 space-y-3 text-muted-foreground">
						<li className="leading-relaxed">
							<strong className="text-foreground">
								Your conversations stay yours.
							</strong>{" "}
							Chats are private to your account, and you can delete them at any
							time.
						</li>
						<li className="leading-relaxed">
							<strong className="text-foreground">Sharing is explicit.</strong>{" "}
							A conversation only becomes visible to others when you create a
							read-only share link for it.
						</li>
						<li className="leading-relaxed">
							<strong className="text-foreground">No training on you.</strong>{" "}
							LLM Gateway does not use your conversations to train models. Read
							the{" "}
							<a
								href="https://llmgateway.io/legal/privacy"
								className="text-foreground underline underline-offset-4"
							>
								privacy policy
							</a>{" "}
							for the full picture.
						</li>
					</ul>
				</section>

				{/* FAQ */}
				<section className="mt-20 max-w-3xl">
					<Kicker>Common questions</Kicker>
					<h2 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
						Lounge, answered
					</h2>
					<div className="mt-8 divide-y divide-border/60 border-y border-border/60">
						{FAQ_ITEMS.map((item) => (
							<details key={item.question} className="group py-5">
								<summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-display text-lg font-medium text-foreground [&::-webkit-details-marker]:hidden">
									{item.question}
									<span
										aria-hidden
										className="shrink-0 text-lounge-gold transition-transform duration-200 group-open:rotate-45"
									>
										+
									</span>
								</summary>
								<p className="mt-3 border-l-2 border-lounge-gold/30 pl-4 leading-relaxed text-muted-foreground">
									{item.answer}
								</p>
							</details>
						))}
					</div>
				</section>

				{/* Closing CTA */}
				<section className="mt-20 rounded-3xl border border-lounge-gold/30 bg-lounge-gold/5 px-8 py-12 text-center sm:px-12">
					<p className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">
						{BRAND.tagline}
					</p>
					<div className="mt-6 flex flex-wrap items-center justify-center gap-4">
						<Link
							href="/pricing"
							className="rounded-full bg-foreground px-6 py-2.5 text-sm font-medium text-background transition-opacity hover:opacity-90"
						>
							Take a seat — see plans
						</Link>
						<Link
							href="/compare"
							className="rounded-full border px-6 py-2.5 text-sm font-medium text-foreground transition-colors hover:border-lounge-gold/60"
						>
							Compare Lounge
						</Link>
					</div>
				</section>
			</div>
		</div>
	);
}
