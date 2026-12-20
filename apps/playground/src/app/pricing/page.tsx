import { cookies } from "next/headers";

import { BackToChatLink } from "@/components/back-to-chat-link";
import { ChatBillingHistory } from "@/components/pricing/chat-billing-history";
import { ChatPricingPlans } from "@/components/pricing/chat-pricing-plans";
import { getConfig } from "@/lib/config-server";
import { getUser } from "@/lib/getUser";

import {
	getChatPlanCreditsMultipliers,
	SELF_REFUND_USAGE_PERCENT,
	SELF_REFUND_WINDOW_DAYS,
	CHAT_PLAN_PRICES,
} from "@llmgateway/shared";

import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "Membership Pricing",
	description:
		"Compare Starter, Plus, and Pro monthly credits for chat, image, video, and audio generation. Realtime voice and transcription require pay-as-you-go.",
	alternates: {
		canonical: "/pricing",
	},
	openGraph: {
		title: "Lounge Membership Pricing | Starter, Plus and Pro",
		description:
			"Compare monthly credits and model access for Lounge memberships.",
		type: "website",
		url: "https://lounge.llmgateway.io/pricing",
	},
};

export default async function PricingPage() {
	// Without a session cookie /user/me is a guaranteed 401, so signed-out
	// visitors and crawlers skip that round trip before this static page.
	const { uiUrl, docsUrl } = getConfig();
	const cookieStore = await cookies();
	const hasSessionCookie =
		cookieStore.has("better-auth.session_token") ||
		cookieStore.has("__Secure-better-auth.session_token");
	const user = hasSessionCookie ? await getUser() : null;

	return (
		<main className="mx-auto max-w-6xl px-4 py-16 sm:py-24">
			<BackToChatLink />

			<header className="mb-12 text-center">
				<p className="mb-4 flex items-center justify-center gap-3 text-[11px] font-semibold uppercase tracking-[0.28em] text-lounge-gold">
					<span aria-hidden className="h-px w-8 bg-lounge-gold/50" />
					The Lounge · Membership
					<span aria-hidden className="h-px w-8 bg-lounge-gold/50" />
				</p>
				<h1 className="font-display text-4xl font-semibold tracking-tight sm:text-6xl">
					Lounge memberships
				</h1>
				<p className="mx-auto mt-5 max-w-2xl text-base text-muted-foreground sm:text-lg">
					Starter includes everyday chat models and the media studios for $
					{CHAT_PLAN_PRICES.starter} a month. Plus adds frontier chat models for
					${CHAT_PLAN_PRICES.plus}. Pro covers the same models as Plus with a
					larger allowance. You can also use your organization’s pay-as-you-go
					credits without a membership.
				</p>
			</header>

			<ChatPricingPlans
				isAuthenticated={Boolean(user)}
				creditsMultipliers={getChatPlanCreditsMultipliers()}
			/>

			<section className="mx-auto mt-16 max-w-3xl text-sm text-muted-foreground">
				<h2 className="mb-3 font-display text-lg font-semibold text-foreground">
					How membership works
				</h2>
				<ul className="space-y-2">
					<li>
						<strong>{"Fresh allowance every cycle. "}</strong>Your full credit
						allowance refills at the start of each billing cycle, and any
						unspent credits don&apos;t roll over.
					</li>
					<li>
						<strong>
							{`${SELF_REFUND_WINDOW_DAYS}-day money-back guarantee. `}
						</strong>
						If you&apos;ve used less than {SELF_REFUND_USAGE_PERCENT}% of your
						allowance, refund yourself from your billing history below — a full
						refund, no email needed.
					</li>
					<li>
						<strong>{"Cancel anytime. "}</strong>Your membership stays active
						until the end of the period you already paid for.
					</li>
					<li>
						<strong>Realtime sessions are separate.</strong> Voice calls and
						live transcription require a pay-as-you-go organization. Membership
						credits cover generated speech, not live calls.
					</li>
				</ul>
			</section>

			{user && <ChatBillingHistory />}
			<section className="mx-auto mt-10 max-w-3xl rounded-xl border p-5 text-sm">
				<h2 className="text-lg font-semibold">Using Lounge with a team?</h2>
				<p className="mt-2 text-muted-foreground">
					Memberships are individual. Pay-as-you-go top-ups don’t expire.
					Organization credits are shared with API usage. Depending on your
					organization’s log settings, members with activity log access may see
					prompts and replies.
				</p>
				<div className="mt-3 flex flex-wrap gap-4 underline underline-offset-4">
					<a href={`${uiUrl}/dashboard`}>Manage your organization</a>
					<a href={`${uiUrl}/enterprise`}>Enterprise and SSO</a>
					<a href={`${uiUrl}/legal/privacy`}>Privacy</a>
					<a href={`${uiUrl}/legal/terms`}>Terms</a>
					<a href={`${docsUrl}/lounge`}>Help</a>
				</div>
			</section>
		</main>
	);
}
