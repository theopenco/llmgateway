"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";

import { toast } from "@/lib/components/use-toast";
import { usePostHog } from "@/lib/posthog";
import { cn } from "@/lib/utils";

const snippets = [
	{
		id: "typescript",
		label: "TypeScript",
		code: 'new OpenAI({ baseURL: "https://api.llmgateway.io/v1" })',
	},
	{
		id: "python",
		label: "Python",
		code: 'OpenAI(base_url="https://api.llmgateway.io/v1")',
	},
	{
		id: "curl",
		label: "cURL",
		code: `curl https://api.llmgateway.io/v1/chat/completions -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" -H "Content-Type: application/json" -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'`,
	},
] as const;

type SnippetId = (typeof snippets)[number]["id"];

/** One line to switch an existing OpenAI client over. */
export function HeroQuickStart() {
	const posthog = usePostHog();
	const [active, setActive] = useState<SnippetId>("typescript");
	const [copiedId, setCopiedId] = useState<SnippetId | null>(null);
	const snippet = snippets.find((s) => s.id === active) ?? snippets[0];
	const copied = copiedId === snippet.id;

	async function copy() {
		try {
			await navigator.clipboard.writeText(snippet.code);
		} catch {
			toast({
				title: "Copy failed",
				description: "Select the snippet and copy it manually.",
				variant: "destructive",
			});
			return;
		}
		setCopiedId(snippet.id);
		setTimeout(
			() => setCopiedId((id) => (id === snippet.id ? null : id)),
			1600,
		);
		posthog.capture("quickstart_copied", {
			location: "home_hero",
			snippet: snippet.id,
		});
	}

	return (
		<div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:gap-5">
			<div className="flex flex-wrap items-center gap-3">
				<span className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-blue-700 dark:text-blue-300">
					Quick start
				</span>
				<div
					role="group"
					aria-label="Language"
					className="flex rounded-lg border bg-muted/60 p-0.5"
				>
					{snippets.map((s) => (
						<button
							key={s.id}
							type="button"
							aria-pressed={active === s.id}
							onClick={() => setActive(s.id)}
							className={cn(
								"min-h-8 rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500",
								active === s.id && "bg-background text-foreground shadow-sm",
							)}
						>
							{s.label}
						</button>
					))}
				</div>
			</div>
			<div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border bg-background py-1 pl-3 pr-1 font-mono text-[13px]">
				{snippet.id === "curl" && (
					<span className="select-none text-muted-foreground" aria-hidden>
						$
					</span>
				)}
				<code className="min-w-0 flex-1 truncate text-foreground">
					{snippet.code}
				</code>
				<button
					type="button"
					onClick={() => void copy()}
					className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
				>
					{copied ? (
						<Check className="size-4 text-emerald-600" aria-hidden />
					) : (
						<Copy className="size-4" aria-hidden />
					)}
					<span className="sr-only">{copied ? "Copied" : "Copy snippet"}</span>
				</button>
			</div>
		</div>
	);
}
