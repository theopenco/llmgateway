import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { pendingTool, toolLabel } from "@/api/tool-parts";
import { Button, Card, colors, Icon, styles } from "@/components/ui";
import { fonts, radius } from "@/lib/theme";

import type { ToolPart } from "@/api/tool-parts";
import type { IconName } from "@/components/ui";

const states: Partial<Record<ToolPart["state"], [string, IconName]>> = {
	"output-denied": ["Declined", "close"],
	"output-available": ["Completed", "check-circle"],
	"output-error": ["Could not confirm completion", "warning"],
};

function Payload({ value }: { value: unknown }) {
	return (
		<Text
			selectable
			style={{
				fontFamily: fonts.mono,
				fontSize: 12.5,
				lineHeight: 18,
				color: colors.text,
				backgroundColor: colors.surface,
				borderRadius: radius.small,
				overflow: "hidden",
				padding: 10,
			}}
		>
			{JSON.stringify(value, null, 2)}
		</Text>
	);
}

function ToolCall({
	part,
	busy,
	onAnswer,
}: {
	part: ToolPart;
	busy?: boolean;
	onAnswer?: (id: string, approved: boolean) => void;
}) {
	const pending = pendingTool(part);
	const [chosen, setChosen] = useState<boolean>();
	// A request opens itself for review and folds away once it is answered.
	const expanded = chosen ?? pending;
	const label = toolLabel(part);
	const [status, icon] = states[part.state] ?? ["Preparing request…", "timer"];
	return (
		<Card style={pending && { borderColor: colors.goldFill }}>
			<Pressable
				role="button"
				aria-label={`${expanded ? "Hide" : "Show"} details for ${label}`}
				aria-expanded={expanded}
				onPress={() => setChosen(!expanded)}
				style={[styles.row, { minHeight: 40 }]}
			>
				<Icon
					name={pending ? "connectors" : icon}
					size={20}
					color={part.state === "output-error" ? "error" : "gold"}
					weight="medium"
				/>
				<View style={{ flex: 1 }}>
					<Text style={styles.label}>{label}</Text>
					<Text style={styles.muted}>
						{pending ? "Needs your approval" : status}
					</Text>
				</View>
				<Icon
					name={expanded ? "chevron-down" : "chevron-right"}
					size={13}
					color="muted"
					weight="semibold"
				/>
			</Pressable>
			{part.errorText && (
				<Text selectable style={styles.muted}>
					{part.errorText}
				</Text>
			)}
			{expanded && (
				<>
					<Payload value={part.input} />
					{part.state === "output-available" && (
						<>
							<Text style={styles.eyebrow}>Result</Text>
							<Payload value={part.output} />
						</>
					)}
				</>
			)}
			{pending && onAnswer && (
				<>
					<Text style={styles.muted}>
						Review this request before it runs. Its result will be sent to the
						model.
					</Text>
					<View style={[styles.row, { gap: 8 }]}>
						<Button
							title="Decline"
							accessibilityLabel={`Decline ${label}`}
							secondary
							disabled={busy}
							style={{ flex: 1 }}
							onPress={() => onAnswer(part.toolCallId, false)}
						/>
						<Button
							title="Approve"
							accessibilityLabel={`Approve ${label}`}
							gold
							disabled={busy}
							style={{ flex: 1 }}
							onPress={() => onAnswer(part.toolCallId, true)}
						/>
					</View>
				</>
			)}
		</Card>
	);
}

export function ToolCalls({
	parts,
	busy,
	onAnswer,
}: {
	parts: ToolPart[];
	busy?: boolean;
	onAnswer?: (id: string, approved: boolean) => void;
}) {
	return parts.map((part) => (
		<ToolCall
			key={part.toolCallId}
			part={part}
			busy={busy}
			onAnswer={onAnswer}
		/>
	));
}
