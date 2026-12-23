"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { usePostHog } from "@llmgateway/shared/posthog-lazy";

export function CopyPromptButton({
	slug,
	prompt,
}: {
	slug: string;
	prompt: string;
}) {
	const posthog = usePostHog();
	const [copied, setCopied] = useState(false);
	const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (resetTimerRef.current) {
				clearTimeout(resetTimerRef.current);
			}
		};
	}, []);

	const handleCopy = async () => {
		await navigator.clipboard.writeText(prompt);
		posthog.capture("docs_migration_prompt_copied", { migration: slug });
		setCopied(true);
		if (resetTimerRef.current) {
			clearTimeout(resetTimerRef.current);
		}
		resetTimerRef.current = setTimeout(() => setCopied(false), 2000);
	};

	return (
		<button
			type="button"
			onClick={handleCopy}
			className="inline-flex w-fit shrink-0 cursor-pointer items-center gap-2 rounded-lg bg-fd-primary px-4 py-2 text-sm font-medium text-fd-primary-foreground transition-colors hover:bg-fd-primary/90"
		>
			{copied ? <Check className="size-4" /> : <Copy className="size-4" />}
			{copied ? "Copied!" : "Copy prompt"}
		</button>
	);
}
