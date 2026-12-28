"use client";

import {
	ArrowRight,
	Calculator,
	Check,
	FileText,
	SlidersHorizontal,
} from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";

import { Button } from "@/lib/components/button";
import { Card } from "@/lib/components/card";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/lib/components/tabs";

// The tokenizer chunk ships ~1 MB of BPE ranks; load it lazily so it never
// blocks the page's LCP.
const TokenizerPanel = dynamic(
	() => import("./tokenizer-panel").then((m) => m.TokenizerPanel),
	{
		ssr: false,
		loading: () => <TokenizerPanelSkeleton />,
	},
);

// The estimator pulls in the full model catalogue and the model selector, and
// its tab is closed by default — load it on first open.
const EstimatePanel = dynamic(
	() => import("./estimate-panel").then((m) => m.EstimatePanel),
	{
		ssr: false,
		loading: () => <TokenizerPanelSkeleton />,
	},
);

// ─── Main Component ─────────────────────────────────────────────────────────

export function TokenCostCalculatorClient() {
	return (
		<div className="relative overflow-hidden pt-32 pb-20 sm:pt-40 sm:pb-28">
			{/* Decorative backdrop */}
			<div
				aria-hidden="true"
				className="pointer-events-none absolute inset-0 -z-10"
			>
				<div className="absolute left-1/2 top-0 h-[420px] w-full max-w-[820px] -translate-x-1/2 rounded-full bg-blue-500/10 blur-3xl" />
				<div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-blue-500/40 to-transparent" />
			</div>
			<div className="container mx-auto px-4 sm:px-6 lg:px-8">
				{/* Header */}
				<div className="mx-auto max-w-3xl text-center mb-12 sm:mb-16">
					<div className="mb-6 inline-flex items-center gap-2 rounded-full border border-blue-500/30 bg-blue-500/10 px-4 py-1.5">
						<Calculator className="h-3.5 w-3.5 text-blue-500" />
						<span className="text-xs font-medium text-blue-600 dark:text-blue-400">
							Free LLM Token Cost Calculator
						</span>
					</div>
					<h1 className="mb-6 text-4xl font-bold tracking-tight text-balance sm:text-5xl lg:text-6xl">
						Count tokens. Compare estimated costs.
					</h1>
					<p className="text-lg text-muted-foreground text-balance leading-relaxed max-w-2xl mx-auto">
						Paste a prompt to count tokens with o200k_base, then compare
						estimated costs at published rates. Other tokenizers can return
						different counts.
					</p>
					<div className="mt-8 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-muted-foreground">
						<span className="flex items-center gap-1.5">
							<Check className="h-4 w-4 text-green-500" />
							Real tokenizer, in your browser
						</span>
						<span className="flex items-center gap-1.5">
							<Check className="h-4 w-4 text-green-500" />
							Compare model prices
						</span>
						<span className="flex items-center gap-1.5">
							<Check className="h-4 w-4 text-green-500" />
							Free, no signup
						</span>
					</div>
				</div>

				<div className="mx-auto max-w-5xl">
					<Tabs defaultValue="tokens" className="gap-8">
						<div className="flex justify-center">
							<TabsList className="h-11">
								<TabsTrigger value="tokens" className="px-5">
									<FileText className="h-4 w-4 mr-2" />
									Count from text
								</TabsTrigger>
								<TabsTrigger value="estimate" className="px-5">
									<SlidersHorizontal className="h-4 w-4 mr-2" />
									Estimate by volume
								</TabsTrigger>
							</TabsList>
						</div>

						<TabsContent value="tokens">
							<TokenizerPanel />
						</TabsContent>

						<TabsContent value="estimate">
							<EstimatePanel />
						</TabsContent>
					</Tabs>

					{/* Shared CTA */}
					<div className="mt-16 space-y-6">
						<Card className="p-6 sm:p-8 border-border bg-gradient-to-br from-muted/50 to-muted/30">
							<div className="flex flex-col sm:flex-row items-center gap-4 sm:gap-6">
								<div className="flex-1 text-center sm:text-left">
									<p className="text-lg font-semibold">
										Processing high volume?
									</p>
									<p className="text-sm text-muted-foreground mt-1">
										Enterprise plans include volume discounts, dedicated
										support, custom SLAs, and full payload retention.
									</p>
								</div>
								<Button
									size="lg"
									variant="outline"
									className="shrink-0 bg-transparent"
									asChild
								>
									<Link href="/enterprise#contact">
										Talk to Sales
										<ArrowRight className="ml-2 h-4 w-4" />
									</Link>
								</Button>
							</div>
						</Card>

						<Card className="p-8 sm:p-10 border-blue-500/30 bg-gradient-to-br from-blue-500/5 to-blue-600/5 text-center">
							<h2 className="text-2xl sm:text-3xl font-bold mb-3 text-balance">
								Ready to cut your LLM costs?
							</h2>
							<p className="text-muted-foreground mb-6 text-balance leading-relaxed">
								Start for free with no token markup. No credit card required.
							</p>
							<div className="flex flex-col sm:flex-row gap-3 justify-center">
								<Button size="lg" asChild>
									<Link href="/signup">
										Get Started Free
										<ArrowRight className="ml-2 h-4 w-4" />
									</Link>
								</Button>
								<Button
									size="lg"
									variant="outline"
									className="bg-transparent"
									asChild
								>
									<Link href="/enterprise#contact">Book a Demo</Link>
								</Button>
							</div>
						</Card>
					</div>
				</div>
			</div>
		</div>
	);
}

function TokenizerPanelSkeleton() {
	return (
		<div className="space-y-6">
			<Card className="p-5 sm:p-6 border-border bg-card/50">
				<div className="h-4 w-56 rounded bg-muted animate-pulse" />
				<div className="mt-3 h-[160px] w-full rounded-md bg-muted/60 animate-pulse" />
				<div className="mt-4 grid grid-cols-3 gap-3">
					{[0, 1, 2].map((i) => (
						<div
							key={i}
							className="h-16 rounded-lg bg-muted/60 animate-pulse"
						/>
					))}
				</div>
			</Card>
		</div>
	);
}
