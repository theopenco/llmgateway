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
import { PROMPT_PRODUCTION_LABEL } from "@llmgateway/shared/prompt-template";

import {
	getEvaluationAccess,
	loadEvaluationLogs,
	scoreEvaluationLog,
} from "./trace-evaluations.js";

const workerLimits = sql`select set_config('statement_timeout', '5000', true), set_config('lock_timeout', '1000', true)`;

const { evaluationDataset, evaluationExperiment, evaluationSample, prompt } =
	tables;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function evaluateSample(
	tx: Tx,
	sample: typeof evaluationSample.$inferSelect,
) {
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

// Claim and settle in one short transaction. A crashed worker releases the row
// without publishing a score or stranding a running job.
export async function processNextEvaluationSample(): Promise<boolean> {
	return await db.transaction(async (tx) => {
		await tx.execute(workerLimits);
		const [sample] = await tx
			.select()
			.from(evaluationSample)
			.where(
				and(
					eq(evaluationSample.status, "queued"),
					gt(evaluationSample.expiresAt, new Date()),
				),
			)
			.orderBy(asc(evaluationSample.createdAt))
			.limit(1)
			.for("update", { skipLocked: true });
		if (!sample) {
			return false;
		}
		const observation = await evaluateSample(tx, sample);
		await tx
			.update(evaluationSample)
			.set({
				status: observation ? "scored" : "unavailable",
				observation,
				finishedAt: new Date(),
			})
			.where(eq(evaluationSample.id, sample.id));
		return true;
	});
}

export async function deleteExpiredEvaluations(): Promise<void> {
	const now = new Date();
	await db.transaction(async (tx) => {
		await tx.execute(workerLimits);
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
