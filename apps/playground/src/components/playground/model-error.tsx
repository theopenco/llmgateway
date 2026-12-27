"use client";

import { AlertCircle } from "lucide-react";

import { useRefusalText } from "@/hooks/useRefusalText";

/** History keeps the gateway's words, so the reader's account picks them here. */
export function ModelError({ message }: { message: string }) {
	const refusalText = useRefusalText();
	return (
		<div className="flex items-center gap-2 p-4 rounded-lg border border-destructive/50 bg-destructive/5">
			<AlertCircle className="h-4 w-4 text-destructive shrink-0" />
			<p className="text-sm text-destructive">{refusalText(message)}</p>
		</div>
	);
}
