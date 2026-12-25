import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { FlatList, Text, View } from "react-native";

import { refreshChatHistory } from "@/api/chat-history";
import { readChatMessage } from "@/api/chat-messages";
import { api, client } from "@/api/client";
import { MessageBubble } from "@/components/MessageBubble";
import { ReportSheet } from "@/components/ReportSheet";
import {
	Button,
	EmptyState,
	ErrorNotice,
	Field,
	IconButton,
	ListRow,
	ListSection,
	Loading,
	SearchField,
	Sheet,
	styles,
} from "@/components/ui";
import { config } from "@/config";
import { relativeDate } from "@/lib/chat-dates";
import { useSafety } from "@/lib/safety";
import { shareUrl } from "@/lib/share-url";
import { readingWidth } from "@/lib/theme";

interface SharedLink {
	id: string;
	/** The workspace a snapshot belongs to, unless anyone can open it. */
	organizationId?: string;
}

export function parseSharedLink(value: string): SharedLink {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error("Paste a Lounge conversation link.");
	}
	if (url.origin !== new URL(config.webUrl).origin) {
		throw new Error("Paste a Lounge conversation link.");
	}
	const publicMatch = url.pathname.match(/^\/share\/([^/]+)\/?$/);
	const orgMatch = url.pathname.match(/^\/org\/([^/]+)\/chat\/([^/]+)\/?$/);
	const id = publicMatch?.[1] ?? orgMatch?.[2];
	if (!id) {
		throw new Error("This link does not point to a shared conversation.");
	}
	return { id, organizationId: orgMatch?.[1] };
}

function shareReference(id: string) {
	return `share:${id}`;
}

/** Someone else's conversation: read it, copy it, or report it. */
function Snapshot({
	link,
	onClose,
	onChat,
}: {
	link: SharedLink;
	onClose: () => void;
	onChat: (id: string) => void;
}) {
	const [reporting, setReporting] = useState(false);
	const snapshot = useQuery({
		queryKey: ["native-share", link],
		refetchOnMount: "always",
		queryFn: async () => {
			const result = link.organizationId
				? await client.GET("/chats/org-share/{shareId}", {
						params: { path: { shareId: link.id } },
					})
				: await client.GET("/public/chats/share/{shareId}", {
						params: { path: { shareId: link.id } },
					});
			if (!result.data) {
				throw new Error("This shared conversation is unavailable.");
			}
			return {
				...result.data.share,
				messages: result.data.share.messages.map((message) =>
					readChatMessage({
						...message,
						audios: message.audios ?? null,
						sources: message.sources ?? null,
						metadata: message.metadata ?? null,
					}),
				),
			};
		},
	});
	const shown = snapshot.isError ? undefined : snapshot.data;
	const fork = useMutation({
		mutationFn: async () => {
			const result = await client.POST("/chats/share/{shareId}/fork", {
				params: { path: { shareId: link.id } },
			});
			if (!result.data) {
				throw new Error("Could not fork this conversation.");
			}
			await refreshChatHistory();
			return result.data.chat.id;
		},
		onSuccess: (id) => {
			onClose();
			onChat(id);
		},
	});
	return (
		<Sheet
			visible
			title={shown?.title ?? "Shared conversation"}
			subtitle="A copy shared by its owner"
			closeLabel="Done"
			closeDisabled={fork.isPending}
			onClose={onClose}
			actions={
				shown && (
					<IconButton
						name="flag"
						iconSize={18}
						color="muted"
						accessibilityLabel="Report this conversation"
						onPress={() => setReporting(true)}
					/>
				)
			}
			footer={
				shown?.allowForking ? (
					<Button
						title="Continue in my own copy"
						accessibilityLabel="Fork into my conversations"
						icon="fork"
						gold
						busy={fork.isPending}
						onPress={() => fork.mutate()}
					/>
				) : undefined
			}
		>
			{snapshot.isPending && <Loading />}
			<ErrorNotice
				error={snapshot.error ?? fork.error}
				onRetry={snapshot.isError ? () => void snapshot.refetch() : undefined}
			/>
			{shown?.messages.map((message) => (
				<MessageBubble
					key={message.id}
					message={message}
					reportable={false}
					isPublic={!link.organizationId}
				/>
			))}
			<ReportSheet
				subject={
					reporting && shown
						? {
								kind: "conversation",
								name: shown.title,
								reference: shareReference(link.id),
								url: shareUrl(link.id, link.organizationId),
								excerpt: shown.messages
									.map((message) => `${message.role}: ${message.content ?? ""}`)
									.join("\n\n")
									.slice(0, 4000),
							}
						: undefined
				}
				onClose={() => setReporting(false)}
				onHidden={onClose}
			/>
		</Sheet>
	);
}

