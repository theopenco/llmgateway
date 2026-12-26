import { randomBytes } from "node:crypto";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, isNull, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getProviderEnvConfig,
	isStealthProvider,
	models,
	providers,
} from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { toCustomerLog } from "@llmgateway/shared/customer-log";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@llmgateway/shared/provider-errors";
import {
	estimateVideoCostUsd,
	estimateVideoInputDurationSeconds,
} from "@llmgateway/shared/video-generation-config";

import {
	processPendingVideoJobs,
	processPendingWebhookDeliveries,
} from "./video-jobs.js";

import type { ModelDefinition, ProviderId } from "@llmgateway/models";

const projectId = "video-billing-project";
const organizationId = "video-billing-org";
const apiKeyId = "video-billing-key";
const providerKeyId = "video-billing-provider-key";
const userId = "video-billing-user";
const jobId = "video-billing-job";
const fetchMock = vi.fn<typeof fetch>();

async function cleanup() {
	await db
		.delete(tables.webhookDeliveryLog)
		.where(eq(tables.webhookDeliveryLog.videoJobId, jobId));
	await db
		.delete(tables.videoJob)
		.where(eq(tables.videoJob.projectId, projectId));
	await db.delete(tables.log).where(eq(tables.log.projectId, projectId));
	await db.delete(tables.apiKey).where(eq(tables.apiKey.id, apiKeyId));
	await db
		.delete(tables.providerKey)
		.where(eq(tables.providerKey.organizationId, organizationId));
	await db.delete(tables.project).where(eq(tables.project.id, projectId));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
}

beforeEach(async () => {
	await cleanup();
	await db
		.insert(tables.user)
		.values({ id: userId, email: "video-billing@example.com" });
	await db.insert(tables.organization).values({
		id: organizationId,
		name: "Test Organization",
		billingEmail: "video-billing@example.com",
		retentionLevel: "retain",
	});
	await db
		.insert(tables.project)
		.values({ id: projectId, name: "Video billing", organizationId });
	await db.insert(tables.apiKey).values({
		id: apiKeyId,
		...hashApiKeyForStorage("test-token"),
		projectId,
		createdBy: userId,
		description: "Test key",
	});
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await cleanup();
});

async function createJob(
	options: {
		model?: string;
		provider?: string;
		resolution?: string;
		includeAudio?: boolean;
		hasVideoInput?: boolean;
		duration?: number;
		requestedResolution?: string;
		safetyIdentifier?: string;
	} = {},
) {
	const provider = options.provider ?? "bytedance";
	await db.insert(tables.providerKey).values({
		id: providerKeyId,
		...encryptProviderKeyForStorage(
			"test-token",
			providerKeyId,
			organizationId,
		),
		provider,
		organizationId,
	});
	await db.insert(tables.videoJob).values({
		id: jobId,
		requestId: "video-billing-request",
		organizationId,
		projectId,
		apiKeyId,
		providerKeyId,
		mode: "api-keys",
		usedMode: "api-keys",
		model: options.model ?? "seedance-2-0",
		usedProvider: provider,
		usedModel: options.model ?? "seedance-2-0",
		upstreamId: "upstream-video-job",
		prompt: "A test video",
		nextPollAt: new Date(0),
		upstreamCreateResponse: {
			llmgateway_requested_size: "1280x720",
			llmgateway_requested_resolution: options.requestedResolution ?? "720p",
			llmgateway_requested_duration_seconds: options.duration ?? 4,
			...(options.safetyIdentifier !== undefined && {
				llmgateway_safety_identifier: options.safetyIdentifier,
			}),
			llmgateway_upstream_request: {
				resolution: options.resolution ?? "720p",
				generate_audio: options.includeAudio ?? true,
				content: options.hasVideoInput
					? [
							{
								type: "video_url",
								video_url: { url: "https://example.com/reference.mp4" },
							},
						]
					: [{ type: "text", text: "A test video" }],
			},
		},
	});
}

function respond(body: Record<string, unknown>) {
	fetchMock.mockImplementation(async () => Response.json(body));
}

async function pollAndRead() {
	await processPendingVideoJobs();
	return {
		job: await db.query.videoJob.findFirst({ where: { id: jobId } }),
		logs: await db.query.log.findMany({ where: { projectId } }),
	};
}

describe("video job token billing", () => {
	test("bills exact completion tokens, including consumption above duration estimates", async () => {
		await createJob();
		respond({
			status: "succeeded",
			resolution: "720p",
			duration: 4.04,
			usage: { completion_tokens: 120001 },
		});
		const { job, logs } = await pollAndRead();
		expect(job?.status).toBe("completed");
		expect(job?.videoOutputCost).toBeCloseTo(0.840007, 6);
		expect(logs).toHaveLength(1);
		expect(logs[0].completionTokens).toBe("120001");
		expect(logs[0].cost).toBeCloseTo(0.840007, 6);
		expect(logs[0].params).toBeNull();
	});

	test("carries the client safety identifier onto the log", async () => {
		await createJob({ safetyIdentifier: "video-end-user" });
		respond({
			status: "succeeded",
			resolution: "720p",
			duration: 4,
			usage: { completion_tokens: 1000 },
		});
		const { logs } = await pollAndRead();
		expect(logs).toHaveLength(1);
		expect(logs[0].params).toEqual({ safety_identifier: "video-end-user" });
	});

	test("keeps a wrapped task duration for a seconds -1 job", async () => {
		await createJob({ duration: -1 });
		respond({
			data: {
				status: "succeeded",
				resolution: "720p",
				duration: 4,
				usage: { completion_tokens: 87300 },
			},
		});
		const { job } = await pollAndRead();
		expect(job?.status).toBe("completed");
		expect(
			(job?.upstreamStatusResponse as Record<string, unknown> | null)?.duration,
		).toBe(4);
	});

	test("falls back to the model maximum for a seconds -1 job without a reported duration", async () => {
		await createJob({ model: "seedance-2-6", duration: -1 });
		respond({
			status: "succeeded",
			resolution: "720p",
			usage: { completion_tokens: 87300 },
		});
		const { job } = await pollAndRead();
		expect(
			(job?.upstreamStatusResponse as Record<string, unknown> | null)?.duration,
		).toBe(30);
	});
});

describe("video job polling credential", () => {
	test("keeps the original plan-based lookup for a legacy unpinned job", async () => {
		await createJob({ provider: "atlascloud", model: "kling-v3-0" });
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, organizationId));
		await db
			.update(tables.videoJob)
			.set({
				mode: "credits",
				usedMode: "credits",
				providerConfigIndex: 0,
				providerKeyId: null,
			})
			.where(eq(tables.videoJob.id, jobId));
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("LLM_ATLASCLOUD_API_KEY", "base-fixture");
		vi.stubEnv("LLM_ATLASCLOUD_API_KEY__ENTERPRISE", "original-fixture");
		vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", "https://base.test");
		vi.stubEnv("LLM_ATLASCLOUD_BASE_URL__ENTERPRISE", "https://original.test");
		try {
			respond({ data: { status: "running" } });
			await processPendingVideoJobs();
			expect(fetchMock).toHaveBeenCalled();
			expect(
				fetchMock.mock.calls.every(
					([url, init]) =>
						String(url).startsWith("https://original.test/") &&
						new Headers(init?.headers).get("authorization") ===
							"Bearer original-fixture",
				),
			).toBe(true);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("polls a BYOK job with the key that created it", async () => {
		await createJob();
		for (const id of [
			"video-rejected-1",
			"video-rejected-2",
			"video-rejected-3",
		]) {
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("rejected-token", id, organizationId),
				provider: "bytedance",
				organizationId,
			});
		}
		respond({ status: "running" });
		await processPendingVideoJobs();
		expect(fetchMock).toHaveBeenCalled();
		for (const [, init] of fetchMock.mock.calls) {
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer test-token",
			);
		}
	});
});
const seedanceRates = [
	["seedance-2-5", "720p", "10.7e-6", "6.4e-6"],
	["seedance-2-5", "1080p", "11.7e-6", "7e-6"],
	["seedance-2-5-flash", "480p", "7e-6", "4.3e-6"],
	["seedance-2-5-flash", "720p", "7e-6", "4.3e-6"],
	["seedance-2-0", "720p", "7e-6", "4.3e-6"],
	["seedance-2-0", "1080p", "7.7e-6", "4.7e-6"],
	["seedance-2-0", "4k", "4e-6", "2.4e-6"],
	["seedance-2-0-fast", "720p", "5.6e-6", "3.3e-6"],
	["seedance-2-0-mini", "480p", "3.5e-6", "2.1e-6"],
	["seedance-2-0-mini", "720p", "3.5e-6", "2.1e-6"],
] as const;

