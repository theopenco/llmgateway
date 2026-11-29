"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/api-error";
import { cn } from "@/lib/utils";

import type { ReactNode } from "react";

const TABS = [
	{ href: "/growth", label: "Overview" },
	{ href: "/growth/outreach", label: "Outreach" },
	{ href: "/growth/campaigns", label: "Campaigns & playbooks" },
];

export function GrowthShell({
	title,
	description,
	actions,
	children,
}: {
	title: string;
	description: string;
	actions?: ReactNode;
	children: ReactNode;
}) {
	const pathname = usePathname();
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-col gap-4">
				<div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-end">
					<div className="min-w-0">
						<p className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
							Growth
						</p>
						<h1 className="font-display text-3xl font-semibold tracking-tight">
							{title}
						</h1>
						<p className="mt-1 max-w-2xl text-sm text-muted-foreground">
							{description}
						</p>
					</div>
					{actions ? (
						<div className="flex flex-wrap items-center gap-2">{actions}</div>
					) : null}
				</div>
				<nav className="flex gap-1 overflow-x-auto border-b border-border/60">
					{TABS.map((tab) => {
						const active = pathname === tab.href;
						return (
							<Link
								key={tab.href}
								href={tab.href}
								className={cn(
									"-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors",
									active
										? "border-foreground font-medium text-foreground"
										: "border-transparent text-muted-foreground hover:text-foreground",
								)}
							>
								{tab.label}
							</Link>
						);
					})}
				</nav>
			</header>
			{children}
		</div>
	);
}

/** A request that failed: the API's reason and a retry, never an empty state. */
export function GrowthLoadError({
	title,
	error,
	onRetry,
	retrying,
	className,
}: {
	title: string;
	error: unknown;
	onRetry: () => void;
	retrying: boolean;
	className?: string;
}) {
	return (
		<div
			role="alert"
			className={cn(
				"flex flex-col items-start gap-3 rounded-lg border border-rose-500/40 bg-rose-500/5 p-6 text-left text-sm",
				className,
			)}
		>
			<p className="font-medium">{title}</p>
			<p className="text-muted-foreground">
				{apiErrorMessage(error, "The request failed")}
			</p>
			<Button size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
				Retry
			</Button>
		</div>
	);
}
