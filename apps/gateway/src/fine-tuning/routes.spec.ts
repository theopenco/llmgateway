import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { clearCache } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient, storageRedisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyHashSecrets,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

import * as registry from "./registry.js";

const jobs = "/v1/fine_tuning/jobs";
const model = "gpt-4.1-mini-2025-04-14";
const binding = {
	projectId: "project-id",
	apiKeyId: "training-key",
	providerKeyId: "training-byok",
	model,
};
const other = {
	...binding,
	projectId: "training-other-project",
	apiKeyId: "training-other-key",
};
const sibling = { ...binding, apiKeyId: "training-sibling-key" };
const example = {
	messages: [
		{ role: "user", content: "Say hello" },
		{ role: "assistant", content: "Hello!" },
	],
};
const examples = `${Array.from({ length: 10 }, () => JSON.stringify(example)).join("\n")}\n`;
const file = "file-ft-input";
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
	organization_id: "private",
	integrations: [],
	metadata: { private: "hidden" },
};

function send(
	path: string,
	method = "GET",
	body?: FormData | object,
	key = binding.apiKeyId,
) {
	const payload =
		body instanceof FormData || body === undefined
			? body
			: JSON.stringify(body);
	return app.request(path, {
		method,
		headers: {
			Authorization: `Bearer ${key}`,
			"x-test-ip": "198.51.100.11",
			"x-forwarded-for": "203.0.113.3",
			...(typeof payload === "string"
				? { "Content-Type": "application/json" }
				: {}),
		},
		body: payload,
	});
}

function upload(
	data: BlobPart = examples,
	purpose = "fine-tune",
	key = binding.apiKeyId,
) {
	const body = new FormData();
	body.set(
		"file",
		new File([data], "private-training-data.jsonl", {
			type: "application/jsonl",
		}),
	);
	body.set("purpose", purpose);
	return send("/v1/files", "POST", body, key);
}

function create(training_file = file, key = binding.apiKeyId, extra = {}) {
	return send(jobs, "POST", { model, training_file, ...extra }, key);
}

function fileResponse(id = "file-input", data = examples) {
	const created_at = Math.floor(Date.now() / 1000);
	return Response.json({
		object: "file",
		id,
		purpose: "fine-tune",
		created_at,
		expires_at: created_at + 86400,
		bytes: Buffer.byteLength(data),
		filename: "training.jsonl",
		status: "processed",
	});
}

async function ok(response: Response) {
	expect(response.status, await response.clone().text()).toBe(200);
	return await response.json();
}

