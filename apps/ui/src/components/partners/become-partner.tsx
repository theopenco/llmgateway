import { ArrowRight, BarChart3, Globe2, Plug } from "lucide-react";
import Link from "next/link";

import { Button } from "@/lib/components/button";

const partnerBenefits = [
	{
		icon: Globe2,
		title: "Distribution",
		blurb:
			"Your deployment is listed across the models directory, provider pages, and rankings — in front of every developer already routing through the gateway.",
	},
	{
		icon: Plug,
		title: "One integration",
		blurb:
			"An OpenAI-compatible endpoint is all it takes. Routing, failover, caching, and billing are handled by the gateway.",
	},
	{
		icon: BarChart3,
		title: "Transparent performance",
		blurb:
			"Uptime, time-to-first-token, and throughput are measured on real traffic and published live on your provider page.",
	},
];

export function BecomePartner() {
	return (
		<section>
			<div className="container mx-auto px-4 py-14 md:py-20">
				<div className="mx-auto mb-10 max-w-3xl space-y-3 text-center">
					<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
						Run your models on LLM Gateway
					</h2>
					<p className="text-sm text-muted-foreground md:text-base">
						Inference providers join the catalogue with one integration and get
						measured the same way as everyone else.
					</p>
				</div>

				<div className="mx-auto grid max-w-4xl gap-4 md:grid-cols-3">
					{partnerBenefits.map((benefit) => (
						<div
							key={benefit.title}
							className="rounded-2xl border border-border/60 bg-muted/30 p-5"
						>
							<benefit.icon className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
							<h3 className="mt-3 font-display text-sm font-semibold">
								{benefit.title}
							</h3>
							<p className="mt-1.5 text-sm text-muted-foreground">
								{benefit.blurb}
							</p>
						</div>
					))}
				</div>

				<div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
					<Button asChild size="lg" className="rounded-xl">
						<Link href="https://airside.llmgateway.io">
							List your provider
							<ArrowRight className="ml-1.5 h-4 w-4" />
						</Link>
					</Button>
					<Button asChild size="lg" variant="ghost" className="rounded-xl">
						<Link href="/providers">Browse all providers</Link>
					</Button>
				</div>
			</div>
		</section>
	);
}