const rateCases = seedanceRates.flatMap(
	([model, resolution, withoutVideo, withVideo]) =>
		[false, true].flatMap((hasVideoInput) =>
			[false, true].map((includeAudio) => ({
				model,
				resolution,
				hasVideoInput,
				includeAudio,
				price: hasVideoInput ? withVideo : withoutVideo,
			})),
		),
);

for (const resolution of ["480p", "720p", "1080p"]) {
	for (const includeAudio of [false, true]) {
		for (const hasVideoInput of [false, true]) {
			test(`Seedance 1.5 ${resolution}, audio=${includeAudio}, video input=${hasVideoInput}`, async () => {
				await createJob({
					model: "seedance-1-5-pro",
					resolution,
					includeAudio,
					hasVideoInput,
				});
				respond({
					status: "succeeded",
					resolution,
					generate_audio: !includeAudio,
					usage: { completion_tokens: 100003 },
				});
				const { job, logs } = await pollAndRead();
				const expected = new Decimal(100003)
					.mul(includeAudio ? "2.4e-6" : "1.2e-6")
					.toDecimalPlaces(6)
					.toNumber();
				expect(job?.cost).toBeCloseTo(expected, 6);
				expect(logs[0]?.completionTokens).toBe("100003");
			});
		}
	}
}

test.each(rateCases)(
	"$model $resolution, audio=$includeAudio, video input=$hasVideoInput",
	async ({ model, resolution, includeAudio, hasVideoInput, price }) => {
		await createJob({ model, resolution, includeAudio, hasVideoInput });
		respond({
			status: "succeeded",
			resolution,
			usage: { completion_tokens: 100003 },
		});
		const { job, logs } = await pollAndRead();
		const expected = new Decimal(100003)
			.mul(price)
			.toDecimalPlaces(6)
			.toNumber();
		expect(job?.cost).toBeCloseTo(expected, 6);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			completionTokens: "100003",
			inputCost: 0,
			outputCost: 0,
			estimatedCost: false,
		});
		expect(logs[0].videoOutputCost).toBeCloseTo(expected, 6);
		expect(logs[0].cost).toBeCloseTo(expected, 6);
	},
);

test.each([4, 4.04, 4.9999, 9.9999])(
	"duration %s does not replace or round provider token usage",
	async (duration) => {
		await createJob({ duration });
		respond({
			status: "succeeded",
			duration,
			usage: { completion_tokens: 120001 },
		});
		const { job } = await pollAndRead();
		expect(job?.cost).toBeCloseTo(0.840007, 6);
	},
);

test.each([
	{ returned: "1080p", persisted: "720p", requested: "4k", nested: false },
	{ returned: "1080p", persisted: "720p", requested: "4k", nested: true },
	{ returned: undefined, persisted: "1080p", requested: "720p", nested: false },
])(
	"uses actual then persisted resolution: %j",
	async ({ returned, persisted, requested, nested }) => {
		await createJob({ resolution: persisted, requestedResolution: requested });
		const status = {
			status: "succeeded",
			resolution: returned,
			usage: { completion_tokens: 100000 },
		};
		respond(nested ? { data: status } : status);
		const { job } = await pollAndRead();
		expect(job?.cost).toBeCloseTo(0.77, 6);
	},
);

test("uses requested metadata only when upstream resolution is absent", async () => {
	await createJob({ requestedResolution: "1080p" });
	await db
		.update(tables.videoJob)
		.set({
			upstreamCreateResponse: {
				llmgateway_requested_size: "1920x1080",
				llmgateway_requested_resolution: "1080p",
				llmgateway_requested_duration_seconds: 4,
				llmgateway_upstream_request: { generate_audio: false, content: [] },
			},
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({ status: "succeeded", usage: { completion_tokens: 100000 } });
	const { job } = await pollAndRead();
	expect(job?.cost).toBeCloseTo(0.77, 6);
});

test("does not infer discounted video input from caller or status metadata", async () => {
	await createJob();
	const job = (await db.query.videoJob.findFirst({ where: { id: jobId } })) as {
		upstreamCreateResponse: Record<string, unknown>;
	};
	await db
		.update(tables.videoJob)
		.set({
			upstreamCreateResponse: {
				...job?.upstreamCreateResponse,
				llmgateway_raw_request: {
					reference_videos: ["https://example.com/reference.mp4"],
				},
			},
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		content: [{ type: "video_url" }],
		usage: { completion_tokens: 100000 },
	});
	expect((await pollAndRead()).job?.cost).toBeCloseTo(0.7, 6);
});

const invalidUsage = [
	undefined,
	null,
	{},
	[],
	{ completion_tokens: 0 },
	{ completion_tokens: -1 },
	{ completion_tokens: 1.5 },
	{ completion_tokens: "100000" },
	{ completion_tokens: Number.MAX_SAFE_INTEGER + 1 },
];

test.each(invalidUsage)(
	"defers invalid usage %j without finalizing or estimating",
	async (usage) => {
		await createJob();
		respond({ status: "succeeded", usage });
		const { job, logs } = await pollAndRead();
		expect(job).toMatchObject({
			status: "in_progress",
			resultLoggedAt: null,
			logId: null,
			cost: null,
			completedAt: null,
		});
		expect(job?.nextPollAt.getTime()).toBeGreaterThan(Date.now());
		expect(job?.upstreamStatusResponse).toMatchObject({
			llmgateway_billing_pending: true,
			llmgateway_billing_retry_count: 1,
		});
		expect(logs).toHaveLength(0);
	},
);

/** Adds jobs like the one from `createJob`. */
async function copyJob(ids: string[]) {
	const job = await db.query.videoJob.findFirst({ where: { id: jobId } });
	await db
		.insert(tables.videoJob)
		.values(ids.map((id) => ({ ...job!, id, upstreamId: id })));
}

test("skips a job that ended while others were polled", async () => {
	await createJob();
	await copyJob(["video-billing-job-2"]);
	fetchMock.mockImplementation(async () => {
		await db
			.update(tables.videoJob)
			.set({ status: "canceled" })
			.where(eq(tables.videoJob.projectId, projectId));
		return Response.json({ status: "running" });
	});

	await processPendingVideoJobs();

	expect(fetchMock).toHaveBeenCalledTimes(1);
	const logs = await db.query.log.findMany({ where: { projectId } });
	expect(logs).toHaveLength(2);
});

test("finalizes each job in the state it has when its turn comes", async () => {
	await createJob();
	await copyJob(["video-billing-job-2"]);
	await db
		.update(tables.videoJob)
		.set({
			status: "completed",
			upstreamStatusResponse: {
				status: "succeeded",
				usage: { completion_tokens: 100000 },
			},
		})
		.where(eq(tables.videoJob.projectId, projectId));
	const transaction = db.transaction.bind(db);
	let calls = 0;
	const spy = vi
		.spyOn(db, "transaction")
		.mockImplementation(async (callback, config) => {
			const result = await transaction(callback, config);
			// The first transaction claims jobs, the second one bills a job.
			if (++calls === 2) {
				await db
					.update(tables.videoJob)
					.set({ upstreamStatusResponse: { status: "succeeded" } })
					.where(isNull(tables.videoJob.resultLoggedAt));
			}
			return result;
		});

	await processPendingVideoJobs();
	spy.mockRestore();

	const jobs = await db.query.videoJob.findMany({ where: { projectId } });
	expect(jobs.map((job) => job.status).sort()).toEqual([
		"completed",
		// Waits for its usage.
		"in_progress",
	]);
});

test("goes on with the other jobs when one cannot be loaded", async () => {
	await createJob();
	await copyJob(["video-billing-job-2"]);
	respond({ status: "running" });
	const errors = vi.spyOn(logger, "error").mockReturnValue(undefined);
	const select = vi.spyOn(db, "select").mockImplementationOnce(() => {
		throw new Error("Row is too large");
	});

	await processPendingVideoJobs();
	select.mockRestore();

	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(errors).toHaveBeenCalledWith(
		"Error loading video job",
		expect.any(Error),
		{ videoJobId: expect.any(String) },
	);
	errors.mockRestore();
});

async function makeDue() {
	const ageMs = 2 * 60 * 60 * 1000;
	await db
		.update(tables.videoJob)
		.set({ nextPollAt: new Date(0), createdAt: new Date(Date.now() - ageMs) })
		.where(eq(tables.videoJob.id, jobId));
}

test("retries missing usage beyond normal timeout/errors, then finalizes exactly once", async () => {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			createdAt: new Date(0),
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({ status: "succeeded" });
	for (let attempt = 0; attempt < 6; attempt++) {
		await makeDue();
		const { job, logs } = await pollAndRead();
		expect(job?.status).toBe("in_progress");
		expect(job?.callbackEventId).toBeNull();
		expect(logs).toHaveLength(0);
	}
	fetchMock.mockRejectedValue(new Error("Temporary upstream status outage"));
	await makeDue();
	expect((await pollAndRead()).job?.status).toBe("in_progress");
	respond({ status: "failed", error: { message: "Status unavailable" } });
	await makeDue();
	expect((await pollAndRead()).job?.status).toBe("in_progress");
	respond({ status: "succeeded", usage: { completion_tokens: 100000 } });
	await makeDue();
	const { job, logs } = await pollAndRead();
	expect(job?.status).toBe("completed");
	expect(job?.cost).toBeCloseTo(0.7, 6);
	expect(job?.callbackEventId).toBe(`evt_${jobId}`);
	expect(logs).toHaveLength(1);
	expect((await pollAndRead()).logs).toHaveLength(1);
	expect(
		await db.query.webhookDeliveryLog.findMany({
			where: { videoJobId: jobId },
		}),
	).toHaveLength(1);
});

test("requeues unlogged completed jobs with missing usage for another upstream poll", async () => {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			status: "completed",
			upstreamStatusResponse: { status: "succeeded" },
		})
		.where(eq(tables.videoJob.id, jobId));
	expect((await pollAndRead()).job?.status).toBe("in_progress");
	respond({
		data: { status: "succeeded", usage: { completion_tokens: 100000 } },
	});
	await makeDue();
	const { job, logs } = await pollAndRead();
	expect(job?.status).toBe("completed");
	expect(job?.cost).toBeCloseTo(0.7, 6);
	expect(logs).toHaveLength(1);
});

