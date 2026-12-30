import { useMutation } from "@tanstack/react-query";
import { Pressable, SectionList, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { api } from "@/api/client";
import { ChatRow, useChatActions } from "@/components/ChatRow";
import { toast } from "@/components/Toast";
import {
	Avatar,
	colors,
	ErrorNotice,
	Icon,
	IconButton,
	Loading,
	LoungeMark,
	Menu,
	styles,
} from "@/components/ui";
import { groupChats } from "@/lib/chat-dates";
import { usePalette } from "@/lib/colors";
import { haptic } from "@/lib/haptics";
import { studios } from "@/lib/studios";
import { fonts, radius } from "@/lib/theme";
import { selectWorkspace } from "@/lib/workspace";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { StudioRoute } from "@/lib/studios";
import type { Workspace } from "@/lib/workspace";

export type SidebarRoute =
	StudioRoute | "History" | "Settings" | "Points" | "Workspaces";

function Header({
	closable,
	onClose,
	onSearch,
	onNewChat,
}: {
	closable: boolean;
	onClose: () => void;
	onSearch: () => void;
	onNewChat: () => void;
}) {
	return (
		<View
			style={[
				styles.row,
				{ paddingLeft: 18, paddingRight: 8, paddingVertical: 6, gap: 10 },
			]}
		>
			<LoungeMark size={30} />
			<View style={{ flex: 1 }}>
				<Text
					maxFontSizeMultiplier={1.3}
					style={{
						fontFamily: fonts.display,
						fontSize: 21,
						lineHeight: 24,
						color: colors.text,
					}}
				>
					Lounge
				</Text>
				<Text
					numberOfLines={1}
					adjustsFontSizeToFit
					maxFontSizeMultiplier={1.2}
					style={{
						fontSize: 9.5,
						letterSpacing: 1.6,
						color: colors.muted,
						fontWeight: "600",
					}}
				>
					BY LLM GATEWAY
				</Text>
			</View>
			<IconButton
				name="search"
				iconSize={20}
				accessibilityLabel="Search conversations"
				onPress={onSearch}
			/>
			<IconButton
				name="new-chat"
				iconSize={21}
				accessibilityLabel="Start a new conversation"
				onPress={onNewChat}
			/>
			{closable && (
				<IconButton
					name="close"
					iconSize={16}
					color="muted"
					accessibilityLabel="Close sidebar"
					onPress={onClose}
				/>
			)}
		</View>
	);
}

function StudioGrid({
	onNavigate,
}: {
	onNavigate: (route: SidebarRoute) => void;
}) {
	return (
		<View
			role="navigation"
			aria-label="Studios"
			style={{
				flexDirection: "row",
				flexWrap: "wrap",
				paddingHorizontal: 10,
				paddingBottom: 8,
			}}
		>
			{studios.map((studio) => (
				<Pressable
					key={studio.route}
					role="button"
					aria-label={studio.title}
					onPress={() => onNavigate(studio.route)}
					style={({ pressed }) => ({
						width: "25%",
						alignItems: "center",
						gap: 5,
						paddingVertical: 7,
						borderRadius: radius.medium,
						backgroundColor: pressed ? colors.surface : "transparent",
					})}
				>
					<View
						style={{
							width: 46,
							height: 46,
							borderRadius: 15,
							borderCurve: "continuous",
							alignItems: "center",
							justifyContent: "center",
							backgroundColor: colors.surface,
						}}
					>
						<Icon name={studio.icon} size={22} color="gold" weight="medium" />
					</View>
					<Text
						numberOfLines={1}
						maxFontSizeMultiplier={1.25}
						style={{ fontSize: 11.5, color: colors.text, fontWeight: "500" }}
					>
						{studio.short}
					</Text>
				</Pressable>
			))}
		</View>
	);
}

function Footer({
	workspace,
	onNavigate,
}: {
	workspace: Workspace;
	onNavigate: (route: SidebarRoute) => void;
}) {
	const palette = usePalette();
	const user = api.useQuery("get", "/user/me", {});
	const points = api.useQuery("get", "/lounge/points/me", {});
	const organizations = api.useQuery("get", "/orgs", {
		params: { query: { includeChat: "true" } },
	});
	const select = useMutation({
		mutationFn: selectWorkspace,
		onSuccess: (next) => toast(`Switched to ${next.name}`),
		onError: () => onNavigate("Workspaces"),
	});
	const stats = points.data?.stats;
	const member = user.data?.user;
	return (
		<View
			style={{
				borderTopWidth: StyleSheet.hairlineWidth,
				borderTopColor: palette.subtle,
				paddingHorizontal: 10,
				paddingTop: 8,
				paddingBottom: 6,
				gap: 4,
			}}
		>
			<Menu
				label="Switch workspace"
				value={workspace.name}
				title="Workspace"
				actions={[
					...(organizations.data?.organizations ?? []).map((organization) => ({
						title:
							organization.kind === "chat"
								? "Personal Lounge"
								: organization.name,
						icon: (organization.kind === "chat" ? "user" : "building") as
							"user" | "building",
						checked: organization.id === workspace.organizationId,
						section: "workspaces",
						disabled: select.isPending,
						onPress: () => {
							if (organization.id !== workspace.organizationId) {
								haptic("selection");
								select.mutate(organization.id);
							}
						},
					})),
					{
						title: "About workspaces…",
						section: "more",
						onPress: () => onNavigate("Workspaces"),
					},
				]}
			>
				<View
					style={{
						flexDirection: "row",
						alignItems: "center",
						gap: 8,
						minHeight: 40,
						paddingHorizontal: 10,
					}}
				>
					<Icon name="building" size={16} color="muted" />
					<Text
						numberOfLines={1}
						style={[styles.muted, { flex: 1, color: colors.text }]}
					>
						{workspace.name}
					</Text>
					<Icon
						name="chevron-up-down"
						size={12}
						color="muted"
						weight="semibold"
					/>
				</View>
			</Menu>
			<View style={[styles.row, { gap: 4 }]}>
				<Pressable
					role="button"
					aria-label="Your settings"
					onPress={() => onNavigate("Settings")}
					style={({ pressed }) => ({
						flex: 1,
						flexDirection: "row",
						alignItems: "center",
						gap: 11,
						minHeight: 54,
						paddingHorizontal: 8,
						borderRadius: radius.medium,
						backgroundColor: pressed ? colors.surface : "transparent",
					})}
				>
					<Avatar name={member?.name} size={38} />
					<View style={{ flex: 1 }}>
						<Text numberOfLines={1} style={styles.label}>
							{member?.name ?? "Your account"}
						</Text>
						<Text numberOfLines={1} style={styles.caption}>
							{stats
								? `Level ${stats.level} · ${stats.levelTitle}`
								: member?.email}
						</Text>
					</View>
					<Icon name="settings" size={19} color="muted" />
				</Pressable>
				{stats && (
					<Pressable
						role="button"
						aria-label={`${formatNumber(stats.totalPoints)} points, ${stats.currentStreak} day streak`}
						onPress={() => onNavigate("Points")}
						style={({ pressed }) => ({
							flexDirection: "row",
							alignItems: "center",
							gap: 5,
							minHeight: 36,
							paddingHorizontal: 11,
							borderRadius: radius.pill,
							backgroundColor: colors.goldSoft,
							opacity: pressed ? 0.6 : 1,
						})}
					>
						<Icon
							name={stats.currentStreak > 1 ? "flame" : "trophy"}
							size={15}
							color="gold"
							weight="semibold"
						/>
						<Text
							style={{
								fontSize: 13.5,
								fontWeight: "700",
								color: colors.gold,
								fontVariant: ["tabular-nums"],
							}}
						>
							{formatNumber(stats.totalPoints)}
						</Text>
					</Pressable>
				)}
			</View>
		</View>
	);
}

export function Sidebar({
	active,
	closable,
	currentChatId,
	workspace,
	onClose,
	onNewChat,
	onChat,
	onNavigate,
}: {
	/** Loads the lists only once the sidebar is on screen. */
	active: boolean;
	closable: boolean;
	currentChatId?: string;
	workspace: Workspace;
	onClose: () => void;
	onNewChat: () => void;
	onChat: (id: string) => void;
	onNavigate: (route: SidebarRoute) => void;
}) {
	const actions = useChatActions();
	const recent = api.useQuery(
		"get",
		"/chats/search",
		{
			params: {
				query: {
					organizationId: workspace.organizationId,
					status: "active",
					limit: 40,
					offset: 0,
				},
			},
		},
		{ enabled: active },
	);
	const chats = recent.data?.chats ?? [];
	return (
		<SafeAreaView
			edges={["top", "bottom", "left"]}
			style={{ flex: 1, backgroundColor: colors.background }}
		>
			<Header
				closable={closable}
				onClose={onClose}
				onSearch={() => onNavigate("History")}
				onNewChat={onNewChat}
			/>
			<SectionList
				style={{ flex: 1 }}
				sections={groupChats(chats)}
				keyExtractor={(chat) => chat.id}
				stickySectionHeadersEnabled={false}
				contentContainerStyle={{ paddingBottom: 12 }}
				ListHeaderComponent={<StudioGrid onNavigate={onNavigate} />}
				renderSectionHeader={({ section }) => (
					<Text
						role="heading"
						style={[
							styles.eyebrow,
							{ paddingHorizontal: 20, paddingTop: 14, paddingBottom: 4 },
						]}
					>
						{section.title}
					</Text>
				)}
				renderItem={({ item }) => (
					<View style={{ paddingHorizontal: 8 }}>
						<ChatRow
							chat={item}
							selected={item.id === currentChatId}
							actions={actions}
							onPress={() => onChat(item.id)}
						/>
					</View>
				)}
				ListEmptyComponent={
					recent.isPending ? (
						<Loading />
					) : recent.error ? undefined : (
						<Text
							style={[
								styles.muted,
								{ paddingHorizontal: 20, paddingVertical: 14 },
							]}
						>
							Your conversations will appear here.
						</Text>
					)
				}
				ListFooterComponent={
					<View style={{ paddingHorizontal: 12, paddingTop: 8, gap: 8 }}>
						<ErrorNotice
							error={recent.error ?? actions.error}
							onRetry={recent.isError ? () => void recent.refetch() : undefined}
						/>
						{!!recent.data && (
							<Pressable
								role="button"
								aria-label="All conversations"
								onPress={() => onNavigate("History")}
								style={({ pressed }) => [
									styles.row,
									{
										minHeight: 44,
										paddingHorizontal: 8,
										gap: 8,
										opacity: pressed ? 0.6 : 1,
									},
								]}
							>
								<Icon name="history" size={16} color="muted" />
								<Text style={styles.muted}>All conversations</Text>
								<Icon
									name="chevron-right"
									size={11}
									color="muted"
									weight="semibold"
								/>
							</Pressable>
						)}
					</View>
				}
			/>
			<Footer workspace={workspace} onNavigate={onNavigate} />
		</SafeAreaView>
	);
}
