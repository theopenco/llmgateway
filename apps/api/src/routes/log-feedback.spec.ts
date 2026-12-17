import { randomUUID } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import * as logQueryGuard from "@/lib/log-query-guard.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";

const userId = "test-user-id";
const projectId = "feedback-project";
const organizationId = "feedback-org";
const log = {
	id: "feedback-log",
	requestId: "request-1",
	traceId: "trace-1",
	organizationId,
	projectId,
	apiKeyId: "feedback-key",
	duration: 172,
	cost: 0.125,
	requestedModel: "gpt-4o",
	usedModel: "openai/gpt-4o",
	usedProvider: "openai",
	responseSize: 90,
	mode: "credits",
	usedMode: "credits",
	content: "private answer",
	messages: [{ role: "user", content: "private question" }],
} as const;

const path = `/projects/${projectId}/feedback`;
const byRequest = `${path}?requestId=${log.requestId}`;
const byTrace = `${path}?traceId=${log.traceId}`;
const byLog = `${path}?logId=${log.id}`;
let cookie: string;

function get(url: string) {
	return app.request(url, { headers: { Cookie: cookie } });
}

function put(url: string, body: unknown = { value: 1 }, session = cookie) {
	return app.request(url, {
		method: "PUT",
		headers: { Cookie: session, "Content-Type": "application/json" },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

async function expectDenied(url: string, status = 404) {
	for (const response of [await get(url), await put(url)]) {
		expect(response.status).toBe(status);
		if (status === 404) {
			expect(await response.json()).toEqual({
				error: true,
				status: 404,
				message: "Log not found",
			});
		}
	}
}

describe("project log feedback", () => {
	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: organizationId,
			name: "Test Organization",
			billingEmail: "test@example.com",
			retentionLevel: "retain",
		});
		await db
			.insert(tables.userOrganization)
			.values({ id: "membership", userId, organizationId });
		await db
			.insert(tables.project)
			.values({ id: projectId, organizationId, name: "Test Project" });
		await db.insert(tables.apiKey).values({
			id: log.apiKeyId,
			...hashApiKeyForStorage("test-token"),
			projectId,
			description: "Test API Key",
			createdBy: userId,
		});
		await db.insert(tables.log).values(log);
	});

	afterEach(deleteAll);

	test("retries and replaces one author's vote without changing another's", async () => {
		const reviewer = "second-reviewer";
		const email = "reviewer@example.com";
		const password = randomUUID();
		await db
			.insert(tables.user)
			.values({ id: reviewer, name: "Reviewer", email, emailVerified: true });
		await db.insert(tables.account).values({
			id: "reviewer-account",
			providerId: "credential",
			accountId: reviewer,
			userId: reviewer,
			password: await hashPassword(password),
		});
		await db
			.insert(tables.userOrganization)
			.values({ userId: reviewer, organizationId, role: "admin" });
		const auth = await app.request("/auth/sign-in/email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, password }),
		});
		expect(auth.status).toBe(200);
		const first = await (await put(byRequest)).json();
		const second = await (
			await put(
				byTrace,
				{ value: -1, weight: 0.375 },
				auth.headers.get("set-cookie")!,
			)
		).json();
		expect(second.feedback).toMatchObject({
			userId: reviewer,
			value: -1,
			weight: 0.375,
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			const result = await (await put(byLog, { value: 0.5 })).json();
			expect(result.feedback).toMatchObject({
				id: first.feedback.id,
				userId,
				value: 0.5,
			});
		}
		expect(await (await get(byTrace)).json()).toMatchObject({
			log: { id: log.id, latencyMs: log.duration, cost: log.cost },
			feedback: [
				second.feedback,
				{ id: first.feedback.id, userId, value: 0.5 },
			],
		});
	});

	test("keeps one row per author and paginates only this log's votes", async () => {
		const authors = Array.from({ length: 50 }, (_, index) => ({
			id: `reviewer-${index}`,
			name: "Reviewer",
			email: `reviewer${index}@example.com`,
		}));
		await db.insert(tables.user).values(authors);
		await db.insert(tables.logFeedback).values(
			authors.map(({ id }) => ({
				projectId,
				logId: log.id,
				userId: id,
				value: -1,
			})),
		);
		expect((await put(byRequest)).status).toBe(200);
		const first = await (await get(byTrace)).json();
		expect(first.feedback).toHaveLength(50);
		expect(first.nextCursor).toEqual(expect.any(String));
		const last = await get(`${byTrace}&cursor=${first.nextCursor}`);
		expect(await last.json()).toMatchObject({
			feedback: [{ userId, value: 1 }],
			nextCursor: null,
		});

		await db
			.update(tables.log)
			.set({ dataRetentionCleanedUp: true })
			.where(eq(tables.log.id, log.id));
		await db.insert(tables.log).values({ ...log, id: "replacement" });
		expect((await put(byRequest)).status).toBe(200);
		for (const selector of [byTrace, byRequest]) {
			expect((await get(`${selector}&cursor=${first.nextCursor}`)).status).toBe(
				404,
			);
		}
	});

	test("rechecks retention after project access and before saving a vote", async () => {
		const acquire = logQueryGuard.acquireLogQuerySlot;
		const slot = vi
			.spyOn(logQueryGuard, "acquireLogQuerySlot")
			.mockImplementationOnce(async (scope) => {
				await db
					.update(tables.organization)
					.set({ retentionLevel: "none" })
					.where(eq(tables.organization.id, organizationId));
				return await acquire(scope);
			});
		try {
			expect((await put(byLog)).status).toBe(404);
			expect(slot).toHaveBeenCalledOnce();
			expect(await db.select().from(tables.logFeedback)).toEqual([]);
		} finally {
			slot.mockRestore();
		}
	});

	test("requires a session for reads and writes", async () => {
		cookie = "";
		await expectDenied(byRequest, 401);
	});

	test("links the caller's vote to one log across selectors and joins current metrics without payloads", async () => {
		const input = {
			value: -0.5,
			weight: 0.25,
			metadata: { reason: "incomplete", turns: 2, retry: true },
		};
		const empty = await get(byRequest);
		expect(empty.status).toBe(200);
		expect(await empty.json()).toMatchObject({
			feedback: [],
			nextCursor: null,
		});
		const saved = await put(byRequest, input);
		expect(saved.status).toBe(200);
		const { feedback } = await saved.json();
		expect(feedback).toMatchObject({
			...input,
			userId,
			createdAt: expect.any(String),
			updatedAt: expect.any(String),
		});

		await db
			.update(tables.log)
			.set({ duration: 235, cost: null })
			.where(eq(tables.log.id, log.id));
		const read = await get(byTrace);
		expect(read.headers.get("cache-control")).toContain("no-store");
		expect(await read.json()).toEqual({
			log: {
				id: log.id,
				projectId,
				requestId: log.requestId,
				traceId: log.traceId,
				usedModel: log.usedModel,
				usedProvider: log.usedProvider,
				latencyMs: 235,
				cost: null,
				estimatedCost: false,
			},
			feedback: [feedback],
			nextCursor: null,
		});
		expect((await put(byLog, { value: 0 })).status).toBe(200);
		const again = await get(byRequest);
		expect(await again.json()).toMatchObject({
			feedback: [
				{ id: feedback.id, userId, value: 0, weight: 1, metadata: {} },
			],
		});
	});

	test("rejects ambiguous selectors and never chooses an arbitrary matching log", async () => {
		for (const url of [
			path,
			`${byRequest}&traceId=trace-1`,
			`${path}?traceId=`,
			`${path}?id=unknown`,
		]) {
			await expectDenied(url, 400);
		}
		await db.insert(tables.log).values({ ...log, id: "duplicate" });
		await expectDenied(byRequest, 409);
		await expectDenied(byTrace, 409);
		expect((await put(byLog)).status).toBe(200);
		expect(await (await get(`${path}?logId=duplicate`)).json()).toMatchObject({
			feedback: [],
		});
	});

	test("isolates identical request and trace IDs between projects and organizations", async () => {
		await db.insert(tables.organization).values({
			id: "foreign",
			name: "Other",
			billingEmail: "other@example.com",
			retentionLevel: "retain",
		});
		for (const orgId of [organizationId, "foreign"]) {
			const id = `other-${orgId}`;
			await db
				.insert(tables.project)
				.values({ id, organizationId: orgId, name: "Other project" });
			await db.insert(tables.apiKey).values({
				id,
				...hashApiKeyForStorage(id),
				projectId: id,
				description: "Other key",
				createdBy: userId,
			});
			await db.insert(tables.log).values({
				...log,
				id,
				projectId: id,
				organizationId: orgId,
				apiKeyId: id,
				duration: 999,
			});
			await expectDenied(`${path}?logId=${id}`);
		}
		await expectDenied(
			`/projects/other-foreign/feedback?requestId=${log.requestId}`,
		);
		await expectDenied(`${path}?traceId=missing`);
		const result = await put(byTrace);
		expect(await result.json()).toMatchObject({
			log: { id: log.id, latencyMs: log.duration, cost: log.cost },
		});
		expect(
			await (
				await get(
					`/projects/other-${organizationId}/feedback?requestId=${log.requestId}`,
				)
			).json(),
		).toMatchObject({ feedback: [] });
	});

	test("requires a project grant and restricts developers to their own keys", async () => {
		await db.update(tables.userOrganization).set({ role: "developer" });
		await expectDenied(byRequest);
		await db
			.insert(tables.userProject)
			.values({ userOrganizationId: "membership", projectId });
		await db
			.insert(tables.organizationTeam)
			.values({ id: "team", organizationId, name: "Test Team" });
		await db.update(tables.userOrganization).set({ teamId: "team" });
		await expectDenied(byTrace);
		await db
			.insert(tables.organizationTeamProject)
			.values({ teamId: "team", projectId });
		expect((await put(byTrace)).status).toBe(200);
		await db.insert(tables.user).values({
			id: "another-user",
			name: "Another",
			email: "another@example.com",
		});
		await db.update(tables.apiKey).set({ createdBy: "another-user" });
		await expectDenied(byLog);
		await db
			.update(tables.userOrganization)
			.set({ role: "project_admin", teamId: null });
		expect((await get(byLog)).status).toBe(200);
		await db.update(tables.project).set({ status: "deleted" });
		await expectDenied(byRequest);
	});

	test("will not attach to expired, cleaned, future or EU requests or bypass retention settings", async () => {
		const cutoff = getLogRetentionCutoff();
		await db
			.insert(tables.log)
			.values({ ...log, id: "metadata-only", messages: null, content: null });
		await expectDenied(`${path}?logId=metadata-only`);
		for (const [id, overrides] of Object.entries({
			expired: { createdAt: new Date(cutoff.getTime() - 1000) },
			cleaned: { dataRetentionCleanedUp: true },
			future: { createdAt: new Date(Date.now() + 60_000) },
			eu: { gatewayRegion: "eu" },
		})) {
			await db.insert(tables.log).values({ ...log, ...overrides, id });
			await expectDenied(`${path}?logId=${id}`);
		}
		const providerCompliancePolicy = { enabled: true, zeroDataRetention: true };
		await db.insert(tables.apiKey).values({
			id: "restricted-key",
			...hashApiKeyForStorage("restricted-key"),
			projectId,
			description: "Restricted",
			createdBy: userId,
			providerCompliancePolicy,
		});
		await db
			.insert(tables.log)
			.values({ ...log, id: "restricted", apiKeyId: "restricted-key" });
		await expectDenied(`${path}?logId=restricted`);
		expect(await (await get(byTrace)).json()).toMatchObject({
			log: { id: log.id },
		});
		await db.update(tables.apiKey).set({ providerCompliancePolicy });
		await expectDenied(byTrace);
		await db
			.update(tables.apiKey)
			.set({ providerCompliancePolicy: null })
			.where(eq(tables.apiKey.id, log.apiKeyId));
		await db.update(tables.organization).set({ providerCompliancePolicy });
		await expectDenied(byRequest);
		await db
			.update(tables.organization)
			.set({ providerCompliancePolicy: null, retentionLevel: "none" });
		await expectDenied(byLog);
		expect(await db.select().from(tables.logFeedback)).toEqual([]);
	});

	test("bounds input and rejects forged attribution and request metrics", async () => {
		const labels = (n: number, length: number) =>
			Object.fromEntries(
				Array.from({ length: n }, (_, i) => [`tag${i}`, "a".repeat(length)]),
			);
		for (const input of [
			'{"value":1e999}',
			'{"value":-1e999}',
			'{"value":1,"weight":1e999}',
			'{"value":1,"weight":-1e999}',
			'{"value":1,"metadata":{"tag":1e999}}',
			{},
			{ value: 2 },
			{ value: -2 },
			{ value: "1" },
			{ value: 1, weight: 0 },
			{ value: 1, weight: 2 },
			{ value: 1, userId: "other" },
			{ value: 1, cost: 1 },
			{ value: 1, logId: "other" },
			{ value: 1, metadata: { nested: {} } },
			{ value: 1, metadata: { tag: "\u0000" } },
			{ value: 1, metadata: labels(17, 1) },
			{ value: 1, metadata: labels(1, 129) },
			{ value: 1, metadata: labels(16, 128) },
		]) {
			expect((await put(byRequest, input)).status).toBe(400);
		}
		expect(
			(await put(byLog, { value: 1, metadata: labels(1, 5000) })).status,
		).toBe(413);
		expect(await db.select().from(tables.logFeedback)).toEqual([]);
	});
});
