import {
	and,
	asc,
	db,
	eq,
	gt,
	inArray,
	lte,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { PROMPT_PRODUCTION_LABEL } from "@llmgateway/shared/prompt-template";

import {
	getEvaluationAccess,
	loadEvaluationLogs,
	scoreEvaluationLog,
} from "./trace-evaluations.js";

function workerLimits() {
	return sql`select set_config('statement_timeout', '5000', true), set_config('lock_timeout', '1000', true)`;
}

function logEvaluationError(message: string, error: unknown) {
	const cause = error instanceof Error ? error.cause : undefined;
	const code =
		cause instanceof Error && "code" in cause ? cause.code : undefined;
	logger.error(
		message,
		new Error(
			typeof code === "string"
				? code
				: error instanceof Error
					? error.name
					: "Unknown error",
		),
	);
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function evaluateSample(
	tx: Tx,
	sample: typeof tables.evaluationSample.$inferSelect,
) {
	const { evaluationDataset, evaluationExperiment, prompt } = tables;
	const [run] = await tx
		.select({
			dataset: evaluationDataset,
			experiment: evaluationExperiment,
			organizationId: prompt.organizationId,
		})
		.from(evaluationExperiment)
		.innerJoin(
			evaluationDataset,
			eq(evaluationExperiment.datasetId, evaluationDataset.id),
		)
		.innerJoin(
			prompt,
			and(
				eq(prompt.id, evaluationDataset.promptId),
				eq(prompt.projectId, evaluationDataset.projectId),
			),
		)
		.where(
			and(
				eq(evaluationExperiment.id, sample.experimentId),
				gt(evaluationExperiment.expiresAt, new Date()),
				gt(evaluationDataset.expiresAt, new Date()),
			),
		)
		.limit(1);
	if (!run || !run.dataset.referenceLogIds.includes(sample.referenceLogId)) {
		return null;
	}
	const access = await getEvaluationAccess(
		sample.createdBy,
		run.dataset.projectId,
		tx,
	);
	if (!access?.retained || access.organizationId !== run.organizationId) {
		return null;
	}
	const logs = await loadEvaluationLogs(
		tx,
		access,
		[sample.referenceLogId, sample.logId],
		true,
	);
	const reference = logs.get(sample.referenceLogId);
	const candidate = logs.get(sample.logId);
	if (
		!reference ||
		!candidate ||
		candidate.promptLabel !== PROMPT_PRODUCTION_LABEL
	) {
		return null;
	}
	return scoreEvaluationLog(
		run.dataset,
		reference,
		candidate,
		run.experiment.candidateVersion,
	);
}

export function createEvaluationBatch(isStopRequested: () => boolean) {
	let nextCleanup = 0;
	return async () => {
		if (Date.now() >= nextCleanup) {
			nextCleanup = Date.now() + 60_000;
			try {
				await deleteExpiredEvaluations();
			} catch (error) {
				logEvaluationError("Failed to clean up expired evaluations", error);
			}
		}
		const deadline = Date.now() + 30_000;
		for (let i = 0; i < 10 && !isStopRequested(); i++) {
			if (Date.now() >= deadline || !(await processNextEvaluationSample())) {
				break;
			}
		}
	};
}

export async function processNextEvaluationSample(): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const { evaluationSample } = tables;
		await tx.execute(workerLimits());
		const [sample] = await tx
			.select()
			.from(evaluationSample)
			.where(
				and(
					eq(evaluationSample.status, "queued"),
					lte(evaluationSample.nextAttemptAt, sql`now()`),
					gt(evaluationSample.expiresAt, new Date()),
				),
			)
			.orderBy(asc(evaluationSample.nextAttemptAt))
			.limit(1)
			.for("update", { skipLocked: true });
		if (!sample) {
			return false;
		}
		try {
			await tx.transaction(async (attempt) => {
				const observation = await evaluateSample(attempt, sample);
				await attempt
					.update(evaluationSample)
					.set({
						status: observation ? "scored" : "unavailable",
						observation,
						finishedAt: new Date(),
					})
					.where(eq(evaluationSample.id, sample.id));
			});
		} catch (error) {
			logEvaluationError("Failed to score evaluation sample", error);
			await tx
				.update(evaluationSample)
				.set({ nextAttemptAt: sql`clock_timestamp() + interval '1 minute'` })
				.where(eq(evaluationSample.id, sample.id));
		}
		return true;
	});
}

export async function deleteExpiredEvaluations(): Promise<void> {
	const now = new Date();
	await db.transaction(async (tx) => {
		const { evaluationSample, evaluationExperiment, evaluationDataset } =
			tables;
		await tx.execute(workerLimits());
		for (const [table, limit] of [
			[evaluationSample, 200],
			[evaluationExperiment, 20],
			[evaluationDataset, 10],
		] as const) {
			const expired = tx
				.select({ id: table.id })
				.from(table)
				.where(lte(table.expiresAt, now))
				.orderBy(asc(table.expiresAt))
				.limit(limit);
			await tx.delete(table).where(inArray(table.id, expired));
		}
	});
}
