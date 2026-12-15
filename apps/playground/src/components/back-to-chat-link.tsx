"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useSyncExternalStore } from "react";

import { getLastChat } from "@/lib/last-chat";

const subscribe = () => () => {};

// Returns to the conversation the visitor came from rather than a new chat.
export function BackToChatLink() {
	const href = useSyncExternalStore(subscribe, getLastChat, () => "/");

	return (
		<Link
			href={href}
			className="mb-8 inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
		>
			<ArrowLeft className="h-4 w-4" />
			Back to chat
		</Link>
	);
}
