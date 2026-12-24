import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, Text, View } from "react-native";

import { api, client, queryClient } from "@/api/client";
import { readableMessage } from "@/api/errors";
import { addKnowledgeFile } from "@/api/knowledge";
import { ProjectForm } from "@/components/ProjectForm";
import { toast } from "@/components/Toast";
import {
	Button,
	Card,
	ErrorNotice,
	Field,
	Icon,
	IconButton,
	ListRow,
	ListSection,
	Loading,
	Screen,
	SectionTitle,
	Sheet,
	styles,
} from "@/components/ui";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { relativeDate } from "@/lib/chat-dates";
import { pickKnowledgeFile } from "@/lib/knowledge-files";

import { MAX_KNOWLEDGE_PDF_SIZE_LABEL } from "@llmgateway/shared/knowledge-files";

import type { ProjectDraft } from "@/components/ProjectForm";

const fileStates: Record<string, string> = {
	processing: "Reading",
	ready: "Ready",
	error: "Could not be read",
};

export function ProjectDetail({
	id,
	billingProjectId,
	onChat,
	onNewChat,
}: {
	id: string;
	billingProjectId: string;
	onChat: (chatId: string) => void;
	onNewChat: () => void;
}) {
	const params = { path: { id } };
	const detail = api.useQuery(
		"get",
		"/chat-projects/{id}",
		{ params },
		{
			refetchInterval: (query) =>
				query.state.data?.files.some((file) => file.status === "processing")
					? 3000
					: false,
		},
	);
	const memories = api.useQuery("get", "/chat-projects/{id}/memories", {
		params,
	});
	const chats = api.useQuery("get", "/chats", {
		params: { query: { projectId: id } },
	});
	const [editing, setEditing] = useState<ProjectDraft>();
	const [memory, setMemory] = useState<{ id?: string; content: string }>();
	const refreshFiles = async () => {
		await queryClient.invalidateQueries({
			queryKey: ["get", "/chat-projects/{id}"],
		});
		await queryClient.invalidateQueries({
			queryKey: ["get", "/chat-projects"],
		});
	};
	const refreshMemories = () =>
		queryClient.invalidateQueries({
			queryKey: ["get", "/chat-projects/{id}/memories"],
		});
	const upload = useMutation({
		mutationFn: async () => {
			const file = await pickKnowledgeFile();
			if (!file) {
				return;
			}
			await addKnowledgeFile({
				projectId: id,
				billingProjectId,
				file,
				listed: detail.data?.files.map((entry) => entry.id) ?? [],
			});
			toast(`Added ${file.name}`, "document");
		},
		onSettled: refreshFiles,
	});
	const deleteFile = api.useMutation(
		"delete",
		"/chat-projects/{id}/files/{fileId}",
		{ onSuccess: refreshFiles },
	);
	const saveMemory = useMutation({
		mutationFn: async (entry: { id?: string; content: string }) => {
			const body = { content: entry.content.trim() };
			if (entry.id) {
				await client.PATCH("/chat-projects/{id}/memories/{memoryId}", {
					params: { path: { id, memoryId: entry.id } },
					body,
				});
			} else {
				await client.POST("/chat-projects/{id}/memories", { params, body });
			}
			setMemory(undefined);
			await refreshMemories();
		},
	});
	const openMemory = (entry: { id?: string; content: string }) => {
		saveMemory.reset();
		setMemory(entry);
	};
	const deleteMemory = api.useMutation(
		"delete",
		"/chat-projects/{id}/memories/{memoryId}",
		{ onSuccess: refreshMemories },
	);
	const project = detail.data?.project;
	const headerActions = useHeaderActions(
		project && (
			<IconButton
				name="edit"
				iconSize={20}
				accessibilityLabel="Edit project"
				onPress={() =>
					setEditing({
						id,
						name: project.name,
						description: project.description,
						instructions: project.instructions,
					})
				}
			/>
		),
		[project],
	);
	return (
		<Screen>
			{headerActions}
			<View style={{ gap: 6 }}>
				<Text role="heading" style={styles.display}>
					{project?.name ?? "Project"}
				</Text>
				{!!project?.description && (
					<Text style={[styles.muted, { fontSize: 16, lineHeight: 23 }]}>
						{project.description}
					</Text>
				)}
			</View>
			{detail.isPending && <Loading />}
			<ErrorNotice
				error={detail.error ?? memories.error ?? chats.error}
				onRetry={() => {
					void detail.refetch();
					void memories.refetch();
					void chats.refetch();
				}}
			/>
			<Button
				title="Start a conversation"
				accessibilityLabel="Start project conversation"
				icon="new-chat"
				gold
				onPress={onNewChat}
			/>
			{!!project?.instructions && (
				<Card>
					<Text style={styles.eyebrow}>Instructions</Text>
					<Text numberOfLines={8} style={styles.body}>
						{project.instructions}
					</Text>
				</Card>
			)}
			{!!chats.data?.chats.length && (
				<ListSection title="Conversations">
					{chats.data.chats.map((chat) => (
						<ListRow
							key={chat.id}
							icon="chat"
							title={chat.title}
							subtitle={relativeDate(chat.updatedAt)}
							onPress={() => onChat(chat.id)}
						/>
					))}
				</ListSection>
			)}
			<View style={{ gap: 10 }}>
				<SectionTitle
					title="Knowledge"
					action={
						<Button
							title="Add file"
							accessibilityLabel="Add knowledge file"
							icon="plus"
							secondary
							compact
							busy={upload.isPending}
							onPress={() => upload.mutate()}
						/>
					}
				/>
				<ErrorNotice error={upload.error ?? deleteFile.error} />
				{detail.data?.files.length ? (
					<ListSection>
						{detail.data.files.map((file) => (
							<ListRow
								key={file.id}
								icon="document"
								title={file.name}
								subtitle={
									file.error
										? readableMessage(file.error)
										: `${fileStates[file.status] ?? file.status} · ${file.chunkCount} ${file.chunkCount === 1 ? "excerpt" : "excerpts"}`
								}
								trailing={
									<IconButton
										name="trash"
										size={38}
										iconSize={17}
										color="muted"
										accessibilityLabel={`Remove ${file.name}`}
										disabled={deleteFile.isPending}
										onPress={() =>
											Alert.alert("Remove this file?", file.name, [
												{ text: "Cancel", style: "cancel" },
												{
													text: "Remove",
													style: "destructive",
													onPress: () =>
														deleteFile.mutate({
															params: { path: { id, fileId: file.id } },
														}),
												},
											])
										}
									/>
								}
							/>
						))}
					</ListSection>
				) : (
					<Text style={styles.muted}>
						Add PDFs up to {MAX_KNOWLEDGE_PDF_SIZE_LABEL}, or spreadsheets,
						text, and code up to 10 MB, and every conversation here can draw on
						them.
					</Text>
				)}
			</View>
			<View style={{ gap: 10 }}>
				<SectionTitle
					title="Memory"
					action={
						<Button
							title="Add"
							accessibilityLabel="Add memory"
							icon="plus"
							secondary
							compact
							onPress={() => openMemory({ content: "" })}
						/>
					}
				/>
				<ErrorNotice error={deleteMemory.error} />
				{memories.data?.memories.length ? (
					<ListSection>
						{memories.data.memories.map((item) => (
							<ListRow
								key={item.id}
								leading={<Icon name="brain" size={18} color="gold" />}
								title={item.content}
								accessibilityLabel={`Edit memory: ${item.content}`}
								subtitle={
									item.source === "auto"
										? "Learned from a conversation"
										: undefined
								}
								chevron={false}
								onPress={() =>
									openMemory({ id: item.id, content: item.content })
								}
							/>
						))}
					</ListSection>
				) : (
					<Text style={styles.muted}>
						Facts carry across conversations here. Add them yourself, or let the
						assistant learn as you chat.
					</Text>
				)}
			</View>
			<ProjectForm
				project={editing}
				organizationId=""
				onClose={() => setEditing(undefined)}
			/>
			<Sheet
				visible={!!memory}
				title={memory?.id ? "Edit memory" : "New memory"}
				closeLabel="Cancel"
				closeDisabled={saveMemory.isPending}
				onClose={() => setMemory(undefined)}
			>
				<Field
					label="Memory"
					placeholder="We prefer metric units"
					value={memory?.content ?? ""}
					onChangeText={(content) =>
						setMemory((current) => current && { ...current, content })
					}
					multiline
					autoFocus
					maxLength={1000}
					style={{ minHeight: 120 }}
				/>
				<ErrorNotice error={saveMemory.error} />
				<Button
					title={memory?.id ? "Update memory" : "Add memory"}
					disabled={!memory?.content.trim()}
					busy={saveMemory.isPending}
					onPress={() => memory && saveMemory.mutate(memory)}
				/>
				{!!memory?.id && (
					<Button
						title="Delete memory"
						icon="trash"
						destructive
						disabled={saveMemory.isPending}
						onPress={() => {
							const memoryId = memory.id;
							Alert.alert("Delete memory?", memory.content, [
								{ text: "Cancel", style: "cancel" },
								{
									text: "Delete",
									style: "destructive",
									onPress: () => {
										if (memoryId) {
											setMemory(undefined);
											deleteMemory.mutate({
												params: { path: { id, memoryId } },
											});
										}
									},
								},
							]);
						}}
					/>
				)}
			</Sheet>
		</Screen>
	);
}
