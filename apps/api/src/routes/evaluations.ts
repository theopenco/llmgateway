import { OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	experimentInfo,
	experimentSchema,
	experimentView,
	productionSchema,
	productionView,
} from "@/lib/evaluation-results.js";
import {
	acquireLogQuerySlot,
	withLogQueryLimits,
} from "@/lib/log-query-guard.js";
import { createRoute } from "@/utils/create-route.js";

import {
	experimentLogIds,
	getEvaluationAccess,
	loadEvaluationLogs,
	MAX_EVALUATION_CASES,
	MAX_PRODUCTION_SAMPLES,
	scoreEvaluationLog,
} from "@llmgateway/actions";
import { logAuditEvent } from "@llmgateway/audit";
import { and, db, desc, eq, gt, inArray, sql, tables } from "@llmgateway/db";
import { PROMPT_PRODUCTION_LABEL } from "@llmgateway/shared/prompt-template";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const evaluations = new OpenAPIHono<ServerTypes>();
const {
	evaluationDataset: datasets,
	evaluationExperiment: experiments,
	evaluationSample: samples,
	prompt,
	promptVersion,
} = tables;
const MAX_DATASETS = 50;
const MAX_EXPERIMENTS = 20;
const root = "/{projectId}/evaluations/datasets";
const datasetPath = `${root}/{datasetId}` as const;
const runPath = `${datasetPath}/experiments/{experimentId}` as const;
const id = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[\w.-]+$/);
const projectParams = z.object({ projectId: id });
const datasetParams = projectParams.extend({ datasetId: id });
const runParams = datasetParams.extend({ experimentId: id });
const scorer = z.enum(["exact_v1", "token_f1_v1"]);
const datasetInfo = z.object({
	id,
	projectId: id,
	promptId: id,
	name: z.string(),
	scorer,
	maxDrop: z.number(),
	reviewedBy: z.string(),
	createdAt: z.date(),
	expiresAt: z.date(),
});
const datasetSchema = datasetInfo.extend({ referenceLogIds: z.array(id) });
const version = z.number().int().min(1).max(2147483647);
const runInput = z.union([
	z.strictObject({
		baselineVersion: version,
		candidateVersion: version,
		pairs: z
			.array(
				z.strictObject({
					referenceLogId: id,
					baselineLogId: id,
					candidateLogId: id,
				}),
			)
			.min(1)
			.max(MAX_EVALUATION_CASES),
	}),
	z.strictObject({ rerunOf: id }),
]);

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Access = NonNullable<Awaited<ReturnType<typeof getEvaluationAccess>>>;

function json<T extends z.ZodType>(schema: T) {
	return { content: { "application/json": { schema } } };
}

function missing(): never {
	throw new HTTPException(404, {
		message: "Evaluation or retained trace not found",
	});
}

function invalid(message: string): never {
	throw new HTTPException(400, { message });
}

async function authorize(c: Context<ServerTypes>, projectId: string) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const access = await getEvaluationAccess(user.id, projectId);
	if (!access) {
		missing();
	}
	if (!access.retained && c.req.method !== "DELETE") {
		throw new HTTPException(403, {
			message: "Evaluations require log retention",
		});
	}
	return access;
}

