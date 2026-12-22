import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text } from "react-native";

import { client } from "@/api/client";
import { ensureGatewayKey } from "@/api/gateway-key";
import { Thinking } from "@/components/Thinking";
import { Button, ErrorNotice, Field, Sheet, styles } from "@/components/ui";

import type { SkillDraft } from "@/lib/skill-file";

/** Turns a description into a skill draft to review. */
export function GenerateSkill({
	visible,
	projectId,
	onGenerated,
	onCancel,
}: {
	visible: boolean;
	projectId: string;
	onGenerated: (skill: SkillDraft) => void;
	onCancel: () => void;
}) {
	const [prompt, setPrompt] = useState("");
	const requestRef = useRef<AbortController | null>(null);
	useEffect(() => () => requestRef.current?.abort(), []);
	const generate = useMutation({
		mutationFn: async () => {
			const controller = new AbortController();
			requestRef.current = controller;
			const timeout = setTimeout(() => controller.abort(), 125_000);
			try {
				const token = await ensureGatewayKey(projectId);
				const { data } = await client.POST("/skills/generate", {
					body: { prompt: prompt.trim() },
					headers: { "x-llmgateway-key": token },
					signal: controller.signal,
				});
				if (!data) {
					throw new Error(
						"The skill draft was not returned. Please try again.",
					);
				}
				if (!controller.signal.aborted) {
					setPrompt("");
					onGenerated(data.skill);
				}
			} finally {
				clearTimeout(timeout);
			}
		},
	});
	return (
		<Sheet
			visible={visible}
			title="Describe a skill"
			closeLabel="Cancel generation"
			onClose={() => {
				requestRef.current?.abort();
				generate.reset();
				onCancel();
			}}
			footer={
				<Button
					title="Write a draft"
					icon="sparkles"
					gold
					busy={generate.isPending}
					disabled={!prompt.trim()}
					onPress={() => generate.mutate()}
				/>
			}
		>
			<Text style={styles.muted}>
				Say how you want the assistant to work. You can review and edit the
				draft before saving it.
			</Text>
			<Field
				label="What should this skill do?"
				placeholder="Review my emails for tone and keep them under five sentences"
				value={prompt}
				onChangeText={setPrompt}
				multiline
				autoFocus
				editable={!generate.isPending}
				style={{ minHeight: 150 }}
			/>
			{generate.isPending && <Thinking label="Writing the draft" />}
			<ErrorNotice error={generate.error} />
		</Sheet>
	);
}
