import { ShieldCheck } from "lucide-react";
import Link from "next/link";

import { TrackedLink } from "@/components/home/tracked-link";
import { GatewayDiagram } from "@/components/landing/gateway-diagram";
import { HeroCta } from "@/components/landing/hero-cta";
import { HeroQuickStart } from "@/components/landing/hero-quick-start";

import { MARKETING_STATS } from "@llmgateway/shared";

function CornerMarks() {
	const mark =
		"pointer-events-none absolute size-3 border-blue-600/50 dark:border-blue-400/50";
	return (
		<>
			<span
				aria-hidden
				className={`${mark} -left-px -top-px border-l-2 border-t-2`}
			/>
			<span
				aria-hidden
				className={`${mark} -right-px -top-px border-r-2 border-t-2`}
			/>
			<span
				aria-hidden
				className={`${mark} -bottom-px -left-px border-b-2 border-l-2`}
			/>
			<span
				aria-hidden
				className={`${mark} -bottom-px -right-px border-b-2 border-r-2`}
			/>
		</>
	);
}

/**
 * Case A of the home hero layout test: a two-column hero with the request
 * path drawn out, and a one-line quick start under it. Its headline is an
 * ARIA heading so the markup keeps the control's single <h1> for crawlers.
 */
export function GatewayHero() {
	return (
		<section className="px-4 pt-28 sm:px-6 md:pt-32">
			<div className="relative mx-auto max-w-7xl border bg-background/80">
				<CornerMarks />
				<div
					aria-hidden
					className="pointer-events-none absolute inset-0 bg-[radial-gradient(var(--color-border)_1px,transparent_1px)] [background-size:18px_18px] [mask-image:linear-gradient(to_bottom,black,transparent_85%)] opacity-70"
				/>
				<div className="relative grid items-center gap-14 px-5 py-12 sm:px-10 md:py-16 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.2fr)] xl:gap-10 lg:px-12 lg:py-20">
					<div className="animate-hero-enter">
						<p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-blue-700 dark:text-blue-300">
							Open-source AI gateway
						</p>
						<p
							role="heading"
							aria-level={1}
							className="mt-4 font-display text-[2.6rem] font-semibold leading-[1.04] tracking-tight text-foreground text-balance sm:text-5xl xl:text-6xl"
						>
							The LLM gateway
							<span className="block text-blue-600 dark:text-blue-400">
								for every model you ship
							</span>
						</p>
						<p className="mt-5 max-w-xl text-base text-muted-foreground text-pretty md:text-lg">
							Put OpenAI, Anthropic, Google and {MARKETING_STATS.providers}{" "}
							providers behind one key. See what every request costs, cap spend
							before it runs, and fail over when a provider goes down.
						</p>
						<div className="mt-8 flex flex-wrap items-center gap-3">
							<HeroCta appearance="solid" />
							<TrackedLink
								href="/enterprise"
								location="home_hero"
								cta="talk_to_sales"
								className="inline-flex h-12 items-center rounded-lg border bg-background px-6 text-base font-semibold text-foreground shadow-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
							>
								Talk to sales
							</TrackedLink>
						</div>
						<div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
							<span className="italic">
								Open source. Self-host or use our cloud.
							</span>
							<Link
								href="/blog/soc2-type-ii"
								className="inline-flex items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
							>
								<ShieldCheck
									className="size-4 text-blue-600 dark:text-blue-400"
									aria-hidden
								/>
								SOC 2 Type II
							</Link>
						</div>
					</div>
					<div className="animate-hero-enter hero-enter-delay-1 mx-auto w-full max-w-3xl">
						<GatewayDiagram />
					</div>
				</div>
				<div className="relative border-t bg-muted/30 px-5 py-4 sm:px-10 lg:px-12">
					<HeroQuickStart />
				</div>
			</div>
		</section>
	);
}
