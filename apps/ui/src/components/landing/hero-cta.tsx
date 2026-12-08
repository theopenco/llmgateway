"use client";

import { ArrowRight } from "lucide-react";

import { AuthLink } from "@/components/shared/auth-link";
import { ShimmerButton } from "@/lib/components/shimmer-button";
import {
	HOME_HERO_CTA_EXPERIMENT,
	HOME_HERO_LAYOUT_EXPERIMENT,
} from "@/lib/experiments";
import { usePostHog } from "@/lib/posthog";
import { cn } from "@/lib/utils";

function HeroCtaLabel() {
	return (
		<>
			<span className="[[data-exp-home-hero-cta=free]_&]:hidden">
				Get My API Key
			</span>
			<span className="hidden [[data-exp-home-hero-cta=free]_&]:inline">
				Get a Free API Key
			</span>
		</>
	);
}

/**
 * The home hero's primary button, split between two labels. Both are in the
 * markup; the attribute ExperimentAssignment sets picks one. `solid` is the
 * compact button of the diagram hero.
 */
export function HeroCta({
	appearance = "shimmer",
}: {
	appearance?: "shimmer" | "solid";
}) {
	const posthog = usePostHog();
	const onClick = () => {
		const root = document.documentElement;
		posthog.capture("cta_clicked", {
			location: "home_hero",
			cta: "get_api_key",
			variant: root.getAttribute(HOME_HERO_CTA_EXPERIMENT.attribute),
			layout: root.getAttribute(HOME_HERO_LAYOUT_EXPERIMENT.attribute),
		});
	};

	if (appearance === "solid") {
		return (
			<AuthLink
				href="/signup"
				onClick={onClick}
				className={cn(
					"group inline-flex h-12 items-center justify-center gap-2 rounded-lg bg-blue-600 px-6 text-base font-semibold text-white",
					"shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_8px_24px_-8px_rgb(37_99_235/0.6)] transition-colors hover:bg-blue-700",
					"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
				)}
			>
				<HeroCtaLabel />
				<ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
			</AuthLink>
		);
	}

	return (
		<AuthLink href="/signup" className="group relative" onClick={onClick}>
			<ShimmerButton
				background="rgb(37, 99, 235)"
				className="shadow-2xl shadow-blue-500/25 px-10 md:px-12 py-3 md:py-4"
			>
				<span className="flex items-center gap-3 text-center text-xl leading-none font-bold tracking-tight whitespace-pre-wrap text-white md:text-2xl">
					<HeroCtaLabel />
					<ArrowRight className="size-6 md:size-7 transition-transform group-hover:translate-x-1" />
				</span>
			</ShimmerButton>
		</AuthLink>
	);
}
