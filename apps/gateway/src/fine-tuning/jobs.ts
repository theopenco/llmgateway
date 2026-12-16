import { z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { storageRedisClient } from "@llmgateway/cache";

import {
	ownedFile,
	publicFileId,
	trainingFileId,
	upstreamFileId,
} from "./files.js";
import { invalidResponse, openAI } from "./openai.js";
import {
	DAY_SECONDS,
	requireOwned,
	reserveSubmission,
	resourceKey,
} from "./registry.js";

import type { TrainingAccess } from "./access.js";

const JOB_TTL = 30 * DAY_SECONDS;
const MAX_PAGE = 20;
const endpoint = "fine_tuning/jobs";
const jobId = z.string().regex(/^ftjob-[a-zA-Z0-9_-]{1,128}$/);
export const jobParams = z.object({ fine_tuning_job_id: jobId });
export const listParams = z.strictObject({
	after: jobId.optional(),
	limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(10),
});
export const createParams = z.strictObject({
	model: z.string().min(1).max(100),
	training_file: trainingFileId,
	validation_file: trainingFileId.optional(),
	suffix: z
		.string()
		.regex(/^[a-zA-Z0-9_-]{1,40}$/)
		.optional(),
	method: z
		.strictObject({
			type: z.literal("supervised"),
			supervised: z.strictObject({
				hyperparameters: z.strictObject({ n_epochs: z.int().min(1).max(3) }),
			}),
		})
		.optional(),
});

const upstreamJob = z.object({
	object: z.literal("fine_tuning.job"),
	id: jobId,
	model: z.string().max(100),
	status: z.enum([
		"validating_files",
		"queued",
		"running",
		"succeeded",
		"failed",
		"cancelled",
		"paused",
	]),
	created_at: z.int().nonnegative(),
	finished_at: z.int().nonnegative().nullable(),
	trained_tokens: z.int().nonnegative().nullable(),
	fine_tuned_model: z
		.string()
		.max(512)
		.regex(/^ft:[a-zA-Z0-9.:_-]+$/)
		.nullable(),
	training_file: upstreamFileId,
	validation_file: upstreamFileId.nullable(),
});
export const jobSchema = upstreamJob
	.extend({
		training_file: trainingFileId,
		validation_file: trainingFileId.nullable(),
		error: z
			.object({ code: z.string(), message: z.string(), param: z.null() })
			.nullable(),
	})
	.openapi("FineTuningJob");
export const listSchema = z.object({
	object: z.literal("list"),
	data: z.array(jobSchema),
	has_more: z.boolean(),
	first_id: jobId.nullable(),
	last_id: jobId.nullable(),
});

type Job = z.infer<typeof upstreamJob>;

function inputPin(job: Pick<Job, "training_file" | "validation_file">) {
	return JSON.stringify([job.training_file, job.validation_file]);
}

function publicJob(
	access: TrainingAccess,
	job: Job,
	expectedPin: string,
	expectedId?: string,
): z.infer<typeof jobSchema> {
	if (
		job.model !== access.model ||
		inputPin(job) !== expectedPin ||
		(expectedId && job.id !== expectedId)
	) {
		invalidResponse();
	}
	return {
		...job,
		training_file: publicFileId(job.training_file),
		validation_file: job.validation_file
			? publicFileId(job.validation_file)
			: null,
		error:
			job.status === "failed"
				? {
						code: "fine_tuning_failed",
						message: "Training failed. Check the provider account for details.",
						param: null,
					}
				: null,
	};
}

export async function createJob(
	access: TrainingAccess,
	body: z.infer<typeof createParams>,
) {
	if (
		body.model !== access.model ||
		body.training_file === body.validation_file
	) {
		throw new HTTPException(400, {
			message:
				"Use the configured OpenAI training snapshot and distinct training and validation files",
		});
	}
	const files = {
		training_file: await ownedFile(access, body.training_file),
		validation_file: body.validation_file
			? await ownedFile(access, body.validation_file)
			: null,
	};
	await reserveSubmission(access, "create");
	// Never retry an ambiguous POST: the provider may already be training.
	const claimed = await storageRedisClient.set(
		resourceKey(access, `used:${body.training_file}`),
		"1",
		"EX",
		DAY_SECONDS,
		"NX",
	);
	if (!claimed) {
		throw new HTTPException(409, {
			message:
				"This training file was already submitted. Check existing jobs before uploading again.",
		});
	}
	const job = await openAI(
		access,
		endpoint,
		upstreamJob,
		"POST",
		JSON.stringify({
			model: access.model,
			...files,
			suffix: body.suffix,
			method: body.method ?? {
				type: "supervised",
				supervised: { hyperparameters: { n_epochs: 1 } },
			},
			metadata: { llmgateway_scope: access.scope },
		}),
	);
	const pin = inputPin(files);
	const result = publicJob(access, job, pin);
	await storageRedisClient.set(resourceKey(access, job.id), pin, "EX", JOB_TTL);
	return result;
}

export async function listJobs(
	access: TrainingAccess,
	{ limit, after }: z.infer<typeof listParams>,
): Promise<z.infer<typeof listSchema>> {
	const params = new URLSearchParams({
		limit: String(limit + 1),
		"metadata[llmgateway_scope]": access.scope,
	});
	if (after) {
		await requireOwned(access, after);
		params.set("after", after);
	}
	const page = await openAI(
		access,
		`${endpoint}?${params}`,
		z.object({
			object: z.literal("list"),
			data: z.array(upstreamJob).max(limit + 1),
		}),
	);
	// Provider metadata narrows the query but is not an ownership grant.
	const pins = page.data.length
		? await storageRedisClient.mget(
				...page.data.map((job) => resourceKey(access, job.id)),
			)
		: [];
	const visible = page.data.flatMap((job, index) => {
		const pin = pins[index];
		return pin ? [publicJob(access, job, pin)] : [];
	});
	const data = visible.slice(0, limit);
	return {
		object: "list",
		data,
		first_id: data[0]?.id ?? null,
		last_id: data.at(-1)?.id ?? null,
		has_more: visible.length > limit,
	};
}

export async function manageJob(
	access: TrainingAccess,
	id: string,
	cancel = false,
) {
	const pin = await requireOwned(access, id);
	const path = `${endpoint}/${id}`;
	const job = publicJob(
		access,
		await openAI(access, path, upstreamJob),
		pin,
		id,
	);
	if (!cancel) {
		return job;
	}
	if (["cancelled", "succeeded", "failed"].includes(job.status)) {
		throw new HTTPException(409, {
			message: "Cannot cancel a finished fine-tuning job",
		});
	}
	return publicJob(
		access,
		await openAI(access, `${path}/cancel`, upstreamJob, "POST"),
		pin,
		id,
	);
}
