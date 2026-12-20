import { RequestError } from "./request-error.js";

export type DecisionChoiceValue = string | boolean;

export type DecisionQuestion =
	| { type: "predicate"; name?: string; instructions: string }
	| {
			type: "choice";
			name?: string;
			instructions: string;
			choices: { value: DecisionChoiceValue; description?: string }[];
	  }
	| {
			type: "score";
			name?: string;
			instructions: string;
			levels: { label: string; description?: string }[];
	  };

type ChoiceQuestion = Extract<DecisionQuestion, { type: "choice" }>;

type KeyedFormat = "gemini" | "system-one";

function choiceOptions(question: ChoiceQuestion, format: KeyedFormat) {
	const values = question.choices.map(({ value }) => value);
	const keys = values.map(String);
	const collision = new Set(keys).size !== keys.length;
	if (
		new Set(values).size !== values.length ||
		(format === "system-one" && collision)
	) {
		throw new RequestError("Choice values must be unique for this model.");
	}
	const positional =
		format === "gemini" &&
		(collision ||
			keys.some(
				(key) =>
					!key ||
					key.length > 128 ||
					key.trim() !== key ||
					/[\p{Cc}]|[^\S ]/u.test(key),
			));
	return question.choices.map(({ value, description }, index) => {
		if (positional) {
			const label = JSON.stringify(value);
			return {
				value,
				key: `c${index}`,
				description: description ? `${label}: ${description}` : label,
			};
		}
		return {
			value,
			key: keys[index],
			description: description ?? (format === "gemini" ? "" : null),
		};
	});
}

export function toKeyedQuestion(
	question: DecisionQuestion,
	format: KeyedFormat,
) {
	const { instructions } = question;
	switch (question.type) {
		case "predicate":
			return { type: "noul", instructions };
		case "choice":
			return {
				type: "choice",
				instructions,
				criteria: Object.fromEntries(
					choiceOptions(question, format).map(({ key, description }) => [
						key,
						description,
					]),
				),
			};
		case "score":
			return {
				type: "score",
				instructions,
				criteria: question.levels.map(({ label, description }) =>
					description ? `${label}: ${description}` : label,
				),
			};
	}
}

function geminiQuestionId(index: number) {
	return `q${index}`;
}

export function toGeminiQuestions(questions: DecisionQuestion[]) {
	return Object.fromEntries(
		questions.map((question, index) => [
			geminiQuestionId(index),
			toKeyedQuestion(question, "gemini"),
		]),
	);
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasProbability(probabilities: Record<string, unknown>, key: string) {
	const probability = ownValue(probabilities, key);
	return (
		typeof probability === "number" && probability >= 0 && probability <= 1
	);
}

function toDecisionAnswer(
	question: DecisionQuestion,
	answer: Record<string, unknown>,
	format: KeyedFormat,
): Record<string, unknown> {
	const name = question.name ?? null;
	const probabilities = asRecord(answer.probabilities);
	switch (question.type) {
		case "predicate":
			if (answer.type !== "noul" || !hasProbability(answer, "noul")) {
				break;
			}
			return {
				type: "predicate",
				name,
				probability: answer.noul,
				...(typeof answer.confidence === "number"
					? { confidence: answer.confidence }
					: {}),
			};
		case "choice": {
			if (answer.type !== "choice" || typeof answer.choice !== "string") {
				break;
			}
			const options = choiceOptions(question, format);
			const chosen = options.find(({ key }) => key === answer.choice);
			if (
				!chosen ||
				(format === "gemini" && !hasProbability(probabilities, chosen.key))
			) {
				break;
			}
			return {
				type: "choice",
				name,
				choice: chosen.value,
				probabilities: options.map(({ key, value }) => ({
					value,
					probability: Number(ownValue(probabilities, key) ?? 0),
				})),
				confidence: answer.confidence,
			};
		}
		case "score":
			if (
				answer.type !== "score" ||
				typeof answer.score !== "number" ||
				(format === "gemini" &&
					!question.levels.some((_, index) =>
						hasProbability(probabilities, String(index)),
					))
			) {
				break;
			}
			return {
				type: "score",
				name,
				score: answer.score,
				probabilities: question.levels.map((level, index) => ({
					value: index,
					label: level.label,
					probability: Number(ownValue(probabilities, String(index)) ?? 0),
				})),
				confidence: answer.confidence,
			};
	}
	return { type: "refusal", name };
}

export function fromKeyedAnswers(
	value: unknown,
	questions: DecisionQuestion[],
	keys: string[],
	format: KeyedFormat,
) {
	const answers = asRecord(value);
	return questions.map((question, index) =>
		toDecisionAnswer(
			question,
			asRecord(ownValue(answers, keys[index])),
			format,
		),
	);
}

export function fromGeminiAnswers(
	answers: unknown,
	questions: DecisionQuestion[],
) {
	return fromKeyedAnswers(
		answers,
		questions,
		questions.map((_, index) => geminiQuestionId(index)),
		"gemini",
	);
}

function geminiTokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

export function geminiDecisionInputTokens(usage: Record<string, unknown>) {
	const input = geminiTokenCount(usage.total_input_tokens);
	if (input !== null) {
		return input;
	}
	const total = geminiTokenCount(usage.total_tokens);
	if (total === null) {
		return null;
	}
	// The aggregate also holds output and thought tokens.
	const output =
		(geminiTokenCount(usage.total_output_tokens) ?? 0) +
		(geminiTokenCount(usage.total_thought_tokens) ?? 0);
	return Math.max(total - output, 0);
}
