import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	createEvaluationBatch,
	deleteExpiredEvaluations,
	processNextEvaluationSample,
} from "@llmgateway/actions";
import { db, eq, sql, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";

const projectId = "evaluations-project";
const organizationId = "evaluations-org";
const userId = "test-user-id";
const promptId = "support";
const root = `/projects/${projectId}/evaluations/datasets`;
const reviewed = {
	name: "accepted",
	promptId,
	reviewed: true,
	referenceLogIds: ["approved"],
};
const pair = {
	referenceLogId: "approved",
	baselineLogId: "before",
	candidateLogId: "after",
};
const experiment = { baselineVersion: 1, candidateVersion: 2, pairs: [pair] };
const sample = { referenceLogId: "approved", logId: "live" };
const zdr = { enabled: true, zeroDataRetention: true };
const question = "Unique reviewed question";
const answer = "Unique approved response";

function log(
	id: string,
	overrides: Partial<typeof tables.log.$inferInsert> = {},
): typeof tables.log.$inferInsert {
	return {
		id,
		projectId,
		createdAt: new Date(Date.now() - 1000),
		organizationId,
		apiKeyId: "test-key",
		requestId: `request-${id}`,
		traceId: "shared-trace",
		duration: 42,
		requestedModel: "model",
		usedProvider: "provider",
		usedModel: "provider/model",
		responseSize: 100,
		mode: "credits",
		usedMode: "credits",
		totalTokens: "19",
		cost: 0.125,
		messages: [
			{ role: "system", content: "Be brief" },
			{ role: "user", content: question },
		],
		content: answer,
		finishReason: "stop",
		...overrides,
	};
}

describe("retained trace evaluations", () => {
	let cookie: string;
	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{
				id: organizationId,
				name: "Test Organization",
				billingEmail: "eval@example.com",
				retentionLevel: "retain",
			},
			{
				id: "other-org",
				name: "Other Organization",
				billingEmail: "other@example.com",
				retentionLevel: "retain",
			},
		]);
		await db
			.insert(tables.userOrganization)
			.values({ id: "membership", organizationId, userId, role: "owner" });
		await db.insert(tables.project).values([
			{ id: projectId, organizationId, name: "Evaluations" },
			{ id: "sibling", organizationId, name: "Sibling" },
			{ id: "other-project", organizationId: "other-org", name: "Other" },
		]);
		await db.insert(tables.apiKey).values([
			{
				id: "test-key",
				projectId,
				createdBy: userId,
				description: "Test",
				...hashApiKeyForStorage("test-token"),
			},
			{
				id: "production-key",
				projectId,
				createdBy: userId,
				description: "Production",
				...hashApiKeyForStorage("test-token-2"),
			},
		]);
		await db.insert(tables.prompt).values([
			{
				id: promptId,
				organizationId,
				projectId,
				name: "Support",
				latestVersion: 2,
			},
			{
				id: "other-prompt",
				organizationId,
				projectId: "sibling",
				name: "Other",
				latestVersion: 1,
			},
		]);
		await db.insert(tables.promptVersion).values([
			{
				promptId,
				version: 1,
				messages: [{ role: "system", content: "Be brief" }],
			},
			{
				promptId,
				version: 2,
				messages: [{ role: "system", content: "Be concise" }],
			},
		]);
		await db.insert(tables.log).values([
			log("approved"),
			log("before", { promptId, promptVersion: 1 }),
			log("after", {
				promptId,
				promptVersion: 2,
				content: "Unique approved",
				duration: 75,
				cost: 0.25,
				totalTokens: "38",
			}),
			log("live", {
				promptId,
				promptVersion: 2,
				promptLabel: "production",
				content: "different",
				apiKeyId: "production-key",
			}),
		]);
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	function call(method: string, path: string, body?: unknown) {
		return app.request(path, {
			method,
			headers: { "Content-Type": "application/json", Cookie: cookie },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}
	async function createDataset(options = {}) {
		const response = await call("POST", root, { ...reviewed, ...options });
		expect(response.status).toBe(200);
		const { dataset } = await response.json();
		expect(dataset.reviewedBy).toBe(userId);
		return `${root}/${dataset.id}`;
	}
	async function run() {
		const path = await createDataset();
		const response = await call("POST", `${path}/experiments`, experiment);
		expect(response.status).toBe(200);
		const body = await response.json();
		return `${path}/experiments/${body.experiment.id}`;
	}

	test.each([
		[0.6666666666666667, false],
		[0.6666666666666665, true],
	] as const)(
		"compares repeating F1 drops before rounding at maxDrop %s",
		async (maxDrop, regressed) => {
			await db
				.update(tables.log)
				.set({ content: "Unique approved other" })
				.where(eq(tables.log.id, "before"));
			await db
				.update(tables.log)
				.set({ content: "different" })
				.where(eq(tables.log.id, "after"));
			const path = await createDataset({ scorer: "token_f1_v1", maxDrop });
			const result = await (
				await call("POST", `${path}/experiments`, experiment)
			).json();
			const change = { delta: -0.666666666667, regressed };
			expect(result.experiment.results[0]).toMatchObject(change);
			expect(result.experiment.summary).toMatchObject({
				...change,
				regressions: Number(regressed),
			});
		},
	);

	test("defers a failed settlement and scores the next sample in the same batch", async () => {
		const path = `${await run()}/production`;
		await db
			.insert(tables.log)
			.values(
				log("healthy", {
					promptId,
					promptVersion: 2,
					promptLabel: "production",
				}),
			);
		for (const logId of ["live", "healthy"]) {
			expect((await call("POST", path, { ...sample, logId })).status).toBe(202);
		}
		await db.execute(
			sql`alter table evaluation_sample add constraint fail_settlement check (log_id <> 'live' or status = 'queued')`,
		);
		try {
			const batch = createEvaluationBatch(() => false);
			await batch();
			const rows = await db
				.select()
				.from(tables.evaluationSample)
				.orderBy(tables.evaluationSample.createdAt);
			expect(rows).toMatchObject([
				{
					logId: "live",
					status: "queued",
					observation: null,
					finishedAt: null,
				},
				{ logId: "healthy", status: "scored" },
			]);
			expect(await processNextEvaluationSample()).toBe(false);
		} finally {
			await db.execute(
				sql`alter table evaluation_sample drop constraint fail_settlement`,
			);
		}
		await db
			.update(tables.evaluationSample)
			.set({ nextAttemptAt: new Date(0) })
			.where(eq(tables.evaluationSample.logId, "live"));
		expect(await processNextEvaluationSample()).toBe(true);
		expect(
			await db.$count(
				tables.evaluationSample,
				eq(tables.evaluationSample.status, "scored"),
			),
		).toBe(2);
	});

	test("scores live samples despite a cleanup lock timeout and backs off cleanup", async () => {
		const path = await run();
		expect((await call("POST", `${path}/production`, sample)).status).toBe(202);
		const samples = tables.evaluationSample;
		await db
			.insert(samples)
			.values({
				...sample,
				logId: "expired",
				experimentId: path.split("/").at(-1)!,
				createdBy: userId,
				expiresAt: new Date(0),
			});
		const batch = createEvaluationBatch(() => false);
		await db.transaction(async (tx) => {
			await tx
				.select()
				.from(samples)
				.where(eq(samples.logId, "expired"))
				.for("update");
			await batch();
		});
		expect(await db.$count(samples, eq(samples.status, "scored"))).toBe(1);
		await batch();
		expect(await db.$count(samples)).toBe(2);
		await deleteExpiredEvaluations();
		expect(await db.$count(samples)).toBe(1);
	});

	test("persists paired observations, not payloads; reruns exactly after deployment changes", async () => {
		const path = await createDataset({ scorer: "token_f1_v1", maxDrop: 0.2 });
		const list = await call("GET", root);
		expect(list.headers.get("Cache-Control")).toContain("no-store");
		expect((await list.json()).datasets[0]).not.toHaveProperty(
			"referenceLogIds",
		);
		const first = await call("POST", `${path}/experiments`, experiment);
		expect(first.status).toBe(200);
		const { experiment: result } = await first.json();
		expect(result.summary).toMatchObject({
			count: 1,
			delta: -0.2,
			regressions: 0,
			regressed: false,
			baseline: { meanScore: 1, meanDurationMs: 42, totalCost: "0.125" },
			candidate: { meanScore: 0.8, meanDurationMs: 75, totalCost: "0.25" },
		});
		expect(result.results[0].candidate).toMatchObject({
			logId: "after",
			totalTokens: "38",
			score: 0.8,
		});
		await db
			.insert(tables.promptLabel)
			.values({ promptId, version: 1, label: "production" });
		const rerun = await call("POST", `${path}/experiments`, {
			rerunOf: result.id,
		});
		expect(rerun.status).toBe(200);
		const repeated = (await rerun.json()).experiment;
		expect(repeated).toMatchObject({
			rerunOf: result.id,
			results: result.results,
			summary: result.summary,
		});
		expect(repeated.id).not.toBe(result.id);
		const retry = await call("POST", `${path}/experiments`, {
			rerunOf: result.id,
		});
		expect((await retry.json()).experiment).toEqual(repeated);
		const detail = await (await call("GET", path)).json();
		expect(detail.dataset.referenceLogIds).toEqual(["approved"]);
		expect(detail.experiments).toHaveLength(2);
		const messages = [{ role: "user", content: "Second input" }];
		await db.insert(tables.log).values([
			log("second", { messages }),
			log("old", {
				messages,
				promptId,
				promptVersion: 1,
				content: "wrong",
				billingCost: "0.000000001",
			}),
			log("new", { messages, promptId, promptVersion: 2, cost: null }),
		]);
		const paired = await createDataset({
			referenceLogIds: ["approved", "second"],
		});
		const mixed = await call("POST", `${paired}/experiments`, {
			...experiment,
			pairs: [
				{
					referenceLogId: "second",
					baselineLogId: "old",
					candidateLogId: "new",
				},
				pair,
			],
		});
		expect(mixed.status).toBe(200);
		const comparison = (await mixed.json()).experiment;
		expect(comparison.summary).toMatchObject({
			count: 2,
			delta: 0,
			regressed: false,
			regressions: 1,
			baseline: { totalCost: "0.125000001" },
			candidate: { totalCost: null },
		});
		expect(comparison.results).toMatchObject([
			{ referenceLogId: "approved", delta: -1, regressed: true },
			{ referenceLogId: "second", delta: 1, regressed: false },
		]);
		const reordered = await call("POST", `${paired}/experiments`, {
			...experiment,
			pairs: [
				pair,
				{
					referenceLogId: "second",
					baselineLogId: "old",
					candidateLogId: "new",
				},
			],
		});
		expect((await reordered.json()).experiment).toEqual(comparison);
		const saved = JSON.stringify([
			await db.select().from(tables.evaluationDataset),
			await db.select().from(tables.evaluationExperiment),
			detail,
			repeated,
		]);
		expect(saved).not.toContain(question);
		expect(saved).not.toContain(answer);
	});

	test("counts only live records before cleanup and serializes experiment retries at capacity", async () => {
		const expiry = (index: number) =>
			index === 0 ? new Date(0) : new Date(Date.now() + 60000);
		await db.insert(tables.evaluationDataset).values(
			Array.from({ length: 50 }, (_, index) => ({
				projectId,
				promptId,
				reviewedBy: userId,
				name: `set-${index}`,
				referenceLogIds: ["approved"],
				scorer: "exact_v1" as const,
				maxDrop: "0",
				expiresAt: expiry(index),
			})),
		);
		const path = await createDataset();
		expect((await call("POST", root, reviewed)).status).toBe(409);
		const datasetId = path.split("/").at(-1)!;
		await db.insert(tables.evaluationExperiment).values(
			Array.from({ length: 20 }, (_, index) => ({
				datasetId,
				createdBy: userId,
				baselineVersion: 2,
				candidateVersion: 1,
				results: [],
				expiresAt: expiry(index),
			})),
		);
		const [first, retry] = await Promise.all([
			call("POST", `${path}/experiments`, experiment),
			call("POST", `${path}/experiments`, experiment),
		]);
		expect([first.status, retry.status]).toEqual([200, 200]);
		const result = (await first.json()).experiment;
		expect((await retry.json()).experiment).toEqual(result);
		expect(await db.$count(tables.evaluationExperiment)).toBe(21);
		expect(
			(await call("POST", `${path}/experiments`, { rerunOf: result.id }))
				.status,
		).toBe(409);
		await db.insert(tables.evaluationSample).values(
			Array.from({ length: 50 }, (_, index) => ({
				experimentId: result.id,
				createdBy: userId,
				referenceLogId: "approved",
				logId: `sample-${index}`,
				expiresAt: expiry(index),
			})),
		);
		const production = `${path}/experiments/${result.id}/production`;
		expect((await call("POST", production, sample)).status).toBe(202);
		await db
			.insert(tables.log)
			.values(
				log("extra", { promptId, promptVersion: 2, promptLabel: "production" }),
			);
		expect(
			(await call("POST", production, { ...sample, logId: "extra" })).status,
		).toBe(409);
	});

	test("queues production explicitly, deduplicates retries and reports matched regressions exactly once", async () => {
		const path = await run();
		expect(await processNextEvaluationSample()).toBe(false);
		const queued = await Promise.all([
			call("POST", `${path}/production`, sample),
			call("POST", `${path}/production`, sample),
		]);
		expect(queued.map((res) => res.status)).toEqual([202, 202]);
		expect(await queued[0].json()).toEqual(await queued[1].json());
		expect(
			await db.$count(
				tables.auditLog,
				eq(tables.auditLog.action, "evaluation.enqueue"),
			),
		).toBe(1);
		const pending = await (await call("GET", path)).json();
		expect(pending.production).toMatchObject({ queued: 1, summary: null });
		expect(pending.experiment.summary).toMatchObject({
			delta: -1,
			regressed: true,
		});
		const workers = await Promise.all([
			processNextEvaluationSample(),
			processNextEvaluationSample(),
		]);
		expect(workers.filter(Boolean)).toHaveLength(1);
		const response = await call("GET", path);
		const body = await response.json();
		expect(body.production).toMatchObject({
			queued: 0,
			unavailable: 0,
			summary: { count: 1, regressions: 1, delta: -1, regressed: true },
		});
		expect(body.production.samples[0].result.candidate.logId).toBe("live");
		expect(JSON.stringify(body)).not.toContain(answer);
		await db
			.update(tables.apiKey)
			.set({ providerCompliancePolicy: zdr })
			.where(eq(tables.apiKey.id, "production-key"));
		const hidden = await (await call("GET", path)).json();
		expect(hidden.production).toMatchObject({ unavailable: 1, summary: null });
		expect(hidden.production.samples[0].result).toBeNull();
	});

	test("never persists a score if the production key switches to ZDR before pickup", async () => {
		const path = await run();
		expect((await call("POST", `${path}/production`, sample)).status).toBe(202);
		await db
			.update(tables.apiKey)
			.set({ providerCompliancePolicy: zdr })
			.where(eq(tables.apiKey.id, "production-key"));
		expect(await processNextEvaluationSample()).toBe(true);
		expect(await db.select().from(tables.evaluationSample)).toMatchObject([
			{ status: "unavailable", observation: null },
		]);
		await db
			.update(tables.apiKey)
			.set({ providerCompliancePolicy: null })
			.where(eq(tables.apiKey.id, "production-key"));
		expect((await (await call("GET", path)).json()).production).toMatchObject({
			queued: 0,
			unavailable: 1,
			summary: null,
		});
	});

	test("requires explicit review, bounded unique cases and eligible retained text", async () => {
		for (const body of [
			{ reviewed: false },
			{ reviewed: undefined },
			{ referenceLogIds: [] },
			{ referenceLogIds: Array(17).fill("approved") },
			{ referenceLogIds: ["approved", "before"] },
			{ scorer: "remote" },
			{ maxDrop: 2 },
			{ url: "https://example.com" },
		]) {
			expect((await call("POST", root, { ...reviewed, ...body })).status).toBe(
				400,
			);
		}
		await db.insert(tables.log).values([
			log("stale", {
				createdAt: new Date(getLogRetentionCutoff().getTime() - 1000),
			}),
			log("future", { createdAt: new Date(Date.now() + 60000) }),
			log("cleaned", { dataRetentionCleanedUp: true }),
			log("hidden", { content: null }),
			log("no-input", { messages: null }),
			log("region", { gatewayRegion: "eu" }),
			log("failed", { hasError: true }),
			log("large", { content: "x".repeat(32769) }),
			log("multiturn", {
				messages: [
					{ role: "assistant", content: "prior" },
					{ role: "user", content: question },
				],
			}),
		]);
		for (const ref of [
			"stale",
			"future",
			"cleaned",
			"hidden",
			"no-input",
			"region",
			"failed",
			"large",
			"multiturn",
		]) {
			expect(
				(await call("POST", root, { ...reviewed, referenceLogIds: [ref] }))
					.status,
			).toBe(404);
		}
		expect(await db.$count(tables.evaluationDataset)).toBe(0);
	});

	test("isolates project, prompt, version, trace and project-admin grants", async () => {
		expect((await app.request(root)).status).toBe(401);
		expect(
			(
				await app.request(root, {
					headers: { Authorization: "Bearer test-token" },
				})
			).status,
		).toBe(401);
		const path = await run();
		for (const other of ["sibling", "other-project"]) {
			expect((await call("GET", path.replace(projectId, other))).status).toBe(
				404,
			);
			expect(
				(
					await call(
						"POST",
						`${path.replace(projectId, other)}/production`,
						sample,
					)
				).status,
			).toBe(404);
		}
		expect(
			(await call("POST", root, { ...reviewed, promptId: "other-prompt" }))
				.status,
		).toBe(404);
		await db
			.insert(tables.log)
			.values([
				log("foreign", { projectId: "sibling" }),
				log("foreign-org", { organizationId: "other-org" }),
			]);
		for (const other of ["foreign", "foreign-org"]) {
			expect(
				(await call("POST", root, { ...reviewed, referenceLogIds: [other] }))
					.status,
			).toBe(404);
		}
		await db.update(tables.userOrganization).set({ role: "project_admin" });
		expect((await call("GET", path)).status).toBe(404);
		await db
			.insert(tables.userProject)
			.values({ userOrganizationId: "membership", projectId });
		expect((await call("GET", path)).status).toBe(200);
		await db.update(tables.userOrganization).set({ role: "developer" });
		expect((await call("GET", path)).status).toBe(404);
		expect((await call("POST", root, reviewed)).status).toBe(404);
	});

	test("rejects mismatched, incomplete, missing or mislabeled comparisons", async () => {
		const path = await createDataset();
		await db.insert(tables.prompt).values({
			id: "same-project",
			projectId,
			organizationId,
			name: "Another",
			latestVersion: 2,
		});
		await db.insert(tables.promptVersion).values({
			promptId: "same-project",
			version: 2,
			messages: [{ role: "system", content: "Be concise" }],
		});
		await db.insert(tables.log).values([
			log("wrong-input", {
				promptId,
				promptVersion: 2,
				messages: [{ role: "user", content: "different" }],
			}),
			log("wrong-prompt", { promptId: "same-project", promptVersion: 2 }),
			log("not-live", { promptId, promptVersion: 2 }),
		]);
		for (const options of [
			{ candidateVersion: 1 },
			{ candidateVersion: "latest" },
			{ pairs: [pair, pair] },
			{ pairs: [{ ...pair, referenceLogId: "other" }] },
			...["before", "wrong-prompt", "wrong-input"].map((candidateLogId) => ({
				pairs: [{ ...pair, candidateLogId }],
			})),
		]) {
			expect(
				(
					await call("POST", `${path}/experiments`, {
						...experiment,
						...options,
					})
				).status,
			).toBe(400);
		}
		expect(
			(
				await call("POST", `${path}/experiments`, {
					...experiment,
					candidateVersion: 3,
				})
			).status,
		).toBe(404);
		expect(await db.$count(tables.evaluationExperiment)).toBe(0);
		const runPath = await run();
		expect(
			(
				await call("POST", `${runPath}/production`, {
					...sample,
					logId: "not-live",
				})
			).status,
		).toBe(400);
		expect(
			(
				await call("POST", `${path}/experiments`, {
					rerunOf: runPath.split("/").at(-1),
				})
			).status,
		).toBe(404);
	});

	test("rechecks retention, EU mode and assignment after queueing; deletion still works with retention off", async () => {
		const path = await run();
		const datasetPath = path.split("/experiments")[0];
		expect((await call("POST", `${path}/production`, sample)).status).toBe(202);
		await db.update(tables.userOrganization).set({ role: "developer" });
		expect(await processNextEvaluationSample()).toBe(true);
		await db.update(tables.userOrganization).set({ role: "admin" });
		expect(
			(await (await call("GET", path)).json()).production.unavailable,
		).toBe(1);
		vi.stubEnv("GATEWAY_REGION", "eu");
		expect((await call("GET", path)).status).toBe(403);
		vi.unstubAllEnvs();
		await db
			.update(tables.organization)
			.set({ providerCompliancePolicy: zdr })
			.where(eq(tables.organization.id, organizationId));
		expect((await call("GET", path)).status).toBe(403);
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none", providerCompliancePolicy: null })
			.where(eq(tables.organization.id, organizationId));
		expect((await call("POST", root, reviewed)).status).toBe(403);
		expect((await call("DELETE", datasetPath)).status).toBe(200);
		expect(await db.$count(tables.evaluationSample)).toBe(0);
		expect(await db.$count(tables.evaluationExperiment)).toBe(0);
		expect(await db.$count(tables.log)).toBe(4);
	});

	test("never scores a redacted reference and removes expired evaluations", async () => {
		const path = await run();
		expect((await call("POST", `${path}/production`, sample)).status).toBe(202);
		await db
			.update(tables.log)
			.set({ messages: null, content: null, dataRetentionCleanedUp: true })
			.where(eq(tables.log.id, "approved"));
		expect(await processNextEvaluationSample()).toBe(true);
		expect((await db.select().from(tables.evaluationSample))[0]).toMatchObject({
			status: "unavailable",
			observation: null,
		});
		expect((await call("GET", path)).status).toBe(404);
		await db.update(tables.evaluationDataset).set({ expiresAt: new Date(0) });
		await deleteExpiredEvaluations();
		expect(await db.$count(tables.evaluationDataset)).toBe(0);
		expect(await db.$count(tables.evaluationSample)).toBe(0);
	});
});
