import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { redisClient, storageRedisClient } from "@llmgateway/cache";

import { createJob, listJobs, manageJob } from "./jobs.js";
import { resourceKey } from "./registry.js";

import type { TrainingAccess } from "./access.js";

const model = "gpt-4.1-mini-2025-04-14";
const job = {
	id: "ftjob-test",
	object: "fine_tuning.job",
	model,
	status: "running",
	created_at: 1700000000,
	trained_tokens: null,
	finished_at: null,
	fine_tuned_model: null,
	training_file: "file-input",
	validation_file: null,
};
const body = { model, training_file: "file-ft-input" };
const provider = vi.fn<typeof fetch>();
let access: TrainingAccess;

beforeEach(async () => {
	access = {
		scope: randomUUID(),
		model,
		headers: { Authorization: `Bearer ${randomUUID()}` },
		signal: AbortSignal.timeout(30000),
	};
	await storageRedisClient.set(
		resourceKey(access, body.training_file),
		job.training_file,
		"EX",
		60,
	);
	vi.stubGlobal("fetch", provider);
});

afterEach(() => {
	provider.mockReset();
	vi.unstubAllGlobals();
});

async function seedJob() {
	provider.mockResolvedValueOnce(Response.json(job));
	await createJob(access, body);
}

function page(data: object[], has_more = false) {
	provider.mockResolvedValueOnce(
		Response.json({ object: "list", data, has_more }),
	);
}

function lastQuery() {
	return new URL(String(provider.mock.lastCall?.[0])).searchParams;
}

test("scans past foreign pages and ignores unrelated job formats", async () => {
	await seedJob();
	page([{ id: "ftjob-unrelated" }, { ...job, id: "ftjob-foreign" }], true);
	page([job]);
	expect(await listJobs(access, { limit: 1 })).toMatchObject({
		data: [{ id: job.id }],
		last_id: job.id,
		has_more: false,
	});
	expect(lastQuery().get("after")).toBe("ftjob-foreign");
});

test("bounds a sparse scan and resumes with a short-lived, binding-only cursor", async () => {
	await seedJob();
	for (let index = 0; index < 4; index++) {
		page([{ ...job, id: `ftjob-foreign-${index}` }], true);
	}
	page([job]);
	const result = await listJobs(access, { limit: 1 });
	expect(result).toMatchObject({ data: [], has_more: true, first_id: null });
	expect(result.last_id).toMatch(/^ftcursor-/);
	const next = { limit: 1, after: String(result.last_id) };
	await expect(
		listJobs({ ...access, scope: randomUUID() }, next),
	).rejects.toMatchObject({ status: 404 });
	expect(provider).toHaveBeenCalledTimes(5);
	expect(await listJobs(access, next)).toMatchObject({
		data: [{ id: job.id }],
		has_more: false,
	});
	expect(lastQuery().get("after")).toBe("ftjob-foreign-3");
	const key = resourceKey(access, next.after);
	expect(await storageRedisClient.ttl(key)).toBeLessThanOrEqual(300);
	await storageRedisClient.del(key);
	await expect(listJobs(access, next)).rejects.toMatchObject({ status: 404 });
	expect(provider).toHaveBeenCalledTimes(6);
});

test("recovers a failed pin write once without extending the reservation or replaying the POST", async () => {
	provider.mockResolvedValueOnce(Response.json(job));
	const failure = vi
		.spyOn(storageRedisClient, "eval")
		.mockRejectedValueOnce(new Error("pin unavailable"));
	try {
		await expect(createJob(access, body)).rejects.toThrow("pin unavailable");
	} finally {
		failure.mockRestore();
	}
	await expect(createJob(access, body)).rejects.toMatchObject({ status: 409 });
	expect(provider).toHaveBeenCalledTimes(1);
	const { metadata } = JSON.parse(String(provider.mock.calls[0][1]?.body));
	await storageRedisClient.expire(
		resourceKey(access, `used:${body.training_file}`),
		120,
	);
	const recovered = { ...job, metadata };
	page([
		{
			...recovered,
			id: "ftjob-unreserved",
			metadata: { ...metadata, llmgateway_submission: randomUUID() },
		},
		{ ...recovered, id: "ftjob-mismatch", validation_file: "file-other" },
		{ ...recovered, id: "ftjob-mismatch-model", model: "other" },
		recovered,
		{ ...recovered, id: "ftjob-replayed" },
	]);
	const result = await listJobs(access, { limit: 10 });
	expect(result.data).toHaveLength(1);
	expect(result.data[0].id).toBe(job.id);
	expect(result.data[0]).not.toHaveProperty("metadata");
	const ttl = await storageRedisClient.ttl(resourceKey(access, job.id));
	expect(ttl).toBeGreaterThan(0);
	expect(ttl).toBeLessThanOrEqual(120);
	await expect(manageJob(access, "ftjob-replayed")).rejects.toMatchObject({
		status: 404,
	});
	provider
		.mockResolvedValueOnce(Response.json(recovered))
		.mockResolvedValueOnce(
			Response.json({ ...recovered, status: "cancelled" }),
		);
	expect(await manageJob(access, job.id, true)).toMatchObject({
		status: "cancelled",
	});
});

test("caps provider reads independently of plan and releases slots when stalled requests settle", async () => {
	await seedJob();
	let resume!: () => void;
	const promise = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const release = { resolve: resume, promise };
	for (let i = 0; i < 4; i++) {
		provider.mockImplementationOnce(async () => {
			await release.promise;
			return Response.json(job);
		});
	}
	const pending = Promise.all(
		Array.from({ length: 4 }, () => manageJob(access, job.id)),
	);
	try {
		await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(5));
		await expect(listJobs(access, { limit: 1 })).rejects.toMatchObject({
			status: 429,
		});
		expect(provider).toHaveBeenCalledTimes(5);
	} finally {
		release.resolve();
		await pending;
	}
	provider.mockResolvedValueOnce(Response.json(job));
	await manageJob(access, job.id);
	const key = resourceKey(access, "polls");
	expect(await redisClient.zcard(key)).toBe(6);
	await redisClient.zadd(
		key,
		...Array.from({ length: 54 }, (_, i) => [Date.now(), String(i)]).flat(),
	);
	await expect(manageJob(access, job.id)).rejects.toMatchObject({
		status: 429,
	});
	await expect(listJobs(access, { limit: 1 })).rejects.toMatchObject({
		status: 429,
	});
	expect(provider).toHaveBeenCalledTimes(6);
	page([]);
	await listJobs({ ...access, scope: randomUUID() }, { limit: 1 });
});
