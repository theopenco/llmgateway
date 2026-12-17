import { Decimal } from "decimal.js";
import { z } from "zod";

import type {
	EvaluationObservation,
	EvaluationResult,
	tables,
} from "@llmgateway/db";

type Experiment = typeof tables.evaluationExperiment.$inferSelect;
type Sample = typeof tables.evaluationSample.$inferSelect;

const observation = z.object({
	logId: z.string(),
	score: z.number(),
	durationMs: z.number(),
	cost: z.string().nullable(),
	estimatedCost: z.boolean().nullable(),
	totalTokens: z.string().nullable(),
});
const comparison = z.object({
	referenceLogId: z.string(),
	baseline: observation,
	candidate: observation,
	delta: z.number(),
	regressed: z.boolean(),
});
const metrics = z.object({
	meanScore: z.number(),
	meanDurationMs: z.number(),
	totalCost: z.string().nullable(),
});
const summary = z.object({
	count: z.number(),
	baseline: metrics,
	candidate: metrics,
	delta: z.number(),
	regressed: z.boolean(),
	regressions: z.number(),
});
export const experimentInfo = z.object({
	id: z.string(),
	datasetId: z.string(),
	createdBy: z.string(),
	createdAt: z.date(),
	expiresAt: z.date(),
	baselineVersion: z.number(),
	candidateVersion: z.number(),
	rerunOf: z.string().nullable(),
});
export const experimentSchema = experimentInfo.extend({
	results: z.array(comparison),
	summary,
});
export const productionSchema = z.object({
	summary: summary.nullable(),
	queued: z.number(),
	unavailable: z.number(),
	samples: z.array(
		z.object({
			id: z.string(),
			status: z.enum(["queued", "scored", "unavailable"]),
			createdAt: z.date(),
			finishedAt: z.date().nullable(),
			result: comparison.nullable(),
		}),
	),
});

function scoreChange(baseline: number, candidate: number, maxDrop: string) {
	const delta = new Decimal(candidate).minus(baseline);
	return {
		delta: delta.toDecimalPlaces(12).toNumber(),
		regressed: delta.negated().gt(maxDrop),
	};
}

function compare(row: EvaluationResult, maxDrop: string) {
	return {
		...row,
		...scoreChange(row.baseline.score, row.candidate.score, maxDrop),
	};
}

function aggregate(rows: EvaluationObservation[]) {
	const mean = (field: "score" | "durationMs") =>
		rows
			.reduce((sum, row) => sum.plus(row[field]), new Decimal(0))
			.div(rows.length)
			.toNumber();
	const totalCost = rows.every((row) => row.cost !== null)
		? rows
				.reduce((total, row) => total.plus(row.cost!), new Decimal(0))
				.toString()
		: null;
	return {
		meanScore: mean("score"),
		meanDurationMs: mean("durationMs"),
		totalCost,
	};
}

function summarize(
	results: Array<ReturnType<typeof compare>>,
	maxDrop: string,
) {
	const baseline = aggregate(results.map((row) => row.baseline));
	const candidate = aggregate(results.map((row) => row.candidate));
	return {
		count: results.length,
		baseline,
		candidate,
		...scoreChange(baseline.meanScore, candidate.meanScore, maxDrop),
		regressions: results.filter((row) => row.regressed).length,
	};
}

export function experimentView(experiment: Experiment, maxDrop: string) {
	const results = experiment.results.map((row) => compare(row, maxDrop));
	return { ...experiment, results, summary: summarize(results, maxDrop) };
}

export function productionView(
	experiment: Experiment,
	maxDrop: string,
	rows: Sample[],
	available: ReadonlySet<string>,
) {
	const references = new Map(
		experiment.results.map((row) => [row.referenceLogId, row.baseline]),
	);
	const samples = rows.map(
		({
			id,
			logId,
			status,
			createdAt,
			finishedAt,
			observation,
			referenceLogId,
		}) => {
			const baseline = references.get(referenceLogId);
			const visible = available.has(logId) && baseline !== undefined;
			return {
				id,
				createdAt,
				finishedAt,
				status: visible ? status : ("unavailable" as const),
				result:
					visible && observation && status === "scored"
						? compare(
								{ referenceLogId, baseline, candidate: observation },
								maxDrop,
							)
						: null,
			};
		},
	);
	const completed = samples.flatMap((sample) =>
		sample.result ? [sample.result] : [],
	);
	return {
		summary: completed.length ? summarize(completed, maxDrop) : null,
		queued: samples.filter((row) => row.status === "queued").length,
		unavailable: samples.filter((row) => row.status === "unavailable").length,
		samples,
	};
}
