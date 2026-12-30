import { Text, View } from "react-native";

import { api } from "@/api/client";
import { PublicProfile } from "@/components/PublicProfile";
import {
	Card,
	colors,
	ErrorNotice,
	Icon,
	ListRow,
	ListSection,
	Loading,
	Meter,
	Screen,
	styles,
} from "@/components/ui";
import { fonts } from "@/lib/theme";

import {
	DAILY_POINT_CAPS,
	LOUNGE_ACTIVITIES,
	LOUNGE_LEVEL_TITLES,
	loungeActivity,
} from "@llmgateway/shared/lounge-points";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { IconName } from "@/components/ui";
import type { LoungePointKind } from "@llmgateway/shared/lounge-points";

const activityIcons: Record<string, IconName> = {
	chat_message: "chat",
	chat_created: "new-chat",
	image_generation: "image",
	video_generation: "video",
	audio_generation: "audio",
	decision_run: "decide",
	sandbox_escape: "escape",
};

function Stat({
	label,
	value,
	icon,
}: {
	label: string;
	value: string;
	icon: IconName;
}) {
	return (
		<Card style={{ flexGrow: 1, flexBasis: "45%", gap: 6 }}>
			<View accessible accessibilityLabel={`${label}: ${value}`}>
				<View style={[styles.row, { gap: 6 }]}>
					<Icon name={icon} size={14} color="gold" weight="medium" />
					<Text style={styles.caption}>{label}</Text>
				</View>
				<Text
					style={{
						fontFamily: fonts.display,
						fontSize: 23,
						lineHeight: 31,
						color: colors.text,
					}}
				>
					{value}
				</Text>
			</View>
		</Card>
	);
}

function days(count: number) {
	return `${formatNumber(count)} ${count === 1 ? "day" : "days"}`;
}

export function Points({ onLeaderboard }: { onLeaderboard: () => void }) {
	const points = api.useQuery(
		"get",
		"/lounge/points/me",
		{},
		{ refetchOnMount: "always" },
	);
	const stats = points.data?.stats;
	const span = stats ? stats.nextLevelAt - stats.currentLevelAt : 0;
	const progress =
		stats && span > 0
			? Math.max(
					0,
					Math.min(1, (stats.totalPoints - stats.currentLevelAt) / span),
				)
			: 0;
	return (
		<Screen>
			<ErrorNotice
				error={points.error}
				onRetry={() => void points.refetch()}
				retryLabel="Retry loading points"
			/>
			{points.isPending && <Loading />}
			{stats && (
				<>
					<Card style={{ gap: 12, paddingVertical: 22 }}>
						<Text style={styles.eyebrow}>
							Level {stats.level} · {stats.levelTitle}
						</Text>
						<Text
							style={{
								fontFamily: fonts.display,
								fontSize: 44,
								lineHeight: 50,
								letterSpacing: -1,
								color: colors.text,
							}}
						>
							{formatNumber(stats.totalPoints)}{" "}
							<Text style={{ fontSize: 22, color: colors.muted }}>points</Text>
						</Text>
						<Meter label="Progress to next level" value={progress} height={9} />
						<Text style={styles.muted}>
							{formatNumber(Math.max(0, stats.nextLevelAt - stats.totalPoints))}{" "}
							points to level {stats.level + 1}
						</Text>
					</Card>
					<View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
						<Stat
							label="Today"
							icon="sun"
							value={`+${formatNumber(stats.todayPoints)}`}
						/>
						<Stat
							label="Global rank"
							icon="trophy"
							value={stats.rank ? `#${formatNumber(stats.rank)}` : "Unranked"}
						/>
						<Stat
							label="Current streak"
							icon="flame"
							value={days(stats.currentStreak)}
						/>
						<Stat
							label="Longest streak"
							icon="calendar"
							value={days(stats.longestStreak)}
						/>
					</View>
					<ListSection>
						<ListRow
							icon="trophy"
							title="View leaderboard"
							onPress={onLeaderboard}
						/>
					</ListSection>
					<ListSection title="Points earned">
						{stats.breakdown.length === 0 ? (
							<ListRow
								icon="sparkles"
								title="No points yet"
								subtitle="Send a message or create something to get started."
							/>
						) : (
							stats.breakdown.map((row) => (
								<ListRow
									key={row.kind}
									icon={activityIcons[row.kind] ?? "sparkles"}
									title={loungeActivity(row.kind)?.label ?? row.kind}
									subtitle={`${formatNumber(row.count)} so far`}
									value={`${formatNumber(row.points)} points`}
								/>
							))
						)}
					</ListSection>
				</>
			)}
			<PublicProfile />
			<ListSection
				title="How to earn points"
				footer="Streaks grow for every day you show up."
			>
				{Object.entries(LOUNGE_ACTIVITIES).map(([kind, activity]) => (
					<ListRow
						key={kind}
						icon={activityIcons[kind] ?? "sparkles"}
						title={activity.action}
						subtitle={`Up to ${formatNumber(DAILY_POINT_CAPS[kind as LoungePointKind])} points a day`}
						value={`+${activity.points}`}
					/>
				))}
			</ListSection>
			<ListSection title="Levels">
				{LOUNGE_LEVEL_TITLES.map((title, index) => (
					<ListRow
						key={title}
						title={`Level ${index + 1} · ${title}`}
						value={`${formatNumber(100 * index * index)} points`}
					/>
				))}
			</ListSection>
		</Screen>
	);
}
