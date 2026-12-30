import { useState } from "react";
import { Text } from "react-native";

import { api, queryClient } from "@/api/client";
import { toast } from "@/components/Toast";
import { Button, ErrorNotice, Field, Sheet, styles } from "@/components/ui";

export interface ProjectDraft {
	id?: string;
	name: string;
	description: string;
	instructions: string;
}

export async function refreshProjects() {
	for (const path of [
		"/chat-projects",
		"/chat-projects/{id}",
		"/chats",
		"/chats/{id}",
		"/chats/search",
	]) {
		await queryClient.invalidateQueries({ queryKey: ["get", path] });
	}
}

function Fields({
	project,
	organizationId,
	onSaved,
}: {
	project: ProjectDraft;
	organizationId: string;
	onSaved: (id: string) => void;
}) {
	const [draft, setDraft] = useState(project);
	const saved = (id: string) => {
		toast(project.id ? "Project saved" : "Project created");
		void refreshProjects();
		onSaved(id);
	};
	const create = api.useMutation("post", "/chat-projects", {
		onSuccess: (data) => saved(data.project.id),
	});
	const update = api.useMutation("patch", "/chat-projects/{id}", {
		onSuccess: (data) => saved(data.project.id),
	});
	const body = {
		name: draft.name.trim(),
		description: draft.description.trim(),
		instructions: draft.instructions.trim(),
	};
	return (
		<>
			<Text style={styles.muted}>
				Files, instructions, and memories in a project are shared by all of its
				conversations.
			</Text>
			<Field
				label="Project name"
				placeholder="Kitchen renovation"
				value={draft.name}
				onChangeText={(name) => setDraft({ ...draft, name })}
				maxLength={100}
			/>
			<Field
				label="Description"
				placeholder="What this project is about"
				value={draft.description}
				onChangeText={(description) => setDraft({ ...draft, description })}
				maxLength={2000}
			/>
			<Field
				label="Project instructions"
				placeholder="How the assistant should help in every conversation here"
				value={draft.instructions}
				onChangeText={(instructions) => setDraft({ ...draft, instructions })}
				maxLength={20000}
				multiline
				style={{ minHeight: 140 }}
			/>
			<ErrorNotice error={create.error ?? update.error} />
			<Button
				title={project.id ? "Save project" : "Create project"}
				disabled={!body.name}
				busy={create.isPending || update.isPending}
				onPress={() =>
					project.id
						? update.mutate({ params: { path: { id: project.id } }, body })
						: create.mutate({ body: { ...body, organizationId } })
				}
			/>
		</>
	);
}

export function ProjectForm({
	project,
	organizationId,
	onClose,
	onSaved,
}: {
	/** The project being written, or undefined while closed. */
	project?: ProjectDraft;
	organizationId: string;
	onClose: () => void;
	onSaved?: (id: string) => void;
}) {
	return (
		<Sheet
			visible={!!project}
			title={project?.id ? "Edit project" : "New project"}
			onClose={onClose}
			closeLabel="Cancel"
		>
			{project && (
				<Fields
					project={project}
					organizationId={organizationId}
					onSaved={(id) => {
						onClose();
						onSaved?.(id);
					}}
				/>
			)}
		</Sheet>
	);
}
