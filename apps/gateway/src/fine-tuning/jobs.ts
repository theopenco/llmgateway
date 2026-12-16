import { randomUUID } from "node:crypto";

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
const cursor = z.union([jobId, z.string().regex(/^ftcursor-[a-f0-9-]{36}$/)]);
const MAX_SCAN_PAGES = 4;
const providerPage = z.object({
	object: z.literal("list"),
	data: z.array(z.looseObject({ id: jobId })).max(MAX_PAGE + 1),
	has_more: z.boolean().optional(),
});
const submission = z.object({
	llmgateway_scope: z.string(),
	llmgateway_submission: z.uuid(),
});
export const jobParams = z.object({ fine_tuning_job_id: jobId });
export const listParams = z.strictObject({
	after: cursor.optional(),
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
	last_id: cursor.nullable(),
});

type Job = z.infer<typeof upstreamJob>;

function inputPin(job: Pick<Job, "training_file" | "validation_file">) {
	return JSON.stringify([job.training_file, job.validation_file]);
}

function reservationKey(access: TrainingAccess, trainingFile: string) {
	return resourceKey(access, `used:${publicFileId(trainingFile)}`);
}

// Consume the reservation once, preserving its original expiry even on late recovery.
async function pinSubmission(access: TrainingAccess, job: Job, nonce: string) {
	const pin = inputPin(job);
	const result = await storageRedisClient.eval(
		`local existing = redis.call('GET', KEYS[2])
		if existing then return existing == ARGV[2] and 1 or 0 end
		if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
		local ttl = redis.call('PTTL', KEYS[1])
		if ttl <= 0 then return 0 end
		redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
		redis.call('SET', KEYS[1], '1', 'KEEPTTL')
		return 1`,
		2,
		reservationKey(access, job.training_file),
		resourceKey(access, job.id),
		`${nonce}:${pin}`,
		pin,
	);
	return result === 1;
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
	const nonce = randomUUID();
	const pin = inputPin(files);
	const claimed = await storageRedisClient.set(
		reservationKey(access, files.training_file),
		`${nonce}:${pin}`,
		"EX",
		JOB_TTL,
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
			metadata: {
				llmgateway_scope: access.scope,
				llmgateway_submission: nonce,
			},
		}),
	);
	const result = publicJob(access, job, pin);
	if (!(await pinSubmission(access, job, nonce))) {
		invalidResponse();
	}
	return result;
}

async function visibleJobs(
	access: TrainingAccess,
	page: z.infer<typeof providerPage>,
) {
	const pins = page.data.length
		? await storageRedisClient.mget(
				...page.data.map(({ id }) => resourceKey(access, id)),
			)
		: [];
	const visible: z.infer<typeof jobSchema>[] = [];
	for (const [index, item] of page.data.entries()) {
		const pin = pins[index];
		const parsed = upstreamJob.safeParse(item);
		if (pin) {
			if (!parsed.success) {
				invalidResponse();
			}
			visible.push(publicJob(access, parsed.data, pin));
			continue;
		}
		const metadata = submission.safeParse(item.metadata);
		if (
			!parsed.success ||
			parsed.data.model !== access.model ||
			!metadata.success ||
			metadata.data.llmgateway_scope !== access.scope
		) {
			continue;
		}
		const job = parsed.data;
		if (await pinSubmission(access, job, metadata.data.llmgateway_submission)) {
			visible.push(publicJob(access, job, inputPin(job)));
		}
	}
	return visible;
}

export async function listJobs(
	access: TrainingAccess,
	{ limit, after }: z.infer<typeof listParams>,
): Promise<z.infer<typeof listSchema>> {
	const params = new URLSearchParams({
		limit: String(MAX_PAGE + 1),
		"metadata[llmgateway_scope]": access.scope,
	});
	if (after) {
		const owned = await requireOwned(access, after);
		params.set(
			"after",
			after.startsWith("ftcursor-") ? jobId.parse(owned) : after,
		);
	}
	const visible: z.infer<typeof jobSchema>[] = [];
	const seen = new Set([params.get("after")]);
	let continuation: string | undefined;
	for (let i = 0; i < MAX_SCAN_PAGES; i++) {
		const page = await openAI(access, `${endpoint}?${params}`, providerPage);
		for (const { id } of page.data) {
			if (seen.has(id)) {
				invalidResponse();
			}
			seen.add(id);
		}
		visible.push(...(await visibleJobs(access, page)));
		if (
			visible.length > limit ||
			!(page.has_more ?? page.data.length === MAX_PAGE + 1)
		) {
			break;
		}
		const last = page.data.at(-1)?.id;
		if (!last) {
			invalidResponse();
		}
		params.set("after", last);
		if (i === MAX_SCAN_PAGES - 1) {
			continuation = `ftcursor-${randomUUID()}`;
			await storageRedisClient.set(
				resourceKey(access, continuation),
				last,
				"EX",
				300,
			);
		}
	}
	const data = visible.slice(0, limit);
	return {
		object: "list",
		data,
		first_id: data[0]?.id ?? null,
		last_id: continuation ?? data.at(-1)?.id ?? null,
		has_more: Boolean(continuation) || visible.length > limit,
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
