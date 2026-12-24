"use client";

import { Loader2, GitFork } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useForkSharedChat } from "@/hooks/useChats";
import { useUser } from "@/hooks/useUser";
import { getErrorMessage } from "@/lib/utils";

interface ForkChatButtonProps {
	shareId: string;
	contained?: boolean;
}

/**
 * Tells the link that brings a reader back from signing in, and then forks the
 * chat, from a link that somebody else made.
 */
const FORK_TOKEN_KEY = "lounge:fork-token";

/**
 * Loads the page anew: a client navigation would keep the content policy of a
 * public share (next.config.ts).
 */
function leave(path: string) {
	window.location.assign(path);
}

export function ForkChatButton({
	shareId,
	contained = false,
}: ForkChatButtonProps) {
	const forkToken = useSearchParams().get("fork");
	const { user, isLoading } = useUser();
	const forkChat = useForkSharedChat();
	const [isNavigating, setIsNavigating] = useState(false);

	const fork = useCallback(async () => {
		if (!user) {
			setIsNavigating(true);
			const token = crypto.randomUUID();
			sessionStorage.setItem(FORK_TOKEN_KEY, token);
			const returnUrl = `/share/${shareId}?fork=${token}`;
			leave(`/login?returnUrl=${encodeURIComponent(returnUrl)}`);
			return;
		}

		try {
			const data = await forkChat.mutateAsync({
				params: { path: { shareId } },
			});
			setIsNavigating(true);
			leave(`/?id=${data.chat.id}`);
		} catch (error) {
			setIsNavigating(false);
			toast.error(getErrorMessage(error));
		}
	}, [user, shareId, forkChat]);

	useEffect(() => {
		if (
			user &&
			forkToken &&
			sessionStorage.getItem(FORK_TOKEN_KEY) === forkToken
		) {
			sessionStorage.removeItem(FORK_TOKEN_KEY);
			void fork();
		}
	}, [fork, forkToken, user]);

	// The Back button can show this page again as it was left.
	useEffect(() => {
		const reset = (event: PageTransitionEvent) => {
			if (event.persisted) {
				setIsNavigating(false);
			}
		};
		window.addEventListener("pageshow", reset);
		return () => window.removeEventListener("pageshow", reset);
	}, []);

	const isBusy = isLoading || forkChat.isPending || isNavigating;
	const buttonLabel = isLoading
		? "Loading..."
		: isNavigating && !user
			? "Redirecting..."
			: forkChat.isPending || isNavigating
				? "Forking..."
				: "Fork chat";

	return (
		<div
			className={
				contained
					? "pointer-events-none sticky bottom-6 z-20 flex justify-center px-4 pb-6"
					: "pointer-events-none fixed inset-x-0 bottom-6 z-20 flex justify-center px-4"
			}
		>
			<Button
				type="button"
				size="lg"
				className="pointer-events-auto rounded-full shadow-lg"
				disabled={isBusy}
				onClick={fork}
			>
				{isBusy ? (
					<Loader2 className="size-4 animate-spin" />
				) : (
					<GitFork className="size-4" />
				)}
				{buttonLabel}
			</Button>
		</div>
	);
}