test("defers a missing token price rather than using seconds", async () => {
	await createJob({ model: "test-unknown-video-model" });
	respond({ status: "succeeded", usage: { completion_tokens: 100000 } });
	const { job, logs } = await pollAndRead();
	expect(job?.status).toBe("in_progress");
	expect(job?.cost).toBeNull();
	expect(logs).toHaveLength(0);
});

test.each([true, false])(
	"preserves Gemini video modality billing without double charging (video tokens=%s)",
	async (hasVideoTokens) => {
		await createJob({
			model: "gemini-omni-1.1-flash",
			provider: "google-ai-studio",
		});
		respond({
			status: "completed",
			steps: [
				{
					type: "model_output",
					content: [
						{ type: "video", data: "dGVzdA==", mime_type: "video/mp4" },
					],
				},
			],
			usage: {
				total_input_tokens: 200,
				total_output_tokens: hasVideoTokens ? 1100 : 100,
				total_thought_tokens: 50,
				output_tokens_by_modality: hasVideoTokens
					? [
							{ modality: "video", tokens: 1000 },
							{ modality: "text", tokens: 100 },
						]
					: [],
			},
		});
		const { job, logs } = await pollAndRead();
		expect(job?.status).toBe("completed");
		expect(job?.videoOutputCost).toBeCloseTo(
			hasVideoTokens ? 0.0175 : 0.40544,
			6,
		);
		expect(job?.cost).toBeCloseTo(hasVideoTokens ? 0.01915 : 0.40709, 6);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			promptTokens: "200",
			completionTokens: "100",
			reasoningTokens: "50",
		});
		expect((await pollAndRead()).logs).toHaveLength(1);
	},
);
test.each(["retain", "none"] as const)(
	"bills non-debug %s jobs from minimal trusted metadata",
	async (retentionLevel) => {
		await createJob({ model: "seedance-1-5-pro" });
		await db
			.update(tables.organization)
			.set({ retentionLevel })
			.where(eq(tables.organization.id, organizationId));
		await db
			.update(tables.videoJob)
			.set({
				upstreamCreateResponse: {
					llmgateway_requested_size: "1280x720",
					llmgateway_requested_duration_seconds: 4,
					llmgateway_video_token_pricing: {
						resolution: "1080p",
						includeAudio: false,
						hasVideoInput: false,
					},
				},
			})
			.where(eq(tables.videoJob.id, jobId));
		respond({
			status: "succeeded",
			generate_audio: true,
			usage: { completion_tokens: 100000 },
		});
		const { job, logs } = await pollAndRead();
		expect(job?.cost).toBeCloseTo(0.12, 6);
		expect(logs).toHaveLength(1);
		expect(logs[0].completionTokens).toBe("100000");
		expect(logs[0].upstreamRequest).toBeNull();
	},
);

test("uses persisted minimal reference metadata and ignores provider-supplied billing metadata", async () => {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			upstreamCreateResponse: {
				llmgateway_requested_size: "1280x720",
				llmgateway_requested_duration_seconds: 4,
				llmgateway_video_token_pricing: {
					resolution: "1080p",
					includeAudio: false,
					hasVideoInput: true,
				},
			},
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		usage: { completion_tokens: 100000 },
		llmgateway_video_token_pricing: {
			resolution: "720p",
			includeAudio: true,
			hasVideoInput: false,
		},
		llmgateway_upstream_request: {
			content: [],
			generate_audio: true,
			resolution: "720p",
		},
	});
	expect((await pollAndRead()).job?.cost).toBeCloseTo(0.47, 6);
});

