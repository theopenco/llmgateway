"use client";

import { Sparkles } from "lucide-react";
import Link from "next/link";

import { useUser } from "@/hooks/useUser";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { LoungeLeaderboardEntry } from "@/lib/lounge-leaderboard";

export function MyLoungeRank({
	entries,
}: {
	entries: LoungeLeaderboardEntry[];
}) {
	const { user } = useUser();
	if (!user) {
		return null;
	}
	const publicName = user.profilePublic && user.username;
	const row =
		publicName && user.leaderboardKey
			? entries.find(
					(entry) =>
						entry.username === publicName &&
						entry.leaderboardKey === user.leaderboardKey,
				)
			: undefined;
	return (
		<div className="mb-6 flex flex-col gap-3 rounded-xl border border-lounge-gold/25 bg-lounge-gold/[0.06] px-4 py-3.5 sm:flex-row sm:items-center sm:px-5">
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
				{row ? (
					<>
						<span className="max-w-full truncate font-semibold">
							@{row.username}
						</span>
						<span className="inline-flex items-center gap-1.5 font-semibold">
							<Sparkles className="h-4 w-4 text-lounge-gold" />
							{formatNumber(row.points)} points
						</span>
						<span className="text-muted-foreground">
							Lv {row.level} · {row.levelTitle}
						</span>
						<span className="text-muted-foreground">
							Public rank #{formatNumber(row.rank)}
						</span>
					</>
				) : (
					<span>
						{publicName
							? "Your profile isn’t on this list yet."
							: "Choose a public username to appear in the rankings."}
					</span>
				)}
			</div>
			<Link
				href="/profile"
				className="inline-flex items-center justify-center rounded-md border border-lounge-gold/40 px-3 py-1.5 text-xs font-medium text-lounge-gold transition-colors hover:bg-lounge-gold/10"
			>
				{publicName ? "View my profile" : "Join the leaderboard"}
			</Link>
		</div>
	);
}
