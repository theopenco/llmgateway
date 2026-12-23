import Clipboard from "@react-native-clipboard/clipboard";
import { useState } from "react";
import { Text, View } from "react-native";

import { decisionCurl } from "@/api/decisions";
import { savedError } from "@/api/errors";
import { ReportSheet } from "@/components/ReportSheet";
import { ResultHeading } from "@/components/studio/Studio";
import { toast } from "@/components/Toast";
import {
	Card,
	colors,
	ErrorNotice,
	Icon,
	Menu,
	Meter,
	styles,
} from "@/components/ui";

import {
	DECISION_QUESTION_TYPE_LABELS,
	decisionAnswerHeadline,
	decisionQuestionName,
	formatProbability,
	topProbability,
} from "@llmgateway/shared/decision-studio";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { DecisionResult } from "@/api/decisions";
import type {
	DecisionAnswer,
	DecisionInputImage,
	DecisionQuestion,
} from "@llmgateway/shared/decision-studio";

export interface DecisionRun {
	id?: string;
	prompt: string;
	title?: string | null;
	inputImages: DecisionInputImage[];
	questions: DecisionQuestion[];
	models: DecisionResult[];
}

interface Row {
	label: string;
	probability: number;
	chosen: boolean;
}

function answerRows(
	answer: DecisionAnswer,
	question?: DecisionQuestion,
): Row[] {
	if (answer.type === "predicate") {
		const yes = answer.probability ?? 0;
		return [
			{ label: "Yes", probability: yes, chosen: yes >= 0.5 },
			{ label: "No", probability: 1 - yes, chosen: yes < 0.5 },
		];
	}
	if (answer.type === "choice") {
		const rows = answer.probabilities?.length
			? answer.probabilities
			: question?.type === "choice"
				? question.choices.map((choice) => ({
						value: choice.value,
						label: undefined,
						probability: choice.value === answer.choice ? 1 : 0,
					}))
				: [];
		return rows
			.map((row) => ({
				label: row.label ?? String(row.value),
				probability: row.probability,
				chosen: String(row.value) === String(answer.choice),
			}))
			.sort((a, b) => b.probability - a.probability);
	}
	const top = topProbability(answer);
	const levels = question?.type === "score" ? question.levels : [];
	return (answer.probabilities ?? []).map((row, index) => ({
		label:
			row.label ??
			levels[typeof row.value === "number" ? row.value : index]?.label ??
			String(row.value),
		probability: row.probability,
		chosen: top?.value === row.value,
	}));
}

function Answer({
	answer,
	question,
	index,
}: {
	answer: DecisionAnswer;
	question?: DecisionQuestion;
	index: number;
}) {
	const refused = answer.type === "refusal";
	const type = question?.type;
	const levels = question?.type === "score" ? question.levels.length : 0;
	return (
		<Card style={{ gap: 12 }}>
			<View style={{ gap: 4 }}>
				<Text style={styles.eyebrow}>
					{answer.name ??
						(question
							? decisionQuestionName(question, index)
							: `q${index + 1}`)}
					{type ? ` · ${DECISION_QUESTION_TYPE_LABELS[type].label}` : ""}
				</Text>
				{!!question?.instructions && (
					<Text style={styles.muted}>{question.instructions}</Text>
				)}
				<Text
					style={[
						styles.title,
						{ fontSize: 24, lineHeight: 30 },
						refused && { color: colors.error },
					]}
				>
					{decisionAnswerHeadline(answer, question)}
				</Text>
			</View>
			{refused && (
				<Text style={styles.muted}>
					The model declined this question. The other answers still stand.
				</Text>
			)}
			{answerRows(answer, question).map((row, at) => (
				<View key={at} style={{ gap: 5 }}>
					<View style={[styles.row, { justifyContent: "space-between" }]}>
						<Text
							style={[
								styles.muted,
								{ flexShrink: 1 },
								row.chosen && { color: colors.text, fontWeight: "600" },
							]}
						>
							{row.label}
						</Text>
						<Text
							style={[
								styles.muted,
								{ fontVariant: ["tabular-nums"] },
								row.chosen && { color: colors.text, fontWeight: "600" },
							]}
						>
							{formatProbability(row.probability)}
						</Text>
					</View>
					<Meter
						label={`${row.label}: ${formatProbability(row.probability)}`}
						value={row.probability}
						color={row.chosen ? "goldFill" : "border"}
						height={7}
					/>
				</View>
			))}
			{answer.score !== undefined && levels > 1 && (
				<Text style={styles.caption}>
					Weighted score {answer.score.toFixed(2)} of {levels - 1}
				</Text>
			)}
			{answer.confidence !== undefined && (
				<Text style={styles.caption}>
					The model is {formatProbability(answer.confidence)} sure. That is its
					own estimate, not a guarantee.
				</Text>
			)}
		</Card>
	);
}

/** One model's answers, as odds or as raw data. */
export function DecisionAnswers({
	result,
	run,
	reference,
	onHidden,
}: {
	result: DecisionResult;
	run: DecisionRun;
	/** Identifies the decision when it is reported. */
	reference: string;
	onHidden: () => void;
}) {
	const [raw, setRaw] = useState(false);
	const [reporting, setReporting] = useState(false);
	const json = JSON.stringify(
		{ model: result.modelId, answers: result.answers, usage: result.usage },
		null,
		2,
	);
	const copy = (text: string, message: string) => {
		Clipboard.setString(text);
		toast(message, "copy");
	};
	return (
		<View style={{ gap: 12 }}>
			<ResultHeading
				model={result.modelId}
				detail={
					result.usage
						? `${formatNumber(result.usage.input_tokens)} tokens read`
						: undefined
				}
				trailing={
					result.answers && (
						<Menu
							label={`Options for ${result.modelName}`}
							actions={[
								{
									title: raw ? "Show answers" : "Show JSON",
									icon: raw ? "decide" : "code",
									onPress: () => setRaw(!raw),
								},
								{
									title: "Copy JSON",
									icon: "copy",
									onPress: () => copy(json, "JSON copied"),
								},
								{
									title: "Copy as API request",
									icon: "code",
									onPress: () =>
										copy(
											decisionCurl(
												result.modelId,
												run.prompt,
												run.inputImages.length,
												run.questions,
											),
											"API request copied",
										),
								},
								{
									title: "Report",
									icon: "flag",
									section: "report",
									destructive: true,
									onPress: () => setReporting(true),
								},
							]}
						>
							<View
								style={{
									width: 44,
									height: 36,
									alignItems: "center",
									justifyContent: "center",
								}}
							>
								<Icon name="more" size={18} color="muted" />
							</View>
						</Menu>
					)
				}
			/>
			<ErrorNotice error={savedError(result.error)} />
			{raw ? (
				<Card>
					<Text
						selectable
						style={{
							fontFamily: "Menlo",
							fontSize: 12.5,
							lineHeight: 18,
							color: colors.text,
						}}
					>
						{json}
					</Text>
				</Card>
			) : (
				result.answers?.map((answer, index) => (
					<Answer
						key={index}
						answer={answer}
						question={run.questions[index]}
						index={index}
					/>
				))
			)}
			<ReportSheet
				subject={
					reporting
						? {
								kind: "decision",
								name: result.modelId,
								reference,
								excerpt: `${run.prompt}\n\n${json}`,
							}
						: undefined
				}
				onClose={() => setReporting(false)}
				onHidden={onHidden}
			/>
		</View>
	);
}