export function SharedConversations({
	organizationId,
	onChat,
}: {
	organizationId: string;
	onChat: (id: string) => void;
}) {
	const safety = useSafety();
	const [link, setLink] = useState("");
	const [selected, setSelected] = useState<SharedLink>();
	const [error, setError] = useState<unknown>();
	const [search, setSearch] = useState("");
	const shares = api.useQuery("get", "/chats/org/{organizationId}/shares", {
		params: { path: { organizationId } },
	});
	const visible = (shares.data?.shares ?? []).filter(
		(item) => !safety.items.includes(shareReference(item.id)),
	);
	const found = visible.filter((item) =>
		item.title.toLowerCase().includes(search.trim().toLowerCase()),
	);
	return (
		<View style={styles.screen}>
			<FlatList
				data={found}
				keyExtractor={(item) => item.id}
				keyboardShouldPersistTaps="handled"
				refreshing={shares.isRefetching}
				onRefresh={() => void shares.refetch()}
				contentContainerStyle={{
					gap: 10,
					paddingHorizontal: 18,
					paddingTop: 8,
					paddingBottom: 32,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
				ListHeaderComponent={
					<View style={{ gap: 14, paddingBottom: 8 }}>
						<Text style={styles.muted}>
							Open a conversation someone shared with you, or browse what your
							workspace has shared.
						</Text>
						<Field
							label="Shared link"
							placeholder="Paste a Lounge link"
							value={link}
							onChangeText={setLink}
							autoCapitalize="none"
							autoCorrect={false}
							keyboardType="url"
						/>
						<Button
							title="Open conversation"
							accessibilityLabel="Open shared conversation"
							disabled={!link.trim()}
							onPress={() => {
								try {
									const next = parseSharedLink(link);
									setError(
										safety.items.includes(shareReference(next.id))
											? new Error(
													"You reported and hid this conversation. Show it again in Settings, under Privacy.",
												)
											: undefined,
									);
									if (!safety.items.includes(shareReference(next.id))) {
										setSelected(next);
									}
								} catch (cause) {
									setError(cause);
								}
							}}
						/>
						<ErrorNotice error={error ?? shares.error} />
						<Text role="heading" style={[styles.eyebrow, { paddingTop: 10 }]}>
							From your workspace
						</Text>
						{visible.length > 0 && (
							<SearchField
								label="Search shared conversations"
								placeholder="Find by title"
								value={search}
								onChangeText={setSearch}
							/>
						)}
					</View>
				}
				ListEmptyComponent={
					shares.isPending ? (
						<Loading />
					) : shares.isError ? undefined : visible.length > 0 ? (
						<EmptyState
							icon="search"
							title="Nothing matches"
							message="Try another word."
						/>
					) : (
						<EmptyState
							icon="link"
							title="Nothing shared yet"
							message="Conversations shared with this workspace appear here."
						/>
					)
				}
				renderItem={({ item }) => (
					<ListSection>
						<ListRow
							icon="chat"
							title={item.title}
							subtitle={relativeDate(item.createdAt)}
							onPress={() => setSelected({ id: item.id, organizationId })}
						/>
					</ListSection>
				)}
			/>
			{selected && (
				<Snapshot
					link={selected}
					onClose={() => setSelected(undefined)}
					onChat={onChat}
				/>
			)}
		</View>
	);
}