describe("BYOK fine-tuning", () => {
	createGatewayApiTestHarness();
	let providerToken: string;
	let requests: Request[];
	let responses: Response[];
	beforeEach(async () => {
		providerToken = randomUUID();
		binding.providerKeyId = randomUUID();
		other.providerKeyId = binding.providerKeyId;
		sibling.providerKeyId = binding.providerKeyId;
		vi.stubEnv(
			"OPENAI_FINE_TUNING_BINDINGS",
			JSON.stringify([binding, other, sibling]),
		);
		vi.stubEnv("CLIENT_IP_HEADER", "x-test-ip");
		await db.insert(tables.project).values({
			id: other.projectId,
			name: "Other project",
			organizationId: "org-id",
			mode: "api-keys",
		});
		await db.insert(tables.apiKey).values(
			[binding, other, sibling].map(({ projectId, apiKeyId }) => ({
				id: apiKeyId,
				projectId,
				createdBy: "user-id",
				description: "Training test",
				...hashApiKeyForStorage(apiKeyId),
			})),
		);
		await db.insert(tables.providerKey).values({
			id: binding.providerKeyId,
			provider: "openai",
			organizationId: "org-id",
			...encryptProviderKeyForStorage(
				providerToken,
				binding.providerKeyId,
				"org-id",
			),
		});
		requests = [];
		responses = [];
		vi.stubGlobal(
			"fetch",
			async (input: RequestInfo | URL, init?: RequestInit) => {
				requests.push(new Request(input, init));
				return responses.shift() ?? new Response(null, { status: 500 });
			},
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	async function seedJob() {
		responses.push(fileResponse(), Response.json(job));
		await ok(await upload());
		await ok(await create());
	}

	test("keeps ownership, expiry and quotas across gateway secret rotation", async () => {
		await seedJob();
		const poll = vi.spyOn(registry, "acquirePoll");
		responses.push(fileResponse(), fileResponse(), Response.json(job));
		await ok(await send(`/v1/files/${file}`));
		const access = poll.mock.calls[0][0];
		const keys = [file, job.id].map((id) => registry.resourceKey(access, id));
		for (const key of keys) {
			await storageRedisClient.expire(key, 120);
		}
		vi.stubEnv(
			"GATEWAY_API_KEY_HASH_SECRET",
			[randomUUID(), ...getApiKeyHashSecrets()].join(","),
		);
		await clearCache();
		await ok(await send(`/v1/files/${file}`));
		await ok(await send(`${jobs}/${job.id}`));
		expect(await redisClient.zcard(registry.quotaKey(access, "polls"))).toBe(3);
		for (const key of keys) {
			const ttl = await storageRedisClient.ttl(key);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(120);
		}
		for (let i = 0; i < 4; i++) {
			expect((await create()).status).toBe(409);
		}
		expect(await (await create()).text()).toContain(
			"Daily fine-tuning limit reached",
		);
		expect(requests).toHaveLength(5);
	});

	test("retains the daily submission limit across provider token rotation", async () => {
		await seedJob();
		for (let i = 0; i < 4; i++) {
			expect((await create()).status).toBe(409);
		}
		await db
			.update(tables.providerKey)
			.set(
				encryptProviderKeyForStorage(
					randomUUID(),
					binding.providerKeyId,
					"org-id",
				),
			)
			.where(eq(tables.providerKey.id, binding.providerKeyId));
		await clearCache();
		expect((await send(`/v1/files/${file}`)).status).toBe(404);
		responses.push(fileResponse("file-new"));
		const next = await ok(await upload());
		const response = await create(next.id);
		expect(response.status).toBe(429);
		expect(await response.text()).toContain("Daily fine-tuning limit reached");
		expect(requests).toHaveLength(3);
	});

	test("requires ten examples for training but accepts nine for validation", async () => {
		const nine = `${JSON.stringify(example)}\n`.repeat(9);
		responses.push(
			fileResponse("file-validation", nine),
			fileResponse(),
			Response.json({ ...job, validation_file: "file-validation" }),
		);
		const validation = await ok(await upload(nine));
		expect((await create(validation.id)).status).toBe(400);
		expect(requests).toHaveLength(1);
		await ok(await upload());
		await ok(
			await create(file, binding.apiKeyId, { validation_file: validation.id }),
		);
		await clearCache();
		for (let i = 0; i < 4; i++) {
			expect((await create()).status).toBe(409);
		}
		expect(requests).toHaveLength(3);
	});

	test("uploads validated examples, requests expiry and creates one supervised job with a separate validation input", async () => {
		responses.push(
			fileResponse(),
			fileResponse("file-validation"),
			Response.json({ ...job, validation_file: "file-validation" }),
		);
		const receipt = await ok(await upload());
		expect(receipt).toMatchObject({
			id: file,
			filename: "training.jsonl",
			purpose: "fine-tune",
			bytes: Buffer.byteLength(examples),
		});
		const validation = await ok(await upload());
		const created = await ok(
			await create(receipt.id, binding.apiKeyId, {
				validation_file: validation.id,
			}),
		);
		expect(created).toMatchObject({
			id: job.id,
			training_file: file,
			validation_file: validation.id,
			status: "running",
			trained_tokens: null,
		});
		expect(created).not.toHaveProperty("metadata");
		expect(created).not.toHaveProperty("organization_id");
		expect(requests.map((request) => request.url)).toEqual([
			"https://api.openai.com/v1/files",
			"https://api.openai.com/v1/files",
			`https://api.openai.com${jobs}`,
		]);
		for (const request of requests) {
			expect(
				request.headers.get("authorization") === `Bearer ${providerToken}`,
			).toBe(true);
			expect(request.headers.get("x-test-ip")).toBe("198.51.100.11");
			expect(request.headers.has("x-forwarded-for")).toBe(false);
			expect(request.redirect).toBe("error");
		}
		const form = await requests[0].formData();
		expect(form.get("purpose")).toBe("fine-tune");
		expect(form.get("expires_after[seconds]")).toBe("86400");
		expect(form.get("expires_after[anchor]")).toBe("created_at");
		const data = form.get("file") as File;
		expect(data.name).toBe("training.jsonl");
		expect(await data.text()).toBe(examples);
		const posted = await requests[2].json();
		expect(posted).toMatchObject({
			training_file: "file-input",
			validation_file: "file-validation",
			model,
			method: {
				type: "supervised",
				supervised: { hyperparameters: { n_epochs: 1 } },
			},
		});
		expect((await create()).status).toBe(409);
		expect(requests).toHaveLength(3);
		expect((await ok(await send("/v1/files"))).data).toEqual([]);
		expect((await send(`/v1/files/${file}/content`)).status).toBe(404);
	});

	test("paginates only pinned jobs and retrieves current provider status and actual trained tokens", async () => {
		await seedJob();
		const newer = { ...job, id: "ftjob-second", training_file: "file-second" };
		const finished = {
			...job,
			status: "succeeded",
			trained_tokens: 473,
			finished_at: 1700000300,
			fine_tuned_model: "ft:gpt-4.1-mini:example::test",
		};
		responses.push(
			fileResponse("file-second"),
			Response.json(newer),
			Response.json({ object: "list", data: [newer, finished] }),
			Response.json({
				object: "list",
				data: [finished, { ...job, id: "ftjob-foreign" }],
			}),
			Response.json(finished),
			Response.json(finished),
		);
		const second = await ok(await upload());
		await ok(await create(second.id));
		const first = await ok(await send(`${jobs}?limit=1`));
		expect(first).toMatchObject({
			last_id: newer.id,
			has_more: true,
			data: [{ id: newer.id }],
		});
		const next = await ok(await send(`${jobs}?limit=1&after=${first.last_id}`));
		expect(next).toMatchObject({ has_more: false, data: [{ id: job.id }] });
		const query = new URL(requests[5].url).searchParams;
		expect(query.get("after")).toBe(newer.id);
		expect(query.get("metadata[llmgateway_scope]")).toBe(
			(await requests[1].json()).metadata.llmgateway_scope,
		);
		expect(await ok(await send(`${jobs}/${job.id}`))).toMatchObject({
			status: "succeeded",
			trained_tokens: 473,
			fine_tuned_model: finished.fine_tuned_model,
		});
		expect((await send(`${jobs}/${job.id}/cancel`, "POST")).status).toBe(409);
		expect(requests).toHaveLength(8);
		expect(requests.at(-1)?.method).toBe("GET");
	});

	test("cancels through the pinned credential with a body-less POST", async () => {
		await seedJob();
		responses.push(
			Response.json(job),
			Response.json({ ...job, status: "cancelled" }),
		);
		expect(
			await ok(await send(`${jobs}/${job.id}/cancel`, "POST")),
		).toMatchObject({ status: "cancelled" });
		expect(requests.at(-1)?.method).toBe("POST");
		expect(requests.at(-1)?.url).toBe(
			`https://api.openai.com${jobs}/${job.id}/cancel`,
		);
	});

	test("same-provider projects and sibling keys cannot use another key's files, job IDs or cursors", async () => {
		await seedJob();
		for (const { apiKeyId: key } of [other, sibling]) {
			expect((await create(file, key)).status).toBe(404);
			for (const [path, method] of [
				[`${jobs}?after=${job.id}`, "GET"],
				[`${jobs}/${job.id}`, "GET"],
				[`${jobs}/${job.id}/cancel`, "POST"],
				[`/v1/files/${file}`, "GET"],
				[`/v1/files/${file}`, "DELETE"],
			]) {
				expect((await send(path, method, undefined, key)).status).toBe(404);
			}
		}
		expect(requests).toHaveLength(2);
		responses.push(Response.json({ object: "list", data: [job] }));
		expect(
			(await ok(await send(jobs, "GET", undefined, other.apiKeyId))).data,
		).toEqual([]);
	});

	test("checks legal hold, deletes the upstream file and revokes its handle", async () => {
		responses.push(
			fileResponse(),
			fileResponse(),
			Response.json({ id: "file-input", object: "file", deleted: true }),
		);
		await ok(await upload());
		const path = `/v1/files/${file}`;
		expect(await ok(await send(path))).toMatchObject({ id: file });
		await db
			.update(tables.organization)
			.set({ legalHoldUntil: new Date(Date.now() + 60000) })
			.where(eq(tables.organization.id, "org-id"));
		expect((await send(path, "DELETE")).status).toBe(409);
		await db
			.update(tables.organization)
			.set({ legalHoldUntil: null })
			.where(eq(tables.organization.id, "org-id"));
		expect(await ok(await send(path, "DELETE"))).toEqual({
			id: file,
			object: "file",
			deleted: true,
		});
		expect(requests.at(-1)?.method).toBe("DELETE");
		expect(requests.at(-1)?.url).toBe(
			"https://api.openai.com/v1/files/file-input",
		);
		expect((await create()).status).toBe(404);
		expect((await send(path)).status).toBe(404);
		expect(requests).toHaveLength(3);
	});

	test("reconciles an upstream 404 on delete retry but keeps ownership on ambiguous errors", async () => {
		responses.push(
			fileResponse(),
			new Response(null, { status: 503 }),
			fileResponse(),
			new Response(null, { status: 404 }),
		);
		await ok(await upload());
		const path = `/v1/files/${file}`;
		expect((await send(path, "DELETE")).status).toBe(502);
		await ok(await send(path));
		expect(await ok(await send(path, "DELETE"))).toMatchObject({
			id: file,
			deleted: true,
		});
		expect((await create()).status).toBe(404);
		expect((await send(path)).status).toBe(404);
		expect(requests).toHaveLength(4);
	});

	test("expires scoped ownership without retaining examples or credentials", async () => {
		await seedJob();
		const scope = (await requests[1].json()).metadata.llmgateway_scope;
		for (const [id, max] of [
			[file, 86400],
			[job.id, 30 * 86400],
		] as const) {
			const key = `fine-tuning:${scope}:${id}`;
			const ttl = await storageRedisClient.ttl(key);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(max);
			const stored = await storageRedisClient.get(key);
			expect(stored?.includes(providerToken)).toBe(false);
			expect(stored?.includes("Say hello")).toBe(false);
			await storageRedisClient.expire(key, 0);
		}
		expect((await create()).status).toBe(404);
		expect((await send(`${jobs}/${job.id}`)).status).toBe(404);
		expect(requests).toHaveLength(2);
	});

	test("rejects bad records, structured URLs, invalid UTF-8, duplicate parts and excessive work before egress", async () => {
		for (const value of [
			"",
			"{",
			"{}",
			JSON.stringify({ messages: [example.messages[0]] }),
			JSON.stringify({ ...example, tools: [] }),
			JSON.stringify({
				messages: [
					example.messages[0],
					{
						role: "assistant",
						content: [{ type: "image_url", image_url: "https://example.com" }],
					},
				],
			}),
			new Uint8Array([255]),
		]) {
			expect((await upload(value)).status).toBe(400);
		}
		const form = new FormData();
		form.append("purpose", "fine-tune");
		form.append("file", new File([examples], "train.jsonl"));
		for (const purpose of ["fine-tune", "batch"]) {
			form.set("purpose", "fine-tune");
			form.append("purpose", purpose);
			expect((await send("/v1/files", "POST", form)).status).toBe(400);
		}
		form.set("purpose", "fine-tune");
		form.append("file", new File([examples], "second.jsonl"));
		expect((await send("/v1/files", "POST", form)).status).toBe(400);

		expect(
			(await create(file, binding.apiKeyId, { suffix: "x".repeat(4096) }))
				.status,
		).toBe(413);
		expect(requests).toHaveLength(0);
	});

	test("accepts the exact example and line limits and rejects valid JSONL just over them", async () => {
		const line = JSON.stringify(example);
		const sizedLine = (bytes: number) =>
			line.replace(
				"Hello!",
				`Hello!${"x".repeat(bytes - Buffer.byteLength(line))}`,
			);
		const maxLine = sizedLine(65536);
		const maxFile = `${maxLine}\n${`${line}\n`.repeat(4999)}`;
		responses.push(fileResponse("file-input", maxFile));
		await ok(await upload(maxFile));
		expect((await upload(`${maxFile}${line}\n`)).status).toBe(400);
		expect((await upload(sizedLine(65537))).status).toBe(400);
		const fiveMiB = `${sizedLine(65535)}\n`.repeat(80);
		responses.push(fileResponse("file-large", fiveMiB));
		await ok(await upload(fiveMiB));
		const noFinalLf = `${sizedLine(65535)}\n`.repeat(79) + maxLine;
		responses.push(fileResponse("file-no-lf", noFinalLf));
		await ok(await upload(noFinalLf));
		expect((await upload(fiveMiB.replace("x", "xx"))).status).toBe(413);
		expect(requests).toHaveLength(3);
	});

	test("rejects batch files and unscoped provider file IDs", async () => {
		const batch = await ok(await upload("{}\n", "batch"));
		expect((await create(batch.id)).status).toBe(400);
		expect((await create("file-input")).status).toBe(400);
		expect(requests).toHaveLength(0);
	});

	test("rejects unknown providers and unsupported options", async () => {
		for (const extra of [
			{ model: `unknown/${model}` },
			{ provider: "unknown" },
			{ integrations: [{}] },
			{
				method: {
					type: "supervised",
					supervised: { hyperparameters: { n_epochs: 50 } },
				},
			},
		]) {
			expect((await create(file, binding.apiKeyId, extra)).status).toBe(400);
		}
		expect((await send(`${jobs}?limit=21`)).status).toBe(400);
		expect(requests).toHaveLength(0);
	});

	test("fails closed on credential replacement, revocation or URL overrides with no managed fallback", async () => {
		await seedJob();
		const update = async (
			change: Partial<typeof tables.providerKey.$inferInsert>,
		) =>
			await db
				.update(tables.providerKey)
				.set(change)
				.where(eq(tables.providerKey.id, binding.providerKeyId));
		await update({ status: "inactive" });
		expect((await send(`${jobs}/${job.id}`)).status).toBe(403);
		await update({ status: "active", baseUrl: "https://example.org" });
		expect((await upload()).status).toBe(403);
		await update({
			baseUrl: null,
			...encryptProviderKeyForStorage(
				randomUUID(),
				binding.providerKeyId,
				"org-id",
			),
		});
		expect((await send(`${jobs}/${job.id}/cancel`, "POST")).status).toBe(404);
		expect((await create()).status).toBe(404);
		expect(requests).toHaveLength(2);
	});

	test("requires opt-in, BYOK mode, retention and the organization and key policies", async () => {
		vi.stubEnv("OPENAI_FINE_TUNING_BINDINGS", undefined);
		expect((await upload()).status).toBe(403);
		vi.stubEnv("OPENAI_FINE_TUNING_BINDINGS", JSON.stringify([binding]));
		await db
			.update(tables.project)
			.set({ mode: "hybrid" })
			.where(eq(tables.project.id, binding.projectId));
		expect((await upload()).status).toBe(403);
		await db
			.update(tables.project)
			.set({ mode: "api-keys" })
			.where(eq(tables.project.id, binding.projectId));
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		expect((await upload()).status).toBe(403);
		await db
			.update(tables.organization)
			.set({
				retentionLevel: "retain",
				providerCompliancePolicy: {
					enabled: true,
					allowedProviders: ["openai"],
				},
			})
			.where(eq(tables.organization.id, "org-id"));
		for (const policy of [
			{ zeroDataRetention: true },
			{ blockApiTraining: true },
			{ allowedProviders: ["custom:private"] },
			{ blockedModels: ["gpt-4.1-mini"] },
		]) {
			await db
				.update(tables.apiKey)
				.set({ providerCompliancePolicy: { enabled: true, ...policy } })
				.where(eq(tables.apiKey.id, binding.apiKeyId));
			expect((await upload()).status).toBe(403);
		}
		expect(requests).toHaveLength(0);
	});

	test("applies IAM model restrictions before the multipart upload", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: binding.apiKeyId,
			ruleType: "deny_models",
			ruleValue: { models: ["gpt-4.1-mini"] },
		});
		expect((await upload()).status).toBe(403);
		expect(requests).toHaveLength(0);
	});

	test("rejects new work under spend limits without preventing cancellation", async () => {
		await seedJob();
		await db
			.update(tables.project)
			.set({ usageLimit: "1" })
			.where(eq(tables.project.id, binding.projectId));
		expect((await upload()).status).toBe(403);
		responses.push(
			Response.json(job),
			Response.json({ ...job, status: "cancelled" }),
		);
		expect((await send(`${jobs}/${job.id}/cancel`, "POST")).status).toBe(200);
		expect(requests).toHaveLength(4);
	});

	test("does not submit twice when two clients race to start the same input", async () => {
		responses.push(fileResponse(), Response.json(job));
		await ok(await upload());
		const results = await Promise.all([create(), create()]);
		expect(results.map((response) => response.status).sort()).toEqual([
			200, 409,
		]);
		expect(requests).toHaveLength(2);
	});

	test("an interrupted body cancels the upstream reader", async () => {
		await seedJob();
		const client = new AbortController();
		const cancel = vi.fn();
		responses.push(
			new Response(
				new ReadableStream(
					{
						pull() {
							client.abort();
						},
						cancel,
					},
					{ highWaterMark: 0 },
				),
			),
		);
		const result = await app.request(`${jobs}/${job.id}`, {
			headers: { Authorization: `Bearer ${binding.apiKeyId}` },
			signal: client.signal,
		});
		expect(result.status).toBe(499);
		expect(cancel).toHaveBeenCalledOnce();
	});

	test("sanitizes errors, rejects excessive upstream bodies and never relays a different job", async () => {
		await seedJob();
		const bodyLimit = 256 * 1024;
		responses.push(
			Response.json(
				{ error: { message: `secret ${providerToken}` } },
				{ status: 400 },
			),
			new Response("x".repeat(bodyLimit + 1)),
			Response.json({ ...job, id: "ftjob-wrong" }),
		);
		const response = await send(`${jobs}/${job.id}`);
		expect(response.status).toBe(400);
		const body = await response.json();
		expect(JSON.stringify(body).includes(providerToken)).toBe(false);
		expect(body).toMatchObject({
			error: {
				type: "invalid_request_error",
				code: "fine_tuning_provider_error",
			},
		});
		expect((await send(`${jobs}/${job.id}`)).status).toBe(502);
		expect((await send(`${jobs}/${job.id}`)).status).toBe(502);
	});
});
