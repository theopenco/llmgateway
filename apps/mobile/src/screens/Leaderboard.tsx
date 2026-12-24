import { useState } from "react";
import { Alert, FlatList, StyleSheet, Text, View } from "react-native";

import { api } from "@/api/client";
import { ReportSheet } from "@/components/ReportSheet";
import { toast } from "@/components/Toast";
import {
	Avatar,
	Card,
	colors,
	EmptyState,
	ErrorNotice,
	Icon,
	Loading,
	Menu,
	styles,
} from "@/components/ui";
import { config } from "@/config";
import { usePalette } from "@/lib/colors";
import { blockPerson, useSafety } from "@/lib/safety";
import { fonts, readingWidth } from "@/lib/theme";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { ReportSubject } from "@/api/reports";

const medals = ["#D4B06A", "#B9BDC4", "#B87A4B"];

export function Leaderboard() {
	const palette = usePalette();
	const safety = useSafety();
	const [reporting, setReporting] = useState<ReportSubject>();
	const board = api.useQuery(
		"get",
		"/public/lounge-leaderboard",
		{ params: { query: { limit: 100 } } },
		{ refetchOnMount: "always" },
	);
	const points = api.useQuery(
		"get",
		"/lounge/points/me",
		{},
		{ refetchOnMount: "always" },
	);
	const user = api.useQuery("get", "/user/me", {});
	const stats = points.data?.stats;
	const me = user.data?.user.username;
	const entries = (board.data?.entries ?? []).filter(
		(entry) => !safety.people.includes(entry.username),
	);
	const refresh = () => {
		void board.refetch();
		void points.refetch();
	};
	const block = (username: string) =>
		Alert.alert(
			`Block @${username}?`,
			"You will no longer see this person in The Lounge. You can unblock them in Settings, under Privacy.",
			[
				{ text: "Cancel", style: "cancel" },
				{
					text: "Block",
					style: "destructive",
					onPress: () => {
						blockPerson(username);
						toast(`Blocked @${username}`, "block");
					},
				},
			],
		);
	return (
		<View style={styles.screen}>
			<FlatList
				data={entries}
				keyExtractor={(entry) => entry.username}
				contentContainerStyle={{
					paddingHorizontal: 16,
					paddingBottom: 32,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
				refreshing={board.isRefetching || points.isRefetching}
				onRefresh={refresh}
				ListHeaderComponent={
					<View style={{ gap: 14, paddingBottom: 12 }}>
						<Text style={styles.muted}>
							The top 100 public profiles, ranked by points earned creating and
							exploring.
						</Text>
						{stats && (
							<Card style={[styles.row, { gap: 14 }]}>
								<Text
									style={{
										fontFamily: fonts.display,
										fontSize: 28,
										color: colors.gold,
									}}
								>
									{stats.rank ? `#${formatNumber(stats.rank)}` : "–"}
								</Text>
								<View style={{ flex: 1 }}>
									<Text style={styles.label}>
										{stats.rank ? "Your global rank" : "You are not ranked yet"}
									</Text>
									<Text style={styles.muted}>
										{formatNumber(stats.totalPoints)} points · Level{" "}
										{stats.level} · {stats.currentStreak} day streak
									</Text>
								</View>
							</Card>
						)}
						<Text style={styles.caption}>
							Global rank also includes private profiles.
						</Text>
						<ErrorNotice
							error={board.error ?? points.error ?? user.error}
							retryLabel="Retry loading leaderboard"
							onRetry={() => {
								refresh();
								void user.refetch();
							}}
						/>
					</View>
				}
				ListEmptyComponent={
					board.isPending ? (
						<Loading />
					) : !board.isError ? (
						<EmptyState
							icon="trophy"
							title="An open floor"
							message="No public members have earned points yet."
						/>
					) : undefined
				}
				renderItem={({ item }) => {
					const mine = item.username === me;
					const name = item.name?.trim() || item.username;
					return (
						<View
							style={{
								flexDirection: "row",
								alignItems: "center",
								gap: 12,
								minHeight: 66,
								paddingVertical: 8,
								borderBottomWidth: StyleSheet.hairlineWidth,
								borderBottomColor: palette.subtle,
							}}
						>
							<View style={{ width: 34, alignItems: "center" }}>
								{item.rank <= 3 ? (
									<View
										style={{
											width: 30,
											height: 30,
											borderRadius: 15,
											alignItems: "center",
											justifyContent: "center",
											backgroundColor: medals[item.rank - 1],
										}}
									>
										<Text
											style={{
												fontFamily: fonts.display,
												fontSize: 15,
												color: "#1D1607",
											}}
										>
											{item.rank}
										</Text>
									</View>
								) : (
									<Text
										style={[styles.muted, { fontVariant: ["tabular-nums"] }]}
									>
										{item.rank}
									</Text>
								)}
							</View>
							<Avatar name={name} image={item.image} size={42} />
							<View
								accessible
								accessibilityLabel={`Rank ${item.rank}, ${name}, ${formatNumber(item.points)} points, level ${item.level}`}
								style={{ flex: 1 }}
							>
								<Text numberOfLines={1} style={styles.label}>
									{name}
									{mine ? "  You" : ""}
								</Text>
								<Text numberOfLines={1} style={styles.caption}>
									@{item.username} · Level {item.level} {item.levelTitle}
								</Text>
							</View>
							<Text
								style={[
									styles.label,
									{ fontSize: 15, fontVariant: ["tabular-nums"] },
								]}
							>
								{formatNumber(item.points)}
							</Text>
							{!mine && (
								<Menu
									label={`Options for @${item.username}`}
									actions={[
										{
											title: "Report",
											icon: "flag",
											onPress: () =>
												setReporting({
													kind: "person",
													name: `@${item.username}`,
													reference: `user:${item.username}`,
													url: `${config.webUrl}/leaderboard`,
													username: item.username,
												}),
										},
										{
											title: `Block @${item.username}`,
											icon: "block",
											destructive: true,
											onPress: () => block(item.username),
										},
									]}
								>
									<View
										style={{
											width: 34,
											height: 44,
											alignItems: "center",
											justifyContent: "center",
										}}
									>
										<Icon name="more" size={17} color="muted" />
									</View>
								</Menu>
							)}
						</View>
					);
				}}
			/>
			<ReportSheet
				subject={reporting}
				onClose={() => setReporting(undefined)}
			/>
		</View>
	);
}
