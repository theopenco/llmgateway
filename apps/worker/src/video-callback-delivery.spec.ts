import { createServer } from "node:http";
import { performance } from "node:perf_hooks";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { processPendingWebhookDeliveries } from "./services/video-jobs.js";
import { startWorker, stopWorker } from "./worker.js";

import type { AddressInfo } from "node:net";

// stopWorker closes the shared connections; keep them open for other tests.
vi.mock(import("@llmgateway/db"), async (importOriginal) => ({
	...(await importOriginal()),
	closeDatabase: vi.fn(async () => {}),
}));
vi.mock(import("@llmgateway/cache"), async (importOriginal) => ({
	...(await importOriginal()),
	closeRedisClient: vi.fn(async () => {}),
	closeStorageRedisClient: vi.fn(async () => {}),
}));

const ID = "video-callback";
const JOB_IDS = [1, 2, 3].map((n) => `${ID}-${n}`);
// More than a new request may have.
const CALLBACK_LENGTH = 10_000;

const received: string[] = [];
const server = createServer((request, response) => {
	received.push(request.url ?? "");
	request.resume();
	response.end("ok");
});

async function cleanup() {
	await db.delete(tables.organization).where(eq(tables.organization.id, ID));
	await db.delete(tables.user).where(eq(tables.user.id, ID));
}

beforeEach(async () => {
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
	// Only the log queue loops, so the test decides when callbacks are sent.
	vi.stubEnv("WORKER_ROLE", "log-queue");
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	await cleanup();
	await db
		.insert(tables.user)
		.values({ id: ID, email: "video-callback@example.com" });
	await db.insert(tables.organization).values({
		id: ID,
		name: "Test Organization",
		billingEmail: "video-callback@example.com",
	});
	await db
		.insert(tables.project)
		.values({ id: ID, name: "Video callback", organizationId: ID });
	await db.insert(tables.apiKey).values({
		id: ID,
		...hashApiKeyForStorage("video-callback-token"),
		projectId: ID,
		createdBy: ID,
		description: "Test key",
	});
	const callbackUrlOf = (id: string) =>
		`${origin}/${id}/`.padEnd(CALLBACK_LENGTH, "u");
	await db.insert(tables.videoJob).values(
		JOB_IDS.map((id) => ({
			id,
			requestId: id,
			organizationId: ID,
			projectId: ID,
			apiKeyId: ID,
			mode: "api-keys" as const,
			usedMode: "api-keys" as const,
			model: "seedance-2-0",
			usedProvider: "bytedance",
			usedModel: "seedance-2-0",
			upstreamId: id,
			prompt: "A test video",
			status: "completed" as const,
			resultLoggedAt: new Date(),
			callbackUrl: callbackUrlOf(id),
			callbackSecret: "s".repeat(CALLBACK_LENGTH),
			callbackStatus: "pending" as const,
		})),
	);
	await db.insert(tables.webhookDeliveryLog).values(
		JOB_IDS.map((id) => ({
			videoJobId: id,
			eventId: id,
			eventType: "video.completed",
			targetUrl: callbackUrlOf(id),
			nextRetryAt: new Date(0),
		})),
	);
});

afterEach(async () => {
	await stopWorker();
	await new Promise((resolve) => {
		server.close(resolve);
	});
	vi.unstubAllEnvs();
	await cleanup();
});

it("delivers stored jobs with long callbacks and keeps no URL", async () => {
	await startWorker();
	await processPendingWebhookDeliveries();

	expect(received.map((url) => url.split("/")[1]).sort()).toEqual(JOB_IDS);
	const jobs = await db.query.videoJob.findMany({
		where: { projectId: { eq: ID } },
		columns: { callbackStatus: true },
	});
	expect(jobs.map((job) => job.callbackStatus)).toEqual(
		JOB_IDS.map(() => "delivered"),
	);
	expect(
		performance
			.getEntriesByType("resource")
			.filter((entry) => entry.name.includes(ID)),
	).toEqual([]);
});
