"use client";

import { ArrowUpRight, Check, Copy, MapPin } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useAppConfig } from "@/lib/config";

const EU_HOST = "eu.llmgateway.io";

const BASE_URLS = [
	{
		label: "Anthropic-compatible",
		hint: "Claude Code",
		envKey: "ANTHROPIC_BASE_URL",
		value: `https://${EU_HOST}`,
	},
	{
		label: "OpenAI-compatible",
		hint: "Tools that read OPENAI_BASE_URL",
		envKey: "OPENAI_BASE_URL",
		value: `https://${EU_HOST}/v1`,
	},
] as const;

function CopyRow({ label, hint, envKey, value }: (typeof BASE_URLS)[number]) {
	const [copied, setCopied] = useState(false);

	const handleCopy = async () => {
		await navigator.clipboard.writeText(`export ${envKey}=${value}`);
		setCopied(true);
		toast.success("Snippet copied");
		window.setTimeout(() => setCopied(false), 1500);
	};

	return (
		<div className="min-w-0 rounded-lg border bg-muted/30 p-3">
			<div className="flex items-center justify-between gap-2">
				<div className="min-w-0">
					<p className="text-xs font-medium">{label}</p>
					<p className="truncate text-[11px] text-muted-foreground">{hint}</p>
				</div>
				<button
					type="button"
					onClick={handleCopy}
					aria-label={`Copy ${envKey}`}
					className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
				>
					{copied ? (
						<Check className="h-3 w-3" />
					) : (
						<Copy className="h-3 w-3" />
					)}
					{copied ? "Copied" : "Copy"}
				</button>
			</div>
			<div className="mt-2 overflow-x-auto font-mono text-xs whitespace-nowrap text-muted-foreground">
				<span className="text-muted-foreground/60">$</span> export {envKey}=
				<span className="text-foreground">{value}</span>
			</div>
		</div>
	);
}

/**
 * Shows DevPass users how to send their coding traffic to the EU endpoint:
 * the same key, a different base URL.
 */
export default function EuEndpointCard() {
	const { docsUrl } = useAppConfig();

	return (
		<section className="rounded-xl border bg-card p-6">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex min-w-0 items-start gap-3">
					<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-gradient-to-br from-muted/40 to-muted/10">
						<MapPin className="h-4 w-4" />
					</div>
					<div className="min-w-0">
						<h2 className="font-semibold tracking-tight">EU endpoint</h2>
						<p className="mt-1 max-w-2xl text-sm text-muted-foreground">
							Use your DevPass key on {EU_HOST} to process prompts and responses
							in the EU and run models in EU regions. Same key, same allowance;
							only the base URL changes.
						</p>
					</div>
				</div>
				<a
					href={`${docsUrl}/learn/eu-endpoint`}
					target="_blank"
					rel="noopener noreferrer"
					className="group inline-flex min-h-9 items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
				>
					How to use it
					<ArrowUpRight className="h-3 w-3 transition-transform duration-300 group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
				</a>
			</div>
			<div className="mt-4 grid gap-3 md:grid-cols-2">
				{BASE_URLS.map((row) => (
					<CopyRow key={row.envKey} {...row} />
				))}
			</div>
			<p className="mt-3 text-xs text-muted-foreground">
				OpenCode, Cline and Kilo Code take the base URL in their provider
				settings instead; their{" "}
				<a
					href={`${docsUrl}/guides`}
					target="_blank"
					rel="noopener noreferrer"
					className="underline underline-offset-2 hover:text-foreground"
				>
					setup guides
				</a>{" "}
				show where. Only models with an EU deployment are served there.
			</p>
		</section>
	);
}
