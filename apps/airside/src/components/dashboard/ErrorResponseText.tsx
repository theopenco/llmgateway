"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";

const PREVIEW_CHARS = 240;
const PREVIEW_LINES = 4;

/**
 * An error's response excerpt, rolled up to a short preview when it is long
 * (e.g. an HTML error page) so a list of error types stays scannable.
 */
export function ErrorResponseText({ text }: { text: string }) {
	const [expanded, setExpanded] = useState(false);
	const long =
		text.length > PREVIEW_CHARS || text.split("\n").length > PREVIEW_LINES;
	const collapsed = long && !expanded;
	return (
		<div className="mt-2">
			<pre
				className={cn(
					"bg-muted/40 text-muted-foreground rounded p-2 text-xs break-words whitespace-pre-wrap",
					collapsed
						? "max-h-16 overflow-hidden [mask-image:linear-gradient(to_bottom,black_50%,transparent)]"
						: "max-h-96 overflow-auto",
				)}
			>
				{text}
			</pre>
			{long ? (
				<button
					type="button"
					className="text-primary mt-1 inline-flex items-center gap-1 text-xs hover:underline"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? (
						<ChevronUp className="h-3.5 w-3.5" />
					) : (
						<ChevronDown className="h-3.5 w-3.5" />
					)}
					{expanded ? "Collapse response" : "Show full response"}
				</button>
			) : null}
		</div>
	);
}