test("defers legacy jobs without trusted billing input metadata", async () => {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			upstreamCreateResponse: {
				llmgateway_requested_size: "1280x720",
				llmgateway_requested_duration_seconds: 4,
			},
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		usage: { completion_tokens: 100000 },
		llmgateway_upstream_request: { content: [], generate_audio: true },
	});
	const { job, logs } = await pollAndRead();
	expect(job?.status).toBe("in_progress");
	expect(logs).toHaveLength(0);
});
function createGate() {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

function pauseFinalization() {
	const reached = createGate();
	const resume = createGate();
	const transaction = db.transaction.bind(db);
	let calls = 0;
	const spy = vi
		.spyOn(db, "transaction")
		.mockImplementation(async (callback, config) => {
			if (++calls === 2) {
				reached.release();
				await resume.promise;
			}
			return await transaction(callback, config);
		});
	return { reached, resume, spy };
}

async function testStaleBillingDeferralRace() {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			status: "completed",
			upstreamStatusResponse: { status: "succeeded" },
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	const deferral = pauseBillingDeferral();
	const staleWorker = processPendingVideoJobs();
	let currentWorker: Promise<void> | undefined;
	let finalization: ReturnType<typeof pauseFinalization> | undefined;
	try {
		await deferral.reached.promise;
		await processPendingVideoJobs();
		await makeDue();
		respond({ status: "succeeded", usage: { completion_tokens: 100000 } });
		finalization = pauseFinalization();
		currentWorker = processPendingVideoJobs();
		await finalization.reached.promise;
		deferral.resume.release();
		await staleWorker;
		const beforeClaim = await db.query.videoJob.findFirst({
			where: { id: jobId },
		});
		expect(beforeClaim).toMatchObject({
			status: "completed",
			pollAttemptCount: 2,
			resultLoggedAt: null,
			callbackEventId: null,
		});
		expect(beforeClaim?.upstreamStatusResponse).toMatchObject({
			usage: { completion_tokens: 100000 },
		});
	} finally {
		deferral.resume.release();
		finalization?.resume.release();
		await staleWorker;
		await currentWorker;
		finalization?.spy.mockRestore();
		deferral.spy.mockRestore();
	}
	const { job, logs } = await pollAndRead();
	expect(job?.status).toBe("completed");
	expect(job?.cost).toBeCloseTo(0.7, 6);
	expect(logs).toHaveLength(1);
	expect(logs[0].hasError).toBe(false);
	expect(logs[0].cost).toBeCloseTo(0.7, 6);
	const deliveries = await db.query.webhookDeliveryLog.findMany({
		where: { videoJobId: jobId },
	});
	expect(deliveries).toHaveLength(1);
	expect(deliveries[0].eventType).toBe("video.completed");
}

test(
	"a stale terminal deferral cannot overwrite a successful poll before its billing claim",
	testStaleBillingDeferralRace,
);

async function testLostTerminalClaim() {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			status: "completed",
			upstreamStatusResponse: {
				status: "succeeded",
				usage: { completion_tokens: 100000 },
			},
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	const finalization = pauseFinalization();
	const worker = processPendingVideoJobs();
	try {
		await finalization.reached.promise;
		await db
			.update(tables.videoJob)
			.set({ status: "in_progress", pollAttemptCount: 1 })
			.where(eq(tables.videoJob.id, jobId));
	} finally {
		finalization.resume.release();
		await worker;
		finalization.spy.mockRestore();
	}
	const job = await db.query.videoJob.findFirst({ where: { id: jobId } });
	expect(job).toMatchObject({
		status: "in_progress",
		resultLoggedAt: null,
		logId: null,
		cost: null,
		callbackEventId: null,
	});
	expect(await db.query.log.findMany({ where: { projectId } })).toHaveLength(0);
	expect(
		await db.query.webhookDeliveryLog.findMany({
			where: { videoJobId: jobId },
		}),
	).toHaveLength(0);
}

test(
	"a lost terminal billing claim creates neither a free failure log nor a stale callback",
	testLostTerminalClaim,
);
function pauseBillingDeferral() {
	const reached = createGate();
	const resume = createGate();
	const update = db.update.bind(db);
	let intercept = true;
	const spy = vi.spyOn(db, "update").mockImplementation(((
		table: Parameters<typeof db.update>[0],
	) => {
		const builder = update(table);
		const set = builder.set.bind(builder);
		vi.spyOn(builder, "set").mockImplementation((values) => {
			const query = set(values);
			const status =
				"upstreamStatusResponse" in values
					? values.upstreamStatusResponse
					: null;
			if (
				table === tables.videoJob &&
				intercept &&
				status &&
				typeof status === "object" &&
				"llmgateway_billing_retry_count" in status
			) {
				intercept = false;
				const execute = query.execute.bind(query);
				vi.spyOn(query, "execute").mockImplementation(async (...args) => {
					reached.release();
					await resume.promise;
					return await execute(...args);
				});
			}
			return query;
		});
		return builder;
	}) as typeof db.update);
	return { reached, resume, spy };
}

const FALLBACK_MESSAGE =
	"Billing completed video from list price; upstream usage unavailable";
// seedance-2-0 default_audio list price (0.1512/s) × the requested 4 seconds.
const FALLBACK_COST = 0.6048;

function fallbackWarnings(spy: { mock: { calls: unknown[][] } }) {
	return spy.mock.calls.filter(([message]) => message === FALLBACK_MESSAGE);
}

async function expectBilledOnceFromListPrice(expectedCost = FALLBACK_COST) {
	const job = await db.query.videoJob.findFirst({ where: { id: jobId } });
	expect(job).toMatchObject({
		status: "completed",
		progress: 100,
		contentUrl: "https://example.com/generated.mp4",
		upstreamStatusResponse: { llmgateway_billing_fallback: true },
	});
	expect(job?.cost).toBeCloseTo(expectedCost, 6);
	expect(job?.videoOutputCost).toBeCloseTo(expectedCost, 6);
	expect(job?.resultLoggedAt).toBeInstanceOf(Date);
	const logs = await db.query.log.findMany({ where: { projectId } });
	expect(logs).toHaveLength(1);
	expect(logs[0]).toMatchObject({
		id: job?.logId,
		hasError: false,
		estimatedCost: true,
		completionTokens: null,
	});
	expect(logs[0].cost).toBeCloseTo(expectedCost, 6);
	const deliveries = await db.query.webhookDeliveryLog.findMany({
		where: { videoJobId: jobId },
	});
	expect(deliveries).toHaveLength(1);
	expect(deliveries[0].eventType).toBe("video.completed");
	return job;
}

async function testBillingFallback() {
	await createJob();
	const created = await db.query.videoJob.findFirst({ where: { id: jobId } });
	await db
		.update(tables.videoJob)
		.set({
			upstreamCreateResponse: {
				...(created?.upstreamCreateResponse as Record<string, unknown>),
				llmgateway_reserved_spend_usd: "0.7",
			},
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		content: { video_url: "https://example.com/generated.mp4" },
	});
	const warnSpy = vi.spyOn(logger, "warn");
	try {
		for (let attempt = 1; attempt < 12; attempt++) {
			await makeDue();
			const { job, logs } = await pollAndRead();
			expect(job?.status).toBe("in_progress");
			expect(job?.upstreamStatusResponse).toMatchObject({
				llmgateway_billing_pending: true,
				llmgateway_billing_retry_count: attempt,
				llmgateway_billing_fallback: false,
			});
			expect(job?.cost).toBeNull();
			expect(job?.resultLoggedAt).toBeNull();
			expect(job?.callbackEventId).toBeNull();
			expect(logs).toHaveLength(0);
		}
		await makeDue();
		await processPendingVideoJobs();
		const billed = await expectBilledOnceFromListPrice();
		expect(billed).toMatchObject({
			pollAttemptCount: 12,
			upstreamStatusResponse: {
				llmgateway_billing_pending: false,
				llmgateway_billing_retry_count: 12,
			},
		});
		for (let scan = 0; scan < 15; scan++) {
			await makeDue();
			await processPendingVideoJobs();
		}
		// Usage surfacing after the fallback charge never bills the job again.
		await db
			.update(tables.videoJob)
			.set({
				upstreamStatusResponse: {
					...(billed?.upstreamStatusResponse as Record<string, unknown>),
					usage: { completion_tokens: 100000 },
				},
			})
			.where(eq(tables.videoJob.id, jobId));
		await processPendingVideoJobs();
		await expectBilledOnceFromListPrice();
		expect(fetchMock).toHaveBeenCalledTimes(12);
		expect(fallbackWarnings(warnSpy)).toHaveLength(1);
	} finally {
		warnSpy.mockRestore();
	}
}

test(
	"bounds missing-usage retries, then bills the list price exactly once with a callback",
	testBillingFallback,
);

async function testStaleBillingFallbackRace() {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			status: "in_progress",
			pollAttemptCount: 11,
			upstreamStatusResponse: {
				status: "succeeded",
				llmgateway_billing_pending: true,
				llmgateway_billing_retry_count: 11,
			},
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		content: { video_url: "https://example.com/generated.mp4" },
	});
	const deferral = pauseBillingDeferral();
	const warnSpy = vi.spyOn(logger, "warn");
	const staleWorker = processPendingVideoJobs();
	let currentWorker: Promise<void> | undefined;
	let finalization: ReturnType<typeof pauseFinalization> | undefined;
	try {
		await deferral.reached.promise;
		await db
			.update(tables.videoJob)
			.set({
				status: "completed",
				lastPolledAt: new Date(),
				pollAttemptCount: 12,
				upstreamStatusResponse: {
					status: "succeeded",
					usage: { completion_tokens: 100000 },
					llmgateway_billing_quarantined: false,
				},
			})
			.where(eq(tables.videoJob.id, jobId));
		finalization = pauseFinalization();
		currentWorker = processPendingVideoJobs();
		await finalization.reached.promise;
		deferral.resume.release();
		await staleWorker;
		expect(
			await db.query.videoJob.findFirst({ where: { id: jobId } }),
		).toMatchObject({
			status: "completed",
			pollAttemptCount: 12,
			upstreamStatusResponse: {
				usage: { completion_tokens: 100000 },
				llmgateway_billing_quarantined: false,
			},
		});
		expect(fallbackWarnings(warnSpy)).toHaveLength(0);
	} finally {
		deferral.resume.release();
		finalization?.resume.release();
		await staleWorker;
		await currentWorker;
		finalization?.spy.mockRestore();
		deferral.spy.mockRestore();
		warnSpy.mockRestore();
	}
	const { job, logs } = await pollAndRead();
	expect(job?.cost).toBeCloseTo(0.7, 6);
	expect(logs).toHaveLength(1);
	expect(logs[0].estimatedCost).toBe(false);
	expect(logs[0].completionTokens).toBe("100000");
	const deliveries = await db.query.webhookDeliveryLog.findMany({
		where: { videoJobId: jobId },
	});
	expect(deliveries).toHaveLength(1);
	expect(deliveries[0].eventType).toBe("video.completed");
}

