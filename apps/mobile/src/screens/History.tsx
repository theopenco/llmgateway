import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ActivityIndicator, SectionList, Text, View } from "react-native";

import { client } from "@/api/client";
import { ChatRow, useChatActions } from "@/components/ChatRow";
import {
	Button,
	colors,
	EmptyState,
	ErrorNotice,
	Loading,
	SearchField,
	Segmented,
	styles,
} from "@/components/ui";
import { groupChats } from "@/lib/chat-dates";
import { readingWidth } from "@/lib/theme";

export function History({
	organizationId,
	onChat,
	onNewChat,
}: {
	organizationId: string;
	onChat: (id: string) => void;
	onNewChat?: () => void;
}) {
	const [search, setSearch] = useState("");
	const [archived, setArchived] = useState(false);
	const [query, setQuery] = useState("");
	const actions = useChatActions();
	useEffect(() => {
		const timeout = setTimeout(() => setQuery(search.trim()), 300);
		return () => clearTimeout(timeout);
	}, [search]);
	const filters = {
		organizationId,
		status: archived ? ("archived" as const) : ("active" as const),
		q: query,
	};
	const chats = useInfiniteQuery({
		queryKey: ["get", "/chats/search", filters],
		initialPageParam: 0,
		refetchOnMount: "always",
		queryFn: async ({ pageParam, signal }) => {
			const { data } = await client.GET("/chats/search", {
				params: { query: { ...filters, limit: 50, offset: pageParam } },
				signal,
			});
			if (!data) {
				throw new Error("Could not load conversations.");
			}
			return data;
		},
		getNextPageParam: (last, pages) => {
			const loaded = pages.reduce(
				(count, page) => count + page.chats.length,
				0,
			);
			return last.chats.length && loaded < last.total ? loaded : undefined;
		},
	});
	const found = chats.data?.pages.flatMap((page) => page.chats) ?? [];
	return (
		<View style={styles.screen}>
			<View
				style={{
					paddingHorizontal: 16,
					paddingBottom: 10,
					gap: 10,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
			>
				<SearchField
					label="Search conversations"
					placeholder="Search titles and messages"
					value={search}
					onChangeText={setSearch}
				/>
				<Segmented
					label="Show"
					value={archived ? "archived" : "active"}
					options={[
						{ value: "active", label: "Active" },
						{ value: "archived", label: "Archived" },
					]}
					onChange={(value) => setArchived(value === "archived")}
				/>
				<ErrorNotice
					error={chats.error ?? actions.error}
					onRetry={chats.error ? () => void chats.refetch() : undefined}
				/>
			</View>
			{chats.isPending ? (
				<Loading />
			) : (
				<SectionList
					sections={groupChats(found)}
					keyExtractor={(chat) => chat.id}
					stickySectionHeadersEnabled={false}
					keyboardDismissMode="on-drag"
					keyboardShouldPersistTaps="handled"
					contentContainerStyle={{
						paddingHorizontal: 8,
						paddingBottom: 32,
						width: "100%",
						maxWidth: readingWidth,
						alignSelf: "center",
					}}
					refreshing={chats.isRefetching && !chats.isFetchingNextPage}
					onRefresh={() => void chats.refetch()}
					onEndReachedThreshold={0.4}
					onEndReached={() => {
						if (chats.hasNextPage && !chats.isFetchingNextPage) {
							void chats.fetchNextPage();
						}
					}}
					renderSectionHeader={({ section }) => (
						<Text
							role="heading"
							style={[
								styles.eyebrow,
								{ paddingHorizontal: 12, paddingTop: 14, paddingBottom: 2 },
							]}
						>
							{section.title}
						</Text>
					)}
					renderItem={({ item }) => (
						<ChatRow
							chat={item}
							archived={archived}
							detailed
							actions={actions}
							onPress={() => onChat(item.id)}
						/>
					)}
					ListEmptyComponent={
						<EmptyState
							icon={query ? "search" : archived ? "archive" : "chat"}
							title={
								query
									? "No matching conversations"
									: archived
										? "Nothing archived"
										: "No conversations yet"
							}
							message={
								query
									? "Try fewer or different words."
									: archived
										? "Swipe a conversation to the left to archive it."
										: "Everything you ask is kept here, ready to pick up again."
							}
							action={
								!query && !archived && onNewChat ? (
									<Button
										title="Start a conversation"
										compact
										onPress={onNewChat}
									/>
								) : undefined
							}
						/>
					}
					ListFooterComponent={
						chats.isFetchingNextPage ? (
							<ActivityIndicator
								color={colors.gold}
								style={{ padding: 16 }}
								accessibilityLabel="Loading more conversations"
							/>
						) : undefined
					}
				/>
			)}
		</View>
	);
}
