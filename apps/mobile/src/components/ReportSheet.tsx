import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Pressable, Text } from "react-native";

import { api } from "@/api/client";
import { reportReasons, sendReport, supportEmail } from "@/api/reports";
import { toast } from "@/components/Toast";
import {
	Button,
	colors,
	ErrorNotice,
	Field,
	Icon,
	ListSection,
	Sheet,
	styles,
	SwitchRow,
} from "@/components/ui";
import { useModels } from "@/hooks/use-models";
import { findModel } from "@/lib/models";
import { blockPerson, hideItem } from "@/lib/safety";

import type { ReportReason, ReportSubject } from "@/api/reports";

interface Draft {
	reason?: ReportReason;
	note: string;
	includeContent: boolean;
	block: boolean;
}

const blank: Draft = { note: "", includeContent: true, block: true };

/** Tells our team about content or a person, and hides them on request. */
export function ReportSheet({
	subject,
	onClose,
	onHidden,
}: {
	/** What is being reported, or undefined while closed. */
	subject?: ReportSubject;
	onClose: () => void;
	onHidden?: () => void;
}) {
	const user = api.useQuery("get", "/user/me", {});
	const models = useModels();
	const [draft, setDraft] = useState(blank);
	const { reason, note, includeContent, block } = draft;
	const change = (next: Partial<Draft>) =>
		setDraft((current) => ({ ...current, ...next }));
	const send = useMutation({
		mutationFn: async (reported: ReportSubject) => {
			if (!reason) {
				throw new Error("Choose a reason first.");
			}
			await sendReport({
				subject: reported,
				reason,
				note,
				includeContent,
				email: user.data?.user.email,
			});
		},
		onSuccess: (_data, reported) => {
			close();
			if (block) {
				if (reported.username) {
					blockPerson(reported.username);
				} else {
					hideItem(reported.reference);
				}
				onHidden?.();
			}
			toast("Report sent. Thank you.");
		},
	});
	const email = useMutation({
		mutationFn: (reported: ReportSubject) =>
			Linking.openURL(
				`mailto:${supportEmail}?subject=${encodeURIComponent("Report from The Lounge for iOS")}&body=${encodeURIComponent(`${reported.name}\n${reported.reference}\n\n${note}`)}`,
			),
	});
	const close = () => {
		setDraft(blank);
		send.reset();
		email.reset();
		onClose();
	};
	return (
		<Sheet
			visible={!!subject}
			title={subject?.kind === "person" ? "Report this person" : "Report this"}
			subtitle={
				subject &&
				(findModel(models.data?.models, subject.name)?.name ?? subject.name)
			}
			closeDisabled={send.isPending}
			onClose={close}
			footer={
				<>
					<ErrorNotice error={send.error ?? email.error} />
					{!!send.error && (
						<Button
							title="Email the team instead"
							icon="mail"
							secondary
							onPress={() => subject && email.mutate(subject)}
						/>
					)}
					<Button
						title="Send report"
						busy={send.isPending}
						disabled={!reason}
						onPress={() => subject && send.mutate(subject)}
					/>
				</>
			}
		>
			<Text style={styles.muted}>
				Our trust and safety team reviews every report and acts on content and
				accounts that break our Terms of Use.
			</Text>
			<ListSection title="What is wrong?">
				{reportReasons.map((entry) => (
					<Pressable
						key={entry.id}
						role="radio"
						aria-label={entry.label}
						accessibilityState={{ checked: reason === entry.id }}
						onPress={() => change({ reason: entry.id })}
						style={({ pressed }) => ({
							flexDirection: "row",
							alignItems: "center",
							minHeight: 48,
							paddingHorizontal: 16,
							gap: 12,
							backgroundColor: pressed ? colors.surface : "transparent",
						})}
					>
						<Text style={[styles.body, { flex: 1 }]}>{entry.label}</Text>
						{reason === entry.id && (
							<Icon name="check" size={18} color="gold" weight="bold" />
						)}
					</Pressable>
				))}
			</ListSection>
			<Field
				label="Add details (optional)"
				value={note}
				onChangeText={(value) => change({ note: value })}
				maxLength={500}
				multiline
				style={{ minHeight: 88 }}
			/>
			<ListSection>
				{!!subject?.excerpt && (
					<SwitchRow
						title="Include the content"
						subtitle="Helps the team understand what happened."
						value={includeContent}
						onValueChange={(value) => change({ includeContent: value })}
					/>
				)}
				<SwitchRow
					title={
						subject?.username ? `Block @${subject.username}` : "Hide it for me"
					}
					subtitle={
						subject?.username
							? "You will no longer see this person in The Lounge."
							: "You will no longer see it on this device."
					}
					value={block}
					onValueChange={(value) => change({ block: value })}
				/>
			</ListSection>
		</Sheet>
	);
}