test(
	"a stale retry-limit fallback cannot replace verified usage",
	testStaleBillingFallbackRace,
);

async function testMissingContextFallback() {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			upstreamCreateResponse: {
				llmgateway_requested_size: "1280x720",
				llmgateway_requested_duration_seconds: 4,
			},
			upstreamStatusResponse: {
				status: "succeeded",
				llmgateway_billing_pending: true,
				llmgateway_billing_retry_count: 11,
			},
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		content: { video_url: "https://example.com/generated.mp4" },
		usage: { completion_tokens: 100000 },
	});
	await processPendingVideoJobs();
	const job = await expectBilledOnceFromListPrice();
	expect(job?.upstreamStatusResponse).toMatchObject({
		llmgateway_last_billing_error:
			"ByteDance video billing input metadata is missing",
	});
	await processPendingVideoJobs();
	await expectBilledOnceFromListPrice();
	expect(fetchMock).toHaveBeenCalledTimes(1);
}

async function testSilentFallbackPrice() {
	await createJob({ model: "seedance-1-5-pro", includeAudio: false });
	await db
		.update(tables.videoJob)
		.set({
			upstreamStatusResponse: {
				status: "succeeded",
				llmgateway_billing_pending: true,
				llmgateway_billing_retry_count: 11,
			},
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	respond({
		status: "succeeded",
		content: { video_url: "https://example.com/generated.mp4" },
	});
	await processPendingVideoJobs();
	// seedance-1-5-pro silent list price (0.02592/s), not the audio rate.
	await expectBilledOnceFromListPrice(0.10368);
}

async function testLegacyQuarantineRelease() {
	await createJob();
	const quarantinedStatus = {
		status: "succeeded",
		content: { video_url: "https://example.com/generated.mp4" },
		llmgateway_billing_pending: true,
		llmgateway_billing_quarantined: true,
		llmgateway_billing_retry_count: 12,
	};
	await db
		.update(tables.videoJob)
		.set({
			status: "completed",
			progress: 100,
			completedAt: new Date(),
			contentUrl: "https://example.com/generated.mp4",
			pollAttemptCount: 12,
			upstreamStatusResponse: quarantinedStatus,
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	const held = await pollAndRead();
	expect(held.job).toMatchObject({ cost: null, resultLoggedAt: null });
	expect(held.logs).toHaveLength(0);
	await db
		.update(tables.videoJob)
		.set({
			upstreamStatusResponse: {
				...quarantinedStatus,
				llmgateway_billing_pending: false,
				llmgateway_billing_quarantined: false,
				llmgateway_billing_fallback: true,
			},
		})
		.where(eq(tables.videoJob.id, jobId));
	await processPendingVideoJobs();
	await processPendingVideoJobs();
	await expectBilledOnceFromListPrice();
	expect(fetchMock).not.toHaveBeenCalled();
}

test(
	"bills missing trusted context from the list price once retries run out",
	testMissingContextFallback,
);

test(
	"charges the requested silent list price when a silent job falls back",
	testSilentFallbackPrice,
);

test(
	"keeps a legacy quarantine unbilled until it is released to the fallback",
	testLegacyQuarantineRelease,
);

test.each([
	{ model: "seedance-2-0", inputSeconds: 15, expected: 2.8728 },
	{ model: "seedance-2-5", inputSeconds: 30, expected: 7.85808 },
])(
	"$model reference-video fallback bills the reserved input seconds",
	async ({ model, inputSeconds, expected }) => {
		await createJob({ model, hasVideoInput: true });
		const definition = (models as readonly ModelDefinition[]).find(
			(item) => item.id === model,
		)!;
		const mapping = definition.providers.find(
			(provider) => provider.providerId === "bytedance",
		)!;
		const reservedInputSeconds = estimateVideoInputDurationSeconds(
			mapping,
			true,
			definition.maxVideoDurationSeconds,
		);
		expect(reservedInputSeconds).toBe(inputSeconds);
		await db
			.update(tables.videoJob)
			.set({
				upstreamStatusResponse: {
					status: "succeeded",
					llmgateway_billing_pending: true,
					llmgateway_billing_retry_count: 11,
				},
				callbackUrl: "https://example.com/webhook",
				callbackSecret: "test-secret",
				callbackStatus: "pending",
			})
			.where(eq(tables.videoJob.id, jobId));
		respond({
			status: "succeeded",
			content: { video_url: "https://example.com/generated.mp4" },
		});
		await processPendingVideoJobs();
		// (4s output + input upper bound) × the per-second list price: the same
		// figure the gateway reserved at submission.
		await expectBilledOnceFromListPrice(expected);
		expect(
			estimateVideoCostUsd(mapping, "720p", 4, 0, reservedInputSeconds),
		).toBeCloseTo(expected, 6);
	},
);

async function testBillingRetryCounter() {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({ pollAttemptCount: 500 })
		.where(eq(tables.videoJob.id, jobId));
	respond({ status: "succeeded" });
	const { job } = await pollAndRead();
	expect(job).toMatchObject({
		status: "in_progress",
		pollAttemptCount: 501,
		upstreamStatusResponse: {
			llmgateway_billing_retry_count: 1,
			llmgateway_billing_fallback: false,
		},
	});
}

test(
	"ordinary generation polls do not consume billing-deferral attempts",
	testBillingRetryCounter,
);
const staleErrorCases = [false, true].flatMap((terminalError) =>
	(["pending", "quarantined", "settled"] as const).map((target) => ({
		terminalError,
		target,
	})),
);

async function testStalePollError({
	terminalError,
	target,
}: {
	terminalError: boolean;
	target: "pending" | "quarantined" | "settled";
}) {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({
			upstreamStatusResponse: {
				llmgateway_poll_error_count: terminalError ? 4 : 0,
			},
			callbackUrl: "https://example.com/webhook",
			callbackSecret: "test-secret",
			callbackStatus: "pending",
		})
		.where(eq(tables.videoJob.id, jobId));
	const reached = createGate();
	const resume = createGate();
	fetchMock.mockImplementationOnce(async () => {
		reached.release();
		await resume.promise;
		throw new Error("Temporary upstream poll error");
	});
	fetchMock.mockImplementation(async () =>
		Response.json({
			status: "succeeded",
			usage: { completion_tokens: 100000 },
		}),
	);
	const staleWorker = processPendingVideoJobs();
	try {
		await reached.promise;
		if (target === "settled") {
			await db
				.update(tables.videoJob)
				.set({ nextPollAt: new Date(0) })
				.where(eq(tables.videoJob.id, jobId));
			await processPendingVideoJobs();
		} else {
			await db
				.update(tables.videoJob)
				.set({
					status: target === "quarantined" ? "completed" : "in_progress",
					lastPolledAt: new Date(),
					pollAttemptCount: target === "quarantined" ? 12 : 1,
					upstreamStatusResponse: {
						status: "succeeded",
						llmgateway_billing_pending: true,
						llmgateway_billing_quarantined: target === "quarantined",
						llmgateway_billing_retry_count: target === "quarantined" ? 12 : 1,
					},
				})
				.where(eq(tables.videoJob.id, jobId));
		}
	} finally {
		resume.release();
		await staleWorker;
	}
	const job = await db.query.videoJob.findFirst({ where: { id: jobId } });
	const logs = await db.query.log.findMany({ where: { projectId } });
	const deliveries = await db.query.webhookDeliveryLog.findMany({
		where: { videoJobId: jobId },
	});
	if (target === "settled") {
		expect(job).toMatchObject({
			status: "completed",
			cost: 0.7,
			pollAttemptCount: 1,
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].cost).toBeCloseTo(0.7, 6);
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0].eventType).toBe("video.completed");
	} else {
		expect(job).toMatchObject({
			status: target === "quarantined" ? "completed" : "in_progress",
			cost: null,
			resultLoggedAt: null,
			callbackEventId: null,
			pollAttemptCount: target === "quarantined" ? 12 : 1,
			upstreamStatusResponse: {
				llmgateway_billing_pending: true,
				llmgateway_billing_quarantined: target === "quarantined",
				llmgateway_billing_retry_count: target === "quarantined" ? 12 : 1,
			},
		});
		expect(logs).toHaveLength(0);
		expect(deliveries).toHaveLength(0);
	}
}

test.each(staleErrorCases)(
	"stale poll error (terminal=$terminalError) cannot overwrite $target billing",
	testStalePollError,
);

describe("a customer's server that never stops answering", () => {
	const cancel = vi.fn();
	const callbackUrl = "https://example.com/endless";
	let headers: Record<string, string>;

	beforeEach(() => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		headers = {};
		cancel.mockReset();
		fetchMock.mockImplementation(async () => {
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
				},
				cancel,
			});
			return new Response(body, { headers });
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test.each([
		["", {}],
		[" that declares its size", { "content-length": String(1024 ** 3) }],
	])(
		"a webhook is delivered with the start of an answer%s",
		async (_, sent) => {
			headers = sent as Record<string, string>;
			await createJob();
			await db
				.update(tables.videoJob)
				.set({
					status: "completed",
					callbackUrl,
					callbackSecret: "test-secret",
					callbackStatus: "pending",
				})
				.where(eq(tables.videoJob.id, jobId));
			await db.insert(tables.webhookDeliveryLog).values({
				videoJobId: jobId,
				eventId: "evt_endless_answer",
				eventType: "video.completed",
				targetUrl: callbackUrl,
				attempt: 1,
				status: "pending",
				nextRetryAt: new Date(0),
			});
			await processPendingWebhookDeliveries();
			expect(
				await db.query.webhookDeliveryLog.findFirst({
					where: { videoJobId: jobId },
				}),
			).toMatchObject({ status: "delivered", responseBody: "a".repeat(4000) });
			expect(cancel).toHaveBeenCalledOnce();
		},
	);

	test("a status read from a custom base URL fails and is tried again", async () => {
		await createJob();
		await db
			.update(tables.providerKey)
			.set({ baseUrl: "https://provider.example.com" })
			.where(eq(tables.providerKey.id, providerKeyId));
		const { job } = await pollAndRead();
		expect(job).toMatchObject({
			status: "queued",
			upstreamStatusResponse: { llmgateway_poll_error_count: 1 },
		});
		expect(cancel).toHaveBeenCalledOnce();
	});
});

test("concurrent webhook delivery runs POST a due delivery once", async () => {
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
	try {
		await createJob();
		const callbackUrl = "https://example.com/concurrent-webhook";
		await db
			.update(tables.videoJob)
			.set({
				status: "completed",
				callbackUrl,
				callbackSecret: "test-secret",
				callbackStatus: "pending",
			})
			.where(eq(tables.videoJob.id, jobId));
		await db.insert(tables.webhookDeliveryLog).values({
			videoJobId: jobId,
			eventId: "evt_concurrent_delivery",
			eventType: "video.completed",
			targetUrl: callbackUrl,
			attempt: 1,
			status: "pending",
			nextRetryAt: new Date(Date.now() - 1000),
		});
		fetchMock.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 100));
			return new Response("ok", { status: 200 });
		});

		await Promise.all([
			processPendingWebhookDeliveries(),
			processPendingWebhookDeliveries(),
		]);

		const posts = fetchMock.mock.calls.filter(
			([url]) => String(url) === callbackUrl,
		);
		expect(posts).toHaveLength(1);
		const deliveries = await db.query.webhookDeliveryLog.findMany({
			where: { videoJobId: jobId },
		});
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]).toMatchObject({ attempt: 1, status: "delivered" });
		const job = await db.query.videoJob.findFirst({ where: { id: jobId } });
		expect(job?.callbackStatus).toBe("delivered");
	} finally {
		vi.unstubAllEnvs();
	}
});

