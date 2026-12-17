import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";

import { app } from "@/app.js";
import { forwardedCustomHeaders } from "@/chat/tools/extract-custom-headers.js";
import {
	internalApiOriginHeaders,
	isInternalApiOrigin,
} from "@/lib/api-origin.js";
import { raceClientAbort } from "@/lib/client-abort.js";
import { internalPrincipalHeaders } from "@/lib/internal-principal-headers.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import { forwardRateLimitHeaders } from "@/lib/rate-limit-headers.js";
import { getGatewayTimeoutMs } from "@/lib/timeout-config.js";

import { shortid } from "@llmgateway/db";

import { extractionPlan } from "./extraction.js";

import type { DecisionFlowRequest } from "./decisions.js";
import type {
	ExtractionQuestion,
	extractionAnswerSchema,
} from "./extraction.js";
import type { ServerTypes } from "@/vars.js";
import type { DecisionQuestion } from "@llmgateway/actions";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

const probability = z.number().min(0).max(1);
const roundingTolerance = 1e-5;
export const decisionConditionSchema = z.strictObject({
	question_index: z.number().int().min(0).max(15).openapi({
		description: "Zero-based index of the first attempt's answer.",
	}),
	metric: z.enum(["confidence", "probability"]),
	operator: z.enum(["lt", "lte", "gt", "gte"]),
	threshold: probability,
});

type Questions = DecisionFlowRequest["questions"];
type StepQuestions = DecisionQuestion[] | ExtractionQuestion[];

function isNativeQuestion(
	question: Questions[number],
): question is DecisionQuestion {
	return (
		question.type === "predicate" ||
		question.type === "choice" ||
		question.type === "score"
	);
}

export function isNativeQuestions(
	questions: Questions,
): questions is DecisionQuestion[] {
	return questions.every(isNativeQuestion);
}

function stepQuestions(questions: Questions): StepQuestions | null {
	if (questions.length > 16 || JSON.stringify(questions).length > 32768) {
		return null;
	}
	const names = new Set<string>();
	for (const question of questions) {
		if (question.name !== undefined) {
			if (
				!question.name.trim() ||
				question.name.length > 128 ||
				names.has(question.name)
			) {
				return null;
			}
			names.add(question.name);
		}
		if (
			!question.instructions.trim() ||
			question.instructions.length > 2048 ||
			(question.type === "score" && question.levels.length > 255) ||
			(question.type === "choice" &&
				new Set(question.choices.map((c) => c.value)).size !==
					question.choices.length)
		) {
			return null;
		}
	}
	if (isNativeQuestions(questions)) {
		return questions;
	}
	return questions.every((q) => !isNativeQuestion(q)) ? questions : null;
}

const name = z.string().nullish();
const choice = z.union([z.string(), z.boolean()]);
const nativeAnswer = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("refusal"), name }),
	z.strictObject({
		type: z.literal("predicate"),
		name,
		probability,
		confidence: probability.optional(),
	}),
	z.strictObject({
		type: z.literal("choice"),
		name,
		choice,
		confidence: probability,
		probabilities: z
			.array(z.strictObject({ value: choice, probability }))
			.max(255),
	}),
	z.strictObject({
		type: z.literal("score"),
		name,
		score: z.number().nonnegative(),
		confidence: probability,
		probabilities: z
			.array(
				z.strictObject({
					value: z.number().int().nonnegative(),
					label: z.string().optional(),
					probability,
				}),
			)
			.max(255),
	}),
]);

function nativePlan(input: string, questions: DecisionQuestion[]) {
	return {
		body: { input, questions },
		answers(response: unknown) {
			const result = z
				.object({ answers: z.array(nativeAnswer).length(questions.length) })
				.safeParse(response);
			if (!result.success) {
				return null;
			}
			const valid = result.data.answers.every((answer, i) => {
				const q = questions[i];
				if ((answer.name ?? null) !== (q.name ?? null)) {
					return false;
				}
				if (answer.type === "choice" || answer.type === "score") {
					const mass = answer.probabilities.reduce(
						(sum, entry) => sum + entry.probability,
						0,
					);
					if (Math.abs(mass - 1) > roundingTolerance) {
						return false;
					}
				}
				if (answer.type === "choice" && q.type === "choice") {
					const selected = answer.probabilities.find(
						({ value }) => value === answer.choice,
					);
					const options = new Set(q.choices.map((option) => option.value));
					return (
						selected !== undefined &&
						answer.probabilities.every(
							(entry) => entry.probability <= selected.probability,
						) &&
						answer.probabilities.every(({ value }) => options.delete(value)) &&
						!options.size
					);
				}
				if (answer.type === "score" && q.type === "score") {
					const expected = answer.probabilities.reduce((sum, entry) => {
						const weighted = entry.value * entry.probability;
						return sum + weighted;
					}, 0);
					return (
						Math.abs(answer.score - expected) <= roundingTolerance &&
						answer.score <= q.levels.length - 1 &&
						answer.probabilities.length === q.levels.length &&
						answer.probabilities.every(
							({ value, label }, index) =>
								value === index &&
								(label === undefined || label === q.levels[index].label),
						)
					);
				}
				return (
					answer.type === "refusal" ||
					(answer.type === "predicate" && q.type === "predicate")
				);
			});
			return valid ? result.data.answers : null;
		},
	};
}

