import { ArrowRight, BadgeCheck, FileCheck2, Radar } from "lucide-react";
import Link from "next/link";

import { Button } from "@/lib/components/button";

const steps = [
	{
		icon: BadgeCheck,
		title: "Claim the carrier",
		blurb:
			"A provider signs up with its company email. Airside checks the domain against the API endpoint, so nobody lists a provider they do not run.",
	},
	{
		icon: Radar,
		title: "Verify every model live",
		blurb:
			"Each model is registered with its capabilities, then preflighted against the real endpoint with the same key that serves traffic.",
	},
	{
		icon: FileCheck2,
		title: "File prices, get cleared",
		blurb:
			"Per-million rates are filed for review. Once approved, the model goes on the board and starts competing for routed requests.",
	},
];

interface ListedThroughAirsideProps {
	intro: string;
	announcement: { href: string; label: string };
}

export function ListedThroughAirside({
	intro,
	announcement,
}: ListedThroughAirsideProps) {
	return (
		<section>
			<div className="container mx-auto px-4 py-14 md:py-20">
				<div className="mx-auto mb-10 max-w-3xl space-y-3 text-center">
					<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
						Listed through Airside
					</h2>
					<p className="text-sm text-muted-foreground md:text-base">{intro}</p>
				</div>

				<ol className="mx-auto grid max-w-4xl gap-4 md:grid-cols-3">
					{steps.map((step, index) => (
						<li
							key={step.title}
							className="rounded-2xl border border-border/60 bg-muted/30 p-5"
						>
							<div className="flex items-center justify-between">
								<step.icon className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
								<span className="font-mono text-xs tabular-nums text-muted-foreground/60">
									0{index + 1}
								</span>
							</div>
							<h3 className="mt-3 font-display text-sm font-semibold">
								{step.title}
							</h3>
							<p className="mt-1.5 text-sm text-muted-foreground">
								{step.blurb}
							</p>
						</li>
					))}
				</ol>

				<div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
					<Button asChild size="lg" className="rounded-xl">
						<Link href="https://airside.llmgateway.io">
							List your provider
							<ArrowRight className="ml-1.5 h-4 w-4" />
						</Link>
					</Button>
					<Button asChild size="lg" variant="ghost" className="rounded-xl">
						<Link href={announcement.href}>{announcement.label}</Link>
					</Button>
				</div>
			</div>
		</section>
	);
}