describe("error of a failed video job", () => {
	const callbackUrl = "https://example.com/failed-video";
	const neutralError = {
		code: "upstream_error",
		message: PLATFORM_PROVIDER_ERROR_MESSAGE,
	};
	const accountText =
		"Quota exceeded for projects/our-video-project, check your billing plan";
	const statusError = (status: number) =>
		Response.json({ error: { message: accountText } }, { status });

	beforeEach(() => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	async function createFailingJob({
		usedMode,
		provider = "xai",
		model = "grok-imagine-video-1-5",
		createdAt = new Date(),
	}: {
		usedMode: "credits" | "api-keys";
		provider?: string;
		model?: string;
		createdAt?: Date;
	}) {
		await createJob({ provider, model });
		if (usedMode === "credits") {
			const env = getProviderEnvConfig(provider as ProviderId)!.required;
			for (const [key, name] of Object.entries(env)) {
				vi.stubEnv(
					name!,
					key === "baseUrl"
						? "https://upstream.example.com"
						: "platform-fixture",
				);
			}
		}
		await db
			.update(tables.videoJob)
			.set({
				usedMode,
				mode: usedMode,
				createdAt,
				...(usedMode === "credits" && {
					providerKeyId: null,
					providerConfigIndex: 0,
				}),
				callbackUrl,
				callbackSecret: "test-secret",
				callbackStatus: "pending",
			})
			.where(eq(tables.videoJob.id, jobId));
	}

	/** Polls until the job is terminal, then delivers and returns its callback. */
	async function failJob(answers: Array<() => Response>) {
		let callback: Record<string, unknown> | undefined;
		let polls = 0;
		fetchMock.mockImplementation(async (url, init) => {
			if (String(url) === callbackUrl) {
				callback = JSON.parse(String(init?.body)).data;
				return new Response("ok");
			}
			return answers[polls++ % answers.length]();
		});
		for (let attempt = 0; attempt < 5; attempt++) {
			await db
				.update(tables.videoJob)
				.set({ nextPollAt: new Date(0) })
				.where(eq(tables.videoJob.id, jobId));
			await processPendingVideoJobs();
			const current = await db.query.videoJob.findFirst({
				where: { id: jobId },
			});
			if (current?.status !== "queued") {
				break;
			}
		}
		await processPendingWebhookDeliveries();
		const job = await db.query.videoJob.findFirst({ where: { id: jobId } });
		const logs = await db.query.log.findMany({ where: { projectId } });
		expect(job).toMatchObject({ status: "failed", cost: 0 });
		expect(logs).toHaveLength(1);
		expect(callback).toMatchObject({ status: "failed" });
		// The API answers with the same stored error.
		expect(callback?.error).toEqual(job?.error);
		// So does the log, on our key without the provider's own answer.
		const log = logs[0];
		const shown = toCustomerLog(log);
		expect(shown.errorDetails?.responseText).toBe(job?.error?.message);
		expect(shown).toEqual(
			log.usedMode === "api-keys"
				? log
				: {
						...log,
						errorDetails: {
							statusCode: 502,
							statusText: log.errorDetails?.statusText,
							responseText: job?.error?.message,
						},
						upstreamResponse: null,
					},
		);
		return { job: job!, log, polls };
	}

	test("our key: polling errors about our account stay out of the job error and the callback", async () => {
		await createFailingJob({ usedMode: "credits" });
		const warn = vi.spyOn(logger, "warn");
		try {
			const { job, log, polls } = await failJob([
				() => statusError(429),
				() => statusError(401),
			]);

			expect(polls).toBe(5);
			expect(job.error).toEqual(neutralError);
			for (const evidence of [
				(job.upstreamStatusResponse as Record<string, unknown>)
					.llmgateway_last_poll_error,
				JSON.stringify(log.upstreamResponse),
				log.errorDetails?.responseText,
			]) {
				expect(evidence).toContain("failed with status 429");
				expect(evidence).toContain("our-video-project");
			}
			expect(JSON.stringify(warn.mock.calls)).toContain("status 401");
			expect(JSON.stringify(log.rawResponse)).not.toContain("our-video");
		} finally {
			warn.mockRestore();
		}
	});

	test("the customer's own key: polling errors keep the provider's text", async () => {
		await createFailingJob({ usedMode: "api-keys" });
		const { job } = await failJob([
			() => statusError(401),
			() => statusError(429),
		]);

		const lastError = `Upstream status request failed with status 401: ${JSON.stringify({ error: { message: accountText } })}`;
		expect(job.error).toEqual({
			code: "poll_error",
			message: `Video generation failed after 5 consecutive polling errors: ${lastError}`,
			details: {
				code: "poll_error",
				message: `Video generation failed after 5 consecutive polling errors: ${lastError}`,
				details: {
					reason: "poll_error_limit",
					error_count: 5,
					last_error: lastError,
				},
			},
		});
	});

	test("our key: a content filter refusal keeps its reason", async () => {
		await createFailingJob({ usedMode: "credits" });
		const { job, log } = await failJob([
			() =>
				Response.json(
					{
						code: "imagine:content-moderated",
						error: "Generated video rejected by content moderation.",
						usage: { cost_in_usd_ticks: 0 },
					},
					{ status: 400 },
				),
		]);

		expect(job.error).toEqual({
			code: "imagine:content-moderated",
			message: "Generated video rejected by content moderation.",
		});
		expect(log.unifiedFinishReason).toBe("content_filter");
		expect(JSON.stringify(log.upstreamResponse)).toContain("cost_in_usd_ticks");
	});

	describe.each([{ usedMode: "credits" }, { usedMode: "api-keys" }] as const)(
		"a Google video job, usedMode $usedMode",
		({ usedMode }) => {
			const refusal =
				"Input blocked: The prompt could not be submitted. The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy. Try rephrasing the prompt.";

			async function failGoogleJob(error: { code?: number; message: string }) {
				await createFailingJob({
					usedMode,
					provider: "google-ai-studio",
					model: "gemini-omni-1.1-flash",
				});
				return await failJob([
					() => Response.json({ id: "interaction", status: "failed", error }),
				]);
			}

			test.each([{}, { code: 3 }, { code: 13 }])(
				"a refused prompt is a content filter block, %j",
				async (code) => {
					const { job, log } = await failGoogleJob({
						...code,
						message: refusal,
					});

					expect(job.error?.message).toBe(refusal);
					expect(log).toMatchObject({
						finishReason: "content_filter",
						unifiedFinishReason: "content_filter",
						hasError: true,
						cost: 0,
						// Only the gateway's own filter fills these.
						internalContentFilter: null,
						gatewayContentFilterEvaluation: null,
					});
					expect(toCustomerLog(log).errorDetails?.responseText).toBe(refusal);
				},
			);

			test("a prompt that was not refused stays a provider failure", async () => {
				const message = "The prompt could not be submitted. Try again.";
				const { job, log } = await failGoogleJob({ code: 13, message });

				expect(job.error?.message).toBe(
					usedMode === "credits" ? PLATFORM_PROVIDER_ERROR_MESSAGE : message,
				);
				expect(log.unifiedFinishReason).toBe("upstream_error");
			});
		},
	);

	test.each([{ usedMode: "credits" }, { usedMode: "api-keys" }] as const)(
		"a failure whose details name the account, usedMode $usedMode",
		async ({ usedMode }) => {
			await createFailingJob({ usedMode });
			const error = {
				message: "Video generation failed",
				details: { reason: accountText },
			};
			const { job, log } = await failJob([
				() => Response.json({ status: "failed", error }),
			]);

			expect(job.error).toEqual(
				usedMode === "credits"
					? neutralError
					: { message: error.message, details: error },
			);
			expect(job.upstreamStatusResponse).toMatchObject({ error });
			expect(log.upstreamResponse).toMatchObject({ error });
			expect(log.errorDetails?.responseText).toBe(error.message);
		},
	);

	test.each([
		{ usedMode: "credits", code: 1041, message: "conn limit", kept: false },
		{ usedMode: "credits", code: 2013, message: "invalid params", kept: true },
		{ usedMode: "api-keys", code: 1041, message: "conn limit", kept: true },
	] as const)(
		"MiniMax status code $code on usedMode $usedMode, text kept: $kept",
		async ({ usedMode, code, message, kept }) => {
			await createFailingJob({
				usedMode,
				provider: "minimax",
				model: "minimax-hailuo-2-3",
			});
			const base_resp = { status_code: code, status_msg: message };
			const { job, log } = await failJob([
				() => Response.json({ status: "Fail", base_resp }),
			]);

			if (!kept) {
				expect(job.error).toEqual(neutralError);
			} else if (usedMode === "credits") {
				expect(job.error).toEqual({ message });
			} else {
				expect(job.error).toEqual({ message, details: { message } });
			}
			expect(job.upstreamStatusResponse).toMatchObject({ base_resp });
			expect(log.errorDetails?.responseText).toBe(message);
		},
	);

	test("our key: a refused request keeps its reason without stored payloads", async () => {
		await createFailingJob({
			usedMode: "credits",
			provider: "minimax",
			model: "minimax-hailuo-2-3",
		});
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, organizationId));
		const base_resp = { status_code: 2013, status_msg: "invalid params" };
		const { log } = await failJob([
			() => Response.json({ status: "Fail", base_resp }),
		]);

		expect(log).toMatchObject({
			rawResponse: null,
			upstreamResponse: null,
			unifiedFinishReason: "upstream_error",
		});
		expect(toCustomerLog(log).errorDetails?.responseText).toBe(
			"invalid params",
		);
	});

	test.each([
		{
			code: "InvalidParameter",
			message: "The duration exceeds your plan quota",
			shown: PLATFORM_PROVIDER_REJECTION_MESSAGE,
			reason: "upstream_error",
		},
		{
			code: "Throttling",
			message: "Too many requests, flagged as content_policy_violation",
			shown: PLATFORM_PROVIDER_ERROR_MESSAGE,
			reason: "content_filter",
		},
	])(
		"our key: the log hides what the API hides, $code",
		async ({ code, message, shown, reason }) => {
			await createFailingJob({
				usedMode: "credits",
				provider: "atlascloud",
				model: "kling-v3-0",
			});
			const { log } = await failJob([
				() =>
					Response.json({
						code: 200,
						data: { status: "failed", error: { code, message } },
					}),
			]);

			expect(log.unifiedFinishReason).toBe(reason);
			expect(log.errorDetails?.responseText).toBe(message);
			expect(toCustomerLog(log).errorDetails?.responseText).toBe(shown);
		},
	);

	test.each([
		{ loc: ["body", "duration"], type: "literal_error", kept: true },
		{ loc: ["body", "prompt"], type: "downstream_service_error", kept: false },
		{ loc: ["body"], type: "no_media_generated", kept: false },
	])(
		"our key: a fal $type at $loc, text kept: $kept",
		async ({ kept, ...entry }) => {
			await createFailingJob({
				usedMode: "credits",
				provider: "fal-ai",
				model: "flux-3-max",
			});
			const msg = "Input should be 5 or 10";
			const { job } = await failJob([
				() => Response.json({ status: "COMPLETED" }),
				() => Response.json({ detail: [{ ...entry, msg }] }, { status: 422 }),
			]);
			expect(job.error).toEqual(kept ? { message: msg } : neutralError);
		},
	);

	test.each([
		{ code: "InvalidParameter", kept: true },
		{ code: "Throttling", kept: false },
	])(
		"our key: an AtlasCloud error object with code $code, text kept: $kept",
		async ({ code, kept }) => {
			await createFailingJob({
				usedMode: "credits",
				provider: "atlascloud",
				model: "kling-v3-0",
			});
			const error = { code, message: "The image was refused" };
			const { job } = await failJob([
				() => Response.json({ code: 200, data: { status: "failed", error } }),
			]);
			expect(job.error).toEqual(
				kept ? { message: error.message } : neutralError,
			);
		},
	);

	test("a stealth provider stays fully redacted", async () => {
		const stealth = providers.find((provider) => isStealthProvider(provider))!;
		await createFailingJob({ usedMode: "credits", provider: stealth.id });
		const { job, log } = await failJob([
			() =>
				Response.json({
					status: "failed",
					error: { code: "invalid_parameter", message: "Bad frame rate" },
				}),
		]);

		const redacted = "Upstream provider error (502 Bad Gateway)";
		expect(job.error).toEqual({ message: redacted });
		expect(log.errorDetails?.responseText).toBe(redacted);
		expect(log.internalErrorDetails?.responseText).toBe("Bad frame rate");
	});

	test.each([
		{
			name: "still running",
			answer: () => Response.json({ status: "queued" }),
		},
		{ name: "unreachable", answer: () => statusError(429) },
	])("our key: a timeout keeps its own message, $name", async ({ answer }) => {
		const ageMs = 2 * 60 * 60 * 1000;
		await createFailingJob({
			usedMode: "credits",
			createdAt: new Date(Date.now() - ageMs),
		});
		const { job } = await failJob([answer]);

		expect(job.error).toMatchObject({
			code: "timeout",
			message:
				"Video generation timed out after 3600 seconds without reaching a terminal state",
			details: { details: { reason: "video_job_timeout" } },
		});
		expect(JSON.stringify(job.error)).not.toContain("our-video");
	});

	const emptyError = { code: "", message: "" };
	const billingError = { code: "Notice", message: "Billing warning" };

	test.each([
		{ name: "an empty error", answer: { error: emptyError }, kept: true },
		{ name: "account wording", answer: { error: billingError }, kept: false },
		{
			name: "a code without a text",
			answer: { error: { code: "Billing", message: "" } },
			kept: false,
		},
		{
			name: "other wording",
			answer: { error: { message: "Low balance on the shared account" } },
			kept: false,
		},
		{ name: "a plain text", answer: { error: "Billing warning" }, kept: false },
		{
			name: "account wording outside an error field",
			answer: { error: emptyError, message: "Billing warning" },
			kept: false,
		},
		{ name: "another message", answer: { message: "Success" }, kept: true },
		{
			name: "an error in a nested answer",
			answer: { error: null, data: { error: billingError } },
			kept: false,
		},
	])(
		"our key: a completed job shows no error, $name",
		async ({ answer, kept }) => {
			await createFailingJob({ usedMode: "credits" });
			respond({ status: "completed", ...answer });
			const { job, logs } = await pollAndRead();

			expect(job).toMatchObject({ status: "completed", error: null });
			const [log] = logs;
			expect(log).toMatchObject({
				finishReason: "completed",
				hasError: false,
				rawResponse: { id: jobId, object: "video", status: "completed" },
				upstreamResponse: answer,
			});
			if (
				"error" in answer &&
				typeof answer.error === "object" &&
				answer.error
			) {
				expect(log.errorDetails?.responseText).toBe(answer.error.message);
			}
			expect(toCustomerLog(log)).toEqual({
				...log,
				errorDetails: null,
				upstreamResponse: kept ? log.upstreamResponse : null,
			});
		},
	);

	test("the customer's own key: a completed job keeps the provider's error", async () => {
		await createFailingJob({ usedMode: "api-keys" });
		respond({ status: "completed", error: billingError });
		const [log] = (await pollAndRead()).logs;

		expect(log.errorDetails?.responseText).toBe(billingError.message);
		expect(toCustomerLog(log)).toEqual(log);
	});

	test.each([
		{ retentionLevel: "retain", answer: { status: "failed" } },
		{
			retentionLevel: "retain",
			answer: { status: "failed", message: accountText },
		},
		{ retentionLevel: "none", answer: { status: "failed" } },
	] as const)(
		"our key: a failed job without an error keeps its answer, $retentionLevel",
		async ({ retentionLevel, answer }) => {
			await createFailingJob({ usedMode: "credits" });
			await db
				.update(tables.organization)
				.set({ retentionLevel })
				.where(eq(tables.organization.id, organizationId));
			respond(answer);
			const { job, logs } = await pollAndRead();

			expect(job).toMatchObject({ status: "failed", error: null });
			const [log] = logs;
			expect(log).toMatchObject({ hasError: true, errorDetails: null });
			const shown = toCustomerLog(log);
			expect(shown).toEqual({ ...log, upstreamResponse: null });
			if (retentionLevel === "none") {
				expect(shown.rawResponse).toBeNull();
			} else {
				expect(shown.rawResponse).toMatchObject({
					id: jobId,
					object: "video",
					status: "failed",
					error: null,
				});
			}
		},
	);
});

