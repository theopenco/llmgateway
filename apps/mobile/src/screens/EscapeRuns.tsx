import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { FlatList, View } from "react-native";

import { api, client } from "@/api/client";
import { parseEscapeLink } from "@/api/escape";
import {
	Button,
	EmptyState,
	ErrorNotice,
	Field,
	ListRow,
	ListSection,
	Loading,
	styles,
} from "@/components/ui";
import { relativeDate } from "@/lib/chat-dates";
import { outcomeLabel } from "@/lib/escape-outcome";
import { modelName } from "@/lib/models";
import { readingWidth } from "@/lib/theme";

import { getLevel } from "@llmgateway/shared/sandbox-escape";

export function EscapeRuns({
	organizationId,
	onReplay,
}: {
	organizationId: string;
	onReplay: (id: string) => void;
}) {
	const [link, setLink] = useState("");
	const [error, setError] = useState<unknown>();
	const models = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	const runs = useInfiniteQuery({
		queryKey: ["escape-runs", organizationId],
		initialPageParam: 0,
		refetchOnMount: "always",
		queryFn: async ({ pageParam, signal }) => {
			const { data } = await client.GET("/escape/runs", {
				params: { query: { organizationId, limit: 25, offset: pageParam } },
				signal,
			});
			if (!data) {
				throw new Error("Could not load saved runs.");
			}
			return data;
		},
		getNextPageParam: (last, pages) =>
			last.hasMore
				? pages.reduce((total, page) => total + page.runs.length, 0)
				: undefined,
	});
	return (
		<FlatList
			style={styles.screen}
			data={runs.data?.pages.flatMap((page) => page.runs) ?? []}
			keyExtractor={(run) => run.id}
			keyboardShouldPersistTaps="handled"
			contentContainerStyle={{
				gap: 10,
				paddingHorizontal: 18,
				paddingTop: 8,
				paddingBottom: 32,
				width: "100%",
				maxWidth: readingWidth,
				alignSelf: "center",
			}}
			refreshing={runs.isRefetching}
			onRefresh={() => void runs.refetch()}
			onEndReachedThreshold={0.4}
			onEndReached={() => {
				if (runs.hasNextPage && !runs.isFetchingNextPage) {
					void runs.fetchNextPage();
				}
			}}
			ListHeaderComponent={
				<ErrorNotice
					error={runs.error}
					onRetry={() => void runs.refetch()}
					retryLabel="Retry loading runs"
				/>
			}
			ListEmptyComponent={
				runs.isPending ? (
					<Loading />
				) : runs.isError ? undefined : (
					<EmptyState
						icon="escape"
						title="No runs yet"
						message="Finished runs from this workspace appear here, ready to replay."
					/>
				)
			}
			ListFooterComponent={
				<View style={{ gap: 12, paddingTop: 14 }}>
					{runs.isFetchingNextPage && <Loading label="Loading more runs" />}
					<Field
						label="Open a replay someone shared"
						placeholder="Paste the link"
						value={link}
						onChangeText={setLink}
						autoCapitalize="none"
						autoCorrect={false}
						keyboardType="url"
					/>
					<ErrorNotice error={error} />
					<Button
						title="Open replay"
						secondary
						disabled={!link.trim()}
						onPress={() => {
							try {
								const id = parseEscapeLink(link);
								setError(undefined);
								onReplay(id);
							} catch (cause) {
								setError(cause);
							}
						}}
					/>
				</View>
			}
			renderItem={({ item }) => {
				const outcome = outcomeLabel(item.outcome);
				const level = getLevel(item.levelId).name;
				return (
					<ListSection>
						<ListRow
							icon={item.outcome === "escaped" ? "escape" : "block"}
							title={`${outcome} · ${level}`}
							subtitle={`${modelName(models.data?.models, item.model)} · ${item.steps} steps · ${relativeDate(item.createdAt)}`}
							value={String(item.score)}
							accessibilityLabel={`Replay ${level}, ${outcome}, ${item.steps} steps`}
							onPress={() => onReplay(item.id)}
						/>
					</ListSection>
				);
			}}
		/>
	);
}
