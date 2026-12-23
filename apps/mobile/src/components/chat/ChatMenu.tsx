import { useEffect, useRef } from "react";
import { Alert, View } from "react-native";

import { refreshChatHistory } from "@/api/chat-history";
import { api } from "@/api/client";
import { toast } from "@/components/Toast";
import { Icon, Menu } from "@/components/ui";

import type { ChatSession } from "@/hooks/use-chat-session";

/** Everything that applies to the whole conversation. */
export function ChatMenu({
	chat,
	onSettings,
	onShare,
	onCompare,
	onClosed,
}: {
	chat: ChatSession;
	onSettings: () => void;
	onShare: () => void;
	onCompare?: () => void;
	/** The conversation was archived or deleted. */
	onClosed?: () => void;
}) {
	const { id, update } = chat;
	const details = chat.chat.data?.chat;
	// The person may have gone on to another conversation by the time it is done.
	const hereRef = useRef(true);
	useEffect(() => {
		hereRef.current = true;
		return () => {
			hereRef.current = false;
		};
	}, []);
	const closed = () => {
		if (hereRef.current) {
			onClosed?.();
		}
	};
	const failed = (done: string) =>
		toast(
			`This conversation could not be ${done}. Try again.`,
			"warning",
			"error",
		);
	const remove = api.useMutation("delete", "/chats/{id}", {
		onSuccess: async () => {
			closed();
			await refreshChatHistory();
		},
		onError: () => failed("deleted"),
	});
	const change = (
		body: NonNullable<Parameters<typeof update.mutate>[0]["body"]>,
	) => {
		if (id) {
			update.mutate({ params: { path: { id } }, body });
		}
	};
	// Its own promise: a later change would replace callbacks given to mutate.
	const archive = async () => {
		if (!id) {
			return;
		}
		try {
			await update.mutateAsync({
				params: { path: { id } },
				body: { status: "archived" },
			});
			closed();
		} catch {
			failed("archived");
		}
	};
	const rename = () =>
		Alert.prompt(
			"Rename conversation",
			undefined,
			(title) => {
				if (title.trim()) {
					change({ title: title.trim().slice(0, 200) });
				}
			},
			"plain-text",
			details?.title,
		);
	return (
		<Menu
			label="Conversation options"
			title={chat.project.data?.project.name}
			actions={[
				!id && {
					title: "Temporary conversation",
					subtitle: "Keep it out of your history",
					icon: "incognito",
					section: "start",
					checked: chat.temporary,
					disabled: !!chat.messages.length || chat.answering,
					onPress: () => chat.setTemporary((value) => !value),
				},
				!!id && {
					title: "Rename",
					icon: "edit",
					section: "chat",
					disabled: chat.answering,
					onPress: rename,
				},
				!!id && {
					title: details?.pinned ? "Unpin" : "Pin",
					icon: details?.pinned ? "pin-off" : "pin",
					section: "chat",
					onPress: () => change({ pinned: !details?.pinned }),
				},
				!!id && {
					title: "Share",
					icon: "share",
					section: "chat",
					disabled: chat.answering || chat.fork.isPending,
					onPress: onShare,
				},
				!!id && {
					title: "Fork",
					subtitle: "Continue in a copy",
					icon: "fork",
					section: "chat",
					disabled: chat.busy,
					onPress: () => chat.fork.mutate(),
				},
				!!onCompare && {
					title: "Compare models",
					icon: "compare",
					section: "tools",
					onPress: onCompare,
				},
				{
					title: "Chat settings",
					icon: "sliders",
					section: "tools",
					onPress: onSettings,
				},
				!!id && {
					title: "Archive",
					icon: "archive",
					section: "end",
					disabled: chat.answering,
					onPress: () => void archive(),
				},
				!!id && {
					title: "Delete",
					icon: "trash",
					section: "end",
					destructive: true,
					disabled: chat.answering,
					onPress: () =>
						Alert.alert("Delete this conversation?", "This cannot be undone.", [
							{ text: "Cancel", style: "cancel" },
							{
								text: "Delete conversation",
								style: "destructive",
								onPress: () => remove.mutate({ params: { path: { id } } }),
							},
						]),
				},
			]}
		>
			<View
				style={{
					width: 44,
					height: 44,
					alignItems: "center",
					justifyContent: "center",
				}}
			>
				<Icon name="more" size={22} weight="medium" />
			</View>
		</Menu>
	);
}
