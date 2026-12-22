import { Text } from "react-native";

import { api } from "@/api/client";
import { drawsOne } from "@/api/images";
import { Composer } from "@/components/Composer";
import { ImageOptionChips } from "@/components/ImageOptions";
import {
	Chip,
	ChoiceChip,
	IconButton,
	MenuChip,
	styles,
} from "@/components/ui";
import { useAttachments } from "@/hooks/use-attachments";
import { attachmentLimit } from "@/lib/chat-files";
import { effortLabels, reasoningEfforts } from "@/lib/preferences";

import type { ChatSession } from "@/hooks/use-chat-session";
import type { ComponentRef, ReactNode, RefObject } from "react";
import type { TextInput } from "react-native";

function skillQuery(text: string) {
	return text.match(/(?:^|\s)@([\w-]*)$/)?.[1];
}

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
	const { abilities, settings } = chat;
	const library = api.useQuery("get", "/skills", {});
	const available = (library.data?.skills ?? []).filter(
		(skill) => skill.enabled,
	);
	const attach = useAttachments({
		room: attachmentLimit - chat.attachments.length,
		only: [
			...(abilities.vision || abilities.draws || abilities.readsDocuments
				? (["camera", "photos"] as const)
				: []),
			...(abilities.vision ||
			abilities.audio ||
			abilities.document ||
			abilities.readsDocuments
				? (["files"] as const)
				: []),
		],
		onAdd: (items) => chat.setAttachments((current) => [...current, ...items]),
	});
	const active = new Set(chat.skills.map((skill) => skill.id));
	const toggleSkill = (skill: (typeof available)[number]) =>
		chat.setSkills((current) =>
			current.some((entry) => entry.id === skill.id)
				? current.filter((entry) => entry.id !== skill.id)
				: [
						...current,
						{
							id: skill.id,
							name: skill.name,
							instructions: skill.instructions,
						},
					],
		);
	const mention = skillQuery(chat.prompt);
	const matches =
		mention === undefined
			? []
			: available
					.filter(
						(skill) =>
							!active.has(skill.id) &&
							skill.name.toLowerCase().includes(mention.toLowerCase()),
					)
					.slice(0, 6);
	const efforts = [
		"auto" as const,
		...(abilities.efforts.length
			? reasoningEfforts.filter(
					(effort) => effort !== "auto" && abilities.efforts.includes(effort),
				)
			: (["low", "medium", "high"] as const)),
	];
	const thinks = settings.reasoningEffort !== "auto" && abilities.reasoning;
	const searches = settings.webSearch && abilities.webSearch;
	const writes = !abilities.draws && !abilities.readsDocuments;
	const chips = [
		...matches.map((skill) => (
			<Chip
				key={`match-${skill.id}`}
				icon="skills"
				title={skill.name}
				accessibilityLabel={`Use skill ${skill.name}`}
				onPress={() => {
					toggleSkill(skill);
					chat.setPrompt((current) => current.replace(/@[\w-]*$/, ""));
				}}
			/>
		)),
		writes && searches && (
			<Chip
				key="web"
				icon="globe"
				title="Web search"
				accessibilityLabel="Turn off web search"
				selected
				onPress={() => chat.changeSettings({ webSearch: false })}
			/>
		),
		writes && thinks && (
			<ChoiceChip
				key="effort"
				label="Reasoning effort"
				icon="brain"
				value={settings.reasoningEffort}
				options={efforts}
				format={(value) => effortLabels[value]}
				selected
				onChange={(reasoningEffort) => chat.changeSettings({ reasoningEffort })}
			/>
		),
		writes && chat.fast && (
			<Chip
				key="fast"
				icon="bolt"
				title="Fast"
				accessibilityLabel="Turn off fast replies"
				selected
				onPress={() => chat.setFast(false)}
			/>
		),
		...chat.skills.map((skill) => (
			<Chip
				key={skill.id}
				icon="skills"
				title={skill.name}
				accessibilityLabel={`Remove skill ${skill.name}`}
				selected
				onPress={() =>
					chat.setSkills((current) =>
						current.filter((entry) => entry.id !== skill.id),
					)
				}
			/>
		)),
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
				writes &&
					abilities.webSearch && {
						title: "Search the web",
						icon: "globe",
						section: "turn",
						checked: settings.webSearch,
						onPress: () =>
							chat.changeSettings({ webSearch: !settings.webSearch }),
					},
				writes &&
					abilities.fast && {
						title: "Fast replies",
						subtitle: "Uses more of your allowance",
						icon: "bolt",
						section: "turn",
						checked: chat.fast,
						onPress: () => chat.setFast(!chat.fast),
					},
				...(writes && abilities.reasoning
					? efforts.map((effort) => ({
							title: effortLabels[effort],
							submenu: "Reasoning",
							submenuIcon: "brain" as const,
							section: "turn",
							checked: settings.reasoningEffort === effort,
							onPress: () => chat.changeSettings({ reasoningEffort: effort }),
						}))
					: []),
				...(writes
					? available.map((skill) => ({
							title: skill.name,
							subtitle: skill.description,
							submenu: "Skills",
							submenuIcon: "skills" as const,
							section: "turn",
							checked: active.has(skill.id),
							onPress: () => toggleSkill(skill),
						}))
					: []),
				writes &&
					!!onManageSkills && {
						title: available.length ? "Manage skills…" : "Create a skill…",
						submenu: "Skills",
						submenuIcon: "skills",
						section: "turn",
						icon: "sliders",
						onPress: onManageSkills,
					},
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

export { MenuChip };