async function mutate<T>(access: Access, write: (tx: Tx) => Promise<T>) {
	try {
		return await db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`evaluations:${access.projectId}`}))`,
			);
			const current = await getEvaluationAccess(
				access.userId,
				access.projectId,
				tx,
			);
			if (
				!current?.retained ||
				current.organizationId !== access.organizationId
			) {
				missing();
			}
			return await write(tx);
		});
	} catch (error) {
		// A prompt or dataset can be deleted between reading the traces and saving scores.
		if (
			error instanceof Error &&
			error.cause instanceof Error &&
			"code" in error.cause &&
			error.cause.code === "23503"
		) {
			missing();
		}
		throw error;
	}
}

async function readLogs(
	access: Access,
	required: string[],
	payloads: boolean,
	optional: string[] = [],
) {
	const release = await acquireLogQuerySlot({
		userId: access.userId,
		organizationIds: [access.organizationId],
	});
	try {
		const logs = await withLogQueryLimits((tx) =>
			loadEvaluationLogs(tx, access, [...required, ...optional], payloads),
		);
		if (required.some((logId) => !logs.has(logId))) {
			missing();
		}
		return logs;
	} finally {
		await release();
	}
}

function expiry(logs: Awaited<ReturnType<typeof readLogs>>) {
	const expiresAt = Math.min(
		...[...logs.values()].map((row) => row.expiresAt.getTime()),
	);
	if (expiresAt <= Date.now()) {
		missing();
	}
	return new Date(expiresAt);
}

async function audit(
	access: Access,
	resourceId: string,
	action:
		| "evaluation.create"
		| "evaluation.delete"
		| "evaluation.run"
		| "evaluation.enqueue",
) {
	await logAuditEvent({
		organizationId: access.organizationId,
		userId: access.userId,
		action,
		resourceType: "evaluation_dataset",
		resourceId,
	});
}

async function loadDataset(access: Access, datasetId: string) {
	const [dataset] = await db
		.select()
		.from(datasets)
		.where(
			and(
				eq(datasets.id, datasetId),
				eq(datasets.projectId, access.projectId),
				gt(datasets.expiresAt, new Date()),
			),
		)
		.limit(1);
	return dataset ?? missing();
}

async function loadExperiment(datasetId: string, experimentId: string) {
	const [experiment] = await db
		.select()
		.from(experiments)
		.where(
			and(
				eq(experiments.id, experimentId),
				eq(experiments.datasetId, datasetId),
				gt(experiments.expiresAt, new Date()),
			),
		)
		.limit(1);
	return experiment ?? missing();
}

function checkCapacity(count: number, limit: number) {
	if (count >= limit) {
		throw new HTTPException(409, {
			message: `Evaluation limit reached (${limit})`,
		});
	}
}

evaluations.use(
	"/:projectId/evaluations/*",
	bodyLimit({ maxSize: 32768 }),
	async (c, next) => {
		c.header("Cache-Control", "private, no-store");
		await next();
	},
);

evaluations.openapi(
	createRoute({
		method: "post",
		path: root,
		request: {
			params: projectParams,
			body: json(
				z.strictObject({
					name: z
						.string()
						.trim()
						.min(1)
						.max(80)
						.regex(/^[\w .-]+$/),
					promptId: id,
					reviewed: z.literal(true),
					referenceLogIds: z.array(id).min(1).max(MAX_EVALUATION_CASES),
					scorer: scorer.default("exact_v1"),
					maxDrop: z.number().min(0).max(1).default(0),
				}),
			),
		},
		responses: {
			200: {
				...json(z.object({ dataset: datasetSchema })),
				description: "Immutable reviewed reference set.",
			},
		},
	}),
	async (c) => {
		const access = await authorize(c, c.req.valid("param").projectId);
		const body = c.req.valid("json");
		const logs = await readLogs(access, body.referenceLogIds, true);
		if (
			new Set([...logs.values()].map((row) => row.input)).size !==
			body.referenceLogIds.length
		) {
			invalid("Each reviewed input must be unique");
		}
		const dataset = await mutate(access, async (tx) => {
			const [target] = await tx
				.select({ id: prompt.id })
				.from(prompt)
				.where(
					and(
						eq(prompt.id, body.promptId),
						eq(prompt.projectId, access.projectId),
						eq(prompt.organizationId, access.organizationId),
					),
				)
				.for("share");
			if (!target) {
				missing();
			}
			checkCapacity(
				await tx.$count(
					datasets,
					and(
						eq(datasets.projectId, access.projectId),
						gt(datasets.expiresAt, new Date()),
					),
				),
				MAX_DATASETS,
			);
			const [created] = await tx
				.insert(datasets)
				.values({
					name: body.name,
					projectId: access.projectId,
					promptId: target.id,
					reviewedBy: access.userId,
					referenceLogIds: body.referenceLogIds,
					scorer: body.scorer,
					maxDrop: String(body.maxDrop),
					expiresAt: expiry(logs),
				})
				.returning();
			return created;
		});
		await audit(access, dataset.id, "evaluation.create");
		return c.json({
			dataset: { ...dataset, maxDrop: Number(dataset.maxDrop) },
		});
	},
);

evaluations.openapi(
	createRoute({
		method: "get",
		path: root,
		request: { params: projectParams },
		responses: {
			200: {
				...json(z.object({ datasets: z.array(datasetInfo) })),
				description: "Active dataset settings, newest first.",
			},
		},
	}),
	async (c) => {
		const access = await authorize(c, c.req.valid("param").projectId);
		const rows = await db
			.select()
			.from(datasets)
			.where(
				and(
					eq(datasets.projectId, access.projectId),
					gt(datasets.expiresAt, new Date()),
				),
			)
			.orderBy(desc(datasets.createdAt))
			.limit(MAX_DATASETS);
		return c.json({
			datasets: rows.map(({ referenceLogIds: _ids, ...row }) => ({
				...row,
				maxDrop: Number(row.maxDrop),
			})),
		});
	},
);

evaluations.openapi(
	createRoute({
		method: "get",
		path: datasetPath,
		request: { params: datasetParams },
		responses: {
			200: {
				...json(
					z.object({
						dataset: datasetSchema,
						experiments: z.array(experimentInfo),
					}),
				),
				description: "Reviewed log IDs and experiment history.",
			},
		},
	}),
	async (c) => {
		const { projectId, datasetId } = c.req.valid("param");
		const access = await authorize(c, projectId);
		const dataset = await loadDataset(access, datasetId);
		await readLogs(access, dataset.referenceLogIds, false);
		const rows = await db
			.select()
			.from(experiments)
			.where(
				and(
					eq(experiments.datasetId, datasetId),
					gt(experiments.expiresAt, new Date()),
				),
			)
			.orderBy(desc(experiments.createdAt))
			.limit(MAX_EXPERIMENTS);
		return c.json({
			dataset: { ...dataset, maxDrop: Number(dataset.maxDrop) },
			experiments: rows.map(({ results: _results, ...info }) => info),
		});
	},
);

evaluations.openapi(
	createRoute({
		method: "delete",
		path: datasetPath,
		request: { params: datasetParams },
		responses: {
			200: {
				...json(z.object({ deleted: z.boolean() })),
				description:
					"Remove the dataset, runs and samples, not the source logs.",
			},
		},
	}),
	async (c) => {
		const { projectId, datasetId } = c.req.valid("param");
		const access = await authorize(c, projectId);
		const [removed] = await db
			.delete(datasets)
			.where(and(eq(datasets.id, datasetId), eq(datasets.projectId, projectId)))
			.returning({ id: datasets.id });
		if (!removed) {
			missing();
		}
		await audit(access, datasetId, "evaluation.delete");
		return c.json({ deleted: true });
	},
);

evaluations.openapi(
	createRoute({
		method: "post",
		path: `${datasetPath}/experiments`,
		request: { params: datasetParams, body: json(runInput) },
		responses: {
			200: {
				...json(z.object({ experiment: experimentSchema })),
				description:
					"Compare recorded responses to two immutable prompt versions.",
			},
		},
	}),
	async (c) => {
		const { projectId, datasetId } = c.req.valid("param");
		const access = await authorize(c, projectId);
		const dataset = await loadDataset(access, datasetId);
		const body = c.req.valid("json");
		const previous =
			"rerunOf" in body ? await loadExperiment(datasetId, body.rerunOf) : null;
		const { baselineVersion, candidateVersion, pairs } =
			"pairs" in body
				? body
				: {
						baselineVersion: previous!.baselineVersion,
						candidateVersion: previous!.candidateVersion,
						pairs: previous!.results.map((row) => ({
							referenceLogId: row.referenceLogId,
							baselineLogId: row.baseline.logId,
							candidateLogId: row.candidate.logId,
						})),
					};
		const byReference = new Map(
			pairs.map((pair) => [pair.referenceLogId, pair]),
		);
		if (
			baselineVersion === candidateVersion ||
			pairs.length !== dataset.referenceLogIds.length ||
			dataset.referenceLogIds.some((ref) => !byReference.has(ref))
		) {
			invalid(
				"Supply two different versions and one pair per reviewed reference",
			);
		}
		const versions = await db
			.select({ id: promptVersion.id })
			.from(promptVersion)
			.where(
				and(
					eq(promptVersion.promptId, dataset.promptId),
					inArray(promptVersion.version, [baselineVersion, candidateVersion]),
				),
			)
			.limit(2);
		if (versions.length !== 2) {
			missing();
		}
		const logs = await readLogs(
			access,
			pairs.flatMap((pair) => [
				pair.referenceLogId,
				pair.baselineLogId,
				pair.candidateLogId,
			]),
			true,
		);
		const results = dataset.referenceLogIds.map((referenceLogId) => {
			const pair = byReference.get(referenceLogId)!;
			const reference = logs.get(referenceLogId)!;
			const baseline = scoreEvaluationLog(
				dataset,
				reference,
				logs.get(pair.baselineLogId)!,
				baselineVersion,
			);
			const candidate = scoreEvaluationLog(
				dataset,
				reference,
				logs.get(pair.candidateLogId)!,
				candidateVersion,
			);
			if (!baseline || !candidate) {
				invalid(
					"Each pair must match the reviewed user input, prompt and version numbers",
				);
			}
			return { referenceLogId, baseline, candidate };
		});
		const { experiment, inserted } = await mutate(access, async (tx) => {
			const active = await tx
				.select()
				.from(experiments)
				.where(
					and(
						eq(experiments.datasetId, datasetId),
						gt(experiments.expiresAt, new Date()),
					),
				)
				.limit(MAX_EXPERIMENTS);
			const existing = active.find(
				(run) =>
					run.rerunOf === (previous?.id ?? null) &&
					run.baselineVersion === baselineVersion &&
					run.candidateVersion === candidateVersion &&
					run.results.every(
						(row, index) =>
							row.baseline.logId === results[index].baseline.logId &&
							row.candidate.logId === results[index].candidate.logId,
					),
			);
			if (existing) {
				return { experiment: existing, inserted: false };
			}
			checkCapacity(active.length, MAX_EXPERIMENTS);
			const [created] = await tx
				.insert(experiments)
				.values({
					datasetId,
					createdBy: access.userId,
					baselineVersion,
					candidateVersion,
					results,
					expiresAt: expiry(logs),
					rerunOf: previous?.id,
				})
				.returning();
			return { experiment: created, inserted: true };
		});
		if (inserted) {
			await audit(access, datasetId, "evaluation.run");
		}
		return c.json({ experiment: experimentView(experiment, dataset.maxDrop) });
	},
);

evaluations.openapi(
	createRoute({
		method: "get",
		path: runPath,
		request: { params: runParams },
		responses: {
			200: {
				...json(
					z.object({
						experiment: experimentSchema,
						production: productionSchema,
					}),
				),
				description:
					"Paired scores and production regressions against the same baseline.",
			},
		},
	}),
	async (c) => {
		const { projectId, datasetId, experimentId } = c.req.valid("param");
		const access = await authorize(c, projectId);
		const dataset = await loadDataset(access, datasetId);
		const experiment = await loadExperiment(datasetId, experimentId);
		const rows = await db
			.select()
			.from(samples)
			.where(
				and(
					eq(samples.experimentId, experimentId),
					gt(samples.expiresAt, new Date()),
				),
			)
			.orderBy(desc(samples.createdAt))
			.limit(MAX_PRODUCTION_SAMPLES);
		const logs = await readLogs(
			access,
			experimentLogIds(experiment),
			false,
			rows.map((row) => row.logId),
		);
		return c.json({
			experiment: experimentView(experiment, dataset.maxDrop),
			production: productionView(
				experiment,
				dataset.maxDrop,
				rows,
				new Set(logs.keys()),
			),
		});
	},
);

evaluations.openapi(
	createRoute({
		method: "post",
		path: `${runPath}/production`,
		request: {
			params: runParams,
			body: json(z.strictObject({ referenceLogId: id, logId: id })),
		},
		responses: {
			202: {
				...json(z.object({ sampleId: id })),
				description:
					"Queue a retained production completion for asynchronous scoring.",
			},
		},
	}),
	async (c) => {
		const { projectId, datasetId, experimentId } = c.req.valid("param");
		const access = await authorize(c, projectId);
		const dataset = await loadDataset(access, datasetId);
		const experiment = await loadExperiment(datasetId, experimentId);
		const { referenceLogId, logId } = c.req.valid("json");
		const required = experimentLogIds(experiment);
		if (
			!dataset.referenceLogIds.includes(referenceLogId) ||
			required.includes(logId)
		) {
			invalid("Supply a dataset reference and a new production log");
		}
		const logs = await readLogs(access, [...required, logId], false);
		const observed = logs.get(logId)!;
		if (
			observed.promptLabel !== PROMPT_PRODUCTION_LABEL ||
			observed.promptId !== dataset.promptId ||
			observed.promptVersion !== experiment.candidateVersion
		) {
			invalid(
				"The production log must have served the candidate version via the production label",
			);
		}
		const { sampleId, inserted } = await mutate(access, async (tx) => {
			const [existing] = await tx
				.select()
				.from(samples)
				.where(
					and(eq(samples.experimentId, experimentId), eq(samples.logId, logId)),
				)
				.limit(1);
			if (existing) {
				if (existing.referenceLogId !== referenceLogId) {
					throw new HTTPException(409, {
						message: "Sample already assigned to another reference",
					});
				}
				return { sampleId: existing.id, inserted: false };
			}
			checkCapacity(
				await tx.$count(
					samples,
					and(
						eq(samples.experimentId, experimentId),
						gt(samples.expiresAt, new Date()),
					),
				),
				MAX_PRODUCTION_SAMPLES,
			);
			const [created] = await tx
				.insert(samples)
				.values({
					experimentId,
					referenceLogId,
					logId,
					createdBy: access.userId,
					expiresAt: expiry(logs),
				})
				.returning({ id: samples.id });
			return { sampleId: created.id, inserted: true };
		});
		if (inserted) {
			await audit(access, datasetId, "evaluation.enqueue");
		}
		return c.json({ sampleId }, 202);
	},
);
