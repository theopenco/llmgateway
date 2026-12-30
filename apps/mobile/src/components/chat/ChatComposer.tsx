import { Text } from "react-native";

import { drawsOne } from "@/api/images";
import { Composer } from "@/components/Composer";
import { ImageOptionChips } from "@/components/ImageOptions";
import { ErrorNotice, IconButton, styles } from "@/components/ui";
import { useAttachments } from "@/hooks/use-attachments";
import { useTurnOptions } from "@/hooks/use-turn-options";
import { attachmentLimit } from "@/lib/chat-files";

import type { ChatSession } from "@/hooks/use-chat-session";
import type { ComponentRef, ReactNode, RefObject } from "react";
import type { TextInput } from "react-native";

export function ChatComposer({
	chat,
	inputRef,
	notice,
	onDictate,
	onVoice,
	onManageSkills,
	onHeight,
	onFocusChange,
}: {
	chat: ChatSession;
	inputRef: RefObject<ComponentRef<typeof TextInput> | null>;
	notice?: ReactNode;
	onDictate: () => void;
	onVoice?: () => void;
	onManageSkills?: () => void;
	onHeight: (height: number) => void;
	onFocusChange: (focused: boolean) => void;
}) {
	const { abilities } = chat;
	const turn = useTurnOptions(chat, onManageSkills);
	const attach = useAttachments({
		room: attachmentLimit - chat.attachments.length,
		takes: {
			pictures: abilities.vision || abilities.draws || abilities.readsDocuments,
			audio: abilities.audio,
			documents: abilities.document || abilities.readsDocuments,
		},
		onAdd: (items) => chat.setAttachments((current) => [...current, ...items]),
	});
	const writes = !abilities.draws && !abilities.readsDocuments;
	const chips = [
		...(writes ? turn.chips : []),
		abilities.draws && (
			<ImageOptionChips
				key="image"
				value={chat.drawing}
				onChange={chat.setImageSettings}
				count={chat.imageCount}
				onCountChange={chat.setImageCount}
				single={drawsOne(chat.drawing)}
				hasReferences={chat.attachments.length > 0}
			/>
		),
	].filter(Boolean);
	const empty = !chat.prompt.trim() && !chat.attachments.length;
	return (
		<Composer
			inputRef={inputRef}
			label="Message"
			placeholder={
				abilities.draws
					? "Describe a picture"
					: chat.temporary
						? "Ask off the record"
						: "Ask anything"
			}
			hideInput={abilities.readsDocuments}
			value={chat.prompt}
			onChangeText={chat.setPrompt}
			attachments={chat.attachments}
			onRemoveAttachment={(id) =>
				chat.setAttachments((current) =>
					current.filter((file) => file.id !== id),
				)
			}
			notice={
				<>
					{notice}
					<ErrorNotice error={attach.error} />
					{abilities.readsDocuments && (
						<Text style={[styles.muted, { textAlign: "center" }]}>
							Add a picture or PDF to read its text.
						</Text>
					)}
				</>
			}
			options={chips.length ? chips : undefined}
			menuBusy={attach.busy || chat.answering}
			menu={[
				...attach.actions,
				!attach.actions.length && {
					title: "This model reads text only",
					section: "attach",
					disabled: true,
					onPress: () => undefined,
				},
				...(writes ? turn.menu : []),
			]}
			accessory={
				!abilities.readsDocuments && (
					<IconButton
						name="mic"
						size={42}
						iconSize={21}
						accessibilityLabel="Dictate message"
						disabled={chat.answering}
						onPress={onDictate}
					/>
				)
			}
			working={chat.answering}
			onStop={chat.stop}
			onSend={() => chat.send.mutate({ kind: "send" })}
			canSend={
				!empty &&
				!chat.hasPendingTools &&
				!chat.unsavedReply &&
				!chat.fork.isPending &&
				chat.ready &&
				!(abilities.readsDocuments && !chat.attachments.length)
			}
			idleAction={
				empty && onVoice ? (
					<IconButton
						name="waveform"
						variant="filled"
						size={42}
						iconSize={20}
						accessibilityLabel="Start voice conversation"
						onPress={onVoice}
					/>
				) : undefined
			}
			onHeight={onHeight}
			onFocusChange={onFocusChange}
		/>
	);
}
