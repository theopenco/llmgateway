"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const PREVIEW_CHARS = 240;
const PREVIEW_LINES = 4;

/** Whether an error's response excerpt is long enough to roll up. */
export function isLongErrorResponse(text: string): boolean {
	return text.length > PREVIEW_CHARS || text.split("\n").length > PREVIEW_LINES;
}

/**
 * An error's response excerpt, rolled up to a short preview when it is long
 * (e.g. an HTML error page) so a list of error types stays scannable.
 */
export function ErrorResponseText({ text }: { text: string }) {
	const [expanded, setExpanded] = useState(false);
	// A reused row that receives a different response starts collapsed again.
	const [shownText, setShownText] = useState(text);
	if (shownText !== text) {
		setShownText(text);
		setExpanded(false);
	}
	const long = isLongErrorResponse(text);
	const collapsed = long && !expanded;
	return (
		<div className="mt-2">
			<pre
				className={cn(
					"whitespace-pre-wrap break-words rounded bg-muted/40 p-2 text-xs text-muted-foreground",
					collapsed
						? "max-h-16 overflow-hidden [mask-image:linear-gradient(to_bottom,black_50%,transparent)]"
						: "max-h-96 overflow-auto",
				)}
			>
				{text}
			</pre>
			{long && (
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="mt-1 h-7 px-2 text-xs"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? (
						<ChevronUp className="h-3.5 w-3.5" />
					) : (
						<ChevronDown className="h-3.5 w-3.5" />
					)}
					{expanded ? "Collapse response" : "Show full response"}
				</Button>
			)}
		</div>
	);
}
