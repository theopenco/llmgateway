import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { redisClient, storageRedisClient } from "@llmgateway/cache";

import { createJob, listJobs, manageJob } from "./jobs.js";
import { resourceKey } from "./registry.js";
import * as registry from "./registry.js";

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
		quotaScope: randomUUID(),
		model,
		headers: { Authorization: `Bearer ${randomUUID()}` },
		signal: AbortSignal.timeout(30000),
	};
	await storageRedisClient.set(
		resourceKey(access, body.training_file),
		`${job.training_file}:10`,
		"EX",
		60,
	);
	vi.stubGlobal("fetch", provider);
});

afterEach(() => {
	vi.restoreAllMocks();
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
	const ttl = await storageRedisClient.ttl(key);
	expect(ttl).toBeGreaterThan(0);
	expect(ttl).toBeLessThanOrEqual(300);
	await storageRedisClient.del(key);
	await expect(listJobs(access, next)).rejects.toMatchObject({ status: 404 });
	expect(provider).toHaveBeenCalledTimes(6);
});

test("recovers a failed pin write once without extending the reservation or replaying the POST", async () => {
	provider.mockImplementationOnce(async () => {
		vi.spyOn(storageRedisClient, "eval").mockRejectedValueOnce(
			new Error("pin unavailable"),
		);
		return Response.json(job);
	});
	await expect(createJob(access, body)).rejects.toThrow("pin unavailable");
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
		await expect(
			listJobs({ ...access, scope: randomUUID() }, { limit: 1 }),
		).rejects.toMatchObject({
			status: 429,
		});
		expect(provider).toHaveBeenCalledTimes(5);
	} finally {
		release.resolve();
		await pending;
	}
	provider.mockResolvedValueOnce(Response.json(job));
	await manageJob(access, job.id);
	const key = registry.quotaKey(access, "polls");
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
	await expect(
		listJobs({ ...access, scope: randomUUID() }, { limit: 1 }),
	).rejects.toMatchObject({ status: 429 });
	await listJobs(
		{ ...access, scope: randomUUID(), quotaScope: randomUUID() },
		{ limit: 1 },
	);
});

test("a stalled poll release cannot hold a completed read past its deadline", async () => {
	await seedJob();
	const deadline = new AbortController();
	let rejectRelease!: (error: Error) => void;
	const pending = new Promise<void>((_, reject) => {
		rejectRelease = reject;
	});
	const release = vi.fn(() => pending);
	vi.spyOn(registry, "acquirePoll").mockResolvedValueOnce(release);
	provider.mockResolvedValueOnce(Response.json(job));
	const result = manageJob({ ...access, signal: deadline.signal }, job.id);
	await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
	deadline.abort(new DOMException("Deadline", "TimeoutError"));
	try {
		await expect(result).resolves.toMatchObject({ id: job.id });
	} finally {
		rejectRelease(new Error("Late cleanup failure"));
	}
}, 2000);

test("replays a matching reservation at capacity and refunds it only once", async () => {
	const claim = {
		key: resourceKey(access, `used:${body.training_file}`),
		nonce: randomUUID(),
		pin: "input",
		ttl: 120,
	};
	await registry.reserveSubmission(access, claim);
	for (let i = 0; i < 4; i++) {
		await expect(
			registry.reserveSubmission(access, { ...claim, nonce: randomUUID() }),
		).rejects.toMatchObject({ status: 409 });
	}
	await expect(
		registry.reserveSubmission(access, { ...claim, nonce: randomUUID() }),
	).rejects.toMatchObject({ status: 429 });
	await expect(
		registry.reserveSubmission(access, { ...claim, pin: "different" }),
	).rejects.toMatchObject({ status: 409 });
	const refund = await registry.reserveSubmission(access, claim);
	await refund();
	expect(await storageRedisClient.exists(claim.key)).toBe(0);
	await seedJob();
	expect(provider).toHaveBeenCalledOnce();
});

test("replaying the last upload reservation does not exceed the daily limit", async () => {
	for (let i = 0; i < 19; i++) {
		await registry.reserveSubmission(access);
	}
	const evaluate = vi.spyOn(storageRedisClient, "eval");
	const refund = await registry.reserveSubmission(access);
	expect(await storageRedisClient.eval(...evaluate.mock.calls[0])).toBe(1);
	await expect(registry.reserveSubmission(access)).rejects.toMatchObject({
		status: 429,
	});
	await refund();
	await registry.reserveSubmission(access);
});

test("refunds an abort during reservation and allows the same file to retry", async () => {
	const client = new AbortController();
	const reserve = registry.reserveSubmission;
	vi.spyOn(registry, "reserveSubmission").mockImplementationOnce(
		async (...args) => {
			const pending = reserve(...args);
			client.abort();
			return await pending;
		},
	);
	await expect(
		createJob({ ...access, signal: client.signal }, body),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(provider).not.toHaveBeenCalled();
	await seedJob();
	for (let i = 0; i < 4; i++) {
		await expect(createJob(access, body)).rejects.toMatchObject({
			status: 409,
		});
	}
	await expect(createJob(access, body)).rejects.toMatchObject({ status: 429 });
	expect(provider).toHaveBeenCalledOnce();
});

test("keeps the file claimed if the client aborts after dispatch", async () => {
	const client = new AbortController();
	provider.mockImplementationOnce(async () => {
		client.abort();
		return Response.json(job);
	});
	await expect(
		createJob({ ...access, signal: client.signal }, body),
	).rejects.toMatchObject({ name: "AbortError" });
	await expect(createJob(access, body)).rejects.toMatchObject({ status: 409 });
	expect(provider).toHaveBeenCalledOnce();
});

test("an abort cannot release a replacement reservation", async () => {
	const client = new AbortController();
	const reserve = registry.reserveSubmission;
	const key = resourceKey(access, `used:${body.training_file}`);
	const replacement = randomUUID();
	vi.spyOn(registry, "reserveSubmission").mockImplementationOnce(
		async (...args) => {
			const refund = await reserve(...args);
			await storageRedisClient.set(key, replacement, "EX", 60);
			client.abort();
			return refund;
		},
	);
	await expect(
		createJob({ ...access, signal: client.signal }, body),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(await storageRedisClient.get(key)).toBe(replacement);
	expect(provider).not.toHaveBeenCalled();
});
