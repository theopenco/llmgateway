import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { getModelFamilyIcon } from "@llmgateway/shared/components";
import { formatCompactNumber } from "@llmgateway/shared/number-format";

import type { PartnerModelEntry } from "@/lib/partners";

interface PartnerBoardProps {
	name: string;
	providerId: string;
	models: PartnerModelEntry[];
}

export function PartnerBoard({ name, providerId, models }: PartnerBoardProps) {
	const isLive = models.length > 0;

	return (
		<section className="border-b border-border/60">
			<div className="container mx-auto px-4 py-14 md:py-20">
				<div className="mx-auto mb-8 max-w-3xl space-y-3 text-center">
					<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
						{isLive ? `${name} models on the board` : "Boarding soon"}
					</h2>
					<p className="text-sm text-muted-foreground md:text-base">
						{isLive
							? `Live on LLM Gateway now, with the rates ${name} filed through Airside.`
							: `${name}'s listings are filed through Airside and in final review. Each model appears here the moment it is cleared.`}
					</p>
				</div>

				{isLive ? (
					<div className="mx-auto max-w-5xl overflow-hidden rounded-2xl border border-border/60 bg-card">
						<div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_6rem_9rem_7rem] gap-4 border-b border-border/60 bg-muted/40 px-5 py-2.5 font-mono text-[11px] uppercase tracking-widest text-muted-foreground md:grid">
							<span>Model</span>
							<span>Request as</span>
							<span>Context</span>
							<span>Per 1M tokens</span>
							<span className="text-right">Status</span>
						</div>
						<ul className="divide-y divide-border/60">
							{models.map((model) => {
								const FamilyIcon = getModelFamilyIcon(model.family);

								return (
									<li key={model.id}>
										<Link
											href={`/models/${encodeURIComponent(model.id)}`}
											className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-5 py-4 transition-colors hover:bg-muted/40 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_6rem_9rem_7rem]"
										>
											<span className="flex min-w-0 items-center gap-3">
												<span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/40">
													<FamilyIcon className="max-h-5 max-w-5 object-contain" />
												</span>
												<span className="truncate font-display text-sm font-semibold">
													{model.name}
												</span>
											</span>
											<span className="order-3 col-span-2 truncate font-mono text-xs text-muted-foreground md:order-none md:col-span-1">
												{providerId}/{model.id}
											</span>
											<span className="hidden text-xs tabular-nums text-muted-foreground md:block">
												{model.contextSize
													? formatCompactNumber(model.contextSize)
													: "—"}
											</span>
											<span className="hidden text-xs tabular-nums text-muted-foreground md:block">
												{model.inputPerM && model.outputPerM
													? `${model.inputPerM} in · ${model.outputPerM} out`
													: "—"}
											</span>
											<span className="flex items-center justify-end gap-2 text-xs font-medium">
												<span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
													<span className="size-1.5 rounded-full bg-emerald-500" />
													Live
												</span>
												<ArrowRight className="h-3.5 w-3.5 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
											</span>
										</Link>
									</li>
								);
							})}
						</ul>
					</div>
				) : (
					<div className="mx-auto flex max-w-2xl flex-col items-center gap-3 rounded-2xl border border-dashed border-border bg-muted/30 px-6 py-10 text-center">
						<span className="inline-flex items-center gap-1.5 font-mono text-xs uppercase tracking-widest text-amber-600 dark:text-amber-400">
							<span className="size-1.5 rounded-full bg-amber-500" />
							Boarding
						</span>
						<p className="max-w-md text-sm text-muted-foreground">
							No {name} model has been cleared yet. The provider page lists each
							one, with its price, as soon as it goes live.
						</p>
					</div>
				)}

				<div className="mt-8 text-center">
					<Link
						href={`/providers/${providerId}`}
						className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						{name} provider page: uptime, latency, and throughput
						<ArrowRight className="h-3.5 w-3.5" />
					</Link>
				</div>
			</div>
		</section>
	);
}
