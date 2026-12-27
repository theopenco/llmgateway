import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";

import { processWebhookDeliveries } from "@/worker.js";

import {
	encryptDataStreamSecret,
	encryptProviderKeyForStorage,
	runDataStream,
} from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	answerRefusedUrls,
	findDifferences,
	PUBLIC_HOST,
	startFakeNetwork,
} from "@llmgateway/shared/fake-network";

import {
	processPendingVideoJobs,
	processPendingWebhookDeliveries,
} from "./video-jobs.js";

import type { FakeNetwork } from "@llmgateway/shared/fake-network";

const ORG_ID = "refused-url-org";
const PROJECT_ID = "refused-url-project";
const USER_ID = "refused-url-user";
const API_KEY_ID = "refused-url-api-key";
const PROVIDER_KEY_ID = "refused-url-provider-key";
const JOB_ID = "refused-url-job";
const SIGNING_SECRET = "0123456789abcdef";
const PUBLIC_URL = `https://${PUBLIC_HOST}/file`;

let network: FakeNetwork;

beforeAll(async () => {
	network = await startFakeNetwork((_request, response) => {
		response.setHeader("content-type", "application/json");
		response.end('{"status":"running"}');
	});
});

afterAll(async () => {
	await network.close();
});

async function cleanup() {
	await db.delete(tables.lock);
	await db.delete(tables.webhookDeliveryLog);
	await db.delete(tables.videoJob);
	await db.delete(tables.log);
	await db.delete(tables.auditLog);
	await db.delete(tables.dataStream);
	await db.delete(tables.platformWebhookDelivery);
	await db.delete(tables.webhookEndpoint);
	await db.delete(tables.apiKey);
	await db.delete(tables.providerKey);
	await db.delete(tables.project);
	await db.delete(tables.organization);
	await db.delete(tables.user);
}

beforeEach(async () => {
	network.reset();
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
	await cleanup();
	await db
		.insert(tables.user)
		.values({ id: USER_ID, email: "test@example.com" });
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Test Organization",
		billingEmail: "test@example.com",
		retentionLevel: "retain",
	});
	await db
		.insert(tables.project)
		.values({ id: PROJECT_ID, name: "Test Project", organizationId: ORG_ID });
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await cleanup();
});

async function expectOneRecord(record: (url: string) => Promise<unknown>) {
	const lines: Record<string, unknown> = {};
	const answers = await answerRefusedUrls(
		network,
		["text", "lookup", "request"],
		"/file",
		async ({ name, url }) => {
			const warn = vi.spyOn(logger, "warn");
			const answer = await record(url);
			lines[name] = warn.mock.calls
				.filter(([message]) => message === "Refused a URL")
				.map(([, details]) => details);
			warn.mockRestore();
			return answer;
		},
	);
	expect(findDifferences(answers)).toEqual([]);
	for (const { name, url } of answers) {
		expect(lines[name], name).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					host: new URL(url).hostname,
					reason: expect.any(String),
					organizationId: ORG_ID,
					route: expect.any(String),
				}),
			]),
		);
	}
	return answers[0].answer;
}

it("stores the same error for a webhook delivery", async () => {
	const deliver = async (url: string) => {
		await db.delete(tables.platformWebhookDelivery);
		await db.delete(tables.webhookEndpoint);
		await db.insert(tables.webhookEndpoint).values({
			id: "refused-url-endpoint",
			organizationId: ORG_ID,
			projectId: PROJECT_ID,
			url,
			secret: SIGNING_SECRET,
		});
		await db.insert(tables.platformWebhookDelivery).values({
			id: "refused-url-delivery",
			webhookEndpointId: "refused-url-endpoint",
			eventId: "evt_refused_url",
			eventType: "wallet.credited",
			payload: {},
		});
		await processWebhookDeliveries();
		const row = await db.query.platformWebhookDelivery.findFirst();
		return {
			status: row?.status,
			responseStatus: row?.responseStatus,
			attempts: row?.attempts,
			lastError: row?.lastError,
		};
	};
	expect(await expectOneRecord(deliver)).toMatchObject({
		status: "pending",
		attempts: 1,
	});
	expect(await deliver(PUBLIC_URL)).toMatchObject({ status: "delivered" });
});

