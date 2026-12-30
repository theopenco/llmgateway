import { Alert, Text, View } from "react-native";
import { Pressable } from "react-native";
import Swipeable from "react-native-gesture-handler/ReanimatedSwipeable";

import { refreshChatHistory } from "@/api/chat-history";
import { api } from "@/api/client";
import { colors, Icon, Menu, styles } from "@/components/ui";
import { useModels } from "@/hooks/use-models";
import { relativeDate } from "@/lib/chat-dates";
import { haptic } from "@/lib/haptics";
import { modelName } from "@/lib/models";
import { radius } from "@/lib/theme";

import type { IconName, MenuAction } from "@/components/ui";
import type { ColorName } from "@/lib/colors";
import type { ComponentProps } from "react";

export interface ChatSummary {
	id: string;
	title: string;
	model: string;
	pinned: boolean;
	comparisonEnabled?: boolean;
	shareId?: string | null;
	messageCount: number;
	updatedAt: string;
}

function SwipeAction({
	icon,
	label,
	fill,
	tint,
	onPress,
}: {
	icon: IconName;
	label: string;
	fill: ColorName;
	tint: ColorName;
	onPress: () => void;
}) {
	return (
		<Pressable
			role="button"
			aria-label={label}
			onPress={onPress}
			style={{
				width: 68,
				alignItems: "center",
				justifyContent: "center",
				backgroundColor: colors[fill],
			}}
		>
			<Icon name={icon} size={20} color={tint} weight="medium" />
		</Pressable>
	);
}

export function useChatActions() {
	const update = api.useMutation("patch", "/chats/{id}", {
		onSuccess: refreshChatHistory,
	});
	const remove = api.useMutation("delete", "/chats/{id}", {
		onSuccess: refreshChatHistory,
	});
	const change = (
		id: string,
		body: NonNullable<Parameters<typeof update.mutate>[0]["body"]>,
	) => update.mutate({ params: { path: { id } }, body });
	return {
		error: update.error ?? remove.error,
		pin: (chat: ChatSummary) => change(chat.id, { pinned: !chat.pinned }),
		archive: (chat: ChatSummary, archived: boolean) =>
			change(chat.id, { status: archived ? "active" : "archived" }),
		rename: (chat: ChatSummary) =>
			Alert.prompt(
				"Rename conversation",
				undefined,
				(title) => {
					if (title.trim()) {
						change(chat.id, { title: title.trim().slice(0, 200) });
					}
				},
				"plain-text",
				chat.title,
			),
		remove: (chat: ChatSummary) =>
			Alert.alert("Delete this conversation?", "This cannot be undone.", [
				{ text: "Cancel", style: "cancel" },
				{
					text: "Delete conversation",
					style: "destructive",
					onPress: () => {
						haptic("warning");
						remove.mutate({ params: { path: { id: chat.id } } });
					},
				},
			]),
	};
}

/** A conversation in a list: tap to open, swipe or hold for more. */
export function ChatRow({
	chat,
	archived = false,
	selected = false,
	detailed = false,
	actions,
	onPress,
}: {
	chat: ChatSummary;
	archived?: boolean;
	selected?: boolean;
	/** Adds the model and message count. */
	detailed?: boolean;
	actions: ReturnType<typeof useChatActions>;
	onPress: () => void;
}) {
	const models = useModels({ enabled: detailed });
	const model = modelName(models.data?.models, chat.model);
	const count = `${chat.messageCount} ${chat.messageCount === 1 ? "message" : "messages"}`;
	const label = [
		`Open ${chat.title}`,
		detailed && count,
		detailed && model,
		chat.comparisonEnabled && "comparison",
		!!chat.shareId && "shared",
		chat.pinned && "pinned",
	]
		.filter(Boolean)
		.join(", ");
	const menu: MenuAction[] = [
		{
			title: chat.pinned ? "Unpin" : "Pin",
			icon: chat.pinned ? "pin-off" : "pin",
			section: "keep",
			onPress: () => actions.pin(chat),
		},
		{
			title: "Rename",
			icon: "edit",
			section: "keep",
			onPress: () => actions.rename(chat),
		},
		{
			title: archived ? "Restore" : "Archive",
			icon: archived ? "restore" : "archive",
			section: "keep",
			onPress: () => actions.archive(chat, archived),
		},
		{
			title: "Delete",
			icon: "trash",
			section: "remove",
			destructive: true,
			onPress: () => actions.remove(chat),
		},
	];
	const swipe: Pick<
		ComponentProps<typeof Swipeable>,
		"renderLeftActions" | "renderRightActions"
	> = {
		renderLeftActions: (_progress, _translation, methods) => (
			<SwipeAction
				icon={chat.pinned ? "pin-off" : "pin"}
				label={chat.pinned ? `Unpin ${chat.title}` : `Pin ${chat.title}`}
				fill="goldFill"
				tint="onGold"
				onPress={() => {
					methods.close();
					actions.pin(chat);
				}}
			/>
		),
		renderRightActions: (_progress, _translation, methods) => (
			<View style={{ flexDirection: "row" }}>
				<SwipeAction
					icon={archived ? "restore" : "archive"}
					label={archived ? "Restore" : "Archive"}
					fill="surface"
					tint="text"
					onPress={() => {
						methods.close();
						actions.archive(chat, archived);
					}}
				/>
				<SwipeAction
					icon="trash"
					label="Delete"
					fill="error"
					tint="ink"
					onPress={() => {
						methods.close();
						actions.remove(chat);
					}}
				/>
			</View>
		),
	};
	return (
		<Swipeable
			friction={1.6}
			overshootLeft={false}
			overshootRight={false}
			containerStyle={{ borderRadius: radius.medium }}
			{...swipe}
		>
			<Menu
				label={label}
				actions={menu}
				onPress={onPress}
				style={{ backgroundColor: colors.background }}
			>
				<View
					style={{
						flexDirection: "row",
						alignItems: "center",
						gap: 10,
						minHeight: detailed ? 62 : 46,
						paddingHorizontal: 12,
						paddingVertical: 9,
						borderRadius: radius.medium,
						borderCurve: "continuous",
						backgroundColor: selected ? colors.surface : "transparent",
					}}
				>
					<View style={{ flex: 1, gap: 2 }}>
						<Text
							numberOfLines={detailed ? 2 : 1}
							style={[
								styles.body,
								{
									fontSize: 16,
									lineHeight: 21,
									fontWeight: detailed ? "500" : "400",
								},
							]}
						>
							{chat.title}
						</Text>
						{detailed && (
							<Text numberOfLines={1} style={styles.caption}>
								{relativeDate(chat.updatedAt)} · {count} · {model}
							</Text>
						)}
					</View>
					{chat.comparisonEnabled && (
						<Icon name="compare" size={14} color="muted" />
					)}
					{!!chat.shareId && <Icon name="link" size={13} color="muted" />}
					{chat.pinned && <Icon name="pin" size={13} color="gold" />}
				</View>
			</Menu>
		</Swipeable>
	);
}
