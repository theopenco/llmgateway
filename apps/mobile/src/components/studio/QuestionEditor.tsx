import { Text, View } from "react-native";

import {
	Button,
	Card,
	Field,
	IconButton,
	Segmented,
	Sheet,
	styles,
} from "@/components/ui";

import {
	convertDecisionQuestion,
	DECISION_QUESTION_TYPE_LABELS,
	MAX_DECISION_CHOICES,
	MAX_DECISION_LEVELS,
} from "@llmgateway/shared/decision-studio";

import type {
	DecisionQuestion,
	DecisionQuestionType,
} from "@llmgateway/shared/decision-studio";

const types = Object.entries(DECISION_QUESTION_TYPE_LABELS).map(
	([value, { label }]) => ({ value: value as DecisionQuestionType, label }),
);

interface Entry {
	name: string;
	description?: string;
}

/** The answers a question can have: options to pick or levels to rate. */
function Entries({
	noun,
	entries,
	max,
	onChange,
}: {
	noun: "option" | "level";
	entries: Entry[];
	max: number;
	onChange: (entries: Entry[]) => void;
}) {
	const change = (index: number, entry: Partial<Entry>) =>
		onChange(
			entries.map((item, at) => (at === index ? { ...item, ...entry } : item)),
		);
	return (
		<View style={{ gap: 12 }}>
			<View>
				<Text role="heading" style={styles.heading}>
					{noun === "option" ? "Options" : "Levels"}
				</Text>
				{noun === "level" && (
					<Text style={styles.muted}>From the lowest to the highest.</Text>
				)}
			</View>
			{entries.map((entry, index) => {
				const label = `${noun === "option" ? "Option" : "Level"} ${index + 1}`;
				return (
					<Card key={index}>
						<View style={[styles.row, { alignItems: "flex-end", gap: 4 }]}>
							<View style={{ flex: 1 }}>
								<Field
									label={label}
									value={entry.name}
									autoCapitalize={noun === "option" ? "none" : "sentences"}
									onChangeText={(name) => change(index, { name })}
								/>
							</View>
							{entries.length > 2 && (
								<IconButton
									name="trash"
									iconSize={18}
									color="muted"
									accessibilityLabel={`Remove ${label.toLowerCase()}`}
									onPress={() =>
										onChange(entries.filter((_, at) => at !== index))
									}
								/>
							)}
						</View>
						<Field
							label={`${label} description`}
							placeholder="Optional"
							value={entry.description ?? ""}
							onChangeText={(description) => change(index, { description })}
						/>
					</Card>
				);
			})}
			{entries.length < max && (
				<Button
					title={noun === "option" ? "Add option" : "Add level"}
					icon="plus"
					secondary
					onPress={() => onChange([...entries, { name: "" }])}
				/>
			)}
		</View>
	);
}

export function QuestionEditor({
	question,
	index,
	onChange,
	onRemove,
	onClose,
}: {
	question?: DecisionQuestion;
	index: number;
	onChange: (question: DecisionQuestion) => void;
	onRemove?: () => void;
	onClose: () => void;
}) {
	return (
		<Sheet
			visible={!!question}
			title={`Question ${index + 1}`}
			onClose={onClose}
			closeLabel="Done editing"
			footer={<Button title="Done" onPress={onClose} />}
		>
			{question && (
				<>
					<View style={{ gap: 8 }}>
						<Segmented
							label="Answer type"
							value={question.type}
							options={types}
							onChange={(type) =>
								onChange(convertDecisionQuestion(question, type))
							}
						/>
						<Text style={styles.caption}>
							{DECISION_QUESTION_TYPE_LABELS[question.type].description}.
						</Text>
					</View>
					<Field
						label="Question"
						placeholder="Does the customer ask for a refund?"
						value={question.instructions}
						multiline
						style={{ minHeight: 88 }}
						onChangeText={(instructions) =>
							onChange({ ...question, instructions })
						}
					/>
					<Field
						label="Short name"
						placeholder={`q${index + 1}`}
						hint="Optional. Names the answer in results."
						value={question.name}
						autoCapitalize="none"
						autoCorrect={false}
						onChangeText={(name) => onChange({ ...question, name })}
					/>
					{question.type === "choice" && (
						<Entries
							noun="option"
							max={MAX_DECISION_CHOICES}
							entries={question.choices.map((choice) => ({
								name: choice.value,
								description: choice.description,
							}))}
							onChange={(entries) =>
								onChange({
									...question,
									choices: entries.map((entry) => ({
										value: entry.name,
										description: entry.description,
									})),
								})
							}
						/>
					)}
					{question.type === "score" && (
						<Entries
							noun="level"
							max={MAX_DECISION_LEVELS}
							entries={question.levels.map((level) => ({
								name: level.label,
								description: level.description,
							}))}
							onChange={(entries) =>
								onChange({
									...question,
									levels: entries.map((entry) => ({
										label: entry.name,
										description: entry.description,
									})),
								})
							}
						/>
					)}
					{onRemove && (
						<Button
							title="Remove question"
							icon="trash"
							destructive
							onPress={onRemove}
						/>
					)}
				</>
			)}
		</Sheet>
	);
}