test("logs a finished job with a long request id", async () => {
	await createJob();
	await db
		.update(tables.videoJob)
		.set({ requestId: randomBytes(6_000).toString("base64") })
		.where(eq(tables.videoJob.id, jobId));
	respond({ status: "succeeded", usage: { completion_tokens: 100000 } });
	const { job, logs } = await pollAndRead();
	expect(job).toMatchObject({ status: "completed" });
	expect(logs).toHaveLength(1);
	expect(logs[0].cost).toBeGreaterThan(0);
});

test("stores the result of a job whose provider answer holds NUL characters", async () => {
	await createJob();
	respond({
		status: "succeeded",
		usage: { completion_tokens: 100000 },
		note: "a\0b",
	});
	const { job, logs } = await pollAndRead();
	expect(job).toMatchObject({
		status: "completed",
		upstreamStatusResponse: { note: "ab" },
	});
	expect(logs).toHaveLength(1);
});

test.each([
	{ responseStatus: 200, status: "delivered", attempts: 1 },
	{ responseStatus: 500, status: "retrying", attempts: 2 },
])(
	"records a webhook answer of $responseStatus that holds NUL characters",
	async ({ responseStatus, status, attempts }) => {
		await createJob();
		const callbackUrl = "https://example.com/webhook";
		await db
			.update(tables.videoJob)
			.set({
				status: "completed",
				callbackUrl,
				callbackSecret: "test-secret",
				callbackStatus: "pending",
			})
			.where(eq(tables.videoJob.id, jobId));
		await db.insert(tables.webhookDeliveryLog).values({
			videoJobId: jobId,
			eventId: "evt_answer",
			eventType: "video.completed",
			targetUrl: callbackUrl,
			attempt: 1,
			status: "pending",
			nextRetryAt: new Date(Date.now() - 1000),
		});
		fetchMock.mockImplementation(
			async () => new Response("a\0b", { status: responseStatus }),
		);

		await processPendingWebhookDeliveries();

		const deliveries = await db.query.webhookDeliveryLog.findMany({
			where: { videoJobId: jobId },
			orderBy: { attempt: "asc" },
		});
		expect(deliveries).toHaveLength(attempts);
		expect(deliveries[0]).toMatchObject({
			status,
			responseStatus,
			responseBody: "ab",
		});
	},
);
