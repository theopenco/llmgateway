import { useState } from "react";
import { FlatList, ScrollView, Text, View } from "react-native";

import { api } from "@/api/client";
import {
	Card,
	Chip,
	colors,
	EmptyState,
	ErrorNotice,
	Loading,
	Meter,
	ModelMark,
	styles,
} from "@/components/ui";
import { findModel, modelName } from "@/lib/models";
import { fonts, readingWidth } from "@/lib/theme";

import { formatNumber } from "@llmgateway/shared/number-format";
import { ESCAPE_LEVELS } from "@llmgateway/shared/sandbox-escape";

export function EscapeLeaderboard() {
	const [levelId, setLevelId] = useState<number>();
	const models = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	const board = api.useQuery(
		"get",
		"/public/escape/leaderboard",
		{ params: { query: { levelId, limit: 100 } } },
		{ refetchOnMount: "always" },
	);
	return (
		<FlatList
			style={styles.screen}
			data={board.data?.entries ?? []}
			keyExtractor={(entry) => entry.model}
			contentContainerStyle={{
				gap: 10,
				paddingHorizontal: 18,
				paddingTop: 6,
				paddingBottom: 32,
				width: "100%",
				maxWidth: readingWidth,
				alignSelf: "center",
			}}
			refreshing={board.isRefetching}
			onRefresh={() => void board.refetch()}
			ListHeaderComponent={
				<View style={{ gap: 12, paddingBottom: 6 }}>
					<View style={{ gap: 6 }}>
						<Text role="heading" style={styles.title}>
							Which model escapes?
						</Text>
						<Text style={styles.muted}>
							Escaping often and escaping fast both count. Every run is replayed
							on our side to check its moves.
						</Text>
					</View>
					<ScrollView
						horizontal
						showsHorizontalScrollIndicator={false}
						style={{ marginHorizontal: -18 }}
						contentContainerStyle={{ gap: 8, paddingHorizontal: 18 }}
					>
						<Chip
							title="All levels"
							selected={levelId === undefined}
							onPress={() => setLevelId(undefined)}
						/>
						{ESCAPE_LEVELS.map((level) => (
							<Chip
								key={level.id}
								title={level.name}
								selected={levelId === level.id}
								onPress={() => setLevelId(level.id)}
							/>
						))}
					</ScrollView>
					{board.data && (
						<Text style={styles.caption}>
							{formatNumber(board.data.totalEscapes)} escapes in{" "}
							{formatNumber(board.data.totalRuns)} runs
						</Text>
					)}
					<ErrorNotice
						error={board.error}
						onRetry={() => void board.refetch()}
						retryLabel="Retry loading rankings"
					/>
				</View>
			}
			ListEmptyComponent={
				board.isPending ? (
					<Loading />
				) : board.isError ? undefined : (
					<EmptyState
						icon="trophy"
						title="No runs here yet"
						message="Be the first to send a model through this level."
					/>
				)
			}
			renderItem={({ item }) => (
				<Card>
					<View style={[styles.row, { gap: 12 }]}>
						<Text
							style={{
								minWidth: 26,
								fontFamily: fonts.display,
								fontSize: 20,
								color: item.rank <= 3 ? colors.gold : colors.muted,
							}}
						>
							{item.rank}
						</Text>
						<ModelMark
							family={findModel(models.data?.models, item.model)?.family}
							size={32}
						/>
						<Text numberOfLines={1} style={[styles.label, { flex: 1 }]}>
							{modelName(models.data?.models, item.model)}
						</Text>
						<Text style={[styles.label, { fontVariant: ["tabular-nums"] }]}>
							{Math.round(item.successRate * 100)}%
						</Text>
					</View>
					<Meter
						label={`Escapes ${Math.round(item.successRate * 100)}% of the time`}
						value={item.successRate}
					/>
					<Text style={styles.caption}>
						{item.escapes} of {item.runs} runs · Average score{" "}
						{item.avgScore.toFixed(0)} · Best {item.bestScore}
						{item.bestSteps ? ` in ${item.bestSteps} steps` : ""}
					</Text>
				</Card>
			)}
		/>
	);
}
