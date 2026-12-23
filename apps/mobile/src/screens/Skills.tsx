import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, Text, View } from "react-native";

import { api, queryClient } from "@/api/client";
import { GenerateSkill } from "@/components/GenerateSkill";
import { ReportSheet } from "@/components/ReportSheet";
import { toast } from "@/components/Toast";
import {
	Button,
	Card,
	Chip,
	EmptyState,
	ErrorNotice,
	Field,
	Icon,
	IconButton,
	Loading,
	Menu,
	Screen,
	Sheet,
	styles,
	Toggle,
} from "@/components/ui";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { pickSkill } from "@/lib/skill-file";
import { createUuid } from "@/lib/uuid";

import type { ActiveSkill } from "@/api/chat-context";
import type { SkillDraft } from "@/lib/skill-file";

const blank: SkillDraft = { name: "", description: "", instructions: "" };

export function Skills({
	projectId,
	onUse,
}: {
	projectId: string;
	/** Starts a chat with the skill ready. */
	onUse: (skill: ActiveSkill) => void;
}) {
	const list = api.useQuery("get", "/skills", {});
	const [editing, setEditing] = useState<{
		id?: string;
		/** Names a draft that AI wrote in a report. */
		written?: string;
		draft: SkillDraft;
	}>();
	const [generating, setGenerating] = useState(false);
	const [reporting, setReporting] = useState(false);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["get", "/skills"] });
	const saved = () => {
		setEditing(undefined);
		toast("Skill saved");
		void refresh();
	};
	const create = api.useMutation("post", "/skills", { onSuccess: saved });
	const update = api.useMutation("patch", "/skills/{id}", {
		onSuccess: refresh,
	});
	const remove = api.useMutation("delete", "/skills/{id}", {
		onSuccess: refresh,
	});
	const load = useMutation({
		mutationFn: pickSkill,
		onSuccess: (draft) => {
			if (draft) {
				edit(draft);
			}
		},
	});
	const edit = (draft: SkillDraft, id?: string, written?: string) => {
		create.reset();
		update.reset();
		setEditing({ id, draft, written });
	};
	const change = (next: Partial<SkillDraft>) =>
		setEditing(
			(current) =>
				current && { ...current, draft: { ...current.draft, ...next } },
		);
	const add = [
		{
			title: "Describe it to AI",
			icon: "sparkles",
			onPress: () => setGenerating(true),
		},
		{ title: "Write it yourself", icon: "edit", onPress: () => edit(blank) },
		{
			title: "Import a .md file",
			icon: "document",
			onPress: () => load.mutate(),
		},
	] as const;
	const headerActions = useHeaderActions(
		<Menu label="Add a skill" actions={[...add]}>
			<View
				style={{
					width: 44,
					height: 44,
					alignItems: "center",
					justifyContent: "center",
				}}
			>
				<Icon name="plus" size={22} weight="medium" />
			</View>
		</Menu>,
		[],
	);
	const skills = list.data?.skills;
	const draft = editing?.draft ?? blank;
	return (
		<Screen>
			{headerActions}
			<Text style={styles.muted}>
				Reusable instructions for your conversations. Turn one on to have it
				ready in every chat, or type @ in a message to pick one.
			</Text>
			<ErrorNotice
				error={list.error ?? remove.error ?? load.error}
				onRetry={list.isError ? () => void list.refetch() : undefined}
			/>
			{!editing && <ErrorNotice error={update.error} />}
			{list.isPending && <Loading />}
			{skills?.map((skill) => (
				<Card key={skill.id} style={{ gap: 6 }}>
					<View style={[styles.row, { gap: 10 }]}>
						<Text style={[styles.heading, { flex: 1 }]}>{skill.name}</Text>
						<Toggle
							accessibilityLabel={`Enable ${skill.name}`}
							value={skill.enabled}
							disabled={update.isPending}
							onValueChange={(enabled) =>
								update.mutate({
									params: { path: { id: skill.id } },
									body: { enabled },
								})
							}
						/>
					</View>
					{!!skill.description && (
						<Text numberOfLines={3} style={styles.muted}>
							{skill.description}
						</Text>
					)}
					<View style={[styles.row, { gap: 0, marginLeft: -12 }]}>
						<IconButton
							name="edit"
							iconSize={18}
							accessibilityLabel={`Edit ${skill.name}`}
							onPress={() =>
								edit(
									{
										name: skill.name,
										description: skill.description,
										instructions: skill.instructions,
									},
									skill.id,
								)
							}
						/>
						<IconButton
							name="trash"
							iconSize={18}
							color="muted"
							accessibilityLabel={`Delete ${skill.name}`}
							onPress={() =>
								Alert.alert("Delete skill?", skill.name, [
									{ text: "Cancel", style: "cancel" },
									{
										text: "Delete",
										style: "destructive",
										onPress: () =>
											remove.mutate({ params: { path: { id: skill.id } } }),
									},
								])
							}
						/>
						{skill.enabled && (
							<View style={{ flex: 1, alignItems: "flex-end" }}>
								<Chip
									icon="chat"
									title="Use in chat"
									accessibilityLabel={`Use ${skill.name} in chat`}
									onPress={() =>
										onUse({
											id: skill.id,
											name: skill.name,
											instructions: skill.instructions,
										})
									}
								/>
							</View>
						)}
					</View>
				</Card>
			))}
			{skills?.length === 0 && (
				<EmptyState
					icon="skills"
					title="Teach it once"
					message="A skill keeps instructions you would otherwise repeat, like a tone of voice or a checklist."
				/>
			)}
			{!!skills && (
				<View style={{ gap: 10 }}>
					<Button
						title="Describe a skill to AI"
						icon="sparkles"
						gold
						onPress={() => setGenerating(true)}
					/>
					<Button
						title="Write a skill"
						icon="edit"
						secondary
						onPress={() => edit(blank)}
					/>
				</View>
			)}
			<GenerateSkill
				visible={generating}
				projectId={projectId}
				onCancel={() => setGenerating(false)}
				onGenerated={(skill) => {
					setGenerating(false);
					edit(skill, undefined, createUuid());
				}}
			/>
			<Sheet
				visible={!!editing}
				title={editing?.id ? "Edit skill" : "New skill"}
				closeLabel="Cancel"
				closeDisabled={create.isPending || update.isPending}
				onClose={() => setEditing(undefined)}
				actions={
					!!editing?.written && (
						<IconButton
							name="flag"
							iconSize={18}
							color="muted"
							accessibilityLabel="Report this draft"
							disabled={create.isPending}
							onPress={() => setReporting(true)}
						/>
					)
				}
				footer={
					<Button
						title="Save skill"
						busy={create.isPending || update.isPending}
						disabled={!draft.name.trim() || !draft.instructions.trim()}
						onPress={() => {
							const body = {
								name: draft.name.trim(),
								description: draft.description.trim(),
								instructions: draft.instructions.trim(),
							};
							if (editing?.id) {
								update.mutate(
									{ params: { path: { id: editing.id } }, body },
									{ onSuccess: saved },
								);
							} else {
								create.mutate({ body: { ...body, enabled: true } });
							}
						}}
					/>
				}
			>
				<Field
					label="Skill name"
					placeholder="brand-voice"
					value={draft.name}
					onChangeText={(name) => change({ name })}
					maxLength={100}
				/>
				<Field
					label="Description"
					placeholder="When to use this skill"
					value={draft.description}
					onChangeText={(description) => change({ description })}
					maxLength={2000}
				/>
				<Field
					label="Instructions"
					placeholder="What the assistant should do, in your own words"
					value={draft.instructions}
					onChangeText={(instructions) => change({ instructions })}
					multiline
					style={{ minHeight: 220 }}
				/>
				<ErrorNotice error={create.error ?? update.error} />
				<ReportSheet
					subject={
						reporting && editing?.written
							? {
									kind: "skill",
									name: "AI skill draft",
									reference: `skill:${editing.written}`,
									excerpt: [
										draft.name,
										draft.description,
										draft.instructions,
									].join("\n\n"),
								}
							: undefined
					}
					onClose={() => setReporting(false)}
					onHidden={() => setEditing(undefined)}
				/>
			</Sheet>
		</Screen>
	);
}
