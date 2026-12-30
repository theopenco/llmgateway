"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// Prefix the API puts on every send-guard refusal.
const SEND_BLOCKED_PREFIX = "Send blocked:";

/** The guard's reasons when a send was refused by it, else null. */
export function sendBlockedReason(error: unknown): string | null {
	const message =
		typeof error === "object" && error !== null && "message" in error
			? (error as { message: unknown }).message
			: null;
	return typeof message === "string" && message.startsWith(SEND_BLOCKED_PREFIX)
		? message.slice(SEND_BLOCKED_PREFIX.length).trim()
		: null;
}

/** Shows why a send was blocked and lets an admin send anyway with a reason. */
export function SendGuardOverride({
	reason,
	pending,
	onOverride,
}: {
	reason: string;
	pending: boolean;
	onOverride: (why: string) => void;
}) {
	const [why, setWhy] = useState("");
	return (
		<div className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
			<p className="font-medium">Not sent.</p>
			<p>{reason}</p>
			<div className="flex flex-wrap items-center gap-2">
				<Input
					className="h-8 min-w-0 flex-1 text-xs"
					placeholder="Why it should go out anyway (logged on the account)"
					value={why}
					onChange={(event) => setWhy(event.target.value)}
				/>
				<Button
					type="button"
					size="sm"
					variant="destructive"
					disabled={pending || why.trim().length < 3}
					onClick={() => onOverride(why.trim())}
				>
					Send anyway
				</Button>
			</div>
		</div>
	);
}