type Answers = (
	z.infer<typeof nativeAnswer> | z.infer<typeof extractionAnswerSchema>
)[];

function matches(
	answers: Answers,
	when: z.infer<typeof decisionConditionSchema>,
) {
	const answer = answers[when.question_index];
	if (answer.type === "refusal") {
		return false;
	}
	const value =
		when.metric === "confidence"
			? answer.confidence
			: answer.type === "predicate"
				? answer.probability
				: undefined;
	if (value === undefined) {
		return false;
	}
	switch (when.operator) {
		case "lt":
			return value < when.threshold;
		case "lte":
			return value <= when.threshold;
		case "gt":
			return value > when.threshold;
		case "gte":
			return value >= when.threshold;
	}
}

const tokens = z.number().int().nonnegative();
const usageFields = {
	total_tokens: tokens,
	cost: z.number().nonnegative().optional(),
	cost_details: z
		.record(z.string(), z.number().nullable())
		.transform((details) =>
			Object.fromEntries(
				Object.entries(details).filter(
					(entry): entry is [string, number] => entry[1] !== null,
				),
			),
		)
		.optional(),
};
const nativeUsage = z.object({
	...usageFields,
	input_tokens: tokens,
	output_tokens: tokens,
	estimated: z.boolean().optional(),
});
const chatUsage = z
	.object({ ...usageFields, prompt_tokens: tokens, completion_tokens: tokens })
	.transform(({ prompt_tokens, completion_tokens, ...rest }) => ({
		...rest,
		input_tokens: prompt_tokens,
		output_tokens: completion_tokens,
	}));

interface Attempt {
	request_id: string;
	model: string;
	status: number;
	answers?: Answers;
	usage?: z.infer<typeof nativeUsage>;
}

function totalUsage(attempts: Attempt[]) {
	const usages = attempts.flatMap(({ usage }) => (usage ? [usage] : []));
	if (!usages.length) {
		return undefined;
	}
	const details = new Map<string, Decimal>();
	for (const { cost_details } of usages) {
		for (const [key, cost] of Object.entries(cost_details ?? {})) {
			details.set(key, new Decimal(details.get(key) ?? 0).plus(cost));
		}
	}
	return {
		input_tokens: usages.reduce((sum, usage) => sum + usage.input_tokens, 0),
		output_tokens: usages.reduce((sum, usage) => sum + usage.output_tokens, 0),
		total_tokens: usages.reduce((sum, usage) => sum + usage.total_tokens, 0),
		cost: usages.every((usage) => usage.cost !== undefined)
			? Decimal.sum(...usages.map((usage) => usage.cost ?? 0)).toNumber()
			: undefined,
		cost_details: Object.fromEntries(
			Array.from(details, ([key, cost]) => [key, cost.toNumber()]),
		),
		...(usages.some((usage) => usage.estimated) && { estimated: true }),
	};
}