it("stores the same error for a data stream", async () => {
	const deliver = async (url: string) => {
		const id = "refused-url-stream";
		const past = new Date(Date.now() - 600_000);
		await db.delete(tables.auditLog);
		await db.delete(tables.dataStream);
		await db.insert(tables.auditLog).values({
			id: "refused-url-audit",
			createdAt: past,
			organizationId: ORG_ID,
			userId: USER_ID,
			action: "project.create",
			resourceType: "project",
			resourceId: PROJECT_ID,
		});
		const [stream] = await db
			.insert(tables.dataStream)
			.values({
				id,
				organizationId: ORG_ID,
				name: "Stream",
				source: "audit_logs",
				destination: "webhook",
				config: { url },
				secret: encryptDataStreamSecret(
					{ signingSecret: SIGNING_SECRET },
					id,
					ORG_ID,
				),
				cursorCreatedAt: new Date(past.getTime() - 1000).toISOString(),
				cursorId: "",
			})
			.returning();
		const result = await runDataStream(stream);
		const row = await db.query.dataStream.findFirst();
		return {
			result,
			lastError: row?.lastError,
			failureCount: row?.failureCount,
			enabled: row?.enabled,
		};
	};
	expect(await expectOneRecord(deliver)).toMatchObject({
		failureCount: 1,
		enabled: true,
	});
	expect(await deliver(PUBLIC_URL)).toMatchObject({
		result: { delivered: 1 },
		lastError: null,
	});
});

async function createJob(values: Partial<typeof tables.videoJob.$inferInsert>) {
	await db.delete(tables.webhookDeliveryLog);
	await db.delete(tables.videoJob);
	await db.delete(tables.log);
	await db.insert(tables.videoJob).values({
		id: JOB_ID,
		requestId: "refused-url-request",
		organizationId: ORG_ID,
		projectId: PROJECT_ID,
		apiKeyId: API_KEY_ID,
		providerKeyId: PROVIDER_KEY_ID,
		mode: "api-keys",
		usedMode: "api-keys",
		model: "seedance-2-0",
		usedProvider: "bytedance",
		usedModel: "seedance-2-0",
		upstreamId: "upstream-video-job",
		prompt: "A test video",
		nextPollAt: new Date(0),
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		...values,
	});
}

async function seedKeys(baseUrl: string) {
	await db.delete(tables.apiKey);
	await db.delete(tables.providerKey);
	await db.insert(tables.apiKey).values({
		id: API_KEY_ID,
		...hashApiKeyForStorage("test-token"),
		projectId: PROJECT_ID,
		createdBy: USER_ID,
		description: "Test key",
	});
	await db.insert(tables.providerKey).values({
		id: PROVIDER_KEY_ID,
		...encryptProviderKeyForStorage("test-token", PROVIDER_KEY_ID, ORG_ID),
		provider: "bytedance",
		organizationId: ORG_ID,
		baseUrl,
	});
}

it("stores the same error for a video job", async () => {
	const poll = async (url: string) => {
		await seedKeys(url);
		await createJob({ createdAt: new Date() });
		for (let attempt = 0; attempt < 5; attempt++) {
			await db
				.update(tables.videoJob)
				.set({ nextPollAt: new Date(0) })
				.where(eq(tables.videoJob.id, JOB_ID));
			await processPendingVideoJobs();
		}
		const job = await db.query.videoJob.findFirst();
		const [log] = await db.query.log.findMany();
		return {
			status: job?.status,
			error: job?.error,
			errorDetails: log?.errorDetails,
			content: log?.content,
		};
	};
	expect(await expectOneRecord(poll)).toMatchObject({ status: "failed" });
	expect(await poll(PUBLIC_URL)).not.toMatchObject({ status: "failed" });
});

it("stores the same error for the callback of a video job", async () => {
	const deliver = async (url: string) => {
		await seedKeys(PUBLIC_URL);
		await createJob({
			status: "completed",
			callbackUrl: url,
			callbackSecret: SIGNING_SECRET,
			callbackStatus: "pending",
			nextPollAt: new Date(Date.now() + 3_600_000),
			resultLoggedAt: new Date(),
		});
		await db.insert(tables.webhookDeliveryLog).values({
			videoJobId: JOB_ID,
			eventId: "evt_refused_url",
			eventType: "video.completed",
			targetUrl: url,
			attempt: 1,
			status: "pending",
			nextRetryAt: new Date(0),
		});
		await processPendingWebhookDeliveries();
		const rows = await db.query.webhookDeliveryLog.findMany({
			orderBy: { attempt: "asc" },
		});
		return rows.map(({ status, error, responseStatus, responseBody }) => ({
			status,
			error,
			responseStatus,
			responseBody,
		}));
	};
	expect(await expectOneRecord(deliver)).toMatchObject([
		{ status: "retrying" },
		{ status: "pending" },
	]);
	expect(await deliver(PUBLIC_URL)).toMatchObject([{ status: "delivered" }]);
});
