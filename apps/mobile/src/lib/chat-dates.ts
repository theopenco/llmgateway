const day = 86_400_000;

export const dateGroups = [
	"Today",
	"Yesterday",
	"Last 7 days",
	"Last 30 days",
	"Older",
] as const;
export type DateGroup = (typeof dateGroups)[number];

function startOfDay(date: Date) {
	return new Date(
		date.getFullYear(),
		date.getMonth(),
		date.getDate(),
	).getTime();
}

export function dateGroup(value: string, now = new Date()): DateGroup {
	const days = Math.round(
		(startOfDay(now) - startOfDay(new Date(value))) / day,
	);
	return days <= 0
		? "Today"
		: days === 1
			? "Yesterday"
			: days < 7
				? "Last 7 days"
				: days < 30
					? "Last 30 days"
					: "Older";
}

/** "5 min ago", "3 h ago", "Yesterday", or a short date. */
export function relativeDate(value: string, now = new Date()) {
	const date = new Date(value);
	const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
	const group = dateGroup(value, now);
	if (group === "Today") {
		return minutes < 1
			? "Just now"
			: minutes < 60
				? `${minutes} min ago`
				: `${Math.floor(minutes / 60)} h ago`;
	}
	return group === "Yesterday"
		? group
		: date.toLocaleDateString(undefined, {
				month: "short",
				day: "numeric",
				...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }),
			});
}

/** Pinned first, then by day, keeping the order inside each group. */
export function groupChats<T extends { pinned: boolean; updatedAt: string }>(
	chats: readonly T[],
	now = new Date(),
) {
	const pinned = chats.filter((chat) => chat.pinned);
	const rest = chats.filter((chat) => !chat.pinned);
	return [
		{ title: "Pinned", data: pinned },
		...dateGroups.map((title) => ({
			title,
			data: rest.filter((chat) => dateGroup(chat.updatedAt, now) === title),
		})),
	].filter((group) => group.data.length > 0);
}