export async function runDecisionFlow(
	c: Context<ServerTypes>,
	requestId: string,
	request: DecisionFlowRequest,
) {
	const { input, follow_up: followUp, safety_identifier } = request;
	const first = stepQuestions(request.questions);
	const next = followUp?.questions ? stepQuestions(followUp.questions) : first;
	const target = followUp && first?.[followUp.when.question_index];
	if (
		isInternalApiOrigin(c) ||
		typeof input !== "string" ||
		!input.trim() ||
		input.length > 65536 ||
		!request.model.trim() ||
		request.model.length > 256 ||
		!first ||
		!next ||
		(followUp &&
			(!target ||
				(followUp.when.metric === "probability" &&
					target.type !== "predicate")))
	) {
		return c.json(
			{
				error: {
					message:
						"Extraction and follow-ups require bounded text input, 1-16 native or extraction questions per attempt and a valid condition. Only predicates have probability.",
					type: "invalid_request_error",
					param: null,
					code: "invalid_parameters",
				},
			},
			400,
		);
	}
	const timeout = Math.min(90000, getGatewayTimeoutMs());
	const deadline = Date.now() + timeout;
	const signal = AbortSignal.any([
		c.req.raw.signal,
		AbortSignal.timeout(timeout),
	]);
	const expired = () => signal.aborted || Date.now() >= deadline;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"x-no-cache": "true",
		"x-no-fallback": "true",
		...internalPrincipalHeaders(c.req.raw.headers),
		...forwardedCustomHeaders(c.req.raw.headers),
	};
	for (const key of [
		"Authorization",
		"x-api-key",
		"User-Agent",
		"x-source",
		"HTTP-Referer",
		"x-debug",
	]) {
		const value = c.req.header(key);
		if (value !== undefined) {
			headers[key] = value;
		}
	}

	const run = async (
		model: string,
		questions: StepQuestions,
		step: "initial" | "follow_up",
	): Promise<Attempt> => {
		const id = step === "initial" ? requestId : shortid(40);
		const attempt = { request_id: id, model };
		const native = isNativeQuestions(questions);
		const plan = native
			? nativePlan(input, questions)
			: extractionPlan(input, questions);
		const usageSchema = native ? nativeUsage : chatUsage;
		const timedOut: Attempt = { ...attempt, status: 504 };
		if (expired()) {
			return timedOut;
		}
		const controller = new AbortController();
		const dispatch = async (): Promise<Attempt> => {
			const dispatchRequest = app.request(
				native ? "/v1/decisions" : "/v1/chat/completions",
				{
					method: "POST",
					headers: {
						...headers,
						...internalApiOriginHeaders("decisions", {
							decisionFollowUp: step === "follow_up",
						}),
						"x-request-id": id,
					},
					body: JSON.stringify({ model, safety_identifier, ...plan.body }),
					signal: controller.signal,
				},
				{
					onDecisionUsage(resolvedModel: string, usage: unknown) {
						timedOut.model = resolvedModel;
						timedOut.usage = usageSchema.safeParse(usage).data;
					},
				},
			);
			const response = await trackPendingWork(Promise.resolve(dispatchRequest));
			if (expired()) {
				await response.body?.cancel();
				return timedOut;
			}
			forwardRateLimitHeaders(c, response);
			if (!response.ok) {
				await response.body?.cancel();
				return { ...attempt, status: response.status };
			}
			const body: unknown = await response.json();
			const result = z
				.object({ model: z.string(), usage: usageSchema })
				.safeParse(body);
			if (!result.success) {
				return { ...attempt, status: 502 };
			}
			const answers = plan.answers(body);
			return {
				...attempt,
				...result.data,
				status: answers ? 200 : 502,
				answers: answers ?? undefined,
			};
		};
		try {
			const result = await raceClientAbort(dispatch(), signal, controller);
			return expired()
				? { ...timedOut, usage: result.usage ?? timedOut.usage }
				: result;
		} catch (error) {
			if (signal.aborted) {
				return timedOut;
			}
			throw error;
		}
	};

	const initial = await run(request.model, first, "initial");
	const attempts = [initial];
	if (followUp && initial.answers && matches(initial.answers, followUp.when)) {
		attempts.push(await run(followUp.model, next, "follow_up"));
	}
	const last = attempts[attempts.length - 1];
	const usage = totalUsage(attempts);
	if (!last.answers) {
		if (usage) {
			c.header("x-should-retry", "false");
		}
		const invalid = last.status === 502 && last.usage !== undefined;
		return c.json(
			{
				error: {
					message: invalid
						? "The model returned invalid decision answers."
						: `Decision attempt ${attempts.length} failed (HTTP ${last.status}).`,
					type: last.status < 500 ? "invalid_request_error" : "upstream_error",
					code: invalid ? "invalid_decision_output" : "decision_attempt_failed",
					param: null,
				},
				attempts,
				usage,
			},
			last.status as ContentfulStatusCode,
		);
	}
	return c.json({ model: last.model, answers: last.answers, attempts, usage });
}
