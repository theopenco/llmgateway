import { useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";

import { api } from "@/api/client";
import { ProjectForm, refreshProjects } from "@/components/ProjectForm";
import {
	Button,
	Card,
	EmptyState,
	ErrorNotice,
	Icon,
	Loading,
	Menu,
	Screen,
	styles,
} from "@/components/ui";

import type { ProjectDraft } from "@/components/ProjectForm";

const blank: ProjectDraft = { name: "", description: "", instructions: "" };

function count(amount: number, noun: string) {
	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

export function Projects({
	organizationId,
	onProject,
}: {
	organizationId: string;
	onProject: (id: string) => void;
}) {
	const [editing, setEditing] = useState<ProjectDraft>();
	const projects = api.useQuery("get", "/chat-projects", {
		params: { query: { organizationId } },
	});
	const remove = api.useMutation("delete", "/chat-projects/{id}", {
		onSuccess: refreshProjects,
	});
	const list = projects.data?.projects;
	return (
		<Screen>
			<Text style={styles.muted}>
				Keep the files, instructions, and memories behind related conversations
				in one place.
			</Text>
			<ErrorNotice
				error={projects.error ?? remove.error}
				onRetry={projects.isError ? () => void projects.refetch() : undefined}
			/>
			{projects.isPending && <Loading />}
			{list?.map((project) => (
				<Card key={project.id} style={{ padding: 0, gap: 0 }}>
					<View style={{ flexDirection: "row" }}>
						<Pressable
							role="button"
							aria-label={`Open ${project.name}`}
							onPress={() => onProject(project.id)}
							style={({ pressed }) => ({
								flex: 1,
								gap: 5,
								padding: 16,
								paddingRight: 0,
								opacity: pressed ? 0.6 : 1,
							})}
						>
							<View style={[styles.row, { gap: 9 }]}>
								<Icon name="folder" size={18} color="gold" weight="medium" />
								<Text style={[styles.heading, { flex: 1 }]}>
									{project.name}
								</Text>
							</View>
							{!!project.description && (
								<Text numberOfLines={2} style={styles.muted}>
									{project.description}
								</Text>
							)}
							<Text style={styles.caption}>
								{count(project.chatCount, "conversation")} ·{" "}
								{count(project.fileCount, "file")}
							</Text>
						</Pressable>
						<Menu
							label={`Options for ${project.name}`}
							actions={[
								{
									title: "Edit",
									icon: "edit",
									onPress: () =>
										setEditing({
											id: project.id,
											name: project.name,
											description: project.description,
											instructions: project.instructions,
										}),
								},
								{
									title: "Delete",
									icon: "trash",
									destructive: true,
									onPress: () =>
										Alert.alert(
											"Delete project?",
											"This removes its files and memories. Its conversations are kept without the project.",
											[
												{ text: "Cancel", style: "cancel" },
												{
													text: "Delete",
													style: "destructive",
													onPress: () =>
														remove.mutate({
															params: { path: { id: project.id } },
														}),
												},
											],
										),
								},
							]}
						>
							<View
								style={{
									width: 50,
									height: 52,
									alignItems: "center",
									justifyContent: "center",
								}}
							>
								<Icon name="more" size={18} color="muted" />
							</View>
						</Menu>
					</View>
				</Card>
			))}
			{list?.length === 0 && (
				<EmptyState
					icon="folder"
					title="Give your work a home"
					message="A project remembers what matters, so you never explain the background twice."
				/>
			)}
			{!!list && (
				<Button
					title="Create project"
					icon="plus"
					gold={list.length === 0}
					secondary={list.length > 0}
					onPress={() => setEditing(blank)}
				/>
			)}
			<ProjectForm
				project={editing}
				organizationId={organizationId}
				onClose={() => setEditing(undefined)}
				onSaved={(id) => {
					if (!editing?.id) {
						onProject(id);
					}
				}}
			/>
		</Screen>
	);
}
