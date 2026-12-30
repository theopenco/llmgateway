import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import { Decimal } from "decimal.js";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	test,
	vi,
	beforeEach,
	afterEach,
} from "vitest";
import { batchProcessLogs, processPendingVideoJobs } from "worker";

import { app } from "@/app.js";
import { settleVideoHashStore } from "@/chat/tools/video-hash-store.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@/lib/provider-account-errors.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	readFixtureImageDataUrl,
	readLargeFixtureImageDataUrl,
} from "@/test-utils/image-fixture.js";
import {
	getMockVideo,
	setMockVideoStatus,
	setMockVideoAsset,
	setMockVideoStatusResponse,
	getMockVideos,
} from "@/test-utils/mock-openai-server.js";
import { clearCache, waitForLogs } from "@/test-utils/test-helpers.js";

import {
	encryptProviderKeyForStorage,
	recordVideoJobSpend,
} from "@llmgateway/actions";
import { PENDING_ALERT_LOGS_KEY, redisClient } from "@llmgateway/cache";
import { cdb, db, eq, tables, pool } from "@llmgateway/db";
import { models } from "@llmgateway/models";
import {
	buildGatewayVideoLogContentUrl,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
	REFUSED_URL_MESSAGE,
	spendDailyKey,
	spendMonthlyKey,
} from "@llmgateway/shared";
import {
	hashApiKeyForStorage,
	getApiKeyHashSecret,
} from "@llmgateway/shared/api-key-hash";
import { toCustomerLog } from "@llmgateway/shared/customer-log";
import {
	buildSignedGatewayVideoJobContentUrl,
	createVideoJobContentAccessToken,
	createVideoContentAccessToken,
} from "@llmgateway/shared/video-access";
import { getVideoOutputTokenPrice } from "@llmgateway/shared/video-token-pricing";

import type { ProviderModelMapping } from "@llmgateway/models";
import type { AddressInfo } from "node:net";

// A PNG header declaring width x height, enough to read its dimensions.
function pngHeaderDataUrl(width: number, height: number): string {
	const bytes = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
	bytes.writeUInt32BE(13, 8);
	bytes.write("IHDR", 12, "latin1");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return `data:image/png;base64,${bytes.toString("base64")}`;
}

describe("videos", () => {
	const harness = createGatewayApiTestHarness();
	let mockServerUrl: string;
	let originalGoogleVertexBaseUrl: string | undefined;

	beforeAll(() => {
		mockServerUrl = harness.mockServerUrl;
		originalGoogleVertexBaseUrl = process.env.LLM_GOOGLE_VERTEX_BASE_URL;
		process.env.LLM_GOOGLE_VERTEX_BASE_URL = mockServerUrl;
	});

	// Tests here submit several jobs for one fresh (tier-0) org; the video
	// concurrency budget is covered in video-credit-gate.spec.ts.
	beforeEach(() => {
		vi.stubEnv("GATEWAY_SPEND_TIER_0_VIDEO_INFLIGHT_LIMIT", "0");
	});

	afterAll(() => {
		if (originalGoogleVertexBaseUrl !== undefined) {
			process.env.LLM_GOOGLE_VERTEX_BASE_URL = originalGoogleVertexBaseUrl;
		} else {
			delete process.env.LLM_GOOGLE_VERTEX_BASE_URL;
		}
	});

	function expectSignedVideoLogContentUrl(url: string, logId: string) {
		return harness.expectSignedVideoLogContentUrl(url, logId);
	}

	test("/v1/videos rejects dev-plan personal orgs with 403", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await harness.setDevPlan({ devPlan: "pro" });

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "veo-3.1-generate-preview",
				prompt: "A neon city at night",
				size: "1920x1080",
				seconds: 8,
			}),
		});

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain(
			"Video generation is not available for coding plans",
		);

		// Existing video status/content endpoints must still be reachable.
		// We don't have a job, but the endpoint should reach the project lookup
		// (which is independent of devPlan) and return 404 rather than 403.
		const statusRes = await app.request("/v1/videos/nonexistent", {
			method: "GET",
			headers: {
				Authorization: "Bearer real-token",
			},
		});
		expect(statusRes.status).toBe(404);
	});

	test("/v1/videos rejects jobs while ZDR is active", async () => {
		await db
			.update(tables.organization)
			.set({
				plan: "enterprise",
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "org-id"));

		await db.insert(tables.apiKey).values({
			id: "token-id-zdr-video-block",
			...hashApiKeyForStorage("real-token-zdr-video-block"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const response = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-zdr-video-block",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0",
				prompt: "Do not retain this video",
				size: "1280x720",
				seconds: 5,
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.text()).toContain(
			"video jobs require temporary output storage",
		);
		expect(await db.query.videoJob.findMany()).toHaveLength(0);
	});

	test("/v1/videos rejects non-https reference videos", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "Reproduce the camera move from the reference clip",
				size: "1280x720",
				seconds: 5,
				reference_videos: ["http://example.com/reference-motion.mp4"],
			}),
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toBe(REFUSED_URL_MESSAGE);
	});

	test("/v1/videos limits the length of the callback fields", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-callback-length",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-callback-length",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
		const base = "https://example.com/";
		const submit = async (urlLength: number, secretLength: number) =>
			await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "seedance-2-0",
					prompt: "A neon city at night",
					size: "1280x720",
					seconds: 5,
					callback_url: base.padEnd(urlLength, "a"),
					callback_secret: "s".repeat(secretLength),
				}),
			});

		for (const [field, res] of [
			["callback_url", await submit(8193, 8192)],
			["callback_secret", await submit(8192, 8193)],
		] as const) {
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(JSON.parse(json.error.message)).toEqual([
				expect.objectContaining({
					path: [field],
					message: "Must be at most 8192 characters",
				}),
			]);
		}
		expect(await db.query.videoJob.findMany()).toHaveLength(0);

		expect((await submit(8192, 8192)).status).toBe(200);
		const [job] = await db.query.videoJob.findMany();
		expect(job.callbackUrl).toHaveLength(8192);
		expect(job.callbackSecret).toHaveLength(8192);
	});

	test("/v1/videos rejects combining frames with reference videos", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "Blend these inputs",
				size: "1280x720",
				seconds: 5,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
				reference_videos: ["https://example.com/reference-motion.mp4"],
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Frame inputs");
	});

	test("/v1/videos logs oversized reference image client errors", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-video-oversized-image",
			...hashApiKeyForStorage("real-token-video-oversized-image"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-video-oversized-image",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-video-oversized-image",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const requestId = "video-oversized-reference-image-request";
		const oversizedImageDataUrl = `data:image/png;base64,${"A".repeat(28 * 1024 * 1024)}`;

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-video-oversized-image",
				"x-request-id": requestId,
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "Animate this product reference image",
				size: "1280x720",
				seconds: 5,
				reference_images: [
					{
						image_url: oversizedImageDataUrl,
					},
				],
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.message).toContain("Invalid image input");
		expect(json.error.message).toContain("Image size");
		expect(json.error.message).toContain(
			"exceeds the 20MB limit for image inputs",
		);

		const logs = await db.query.log.findMany({
			where: { requestId: { eq: requestId } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].finishReason).toBe("client_error");
		expect(logs[0].unifiedFinishReason).toBe("client_error");
		expect(logs[0].hasError).toBe(true);
		expect(logs[0].errorDetails?.statusCode).toBe(400);
		expect(logs[0].errorDetails?.responseText).toContain("Image size");
		expect(logs[0].usedProvider).toBe("bytedance");
	});

	test("notes the managed credential of a rejected submission for error alerts", async () => {
		const id = "managed-key-video-rejected";
		await harness.setProjectMode("credits");
		await redisClient.del(PENDING_ALERT_LOGS_KEY);
		await db.insert(tables.apiKey).values({
			id: "token-id-video-rejected",
			...hashApiKeyForStorage("real-token-video-rejected"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await cdb.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage("sk-bytedance-key", id, null),
			provider: "bytedance",
			managed: true,
			organizationId: null,
			config: { baseUrl: mockServerUrl },
		});
		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-video-rejected",
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "Animate this product reference image",
				size: "1280x720",
				seconds: 5,
				reference_images: [
					{
						image_url: `data:image/png;base64,${"A".repeat(28 * 1024 * 1024)}`,
					},
				],
			}),
		});
		expect(res.status).toBe(400);
		const [stored] = await db.query.log.findMany();
		// Its own metrics still do not count the attempt.
		expect(stored.providerKeyId).toBeNull();
		const noted = await redisClient.hgetall(PENDING_ALERT_LOGS_KEY);
		expect(JSON.parse(noted[stored.id])).toMatchObject({
			logId: stored.id,
			usedModel: stored.usedModel,
			providerKeyId: id,
		});
		await redisClient.del(PENDING_ALERT_LOGS_KEY);
	});

	test("/v1/videos rejects non-https reference audios", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "Align the motion to the reference track",
				size: "1280x720",
				seconds: 5,
				reference_audios: ["http://example.com/reference-track.mp3"],
			}),
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toBe(REFUSED_URL_MESSAGE);
	});

	describe("AtlasCloud Kling 4.5 Preview", () => {
		const model = "atlascloud/kling-v4-5-preview";
		const base = "kwaivgi/kling-v4.5-preview";
		const prompt = "A paper sailboat drifts across a pond";
		const frame = readLargeFixtureImageDataUrl();

		beforeEach(async () => {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-atlascloud",
				...encryptProviderKeyForStorage(
					"atlascloud-test-token",
					"provider-key-atlascloud",
					"org-id",
				),
				provider: "atlascloud",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});
		});

		function request(body: Record<string, unknown>) {
			return app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({ model, ...body }),
			});
		}

		async function submit(body: Record<string, unknown>) {
			const response = await request(body);
			expect(response.status).toBe(200);
			const { id } = await response.json();
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: id } },
			});
			expect(job?.usedProvider).toBe("atlascloud");
			return job!;
		}

		test("submits the checked bytes of both remote Kling frames, not their source URLs", async () => {
			const originalFetch = globalThis.fetch;
			const urls = [
				"https://frames.test/first.jpg",
				"https://frames.test/last.jpg",
			];
			const bytes = Buffer.from(frame.split(",")[1], "base64");
			const reads: string[] = [];
			const uploaded: boolean[] = [];
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url = input instanceof Request ? input.url : String(input);
					if (urls.includes(url)) {
						reads.push(url);
						return new Response(bytes, {
							headers: { "content-type": "image/jpeg" },
						});
					}
					if (url.endsWith("/uploadMedia") && init?.body instanceof FormData) {
						const file = init.body.get("file");
						uploaded.push(
							file instanceof Blob &&
								bytes.equals(Buffer.from(await file.arrayBuffer())),
						);
					}
					return await originalFetch(input, init);
				});
			try {
				const job = await submit({ image: urls[0], last_frame: urls[1] });
				expect(reads).toEqual(urls);
				expect(getMockVideo(job.upstreamId)?.requestBody).toMatchObject({
					image: expect.stringContaining("/uploads/"),
					last_image: expect.stringContaining("/uploads/"),
				});
				expect(uploaded).toEqual([true, true]);
			} finally {
				spy.mockRestore();
			}
		});

		test.each(["neither", "key", "endpoint"])(
			"keeps polling the original environment sources when only %s was overridden",
			async (override) => {
				await harness.setProjectMode("credits");
				await harness.setOrganizationPlan("enterprise");
				vi.stubEnv("LLM_ATLASCLOUD_API_KEY", "base-fixture");
				vi.stubEnv(
					"LLM_ATLASCLOUD_BASE_URL",
					override === "endpoint" ? mockServerUrl + "/base" : mockServerUrl,
				);
				vi.stubEnv(
					"LLM_ATLASCLOUD_API_KEY__ENTERPRISE",
					override === "key" ? "original-override" : undefined,
				);
				vi.stubEnv(
					"LLM_ATLASCLOUD_BASE_URL__ENTERPRISE",
					override === "endpoint" ? mockServerUrl : undefined,
				);
				try {
					const draft = await submit({ prompt, draft: true });
					setMockVideoStatus(draft.upstreamId, "completed");
					if (override !== "key") {
						vi.stubEnv("LLM_ATLASCLOUD_API_KEY__ENTERPRISE", "new-override");
					}
					if (override !== "endpoint") {
						vi.stubEnv(
							"LLM_ATLASCLOUD_BASE_URL__ENTERPRISE",
							mockServerUrl + "/new",
						);
					}
					const polling = vi.spyOn(globalThis, "fetch");
					try {
						await processPendingVideoJobs();
						const poll = polling.mock.calls.find(([url]) =>
							String(url).includes(draft.upstreamId),
						);
						const expected =
							override === "key" ? "original-override" : "base-fixture";
						expect(
							new Headers(poll?.[1]?.headers).get("authorization") ===
								"Bearer " + expected,
						).toBe(true);
					} finally {
						polling.mockRestore();
					}
					const job = await db.query.videoJob.findFirst({
						where: { id: { eq: draft.id } },
					});
					expect(job?.status).toBe("completed");
					expect((await request({ draft_id: draft.id })).status).toBe(400);
					expect(getMockVideos()).toHaveLength(1);
				} finally {
					vi.unstubAllEnvs();
				}
			},
		);

		test("does not charge for a text draft when a required recheck is unavailable", async () => {
			const draft = await submit({ prompt, draft: true });
			setMockVideoStatus(draft.upstreamId, "completed");
			await processPendingVideoJobs();
			vi.stubEnv("LLM_OPENAI_API_KEY", undefined);
			try {
				await harness.setContentFilterSettings({
					providerIds: ["atlascloud"],
					enforce: true,
					sampleRatePercent: 100,
				});
				expect((await request({ draft_id: draft.id })).status).toBe(503);
				expect(getMockVideos()).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
			}
		});

		test("accepts enterprise-only video credentials without a base token", async () => {
			await harness.setProjectMode("credits");
			await harness.setOrganizationPlan("enterprise");
			vi.stubEnv("LLM_ATLASCLOUD_API_KEY", "");
			vi.stubEnv("LLM_ATLASCLOUD_API_KEY__ENTERPRISE", "enterprise-fixture");
			vi.stubEnv("LLM_ATLASCLOUD_BASE_URL__ENTERPRISE", mockServerUrl);
			try {
				const job = await submit({ prompt });
				expect(job.providerConfigIndex).toBe(0);
			} finally {
				vi.unstubAllEnvs();
			}
		});

		test("preserves the original polling variant but checks current access for a paid completion", async () => {
			await harness.setProjectMode("credits");
			await harness.setOrganizationPlan("enterprise");
			vi.stubEnv("LLM_ATLASCLOUD_API_KEY", "base-fixture");
			vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", mockServerUrl);
			vi.stubEnv("LLM_ATLASCLOUD_API_KEY__ENTERPRISE", "enterprise-fixture");
			vi.stubEnv("LLM_ATLASCLOUD_BASE_URL__ENTERPRISE", mockServerUrl);
			try {
				const job = await submit({ prompt, draft: true });
				setMockVideoStatus(job.upstreamId, "completed");
				await harness.setOrganizationPlan("pro");
				await clearCache();
				await processPendingVideoJobs();
				const polled = await db.query.videoJob.findFirst({
					where: { id: { eq: job.id } },
				});
				expect(polled?.status).toBe("completed");
				expect((await request({ draft_id: job.id })).status).toBe(400);
				expect(getMockVideos()).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
			}
		});

		test("keeps a default managed draft pinned after adding an enterprise credential", async () => {
			await harness.setProjectMode("credits");
			await harness.setOrganizationPlan("enterprise");
			await cdb
				.insert(tables.providerKey)
				.values(managedAtlasKey("atlas-default", 1));
			const draft = await submit({ prompt, draft: true });
			setMockVideoStatus(draft.upstreamId, "completed");
			await processPendingVideoJobs();
			await cdb.insert(tables.providerKey).values({
				...managedAtlasKey("atlas-enterprise", 0),
				variant: "enterprise",
			});
			expect((await submit({ prompt })).managedProviderKeyId).toBe(
				"atlas-enterprise",
			);
			expect((await submit({ draft_id: draft.id })).managedProviderKeyId).toBe(
				"atlas-default",
			);
		});

		test("keeps an enterprise organization off a credential that excludes it", async () => {
			await harness.setProjectMode("credits");
			await harness.setOrganizationPlan("enterprise");
			await cdb
				.insert(tables.providerKey)
				.values(managedAtlasKey("atlas-default", 0));
			const draft = await submit({ prompt, draft: true });
			setMockVideoStatus(draft.upstreamId, "completed");
			await processPendingVideoJobs();
			await cdb
				.update(tables.providerKey)
				.set({ audience: ["default", "plans"] })
				.where(eq(tables.providerKey.id, "atlas-default"));

			for (const body of [{ prompt }, { draft_id: draft.id }]) {
				const { status } = await request(body);
				expect(status).toBeGreaterThanOrEqual(400);
				expect(status).not.toBe(429);
			}
			expect(getMockVideos()).toHaveLength(1);

			await harness.setOrganizationPlan("pro");
			await clearCache();
			expect((await submit({ prompt })).managedProviderKeyId).toBe(
				"atlas-default",
			);
		});

		test.each([false, true])(
			"requires a successful check under the current blocking policy to reuse a Kling frame draft (logged=%s)",
			async (logged) => {
				const originalFetch = globalThis.fetch;
				vi.stubEnv("LLM_OPENAI_API_KEY", "moderation-fixture");
				const spy = vi
					.spyOn(globalThis, "fetch")
					.mockImplementation(async (input, init) => {
						const url = input instanceof Request ? input.url : String(input);
						if (url === "https://api.openai.com/v1/moderations") {
							return Response.json({
								id: "modr-video",
								model: "omni-moderation-latest",
								results: [
									{
										flagged: logged,
										category_scores: { violence: logged ? 0.97 : 0.001 },
									},
								],
							});
						}
						return await originalFetch(input, init);
					});
				const makeDraft = async () => {
					const job = await submit({ image: frame, draft: true });
					setMockVideoStatus(job.upstreamId, "completed");
					await processPendingVideoJobs();
					return job.id;
				};
				try {
					const unverified = await makeDraft();
					const settings = {
						providerIds: ["atlascloud"],
						enforce: true,
						sampleRatePercent: 100,
						blockGroups: ["csam" as const],
					};
					await harness.setContentFilterSettings(settings);
					expect((await request({ draft_id: unverified })).status).toBe(403);
					const approved = await makeDraft();
					await harness.setContentFilterSettings({
						...settings,
						shadowClassifiers: ["internal"],
					});
					await submit({ draft_id: approved });
					await harness.setContentFilterSettings({
						...settings,
						additionalBlockGroups: ["violence"],
					});
					expect((await request({ draft_id: approved })).status).toBe(403);
					await harness.setContentFilterSettings({
						...settings,
						csamScoreThreshold: 0.005,
					});
					expect((await request({ draft_id: approved })).status).toBe(403);
					expect(getMockVideos()).toHaveLength(3);
				} finally {
					spy.mockRestore();
					vi.unstubAllEnvs();
				}
			},
		);

		test.each([true, false])(
			"settles a durable Kling job once if gateway spend recording ran: %s",
			async (recorded) => {
				await harness.setProjectMode("credits");
				await cdb
					.insert(tables.providerKey)
					.values(managedAtlasKey("atlas-spend", 0));
				vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", String(recorded));
				try {
					const draft = await submit({ prompt, draft: true, seconds: 10 });
					const daily = spendDailyKey("org-id", draft.createdAt.getTime());
					const monthly = spendMonthlyKey("org-id", draft.createdAt.getTime());
					expect(Number(await redisClient.get(daily))).toBeCloseTo(
						recorded ? 0.6006 : 0,
						6,
					);
					vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
					setMockVideoStatus(draft.upstreamId, "completed");
					await processPendingVideoJobs();
					expect(Number(await redisClient.get(daily))).toBeCloseTo(0.6006, 6);
					await recordVideoJobSpend(draft, 0.6006);
					expect(Number(await redisClient.get(daily))).toBeCloseTo(0.6006, 6);
					expect(Number(await redisClient.get(monthly))).toBeCloseTo(0.6006, 6);
				} finally {
					vi.unstubAllEnvs();
				}
			},
		);

		test("settling a rejected Kling render refunds only its own spend reservation", async () => {
			await harness.setProjectMode("credits");
			await cdb
				.insert(tables.providerKey)
				.values(managedAtlasKey("atlas-spend", 0));
			vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
			try {
				const draft = await submit({ prompt, draft: true, seconds: 10 });
				const daily = spendDailyKey("org-id", draft.createdAt.getTime());
				await redisClient.incrbyfloat(daily, 0.25);
				setMockVideoStatus(draft.upstreamId, "failed");
				await processPendingVideoJobs();
				expect(Number(await redisClient.get(daily))).toBeCloseTo(0.25, 6);
			} finally {
				vi.unstubAllEnvs();
			}
		});

		test("accounts for accepted Kling work even when both job writes fail", async () => {
			await cdb
				.update(tables.providerKey)
				.set({
					maxRpd: 2,
					modelRateLimits: { [canonicalModel]: { maxRpm: 1 } },
				})
				.where(eq(tables.providerKey.id, byokId));
			const query = pool.query.bind(pool);
			const spy = vi.spyOn(pool, "query").mockImplementation(((
				...args: Parameters<typeof query>
			) => {
				const statement: unknown = args[0];
				const text =
					typeof statement === "string"
						? statement
						: (statement as { text?: string }).text;
				if (text?.startsWith('insert into "video_job"')) {
					throw new Error("Unavailable job store");
				}
				return query(...args);
			}) as typeof pool.query);
			try {
				expect((await request({ prompt })).status).toBe(500);
			} finally {
				spy.mockRestore();
			}
			expectMinuteLimit(await request({ prompt }));
			expect(getMockVideos()).toHaveLength(1);
			expect(
				await redisClient.zcard("rate_limit:provider_key:rpd:" + byokId),
			).toBe(1);
			expect(
				await redisClient.zcard(
					"rate_limit:provider_key_model:rpm:" + byokId + ":" + canonicalModel,
				),
			).toBe(1);
		});

		test("reserves the shared managed slot before a second Kling submission can start", async () => {
			await limitAtlasKey("credits", "strict");
			let started!: () => void;
			let release!: () => void;
			const first = new Promise<void>((resolve) => {
				started = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const original = globalThis.fetch;
			let calls = 0;
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					if (String(input).endsWith("/generateVideo") && ++calls === 1) {
						started();
						await gate;
					}
					return await original(input, init);
				});
			const pending = request({ prompt });
			try {
				await Promise.race([first, pending]);
				expectMinuteLimit(await request({ prompt }));
				expect(calls).toBe(1);
			} finally {
				release();
				await pending;
				spy.mockRestore();
			}
			expect((await pending).status).toBe(200);
			expect(getMockVideos()).toHaveLength(1);
		});

		test("never repeats an ambiguous paid Kling POST on another key", async () => {
			await harness.setProjectMode("credits");
			await cdb
				.insert(tables.providerKey)
				.values([
					{ ...managedAtlasKey("first", 0), maxRpm: 1 },
					managedAtlasKey("other", 1),
				]);
			const original = globalThis.fetch;
			let calls = 0;
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					if (String(input).endsWith("/generateVideo") && ++calls === 1) {
						await original(input, init);
						throw new TypeError("Lost response");
					}
					return await original(input, init);
				});
			try {
				const result = await request({ prompt });
				expect(result.status).toBeGreaterThanOrEqual(500);
				expect(calls).toBe(1);
				expect(getMockVideos()).toHaveLength(1);
				expect(
					await redisClient.zcard("rate_limit:provider_key:rpm:first"),
				).toBe(1);
			} finally {
				spy.mockRestore();
			}
		});

		test.each(["before", "after"])(
			"recovers a lost job write %s commit without submitting the paid render twice",
			async (failure) => {
				const draft = await submit({ prompt, draft: true });
				setMockVideoStatus(draft.upstreamId, "completed");
				await processPendingVideoJobs();
				const query = pool.query.bind(pool);
				let interrupted = false;
				const spy = vi.spyOn(pool, "query").mockImplementation(((
					...args: Parameters<typeof query>
				) => {
					const statement: unknown = args[0];
					const text =
						typeof statement === "string"
							? statement
							: (statement as { text?: string }).text;
					if (interrupted || !text?.startsWith('insert into "video_job"')) {
						return query(...args);
					}
					interrupted = true;
					const disconnect = () => {
						throw new Error("Lost database connection");
					};
					if (failure === "before") {
						return disconnect();
					}
					return Promise.resolve(query(...args)).then(disconnect);
				}) as typeof pool.query);
				try {
					const job = await submit({ draft_id: draft.id });
					expect(interrupted).toBe(true);
					expect(getMockVideos()).toHaveLength(2);
					expect(getMockVideo(job.upstreamId)?.requestBody).toMatchObject({
						draft_id: draft.upstreamId,
					});
					expect(
						await db.query.videoJob.findMany({
							where: { projectId: { eq: draft.projectId } },
						}),
					).toHaveLength(2);
				} finally {
					spy.mockRestore();
				}
			},
		);

		test("defaults to ten seconds of 1080p with audio and accepts all six text ratios", async () => {
			for (const [size, ratio] of [
				[undefined, "16:9"],
				["1080x1920", "9:16"],
				["1440x1440", "1:1"],
				["1664x1248", "4:3"],
				["1248x1664", "3:4"],
				["2206x946", "21:9"],
			]) {
				const job = await submit({ model: "kling-v4-5-preview", prompt, size });
				expect(job.usedModel).toBe(`${base}/text-to-video`);
				expect(getMockVideo(job.upstreamId)?.requestBody).toEqual({
					model: job.usedModel,
					prompt,
					resolution: "1080p",
					duration: 10,
					aspect_ratio: ratio,
				});
			}
		});

		test("routes either frame or both without overriding the image ratio or audio", async () => {
			for (const inputs of [
				{ image: frame },
				{ last_frame: frame },
				{ image: frame, last_frame: frame, prompt },
			]) {
				const job = await submit({ ...inputs, seconds: 45, size: "848x480" });
				expect(job.usedModel).toBe(`${base}/image-to-video`);
				expect(getMockVideo(job.upstreamId)?.requestBody).toEqual({
					model: job.usedModel,
					resolution: "480p",
					duration: 45,
					...(inputs.image
						? { image: expect.stringContaining("/uploads/") }
						: {}),
					...(inputs.last_frame
						? { last_image: expect.stringContaining("/uploads/") }
						: {}),
					...(inputs.prompt ? { prompt } : {}),
				});
				expect(job.upstreamCreateResponse).toMatchObject({
					llmgateway_video_draft: true,
				});
			}
		});

		test("charges the original duration separately for a draft and its pinned 1080p completion", async () => {
			const draft = await submit({ prompt, seconds: 10, draft: true });
			expect(getMockVideo(draft.upstreamId)?.requestBody).toEqual({
				model: `${base}/text-to-video`,
				prompt,
				duration: 10,
				resolution: "480p",
				aspect_ratio: "16:9",
			});
			expect((await request({ draft_id: draft.id })).status).toBe(400);
			setMockVideoStatus(draft.upstreamId, "completed");
			await processPendingVideoJobs();
			for (const overrides of [
				{ size: "3840x2160" },
				{ size: "854x480" },
				{ image: frame },
				{ seconds: 3 },
				{ prompt },
				{ model: "seedance-2-5", size: "1920x1080" },
			]) {
				expect(
					(await request({ draft_id: draft.id, ...overrides })).status,
				).toBe(400);
			}
			const final = await submit({ draft_id: draft.id });
			expect(final.providerKeyId).toBe(draft.providerKeyId);
			expect(final.usedModel).toBe(`${base}/draft-complete`);
			expect(getMockVideo(final.upstreamId)?.requestBody).toEqual({
				model: final.usedModel,
				draft_id: draft.upstreamId,
				resolution: "1080p",
			});
			expect(final.upstreamCreateResponse).toMatchObject({
				llmgateway_draft_id: draft.id,
				llmgateway_requested_duration_seconds: 10,
				llmgateway_requested_resolution: "1080p",
			});
			setMockVideoStatus(final.upstreamId, "completed");
			await processPendingVideoJobs();
			const logs = await db.query.log.findMany({
				where: { usedModel: { eq: model } },
			});
			expect(logs.map((log) => log.videoOutputCost).sort()).toEqual([
				0.6006, 2.2386,
			]);
			expect((await request({ draft_id: final.id })).status).toBe(400);
			await db
				.update(tables.videoJob)
				.set({ createdAt: new Date(0) })
				.where(eq(tables.videoJob.id, draft.id));
			expect((await request({ draft_id: draft.id })).status).toBe(400);
		});

		test("completes a three-second image draft using its prediction id and original framing", async () => {
			const draft = await submit({
				last_frame: frame,
				seconds: 3,
				size: "854x480",
			});
			setMockVideoStatus(draft.upstreamId, "completed");
			await processPendingVideoJobs();
			const final = await submit({ draft_id: draft.id, size: "1920x1080" });
			expect(getMockVideo(final.upstreamId)?.requestBody).toEqual({
				model: `${base}/draft-complete`,
				draft_id: draft.upstreamId,
				resolution: "1080p",
			});
			expect(final.upstreamCreateResponse).toMatchObject({
				llmgateway_requested_duration_seconds: 3,
				llmgateway_requested_size: "1440x1440",
			});
		});

		test("accepts a JPEG with metadata before the frame header larger than 256 KiB", async () => {
			const jpeg = Buffer.from(frame.split(",")[1], "base64");
			const comment = Buffer.alloc(65537, 0x20);
			comment.set([0xff, 0xfe, 0xff, 0xff]);
			const withComments = Buffer.concat([
				jpeg.subarray(0, 2),
				...Array<Buffer>(5).fill(comment),
				jpeg.subarray(2),
			]);
			const job = await submit({
				last_frame: "data:image/jpeg;base64," + withComments.toString("base64"),
			});
			expect(job.usedModel).toBe(base + "/image-to-video");
			expect(job.upstreamCreateResponse).toMatchObject({
				llmgateway_requested_size: "1440x1440",
			});
		});

		function managedAtlasKey(
			id: string,
			sortOrder: number,
			baseUrl = mockServerUrl,
		) {
			return {
				id,
				sortOrder,
				provider: "atlascloud",
				managed: true,
				organizationId: null,
				...encryptProviderKeyForStorage("test-" + id, id, null),
				config: { baseUrl },
			};
		}

		const canonicalModel = "kling-v4-5-preview";
		const byokId = "provider-key-atlascloud";

		async function limitAtlasKey(
			mode: "api-keys" | "credits",
			rateLimitMode: "strict" | "soft" | "lax",
		) {
			await harness.setProjectMode(mode);
			const limits = {
				rateLimitMode,
				modelRateLimits: { [canonicalModel]: { maxRpm: 1 } },
			};
			if (mode === "credits") {
				await cdb
					.insert(tables.providerKey)
					.values({ ...managedAtlasKey("atlas-limited", 0), ...limits });
			} else {
				await cdb
					.update(tables.providerKey)
					.set(limits)
					.where(eq(tables.providerKey.id, byokId));
			}
		}

		function expectMinuteLimit(response: Response) {
			expect(response.status).toBe(429);
			const seconds = Number(response.headers.get("Retry-After"));
			expect(seconds).toBeGreaterThan(0);
			expect(seconds).toBeLessThanOrEqual(60);
		}

		describe.each(["api-keys", "credits"] as const)(
			"%s video key limits",
			(mode) => {
				test("returns a retryable 429 when the only eligible key reaches its model cap", async () => {
					await limitAtlasKey(mode, "strict");
					await submit({ prompt });
					expectMinuteLimit(await request({ prompt }));
					expectMinuteLimit(await request({ model: canonicalModel, prompt }));
					expect(getMockVideos()).toHaveLength(1);
				});

				test("returns a retryable 429 for a capped draft even with a free alternate key", async () => {
					await limitAtlasKey(mode, "soft");
					if (mode === "api-keys") {
						await harness.setProjectMode("hybrid");
					}
					const draft = await submit({ prompt, draft: true });
					setMockVideoStatus(draft.upstreamId, "completed");
					await processPendingVideoJobs();
					await cdb
						.insert(tables.providerKey)
						.values(managedAtlasKey("atlas-spare", 1));
					expectMinuteLimit(await request({ draft_id: draft.id }));
					const keyId = draft.providerKeyId ?? draft.managedProviderKeyId!;
					await cdb
						.update(tables.providerKey)
						.set({ status: "inactive" })
						.where(eq(tables.providerKey.id, keyId));
					expect((await request({ draft_id: draft.id })).status).toBe(400);
					expect(getMockVideos()).toHaveLength(1);
				});

				test("exempts only explicit video requests from lax caps, including draft completion", async () => {
					await limitAtlasKey(mode, "lax");
					const draft = await submit({ prompt, draft: true });
					setMockVideoStatus(draft.upstreamId, "completed");
					await processPendingVideoJobs();
					expectMinuteLimit(await request({ model: canonicalModel, prompt }));
					expectMinuteLimit(
						await request({ model: canonicalModel, draft_id: draft.id }),
					);
					const next = await submit({ prompt });
					const final = await submit({ draft_id: draft.id });
					for (const job of [next, final]) {
						expect(job.usedMode).toBe(mode);
						expect(job.providerKeyId).toBe(draft.providerKeyId);
						expect(job.managedProviderKeyId).toBe(draft.managedProviderKeyId);
					}
					const id = draft.providerKeyId ?? draft.managedProviderKeyId;
					expect(
						await redisClient.zcard(
							"rate_limit:provider_key_model:rpm:" + id + ":" + canonicalModel,
						),
					).toBe(3);
				});
			},
		);

		test("hybrid video key limits keep explicit lax BYOK requests off credits and return the earliest retry", async () => {
			await limitAtlasKey("api-keys", "lax");
			await harness.setProjectMode("hybrid");
			await cdb
				.insert(tables.providerKey)
				.values({ ...managedAtlasKey("atlas-platform", 0), maxRpd: 1 });
			expect((await submit({ prompt })).providerKeyId).toBe(byokId);
			expect((await submit({ prompt })).providerKeyId).toBe(byokId);
			expect(
				(await submit({ model: canonicalModel, prompt })).managedProviderKeyId,
			).toBe("atlas-platform");
			expectMinuteLimit(await request({ model: canonicalModel, prompt }));
			expect(getMockVideos()).toHaveLength(3);
		});

		test("checks model restrictions again when retrying a rejected managed key", async () => {
			const revoked = createServer((req, res) => {
				req.resume();
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
			});
			await new Promise<void>((resolve) =>
				revoked.listen(0, "127.0.0.1", resolve),
			);
			try {
				await harness.setProjectMode("credits");
				const url =
					"http://127.0.0.1:" + (revoked.address() as AddressInfo).port;
				await cdb.insert(tables.providerKey).values([
					{ ...managedAtlasKey("atlas-revoked", 0, url), maxRpm: 1 },
					{
						...managedAtlasKey("atlas-excluded", 1),
						allowedModels: ["kling-v3-0"],
					},
					{
						...managedAtlasKey("atlas-fallback", 2),
						maxRpd: 1,
						rateLimitMode: "lax",
					},
				]);
				await redisClient.zadd(
					"rate_limit:provider_key:rpd:atlas-fallback",
					Date.now(),
					"seed",
				);
				const job = await submit({ prompt, draft: true });
				expect(job.managedProviderKeyId).toBe("atlas-fallback");
				expect(
					await redisClient.zcard("rate_limit:provider_key:rpm:atlas-revoked"),
				).toBe(0);
				expect(
					job.routingMetadata?.routing?.map((attempt) => attempt.status_code),
				).toEqual([401, 200]);
				expect(getMockVideos()).toHaveLength(1);
			} finally {
				await new Promise<void>((resolve) => revoked.close(() => resolve()));
			}
		});

		test("skips disallowed and model-capped managed keys on submission", async () => {
			await harness.setProjectMode("credits");
			const modelId = "kling-v4-5-preview";
			const capped = "atlas-model-capped";
			await cdb.insert(tables.providerKey).values([
				{
					...managedAtlasKey("atlas-restricted", 0),
					allowedModels: ["kling-v3-0"],
				},
				{
					...managedAtlasKey(capped, 1),
					modelRateLimits: { [modelId]: { maxRpm: 1 } },
				},
				{
					...managedAtlasKey("atlas-eligible", 2),
					allowedModels: [modelId],
					modelRateLimits: { [modelId]: { maxRpm: 1 } },
				},
				managedAtlasKey("atlas-alternate", 3),
			]);
			await redisClient.zadd(
				"rate_limit:provider_key_model:rpm:" + capped + ":" + modelId,
				Date.now(),
				"seed",
			);
			const job = await submit({ prompt, draft: true });
			expect(job.managedProviderKeyId).toBe("atlas-eligible");
			const next = await submit({ prompt, seconds: 5 });
			expect(next.managedProviderKeyId).toBe("atlas-alternate");
		});

		test("does not submit a render when no managed credential allows Kling", async () => {
			await harness.setProjectMode("credits");
			await cdb.insert(tables.providerKey).values({
				...managedAtlasKey("atlas-restricted", 0),
				allowedModels: ["kling-v3-0"],
			});
			expect((await request({ prompt, draft: true })).status).toBe(400);
			expect(getMockVideos()).toHaveLength(0);
		});

		test("binds environment drafts to the creating account and endpoint across key rotation", async () => {
			await harness.setProjectMode("credits");
			const first = "atlas-first-fixture";
			const second = "atlas-second-fixture";
			vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", mockServerUrl);
			vi.stubEnv("LLM_ATLASCLOUD_API_KEY", first);
			try {
				const draft = await submit({ prompt, draft: true });
				expect(draft.providerConfigIndex).toBe(0);
				expect(
					JSON.stringify(draft.upstreamCreateResponse).includes(first),
				).toBe(false);
				vi.stubEnv("LLM_ATLASCLOUD_API_KEY", [second, first].join(","));
				setMockVideoStatus(draft.upstreamId, "completed");
				await processPendingVideoJobs();
				const final = await submit({ draft_id: draft.id });
				expect(final.providerConfigIndex).toBe(1);
				expect(getMockVideo(final.upstreamId)?.requestBody).toMatchObject({
					draft_id: draft.upstreamId,
				});
				vi.stubEnv("LLM_ATLASCLOUD_API_KEY", second);
				expect((await request({ draft_id: draft.id })).status).toBe(400);
				vi.stubEnv("LLM_ATLASCLOUD_API_KEY", first);
				vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", mockServerUrl + "/other");
				expect((await request({ draft_id: draft.id })).status).toBe(400);
				vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", mockServerUrl);
				vi.stubEnv("LLM_ATLASCLOUD_API_KEY__ENTERPRISE", second);
				vi.stubEnv("LLM_ATLASCLOUD_BASE_URL__ENTERPRISE", mockServerUrl);
				await harness.setOrganizationPlan("enterprise");
				await clearCache();
				expect((await request({ draft_id: draft.id })).status).toBe(400);
				expect(getMockVideos()).toHaveLength(2);
			} finally {
				vi.unstubAllEnvs();
			}
		});

		test.each(["managed", "byok"] as const)(
			"blocks a replaced %s account on the same credential row",
			async (source) => {
				const managed = source === "managed";
				const id = managed ? "managed-atlas-pinned" : "provider-key-atlascloud";
				if (managed) {
					await harness.setProjectMode("credits");
					await cdb.insert(tables.providerKey).values(managedAtlasKey(id, 0));
				}
				const draft = await submit({ prompt, draft: true });
				await db
					.update(tables.videoJob)
					.set({ status: "completed" })
					.where(eq(tables.videoJob.id, draft.id));
				const polling = await submit({ prompt });
				setMockVideoStatus(polling.upstreamId, "completed");
				const replacement = mockServerUrl + "/replacement";
				await cdb
					.update(tables.providerKey)
					.set(
						managed
							? { config: { baseUrl: replacement } }
							: { baseUrl: replacement },
					)
					.where(eq(tables.providerKey.id, id));
				await clearCache();
				const changedEndpoint = await request({ draft_id: draft.id });
				expect(changedEndpoint.status).toBe(400);
				expect(await changedEndpoint.text()).toContain(
					"credential that created this draft is unavailable",
				);
				await cdb
					.update(tables.providerKey)
					.set({
						...(managed
							? { config: { baseUrl: mockServerUrl } }
							: { baseUrl: mockServerUrl }),
						...encryptProviderKeyForStorage(
							"replacement-fixture",
							id,
							managed ? null : "org-id",
						),
					})
					.where(eq(tables.providerKey.id, id));
				await clearCache();
				expect((await request({ draft_id: draft.id })).status).toBe(400);
				expect(getMockVideos()).toHaveLength(2);
				const fetchSpy = vi.spyOn(globalThis, "fetch");
				try {
					await processPendingVideoJobs();
					expect(
						fetchSpy.mock.calls.some(([input]) =>
							String(input).includes(polling.upstreamId),
						),
					).toBe(false);
				} finally {
					fetchSpy.mockRestore();
				}
				const pending = await db.query.videoJob.findFirst({
					where: { id: { eq: polling.id } },
				});
				expect(pending?.upstreamStatusResponse).toMatchObject({
					llmgateway_poll_error_count: 1,
				});
			},
		);

		test("never polls another BYOK account when the creating key is unavailable", async () => {
			const job = await submit({ prompt });
			setMockVideoStatus(job.upstreamId, "completed");
			const id = "atlas-poll-other";
			await cdb.insert(tables.providerKey).values({
				id,
				provider: "atlascloud",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				...encryptProviderKeyForStorage("other-fixture", id, "org-id"),
			});
			await cdb
				.update(tables.providerKey)
				.set({ status: "inactive" })
				.where(eq(tables.providerKey.id, job.providerKeyId!));
			await processPendingVideoJobs();
			const pending = await db.query.videoJob.findFirst({
				where: { id: { eq: job.id } },
			});
			expect(pending?.upstreamStatusResponse).toMatchObject({
				llmgateway_poll_error_count: 1,
			});
			expect(pending?.resultLoggedAt).toBeNull();
		});

		test("polls an unlicensed enterprise organization's base credential", async () => {
			await harness.setProjectMode("credits");
			vi.stubEnv("LLM_ATLASCLOUD_API_KEY", "atlas-base-fixture");
			vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", mockServerUrl);
			vi.stubEnv(
				"LLM_ATLASCLOUD_API_KEY__ENTERPRISE",
				"atlas-enterprise-fixture",
			);
			vi.stubEnv(
				"LLM_ATLASCLOUD_BASE_URL__ENTERPRISE",
				mockServerUrl + "/enterprise",
			);
			try {
				const job = await submit({ prompt, draft: true });
				setMockVideoStatus(job.upstreamId, "completed");
				await harness.setOrganizationPlan("enterprise");
				vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", getApiKeyHashSecret());
				vi.stubEnv("NODE_ENV", "production");
				await processPendingVideoJobs();
				const polled = await db.query.videoJob.findFirst({
					where: { id: { eq: job.id } },
				});
				expect(polled?.status).toBe("completed");
			} finally {
				vi.unstubAllEnvs();
			}
		});

		test("checks the pinned managed key again before spending on a draft", async () => {
			await harness.setProjectMode("credits");
			const id = "managed-atlas-draft";
			await cdb.insert(tables.providerKey).values(managedAtlasKey(id, 1));
			const draft = await submit({ prompt, draft: true });
			expect(draft.managedProviderKeyId).toBe(id);
			await db
				.update(tables.videoJob)
				.set({ status: "completed" })
				.where(eq(tables.videoJob.id, draft.id));
			await cdb
				.insert(tables.providerKey)
				.values(managedAtlasKey("managed-atlas-other", 0));
			const final = await submit({ draft_id: draft.id });
			expect(final.managedProviderKeyId).toBe(id);
			for (const change of [
				{ status: "inactive" as const },
				{ status: "active" as const, dedicatedOrganizationIds: ["other-org"] },
				{ dedicatedOrganizationIds: null, allowedModels: ["kling-v3-0"] },
			]) {
				await cdb
					.update(tables.providerKey)
					.set(change)
					.where(eq(tables.providerKey.id, id));
				const response = await request({ draft_id: draft.id });
				expect(response.status).toBe(400);
				expect(getMockVideos()).toHaveLength(2);
			}
		});

		test("never sends a draft to a replacement key", async () => {
			const draft = await submit({ prompt, draft: true });
			await db
				.update(tables.videoJob)
				.set({ status: "completed", providerKeyId: null })
				.where(eq(tables.videoJob.id, draft.id));
			const response = await request({ draft_id: draft.id });
			expect(response.status).toBe(400);
			expect(await response.text()).toContain(
				"key that created this draft is unavailable",
			);
			expect(getMockVideos()).toHaveLength(1);
		});

		test("rejects unsupported inputs without relaxing earlier Kling models", async () => {
			for (const body of [
				{},
				{ image: "" },
				{ image: pngHeaderDataUrl(299, 500) },
				{ last_frame: pngHeaderDataUrl(1280, 320) },
				{ prompt, audio: false },
				{ prompt, seconds: 2 },
				{ prompt, seconds: 46 },
				{ prompt, seconds: 4.5 },
				{ prompt, size: "1280x720" },
				{ prompt, draft: true, size: "1920x1080" },
				{ prompt, reference_images: [frame] },
				{ prompt, seed: 1 },
				{ model: "kling-v3-0", prompt, seconds: 5, last_frame: frame },
				{ model: "kling-v3-0", image: frame, seconds: 5 },
			]) {
				expect((await request(body)).status).toBe(400);
			}
			expect((await request({ draft_id: "not-a-gateway-job" })).status).toBe(
				404,
			);
			expect(getMockVideos()).toHaveLength(0);
		});
	});

	test("/v1/videos forwards AtlasCloud text-to-video requests", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0",
				prompt: "A city street reflected in rain at night",
				size: "1280x720",
				seconds: 5,
				audio: false,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		expect(created.model).toBe("atlascloud/kling-v3-0");
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedProvider).toBe("atlascloud");
		expect(videoJob?.usedModel).toBe("kwaivgi/kling-v3.0-std/text-to-video");
		expect(videoJob?.requestId).toBeTruthy();
		expect(createRes.headers.get("x-request-id")).toBe(videoJob?.requestId);

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-v3.0-std/text-to-video",
			prompt: "A city street reflected in rain at night",
			duration: 5,
			aspect_ratio: "16:9",
			sound: false,
		});
	});

	test("/v1/videos routes AtlasCloud KLING v3.0 1080p requests to the Pro upstream model", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0",
				prompt: "Animate this product shot with a slow camera push",
				size: "1080x1920",
				seconds: 5,
				audio: false,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		expect(created.model).toBe("atlascloud/kling-v3-0");
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedModel).toBe("kwaivgi/kling-v3.0-pro/image-to-video");

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-v3.0-pro/image-to-video",
			duration: 5,
			aspect_ratio: "9:16",
			sound: false,
		});
	});

	test("/v1/videos routes AtlasCloud KLING v3.0 Pro frames to the Pro upstream model", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-pro",
				prompt: "Animate this product shot with a slow camera push",
				size: "1080x1920",
				seconds: 5,
				audio: false,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		expect(created.model).toBe("atlascloud/kling-v3-0-pro");
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedModel).toBe("kwaivgi/kling-v3.0-pro/image-to-video");

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-v3.0-pro/image-to-video",
			duration: 5,
			aspect_ratio: "9:16",
			sound: false,
		});
		expect(mockVideo?.requestBody).toHaveProperty("image");
	});

	test("/v1/videos does not persist prompts when retention is off", async () => {
		await db
			.update(tables.organization)
			.set({
				retentionLevel: "none",
			})
			.where(eq(tables.organization.id, "org-id"));

		await db.insert(tables.apiKey).values({
			id: "token-id-zdr-video",
			...hashApiKeyForStorage("real-token-zdr-video"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud-zdr",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud-zdr",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-zdr-video",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0",
				prompt: "Do not persist this video prompt",
				size: "1280x720",
				seconds: 5,
				audio: false,
				safety_identifier: "video-end-user",
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.prompt).toBe("");
		expect(videoJob?.upstreamCreateResponse).not.toHaveProperty(
			"llmgateway_raw_request",
		);
		expect(videoJob?.upstreamCreateResponse).not.toHaveProperty(
			"llmgateway_upstream_request",
		);
		// The end-user identifier is metadata, kept for the worker's log row.
		expect(videoJob?.upstreamCreateResponse).toMatchObject({
			llmgateway_safety_identifier: "video-end-user",
		});
	});

	test("/v1/videos uploads AtlasCloud image-to-video frame inputs", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-turbo",
				prompt: "Animate this product shot with a slow camera push",
				size: "720x1280",
				seconds: 10,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
				last_frame: { image_url: "data:image/png;base64,d29ybGQ=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.imageUrls).toHaveLength(2);
		expect(mockVideo?.imageUrls?.[0]).toContain("/uploads/atlascloud-media-");
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-v3.0-turbo/image-to-video",
			aspect_ratio: "9:16",
		});
		expect(mockVideo?.requestBody).toHaveProperty("image");
		expect(mockVideo?.requestBody).toHaveProperty("end_image");
		expect(mockVideo?.requestBody).not.toHaveProperty("sound");
		expect(mockVideo?.requestBody).not.toHaveProperty("image_url");
		expect(mockVideo?.requestBody).not.toHaveProperty("end_image_url");
	});

	test("/v1/videos routes AtlasCloud 4K requests to the 4K upstream model", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0",
				prompt: "A cinematic wide shot in 4K",
				size: "3840x2160",
				seconds: 5,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-v3.0-4k/text-to-video",
			aspect_ratio: "16:9",
		});
	});

	test("/v1/videos rejects AtlasCloud Turbo 4K requests", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-turbo",
				prompt: "A cinematic wide shot in 4K",
				size: "3840x2160",
				seconds: 5,
			}),
		});

		expect(createRes.status).toBe(400);
		await expect(createRes.json()).resolves.toMatchObject({
			error: {
				message: expect.stringContaining("size 3840x2160 is unsupported"),
			},
		});
	});

	test("/v1/videos rejects AtlasCloud Turbo silent requests", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-turbo",
				prompt: "A silent product turntable",
				size: "1280x720",
				seconds: 5,
				audio: false,
			}),
		});

		expect(createRes.status).toBe(400);
		await expect(createRes.json()).resolves.toMatchObject({
			error: {
				message: expect.stringContaining("audio=false is unsupported"),
			},
		});
	});

	test("/v1/videos rejects AtlasCloud reference inputs", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0",
				prompt: "Use these references for character and motion",
				size: "1280x720",
				seconds: 5,
				reference_images: [
					{ image_url: "https://example.com/character.png" },
					{ image_url: "data:image/png;base64,aGVsbG8=" },
				],
				reference_videos: ["https://example.com/motion.mp4"],
			}),
		});

		expect(createRes.status).toBe(400);
		await expect(createRes.json()).resolves.toMatchObject({
			error: {
				message: expect.stringContaining(
					"reference inputs are only supported on AtlasCloud Kling 3.0 Omni",
				),
			},
		});
	});

	test("/v1/videos rejects AtlasCloud reference audio", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-turbo",
				prompt: "Use the reference track",
				size: "1280x720",
				seconds: 5,
				reference_audios: ["https://example.com/reference.mp3"],
			}),
		});

		expect(res.status).toBe(400);
		await expect(res.json()).resolves.toMatchObject({
			error: {
				message: expect.stringContaining(
					"reference inputs are only supported on AtlasCloud Kling 3.0 Omni",
				),
			},
		});
	});

	test("/v1/videos lip-syncs VEED Fabric and bills the measured output length", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/veed-fabric-1-0",
				prompt: "A presenter reads the script",
				size: "854x480",
				seconds: 5,
				input_reference: { image_url: "data:image/png;base64,aGVsbG8=" },
				reference_audios: ["https://example.com/speech.mp3"],
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedModel).toBe("veed/fabric-1.0/image-to-video");
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toEqual({
			model: "veed/fabric-1.0/image-to-video",
			image_url: expect.stringContaining("/uploads/atlascloud-media-"),
			audio_url: "https://example.com/speech.mp3",
			resolution: "480p",
		});

		// The output follows the audio (7.3s), not the requested 5s.
		const mp4Box = (type: string, payload: Buffer) => {
			const header = Buffer.alloc(8);
			header.writeUInt32BE(8 + payload.length, 0);
			header.write(type, 4, "latin1");
			return Buffer.concat([header, payload]);
		};
		const mvhd = Buffer.alloc(100);
		mvhd.writeUInt32BE(1000, 12);
		mvhd.writeUInt32BE(7300, 16);
		setMockVideoAsset(
			Buffer.concat([
				mp4Box("ftyp", Buffer.from("isom0000")),
				mp4Box("mdat", Buffer.alloc(256)),
				mp4Box("moov", mp4Box("mvhd", mvhd)),
			]),
		);
		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const log = await db.query.log.findFirst({
			where: { usedModel: { eq: "atlascloud/veed-fabric-1-0" } },
		});
		expect(log?.videoOutputCost).toBeCloseTo(7.3 * 0.088, 6);
		expect(log?.cost).toBeCloseTo(7.3 * 0.088, 6);
	});

	test("/v1/videos bills VEED Fabric's requested seconds when the output length cannot be measured", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/veed-fabric-1-0-fast",
				prompt: "A presenter reads the script",
				size: "1280x720",
				seconds: 6,
				reference_images: [{ image_url: "data:image/png;base64,aGVsbG8=" }],
				reference_audios: [{ audio_url: "https://example.com/speech.mp3" }],
			}),
		});
		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});

		// Without a mock asset the content is not a range-readable mp4.
		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const finished = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(finished?.status).toBe("completed");
		const log = await db.query.log.findFirst({
			where: { usedModel: { eq: "atlascloud/veed-fabric-1-0-fast" } },
		});
		expect(log?.videoOutputCost).toBeCloseTo(6 * 0.22, 6);
	});

	test("/v1/videos requires one image and one audio clip for VEED Fabric", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		for (const inputs of [
			{ input_reference: { image_url: "data:image/png;base64,aGVsbG8=" } },
			{ reference_audios: ["https://example.com/speech.mp3"] },
			{
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			},
		]) {
			const res = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "atlascloud/veed-fabric-1-0-fast",
					prompt: "A presenter reads the script",
					size: "1280x720",
					seconds: 5,
					...inputs,
				}),
			});

			expect(res.status).toBe(400);
			await expect(res.json()).resolves.toMatchObject({
				error: {
					message: expect.stringContaining(
						"VEED Fabric requires exactly one input_reference image and one reference_audios clip",
					),
				},
			});
		}
	});

	test("/v1/videos bills AtlasCloud 4K audio and silent output at the same rate", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
		await db.insert(tables.providerCompany).values({
			id: "airside-company-atlascloud-video",
			name: "AtlasCloud Video",
		});
		await db.insert(tables.providerRoutingSettings).values({
			providerCompanyId: "airside-company-atlascloud-video",
			providerId: "atlascloud",
			discountPercent: "0.05",
			marginPercent: "0.25",
		});

		const seconds = 5;
		const fourKPerSecondPrice = 0.42;
		const expectedCost = fourKPerSecondPrice * seconds;

		for (const [requestId, audio] of [
			["atlascloud-audio-request", true],
			["atlascloud-silent-request", false],
		] as const) {
			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-request-id": requestId,
				},
				body: JSON.stringify({
					model: "atlascloud/kling-v3-0",
					prompt: `A precise product turntable, audio=${audio}`,
					size: "3840x2160",
					seconds,
					audio,
				}),
			});
			expect(createRes.status).toBe(200);
			const created = await createRes.json();
			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob?.providerDiscountPercent).toBeCloseTo(0.05);
			expect(videoJob?.providerMarginPercent).toBeCloseTo(0.25);
			const mockVideo = getMockVideo(videoJob!.upstreamId);
			expect(mockVideo?.requestBody).toMatchObject({
				model: "kwaivgi/kling-v3.0-4k/text-to-video",
				sound: audio,
			});
			setMockVideoStatus(videoJob!.upstreamId, "completed");
		}

		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: {
				usedModel: { eq: "atlascloud/kling-v3-0" },
			},
		});
		expect(logs).toHaveLength(2);
		const videoOutputCosts = logs.map((log) => log.videoOutputCost ?? 0).sort();
		const totalCosts = logs.map((log) => log.cost ?? 0).sort();
		expect(videoOutputCosts[0]).toBeCloseTo(expectedCost, 6);
		expect(videoOutputCosts[1]).toBeCloseTo(expectedCost, 6);
		expect(totalCosts[0]).toBeCloseTo(expectedCost, 6);
		expect(totalCosts[1]).toBeCloseTo(expectedCost, 6);
		for (const log of logs) {
			expect(log.providerDiscountPercent).toBeCloseTo(0.05);
			expect(log.providerMarginPercent).toBeCloseTo(0.25);
		}
	});

	test("/v1/videos forwards up to nine reference images to Seedance 2.0 Fast", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-id",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const referenceImages = Array.from({ length: 9 }, (_, index) => ({
			image_url: `data:image/png;base64,${Buffer.from(`ref-${index}`).toString("base64")}`,
		}));

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0-fast",
				prompt: "Combine these references into one clip",
				size: "1280x720",
				seconds: 5,
				reference_images: referenceImages,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();

		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedProvider).toBe("bytedance");

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.referenceImages).toHaveLength(9);
	});

	test("/v1/videos routes Seedance 2.5 with its own resolution and duration range", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-id",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-5",
				prompt: "A long single-shot walk through a night market",
				size: "848x480",
				seconds: 30,
				audio: false,
				reference_videos: ["https://example.com/reference-motion.mp4"],
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();

		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedProvider).toBe("bytedance");
		expect(videoJob?.usedModel).toBe("dreamina-seedance-2-5-260628");

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.resolution).toBe("480p");
		expect(mockVideo?.duration).toBe(30);
		expect(mockVideo?.ratio).toBe("16:9");
		expect(mockVideo?.referenceVideoUrls).toEqual([
			"https://example.com/reference-motion.mp4",
		]);
	});

	test("/v1/videos records a reference video's hashes only with their switch on", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-id",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
		const url = "https://example.com/reference-motion.mp4";
		// Made-up bytes; the provider fetches the URL itself.
		const file = Buffer.from([1, 2, 3, 4]);
		let downloads = 0;
		const originalFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				if (String(input instanceof Request ? input.url : input) === url) {
					downloads++;
					return new Response(file, {
						headers: { "content-type": "video/mp4" },
					});
				}
				return await originalFetch(input, init);
			});
		const send = async (requestId: string) => {
			const response = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-request-id": requestId,
				},
				body: JSON.stringify({
					model: "seedance-2-5",
					prompt: "A walk through a night market",
					size: "848x480",
					seconds: 10,
					audio: false,
					reference_videos: [url],
				}),
			});
			expect(response.status).toBe(200);
			await waitForPendingWork(10_000);
			await settleVideoHashStore();
			return await db.query.imageHashRecord.findMany({
				where: { organizationId: { eq: "org-id" }, media: { eq: "video" } },
			});
		};
		try {
			expect(await send("video-input-hash-off")).toEqual([]);
			expect(downloads).toBe(0);

			await harness.setContentFilterSettings({ storeVideoHashes: true });
			expect(await send("video-input-hash-on")).toMatchObject([
				{
					endpoint: "videos",
					direction: "input",
					md5: "08d6c05a21512a79a1dfeb9d2a8f262f",
					urlSha256: createHash("sha256").update(url).digest("hex"),
				},
			]);
			expect(downloads).toBe(1);
		} finally {
			fetchSpy.mockRestore();
			await db
				.delete(tables.imageHashRecord)
				.where(eq(tables.imageHashRecord.organizationId, "org-id"));
		}
	});

	test("/v1/videos rejects over-30s durations on Seedance 2.5", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-id",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const tooLongRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "bytedance/seedance-2-5",
				prompt: "A night market",
				size: "1280x720",
				seconds: 31,
			}),
		});
		expect(tooLongRes.status).toBe(400);
	});

	describe("Seedance 2.x ModelArk parity", () => {
		const request = (body: Record<string, unknown>) =>
			app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({ prompt: "A harbour", seconds: 5, ...body }),
			});
		const upstreamBody = async (res: Response) => {
			expect(res.status).toBe(200);
			const created = await res.json();
			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			return getMockVideo(videoJob!.upstreamId)?.requestBody as Record<
				string,
				unknown
			>;
		};
		const images = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				image_url: `data:image/png;base64,${Buffer.from(`ref-${index}`).toString("base64")}`,
			}));
		const urls = (count: number, extension: string) =>
			Array.from(
				{ length: count },
				(_, index) => `https://example.com/ref-${index}.${extension}`,
			);

		beforeEach(async () => {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"sk-bytedance-key",
					"provider-key-id",
					"org-id",
				),
				provider: "bytedance",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});
		});

		test.each([
			["seedance-2-6", "1280x720", "16:9", "720p"],
			["seedance-2-6", "1080x1920", "9:16", "1080p"],
			["seedance-2-6", "2880x2880", "1:1", "4k"],
			["seedance-2-5", "4398x1886", "21:9", "4k"],
			["seedance-2-5", "1440x1440", "1:1", "1080p"],
			["seedance-2-5-flash", "1112x834", "4:3", "720p"],
			["seedance-2-0", "854x480", "16:9", "480p"],
			["seedance-2-0", "2160x3840", "9:16", "4k"],
			["seedance-2-0-fast", "480x854", "9:16", "480p"],
			["seedance-2-0-mini", "560x752", "3:4", "480p"],
		])("%s renders %s as ratio %s at %s", async (model, size, ratio, res) => {
			const body = await upstreamBody(await request({ model, size }));
			expect(body).toMatchObject({ ratio, resolution: res });
		});

		test("forwards seconds -1 only where ModelArk picks the length", async () => {
			for (const model of [
				"seedance-2-6",
				"seedance-2-6-flash",
				"seedance-2-5",
				"seedance-2-5-flash",
			]) {
				const body = await upstreamBody(
					await request({ model, size: "1280x720", seconds: -1 }),
				);
				expect(body.duration).toBe(-1);
			}

			const unsupported = await request({ model: "seedance-2-0", seconds: -1 });
			expect(unsupported.status).toBe(400);
			expect(await unsupported.text()).toContain("seconds -1");
			const zero = await request({ model: "seedance-2-6", seconds: 0 });
			expect(zero.status).toBe(400);
			const belowAuto = await request({ model: "seedance-2-6", seconds: -2 });
			expect(belowAuto.status).toBe(400);
		});

		test("renders Seedance 2.6 Flash at 720p and 1080p only", async () => {
			const body = await upstreamBody(
				await request({ model: "seedance-2-6-flash", size: "1920x1080" }),
			);
			expect(body).toMatchObject({
				model: "dreamina-seedance-2-6-flash-261215",
				resolution: "1080p",
			});
			for (const size of ["854x480", "3840x2160"]) {
				const rejected = await request({ model: "seedance-2-6-flash", size });
				expect(rejected.status).toBe(400);
			}
		});

		test("forwards seed and rejects it where ModelArk has none", async () => {
			const body = await upstreamBody(
				await request({ model: "seedance-2-0", seed: 42 }),
			);
			expect(body.seed).toBe(42);
			const random = await upstreamBody(
				await request({ model: "seedance-2-5", seed: -1 }),
			);
			expect(random.seed).toBe(-1);
			const unseeded = await upstreamBody(
				await request({ model: "seedance-2-5" }),
			);
			expect(unseeded).not.toHaveProperty("seed");

			const veo = await request({
				model: "veo-3.1-generate-preview",
				seed: 1,
			});
			expect(veo.status).toBe(400);
			expect(await veo.text()).toContain("seed is only supported");
			const outOfRange = await request({
				model: "seedance-2-0",
				seed: 2147483648,
			});
			expect(outOfRange.status).toBe(400);
			const draftSeed = await request({
				model: "seedance-2-5",
				draft_id: "any",
				size: "1920x1080",
				seed: 1,
			});
			expect(draftSeed.status).toBe(400);
			expect(await draftSeed.text()).toContain("draft_id reuses");
		});

		test("accepts each model's full reference limits", async () => {
			const body = await upstreamBody(
				await request({
					model: "seedance-2-5",
					reference_images: images(30),
					reference_videos: urls(10, "mp4"),
					reference_audios: urls(10, "mp3"),
				}),
			);
			const content = body.content as Array<{ role?: string }>;
			const count = (role: string) =>
				content.filter((entry) => entry.role === role).length;
			expect(count("reference_image")).toBe(30);
			expect(count("reference_video")).toBe(10);
			expect(count("reference_audio")).toBe(10);

			const flash = await upstreamBody(
				await request({
					model: "seedance-2-5-flash",
					reference_images: images(10),
					reference_videos: urls(5, "mp4"),
				}),
			);
			expect(flash.content).toHaveLength(16);

			// Seedance 2.5 takes reference audio on its own.
			const audioOnly = await upstreamBody(
				await request({
					model: "seedance-2-5",
					reference_audios: urls(1, "mp3"),
				}),
			);
			expect(audioOnly.content).toHaveLength(2);
		});

		test.each([
			[
				"seedance-2-5-flash",
				"supports at most 10 reference images",
				{ reference_images: images(11) },
			],
			[
				"seedance-2-5-flash",
				"supports at most 5 reference videos",
				{ reference_videos: urls(6, "mp4") },
			],
			[
				"seedance-2-0",
				"supports at most 3 reference audio clips",
				{ reference_images: images(1), reference_audios: urls(4, "mp3") },
			],
			[
				"seedance-2-0",
				"supports at most 9 reference images",
				{ reference_images: images(10) },
			],
			[
				"seedance-2-0-mini",
				"needs a reference image or video alongside reference audio",
				{ reference_audios: urls(1, "mp3") },
			],
			["seedance-2-0-fast", "size 1920x1080", { size: "1920x1080" }],
			["seedance-2-5", "reference_images", { reference_images: images(31) }],
		])("%s rejects: %s", async (model, message, inputs) => {
			const before = getMockVideos().length;
			const res = await request({ model, ...inputs });
			expect(res.status).toBe(400);
			expect(await res.text()).toContain(message);
			expect(getMockVideos()).toHaveLength(before);
		});
	});

	describe("Seedance 2.5 draft mode", () => {
		const request = (body: Record<string, unknown>) =>
			app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify(body),
			});

		beforeEach(async () => {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"sk-bytedance-key",
					"provider-key-id",
					"org-id",
				),
				provider: "bytedance",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});
		});

		async function createCompletedDraft() {
			const draftRes = await request({
				model: "seedance-2-5",
				prompt: "A paper lantern drifting over a night harbour",
				seconds: 5,
				audio: false,
				draft: true,
			});
			expect(draftRes.status).toBe(200);
			const draft = await draftRes.json();
			await db
				.update(tables.videoJob)
				.set({ status: "completed" })
				.where(eq(tables.videoJob.id, draft.id));
			await clearCache();
			return (await db.query.videoJob.findFirst({
				where: { id: { eq: draft.id } },
			}))!;
		}

		test("completes a legacy Seedance environment draft without a credential fingerprint", async () => {
			await harness.setProjectMode("credits");
			vi.stubEnv("LLM_BYTEDANCE_API_KEY", "seedance-env-fixture");
			const localFetch = globalThis.fetch;
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation((_url, init) =>
					localFetch(mockServerUrl + "/contents/generations/tasks", init),
				);
			try {
				const job = await createCompletedDraft();
				expect(job.providerConfigIndex).toBe(0);
				await db
					.update(tables.videoJob)
					.set({
						upstreamCreateResponse: {
							llmgateway_video_draft: true,
							llmgateway_requested_duration_seconds: 5,
							llmgateway_requested_resolution: "480p",
							llmgateway_video_token_pricing: {
								includeAudio: false,
								hasVideoInput: false,
							},
						},
					})
					.where(eq(tables.videoJob.id, job.id));
				const response = await request({
					model: "seedance-2-5",
					draft_id: job.id,
					size: "1920x1080",
				});
				expect(response.status).toBe(200);
				const final = await response.json();
				const rendered = await db.query.videoJob.findFirst({
					where: { id: { eq: final.id } },
				});
				expect(getMockVideo(rendered!.upstreamId)?.requestBody).toEqual({
					model: "dreamina-seedance-2-5-260628",
					content: [{ type: "draft_task", draft_task: { id: job.upstreamId } }],
					resolution: "1080p",
				});
			} finally {
				upstream.mockRestore();
				vi.unstubAllEnvs();
			}
		});

		test("renders a 480p draft, then renders it again at 4K on the same credential", async () => {
			const draftJob = await createCompletedDraft();
			expect(getMockVideo(draftJob.upstreamId)?.requestBody).toMatchObject({
				model: "dreamina-seedance-2-5-260628",
				resolution: "480p",
				ratio: "16:9",
				duration: 5,
				generate_audio: false,
				draft: true,
			});
			expect(draftJob.upstreamCreateResponse).toMatchObject({
				llmgateway_video_draft: true,
			});

			const finalRes = await request({
				model: "seedance-2-5",
				draft_id: draftJob.id,
				size: "3840x2160",
			});
			expect(finalRes.status).toBe(200);
			const final = await finalRes.json();
			const finalJob = await db.query.videoJob.findFirst({
				where: { id: { eq: final.id } },
			});
			expect(getMockVideo(finalJob!.upstreamId)?.requestBody).toEqual({
				model: "dreamina-seedance-2-5-260628",
				content: [
					{ type: "draft_task", draft_task: { id: draftJob.upstreamId } },
				],
				resolution: "4k",
			});
			expect(finalJob?.providerKeyId).toBe("provider-key-id");
			expect(finalJob?.upstreamCreateResponse).toMatchObject({
				llmgateway_draft_id: draftJob.id,
				llmgateway_requested_duration_seconds: 5,
				llmgateway_video_token_pricing: {
					resolution: "4k",
					includeAudio: false,
					hasVideoInput: false,
				},
			});
			expect(finalJob?.upstreamCreateResponse).not.toHaveProperty(
				"llmgateway_video_draft",
			);
		});

		test.each([
			[
				"a draft above 480p",
				{ prompt: "A harbour", seconds: 5, draft: true, size: "1280x720" },
				"Drafts render at 480p",
			],
			[
				"a draft on a model without draft mode",
				{
					model: "seedance-2-5-flash",
					prompt: "A harbour",
					seconds: 5,
					draft: true,
				},
				"does not support draft mode",
			],
			["a request without prompt", { seconds: 5 }, "prompt is required"],
			[
				"draft_id with new inputs",
				{
					draft_id: "any",
					size: "3840x2160",
					reference_videos: ["https://example.com/motion.mp4"],
				},
				"draft_id reuses the draft's inputs",
			],
			[
				"an unknown draft",
				{ draft_id: "missing", size: "3840x2160" },
				"Video not found",
			],
		])("rejects %s", async (_name, body, message) => {
			const res = await request({ model: "seedance-2-5", ...body });
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(await res.text()).toContain(message);
		});

		test("rejects rendering a draft again below 1080p, before it completes, or from a non-draft", async () => {
			const draftJob = await createCompletedDraft();
			const lowRes = await request({
				model: "seedance-2-5",
				draft_id: draftJob.id,
				size: "1280x720",
			});
			expect(lowRes.status).toBe(400);
			expect(await lowRes.text()).toContain("1080p or 4K");

			await db
				.update(tables.videoJob)
				.set({ status: "in_progress" })
				.where(eq(tables.videoJob.id, draftJob.id));
			await clearCache();
			const pendingRes = await request({
				model: "seedance-2-5",
				draft_id: draftJob.id,
				size: "1920x1080",
			});
			expect(pendingRes.status).toBe(400);
			expect(await pendingRes.text()).toContain("only a completed draft");

			const normalRes = await request({
				model: "seedance-2-5",
				prompt: "A harbour",
				seconds: 5,
			});
			const normal = await normalRes.json();
			const notDraftRes = await request({
				model: "seedance-2-5",
				draft_id: normal.id,
				size: "1920x1080",
			});
			expect(notDraftRes.status).toBe(400);
			expect(await notDraftRes.text()).toContain("is not a draft");
		});

		test("renders 4K without draft mode", async () => {
			const res = await request({
				model: "bytedance/seedance-2-5",
				prompt: "A night market",
				size: "3840x2160",
				seconds: 4,
			});
			expect(res.status).toBe(200);
			const created = await res.json();
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(getMockVideo(job!.upstreamId)?.resolution).toBe("4k");
		});
	});

	test("/v1/videos rejects more than nine reference images on Seedance 2.0 Fast", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const referenceImages = Array.from({ length: 10 }, (_, index) => ({
			image_url: `data:image/png;base64,${Buffer.from(`ref-${index}`).toString("base64")}`,
		}));

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0-fast",
				prompt: "Too many references",
				size: "1280x720",
				seconds: 5,
				reference_images: referenceImages,
			}),
		});

		expect(res.status).toBe(400);
	});

	test("/v1/videos rejects more than three reference images on veo", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-google-vertex-key",
				"provider-key-id",
				"org-id",
			),
			provider: "google-vertex",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const referenceImages = Array.from({ length: 4 }, (_, index) => ({
			image_url: `data:image/png;base64,${Buffer.from(`ref-${index}`).toString("base64")}`,
		}));

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "google-vertex/veo-3.1-generate-preview",
				prompt: "Too many references for veo",
				size: "1280x720",
				seconds: 8,
				reference_images: referenceImages,
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("at most 3 reference images");
	});

	test("/v1/videos serves credits mode from a managed credential and pins it to the job", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalRuntimeGoogleCloudProject = process.env.GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		const originalGoogleVertexApiKey = process.env.LLM_GOOGLE_VERTEX_API_KEY;
		// No LLM_* credential for the provider: the managed credential alone must
		// make it routable and carry every setting video generation needs.
		delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
		delete process.env.LLM_GOOGLE_VERTEX_API_KEY;
		process.env.GOOGLE_CLOUD_PROJECT = "managed-video-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await harness.setProjectMode("credits");

			await cdb.insert(tables.providerKey).values({
				id: "managed-vertex-video",
				provider: "google-vertex",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"managed-vertex-video",
					null,
				),
				managed: true,
				organizationId: null,
				config: {
					baseUrl: mockServerUrl,
					project: "managed-video-project",
					region: "us-central1",
				},
			});

			const res = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A managed credential rendering a sunrise",
					size: "1920x1080",
					seconds: 8,
				}),
			});

			expect(res.status).toBe(200);

			const json = await res.json();
			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: json.id } },
			});
			expect(videoJob?.usedProvider).toBe("google-vertex");
			expect(videoJob?.usedMode).toBe("credits");
			// Polling happens later, possibly from the worker, so the exact
			// credential that created the job is recorded on it.
			expect(videoJob?.managedProviderKeyId).toBe("managed-vertex-video");

			// And the job stays pollable through that same credential — both from
			// the gateway and from the worker, which runs long after the request
			// with no env var to fall back on.
			const statusRes = await app.request(`/v1/videos/${json.id}`, {
				headers: { Authorization: "Bearer real-token" },
			});
			expect(statusRes.status).toBe(200);
			expect((await statusRes.json()).model).toBe(
				"google-vertex/veo-3.1-generate-preview",
			);

			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();

			const completedRes = await app.request(`/v1/videos/${json.id}`, {
				headers: { Authorization: "Bearer real-token" },
			});
			expect(completedRes.status).toBe(200);
			expect((await completedRes.json()).status).toBe("completed");
		} finally {
			await harness.setProjectMode("api-keys");
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			}
			if (originalRuntimeGoogleCloudProject !== undefined) {
				process.env.GOOGLE_CLOUD_PROJECT = originalRuntimeGoogleCloudProject;
			} else {
				delete process.env.GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
			if (originalGoogleVertexApiKey !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_API_KEY = originalGoogleVertexApiKey;
			}
		}
	});

	test("/v1/videos excludes a projectless managed Vertex API key", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		const originalGoogleVertexApiKey = process.env.LLM_GOOGLE_VERTEX_API_KEY;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "env-video-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";
		process.env.LLM_GOOGLE_VERTEX_API_KEY = "env-vertex-test-token";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await harness.setProjectMode("credits");

			await cdb.insert(tables.providerKey).values({
				id: "managed-vertex-video-projectless",
				provider: "google-vertex",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"managed-vertex-video-projectless",
					null,
				),
				managed: true,
				organizationId: null,
				config: {
					baseUrl: mockServerUrl,
					region: "us-central1",
				},
			});

			const res = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A projectless credential must not reach Veo",
					size: "1920x1080",
					seconds: 8,
				}),
			});

			expect(res.status).toBe(400);
		} finally {
			await harness.setProjectMode("api-keys");
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
			if (originalGoogleVertexApiKey !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_API_KEY = originalGoogleVertexApiKey;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_API_KEY;
			}
		}
	});

	test("/v1/videos forwards MiniMax H3 Max frames to the v2 API and bills per second", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-minimax",
			...encryptProviderKeyForStorage(
				"minimax-test-token",
				"provider-key-minimax",
				"org-id",
			),
			provider: "minimax",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "minimax/minimax-h3-max",
				prompt: "Morph the first frame into the last frame",
				size: "1366x768",
				seconds: 7,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
				last_frame: { image_url: "data:image/png;base64,d29ybGQ=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toEqual({
			model: "MiniMax-H3-Max",
			content: [
				{ type: "text", text: "Morph the first frame into the last frame" },
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,aGVsbG8=" },
					role: "first_frame",
				},
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,d29ybGQ=" },
					role: "last_frame",
				},
			],
			resolution: "768P",
			duration: 7,
			ratio: "adaptive",
		});

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const completedJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(completedJob?.status).toBe("completed");
		expect(completedJob?.contentUrl).toBe(
			`${mockServerUrl}/mock-assets/${videoJob!.upstreamId}`,
		);

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "minimax/minimax-h3-max" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].videoOutputCost).toBe(0.56);
	});

	test("/v1/videos sends MiniMax H3 2K portrait to the v2 API and bills the 2K rate", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-minimax",
			...encryptProviderKeyForStorage(
				"minimax-test-token",
				"provider-key-minimax",
				"org-id",
			),
			provider: "minimax",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "minimax/minimax-h3",
				prompt: "A paper boat drifting on a pond",
				size: "1440x2560",
				seconds: 15,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toEqual({
			model: "MiniMax-H3",
			content: [{ type: "text", text: "A paper boat drifting on a pond" }],
			resolution: "2K",
			duration: 15,
			ratio: "9:16",
		});

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "minimax/minimax-h3" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].videoOutputCost).toBe(1.95);
	});

	test("/v1/videos routes KLING 3.0 Omni 4K text-to-video with audio", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-omni",
				prompt: "A lighthouse in a storm",
				size: "3840x2160",
				seconds: 15,
				audio: true,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(videoJob?.usedModel).toBe("kwaivgi/kling-video-o3-4k/text-to-video");
		expect(mockVideo?.requestBody).toEqual({
			model: "kwaivgi/kling-video-o3-4k/text-to-video",
			prompt: "A lighthouse in a storm",
			duration: 15,
			aspect_ratio: "16:9",
			sound: true,
		});

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "atlascloud/kling-v3-0-omni" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].videoOutputCost).toBe(6.3);
	});

	test("/v1/videos routes KLING 3.0 Omni first/last frames to the 720p upstream model", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-omni",
				prompt: "Morph between the two frames",
				size: "720x1280",
				seconds: 3,
				audio: false,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
				last_frame: { image_url: "data:image/png;base64,d29ybGQ=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-video-o3-std/image-to-video",
			duration: 3,
			sound: false,
		});
		expect(mockVideo?.requestBody).toHaveProperty("image");
		expect(mockVideo?.requestBody).toHaveProperty("end_image");
	});

	test("/v1/videos sends KLING 3.0 Omni reference images and video to reference-to-video", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-omni",
				prompt: "Put the character from the images into the reference scene",
				size: "1920x1080",
				seconds: 8,
				audio: false,
				reference_images: [
					{ image_url: "data:image/png;base64,aGVsbG8=" },
					{ image_url: "data:image/png;base64,d29ybGQ=" },
				],
				reference_videos: ["https://example.com/reference.mp4"],
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "kwaivgi/kling-video-o3-pro/reference-to-video",
			duration: 8,
			aspect_ratio: "16:9",
			sound: false,
			video: "https://example.com/reference.mp4",
			keep_original_sound: false,
		});
		expect(mockVideo?.requestBody).toHaveProperty("images.length", 2);

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "atlascloud/kling-v3-0-omni" } },
		});
		expect(logs).toHaveLength(1);
		// Reference-video requests bill the 1080p edit rate.
		expect(logs[0].videoOutputCost).toBe(1.344);
	});

	test("/v1/videos rejects KLING 3.0 Omni audio with a reference video", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/kling-v3-0-omni",
				prompt: "Restyle the reference",
				size: "1280x720",
				seconds: 5,
				audio: true,
				reference_videos: ["https://example.com/reference.mp4"],
			}),
		});

		expect(createRes.status).toBe(400);
		await expect(createRes.json()).resolves.toMatchObject({
			error: {
				message: expect.stringContaining(
					"generates no audio with a reference video",
				),
			},
		});
	});

	test("/v1/videos sends Luma Ray 3.2 540p frames to image-to-video", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/luma-ray-3-2",
				prompt: "The scene comes alive",
				size: "960x540",
				seconds: 5,
				audio: false,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
				last_frame: { image_url: "data:image/png;base64,d29ybGQ=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toMatchObject({
			model: "luma/ray-3.2/image-to-video",
			prompt: "The scene comes alive",
			duration: 5,
			resolution: "540p",
		});
		expect(mockVideo?.requestBody).toHaveProperty("image");
		expect(mockVideo?.requestBody).toHaveProperty("last_image");
		expect(mockVideo?.requestBody).not.toHaveProperty("aspect_ratio");
		expect(mockVideo?.requestBody).not.toHaveProperty("sound");

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "atlascloud/luma-ray-3-2" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].videoOutputCost).toBe(0.165);
	});

	test("/v1/videos rejects Luma Ray 3.2 frames longer than 5 seconds", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/luma-ray-3-2",
				prompt: "The scene comes alive",
				size: "1280x720",
				seconds: 10,
				audio: false,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(400);
		await expect(createRes.json()).resolves.toMatchObject({
			error: {
				message: expect.stringContaining(
					"Luma Ray only supports 5s outputs with frame inputs",
				),
			},
		});
	});

	test("/v1/videos sends Luma Ray 3.2 1080p portrait text-to-video", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "atlascloud/luma-ray-3-2",
				prompt: "A majestic eagle soaring",
				size: "1080x1920",
				seconds: 5,
				audio: false,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.requestBody).toEqual({
			model: "luma/ray-3.2/text-to-video",
			prompt: "A majestic eagle soaring",
			duration: 5,
			resolution: "1080p",
			aspect_ratio: "9:16",
		});
	});

	test("/v1/videos sends silent Luma Ray 3.2 video when audio is omitted", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "luma-ray-3-2",
				prompt: "A majestic eagle soaring",
				seconds: 5,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(getMockVideo(videoJob!.upstreamId)?.requestBody).toEqual({
			model: "luma/ray-3.2/text-to-video",
			prompt: "A majestic eagle soaring",
			duration: 5,
			resolution: "720p",
			aspect_ratio: "16:9",
		});
	});

	async function startGeminiInteractionsMock(
		interaction: Record<string, unknown>,
	) {
		const requests: Array<{
			method?: string;
			url?: string;
			apiKey?: string | string[];
			body: string;
		}> = [];
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				requests.push({
					method: req.method,
					url: req.url,
					apiKey: req.headers["x-goog-api-key"],
					body,
				});
				if (req.method === "POST" && req.url === "/v1beta/interactions") {
					res.setHeader("Content-Type", "application/json");
					res.end(
						JSON.stringify({ id: interaction.id, status: "in_progress" }),
					);
					return;
				}
				if (req.url === `/v1beta/interactions/${String(interaction.id)}`) {
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify(interaction));
					return;
				}
				if (req.url === "/v1beta/files/mockfile1:download?alt=media") {
					res.setHeader("Content-Type", "video/mp4");
					res.end("omni-video-bytes");
					return;
				}
				res.statusCode = 404;
				res.end();
			});
		});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-ai-studio",
			...encryptProviderKeyForStorage(
				"ai-studio-test-token",
				"provider-key-ai-studio",
				"org-id",
			),
			provider: "google-ai-studio",
			organizationId: "org-id",
			baseUrl: url,
		});

		return {
			requests,
			close: async () =>
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
				}),
		};
	}

	function completedOmniInteraction(videoTokens: number) {
		return {
			id: "v1_mock-interaction",
			status: "completed",
			model: "gemini-omni-1.1-flash",
			usage: {
				total_input_tokens: 20,
				total_output_tokens: videoTokens,
				total_thought_tokens: 300,
				output_tokens_by_modality: [{ modality: "video", tokens: videoTokens }],
			},
			steps: [
				{ type: "user_input", content: [{ type: "text", text: "x" }] },
				{ type: "thought", signature: "sig" },
				{
					type: "model_output",
					content: [
						{
							type: "video",
							mime_type: "video/mp4",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/mockfile1:download?alt=media",
						},
					],
				},
			],
		};
	}

	async function createOmniVideo(body: Record<string, unknown>) {
		return await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-omni-1.1-flash",
				prompt: "A paper boat drifting on a pond",
				...body,
			}),
		});
	}

	test("Gemini Omni downloads use the creating BYOK key after its daily cap is reached", async () => {
		const upstream = await startGeminiInteractionsMock(
			completedOmniInteraction(5793),
		);
		try {
			await cdb
				.update(tables.providerKey)
				.set({ maxRpd: 1 })
				.where(eq(tables.providerKey.id, "provider-key-ai-studio"));
			const response = await createOmniVideo({ size: "360x640", seconds: 3 });
			expect(response.status).toBe(200);
			const { id } = await response.json();
			await processPendingVideoJobs();
			const download = async () => {
				const result = await app.request(`/v1/videos/${id}/content`, {
					headers: { Authorization: "Bearer real-token" },
				});
				expect(result.status).toBe(200);
				expect(await result.text()).toBe("omni-video-bytes");
				expect(
					upstream.requests.at(-1)?.apiKey === upstream.requests[0]?.apiKey,
				).toBe(true);
			};
			const blocked = await createOmniVideo({ size: "360x640", seconds: 3 });
			expect(blocked.status).toBe(429);
			expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(60);
			await download();
			const spare = "omni-spare";
			await cdb.insert(tables.providerKey).values({
				id: spare,
				provider: "google-ai-studio",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				...encryptProviderKeyForStorage("other-fixture", spare, "org-id"),
			});
			await download();
			expect(
				await redisClient.zcard(
					"rate_limit:provider_key:rpd:provider-key-ai-studio",
				),
			).toBe(1);
		} finally {
			await upstream.close();
		}
	});

	test("/v1/videos runs Gemini Omni through the AI Studio Interactions API", async () => {
		const upstream = await startGeminiInteractionsMock(
			completedOmniInteraction(5793),
		);
		try {
			const createRes = await createOmniVideo({ size: "360x640", seconds: 3 });
			expect(createRes.status).toBe(200);
			const created = await createRes.json();
			expect(upstream.requests[0]?.apiKey).toBe("ai-studio-test-token");
			expect(JSON.parse(upstream.requests[0].body)).toEqual({
				model: "gemini-omni-1.1-flash",
				input: "A paper boat drifting on a pond",
				background: true,
				response_format: {
					type: "video",
					delivery: "uri",
					aspect_ratio: "9:16",
					resolution: "360p",
					duration: "3s",
				},
			});

			await processPendingVideoJobs();

			const completedJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(completedJob?.status).toBe("completed");
			expect(
				(completedJob?.upstreamStatusResponse as Record<string, unknown>)
					.google_ai_studio_file_name,
			).toBe("files/mockfile1");
			expect(completedJob?.expiresAt).not.toBeNull();

			const logs = await db.query.log.findMany({
				where: { usedModel: { eq: "google-ai-studio/gemini-omni-1.1-flash" } },
			});
			expect(logs).toHaveLength(1);
			expect(logs[0].videoOutputCost).toBe(0.101378);
			expect(logs[0].inputCost).toBe(0.00003);
			expect(logs[0].outputCost).toBe(0.0027);
			expect(logs[0].reasoningTokens).toBe("300");
			expect(logs[0].cost).toBe(0.104108);

			const contentRes = await app.request(`/v1/videos/${created.id}/content`, {
				headers: { Authorization: "Bearer real-token" },
			});
			expect(contentRes.status).toBe(200);
			expect(await contentRes.text()).toBe("omni-video-bytes");
			expect(upstream.requests.at(-1)?.apiKey).toBe("ai-studio-test-token");
		} finally {
			await upstream.close();
		}
	});

	test("/v1/videos sends Gemini Omni frames and references as interaction parts", async () => {
		const upstream = await startGeminiInteractionsMock(
			completedOmniInteraction(5793),
		);
		try {
			const framesRes = await createOmniVideo({
				seconds: 4,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
				last_frame: { image_url: "data:image/png;base64,d29ybGQ=" },
			});
			expect(framesRes.status).toBe(200);
			expect(JSON.parse(upstream.requests[0].body).input).toEqual([
				{ type: "image", data: "aGVsbG8=", mime_type: "image/png" },
				{ type: "image", data: "d29ybGQ=", mime_type: "image/png" },
				{
					type: "text",
					text: "<FIRST_FRAME> <LAST_FRAME> A paper boat drifting on a pond",
				},
			]);

			const referencesRes = await createOmniVideo({
				seconds: 5,
				reference_images: [{ image_url: "data:image/png;base64,aGVsbG8=" }],
				reference_videos: ["https://example.com/motion.mp4"],
			});
			expect(referencesRes.status).toBe(200);
			expect(JSON.parse(upstream.requests[1].body).input).toEqual([
				{ type: "image", data: "aGVsbG8=", mime_type: "image/png" },
				{ type: "video", uri: "https://example.com/motion.mp4" },
				{ type: "text", text: "A paper boat drifting on a pond" },
			]);

			const tooManyVideosRes = await createOmniVideo({
				seconds: 5,
				reference_videos: Array.from(
					{ length: 4 },
					(_, index) => `https://example.com/motion-${index}.mp4`,
				),
			});
			expect(tooManyVideosRes.status).toBe(400);
			expect(await tooManyVideosRes.text()).toContain(
				"supports at most 3 reference videos",
			);
			expect(upstream.requests).toHaveLength(2);
		} finally {
			await upstream.close();
		}
	});

	test("/v1/videos edits and extends a Gemini Omni source video", async () => {
		const upstream = await startGeminiInteractionsMock(
			completedOmniInteraction(11265),
		);
		try {
			const editRes = await createOmniVideo({
				size: "640x360",
				seconds: 5,
				video: { video_url: "https://example.com/source.mp4" },
			});
			expect(editRes.status).toBe(200);
			const edited = await editRes.json();
			expect(JSON.parse(upstream.requests[0].body)).toEqual({
				model: "gemini-omni-1.1-flash",
				input: [
					{ type: "video", uri: "https://example.com/source.mp4" },
					{ type: "text", text: "A paper boat drifting on a pond" },
				],
				background: true,
				response_format: { type: "video", delivery: "uri", resolution: "360p" },
				generation_config: { video_config: { task: "edit" } },
			});

			const extendRes = await createOmniVideo({
				size: "640x360",
				seconds: 4,
				video: "https://example.com/source.mp4",
				video_task: "extend",
			});
			expect(extendRes.status).toBe(200);
			const extendBody = JSON.parse(upstream.requests[1].body);
			expect(extendBody.response_format).toEqual({
				type: "video",
				delivery: "uri",
				resolution: "360p",
				duration: "4s",
			});
			expect(extendBody.generation_config).toEqual({
				video_config: { task: "extend" },
			});

			await processPendingVideoJobs();

			// An edit's length follows the source, so its video tokens are billed
			// as reported rather than by the requested seconds.
			const editJob = await db.query.videoJob.findFirst({
				where: { id: { eq: edited.id } },
			});
			expect(editJob?.videoOutputCost).toBe(0.197138);
		} finally {
			await upstream.close();
		}
	});

	test("/v1/videos fails a Gemini Omni job from the interaction errors", async () => {
		const upstream = await startGeminiInteractionsMock({
			id: "v1_mock-interaction",
			status: "failed",
			errors: [
				{ code: "INVALID_ARGUMENT", message: "There was a problem processing" },
			],
		});
		try {
			const createRes = await createOmniVideo({ seconds: 3 });
			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			await processPendingVideoJobs();

			const failedJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(failedJob?.status).toBe("failed");
			expect(failedJob?.error?.message).toBe("There was a problem processing");
			expect(failedJob?.cost).toBe(0);
		} finally {
			await upstream.close();
		}
	});

	test("/v1/videos rejects unsupported Gemini Omni requests", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		for (const body of [
			{ seconds: 5, audio: false },
			{ seconds: 5, reference_audios: ["https://example.com/a.mp3"] },
			{ seconds: 5, video_task: "extend" },
			{
				seconds: 5,
				video: "https://example.com/source.mp4",
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			},
			{
				model: "veo-3.1-generate-preview",
				seconds: 8,
				video: "https://example.com/source.mp4",
			},
		]) {
			const res = await createOmniVideo(body);
			expect(res.status).toBe(400);
		}
	});

	test("/v1/videos sends MiniMax H3 Max portrait text-to-video at 480P", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-minimax",
			...encryptProviderKeyForStorage(
				"minimax-test-token",
				"provider-key-minimax",
				"org-id",
			),
			provider: "minimax",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "minimax/minimax-h3-max",
				prompt: "A paper boat drifting on a pond",
				size: "480x854",
				seconds: 5,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(getMockVideo(videoJob!.upstreamId)?.requestBody).toMatchObject({
			resolution: "480P",
			duration: 5,
			ratio: "9:16",
		});
	});

	test("/v1/videos defaults MiniMax H3 Max to its closest landscape size when size is omitted", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-minimax",
			...encryptProviderKeyForStorage(
				"minimax-test-token",
				"provider-key-minimax",
				"org-id",
			),
			provider: "minimax",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "minimax-h3-max",
				prompt: "A paper boat drifting on a pond",
				seconds: 5,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(getMockVideo(videoJob!.upstreamId)?.requestBody).toMatchObject({
			resolution: "768P",
			duration: 5,
			ratio: "16:9",
		});
	});

	test("/v1/videos names the model, not the mapping, when MiniMax Hailuo rejects a request", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const request = (body: Record<string, unknown>) =>
			app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "minimax-hailuo-2-3",
					prompt: "A cat",
					...body,
				}),
			});

		const withAudio = await request({ seconds: 6, audio: true });
		expect(withAudio.status).toBe(400);
		const withAudioJson = await withAudio.json();
		expect(withAudioJson.error.message).toBe(
			"Requested parameters are not supported by minimax-hailuo-2-3: audio output is not supported by minimax-hailuo-2-3, which generates silent video; set audio to false.",
		);
		expect(withAudioJson.error.message).not.toContain("mapping");

		const longFullHd = await request({ seconds: 10, size: "1920x1080" });
		expect(longFullHd.status).toBe(400);
		const longFullHdJson = await longFullHd.json();
		expect(longFullHdJson.error.message).toContain(
			"duration 10s is unsupported at 1920x1080",
		);
		expect(longFullHdJson.error.message).not.toContain("audio");
	});

	test("/v1/videos bills xAI 480p video and image input separately", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"xai-test-token",
				"provider-key-id",
				"org-id",
			),
			provider: "xai",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "xai/grok-imagine-video-1-5-preview",
				prompt: "A cat walking through a neon alley",
				size: "848x480",
				seconds: 6,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob).toBeTruthy();

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "xai/grok-imagine-video-1-5-preview" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].imageInputCost).toBe(0.01);
		expect(logs[0].videoOutputCost).toBe(0.48);
		expect(logs[0].cost).toBe(0.49);

		const getRes = await app.request(`/v1/videos/${created.id}`, {
			headers: { Authorization: "Bearer real-token" },
		});
		expect(getRes.status).toBe(200);
		const retrieved = await getRes.json();
		expect(retrieved.usage.cost).toBeCloseTo(0.49, 6);
		expect(retrieved.usage.cost_details.video_output_cost).toBeCloseTo(0.48, 6);
		expect(retrieved.usage.cost_details.image_input_cost).toBeCloseTo(0.01, 6);
	});

	test("/v1/videos bills xAI 720p at the 720p rate", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"xai-test-token",
				"provider-key-id",
				"org-id",
			),
			provider: "xai",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "xai/grok-imagine-video-1-5-preview",
				prompt: "A cat walking across a rooftop at sunset",
				size: "1280x720",
				seconds: 6,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob).toBeTruthy();

		setMockVideoStatus(videoJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "xai/grok-imagine-video-1-5-preview" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].imageInputCost).toBe(0.01);
		expect(logs[0].videoOutputCost).toBe(0.84);
		expect(logs[0].cost).toBe(0.85);
	});

	test("/v1/videos caps logged xAI polling error response contents", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"xai-test-token",
				"provider-key-id",
				"org-id",
			),
			provider: "xai",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "xai/grok-imagine-video-1-5",
				prompt: "A cat walking across a rooftop at sunset",
				size: "1280x720",
				seconds: 6,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob).toBeTruthy();

		const upstreamError = {
			detail: `The input image could not be processed: ${"x".repeat(5000)}discarded-suffix`,
			request_id: "upstream-request-id",
		};
		setMockVideoStatusResponse(videoJob!.upstreamId, 400, upstreamError);
		await db
			.update(tables.videoJob)
			.set({
				upstreamStatusResponse: {
					llmgateway_poll_error_count: 4,
				},
			})
			.where(eq(tables.videoJob.id, videoJob!.id));

		await processPendingVideoJobs();

		const persistedJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const log = await db.query.log.findFirst({
			where: { requestId: { eq: videoJob!.requestId } },
		});
		const expectedError = `Upstream status request failed with status 400: ${JSON.stringify(upstreamError).slice(0, 4000)}`;
		const statusResponse = persistedJob?.upstreamStatusResponse as Record<
			string,
			unknown
		>;
		expect(persistedJob?.status).toBe("failed");
		expect(persistedJob?.error?.message).toContain(expectedError);
		expect(statusResponse.llmgateway_last_poll_error).toBe(expectedError);
		expect(log?.errorDetails?.responseText).toContain(expectedError);
		expect(JSON.stringify(persistedJob)).not.toContain("discarded-suffix");
		expect(JSON.stringify(log)).not.toContain("discarded-suffix");
	});

	test("/v1/videos maps xAI poll moderation to content_filter", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"xai-test-token",
				"provider-key-id",
				"org-id",
			),
			provider: "xai",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "xai/grok-imagine-video-1-5",
				prompt: "A cat walking across a rooftop at sunset",
				size: "1280x720",
				seconds: 6,
				image: { image_url: "data:image/png;base64,aGVsbG8=" },
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();
		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob).toBeTruthy();

		const upstreamError = {
			code: "imagine:content-moderated",
			error: "Generated video rejected by content moderation.",
			usage: { cost_in_usd_ticks: 0 },
		};
		setMockVideoStatusResponse(videoJob!.upstreamId, 400, upstreamError);

		await processPendingVideoJobs();

		const persistedJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		const log = await db.query.log.findFirst({
			where: { requestId: { eq: videoJob!.requestId } },
		});
		expect(persistedJob?.status).toBe("failed");
		expect(persistedJob?.pollAttemptCount).toBe(1);
		expect(persistedJob?.error).toMatchObject({
			code: "imagine:content-moderated",
			message: "Generated video rejected by content moderation.",
		});
		expect(log?.finishReason).toBe("content_filter");
		expect(log?.unifiedFinishReason).toBe("content_filter");
	});

	describe("meta muse video", () => {
		async function startMetaVideoMock() {
			const requests: Array<{
				authorization?: string;
				body: Record<string, unknown>;
			}> = [];
			const contentRequests: string[] = [];
			const server = createServer((req, res) => {
				let body = "";
				req.on("data", (chunk) => {
					body += chunk;
				});
				req.on("end", () => {
					if (req.method === "POST" && req.url === "/v1/videos") {
						const parsed = JSON.parse(body) as Record<string, unknown>;
						requests.push({
							authorization: req.headers.authorization,
							body: parsed,
						});
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								id: `video_meta_${requests.length}`,
								object: "video",
								model: parsed.model,
								status: "queued",
								progress: 0,
								seconds: String(parsed.duration),
							}),
						);
						return;
					}
					const match = req.url?.match(/^\/v1\/videos\/video_meta_(\d+)$/);
					if (req.method === "GET" && match) {
						const created = requests[Number(match[1]) - 1];
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								id: `video_meta_${match[1]}`,
								object: "video",
								status: "completed",
								progress: 100,
								seconds: String(created.body.duration),
								usage: {
									output_video_seconds: created.body.duration,
									input_video_seconds: 0,
									input_images: 0,
								},
							}),
						);
						return;
					}
					if (req.method === "GET" && req.url?.endsWith("/content")) {
						contentRequests.push(req.headers.authorization ?? "");
						res.setHeader("Content-Type", "video/mp4");
						res.end("meta-video-bytes");
						return;
					}
					res.statusCode = 404;
					res.end("{}");
				});
			});
			await new Promise<void>((resolve) => {
				server.listen(0, "127.0.0.1", resolve);
			});
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-meta-video",
				...encryptProviderKeyForStorage(
					"meta-test-token",
					"provider-key-meta-video",
					"org-id",
				),
				provider: "meta",
				organizationId: "org-id",
				baseUrl: url,
			});

			return {
				requests,
				contentRequests,
				close: async () =>
					await new Promise<void>((resolve) => {
						server.close(() => resolve());
					}),
			};
		}

		async function createMetaVideo(body: Record<string, unknown>) {
			return await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "meta/muse-video-2.0",
					prompt: "A paper boat drifting on a pond",
					...body,
				}),
			});
		}

		test("sends duration, ratio and resolution, then bills and serves the clip", async () => {
			const mock = await startMetaVideoMock();
			try {
				const res = await createMetaVideo({ size: "1680x720", seconds: 12 });
				expect(res.status, await res.clone().text()).toBe(200);
				const { id } = (await res.json()) as { id: string };
				expect(mock.requests).toHaveLength(1);
				expect(mock.requests[0].authorization).toBe("Bearer meta-test-token");
				expect(mock.requests[0].body).toEqual({
					model: "muse-video-2.0",
					prompt: "A paper boat drifting on a pond",
					duration: 12,
					ratio: "21:9",
					resolution: "720p",
				});

				await processPendingVideoJobs();
				const job = await db.query.videoJob.findFirst({
					where: { id: { eq: id } },
				});
				expect(job?.status).toBe("completed");
				expect(job?.usedProvider).toBe("meta");
				const log = await db.query.log.findFirst({
					where: { id: { eq: job!.logId! } },
					columns: { cost: true },
				});
				expect(log?.cost).toBeCloseTo(
					new Decimal("0.08").times(12).toNumber(),
					6,
				);

				const content = await app.request(`/v1/videos/${id}/content`, {
					headers: { Authorization: "Bearer real-token" },
				});
				expect(content.status).toBe(200);
				expect(await content.text()).toBe("meta-video-bytes");
				expect(mock.contentRequests.at(-1)).toBe("Bearer meta-test-token");

				const state = await app.request(`/v1/videos/${id}`, {
					headers: { Authorization: "Bearer real-token" },
				});
				const { content: files } = (await state.json()) as {
					content: { url: string }[];
				};
				const { pathname, search } = new URL(files[0].url);
				const signed = await app.request(pathname + search);
				expect(await signed.text()).toBe("meta-video-bytes");
			} finally {
				await mock.close();
			}
		});

		test("sends square reference images as data URLs", async () => {
			const mock = await startMetaVideoMock();
			const image = readFixtureImageDataUrl();
			try {
				const res = await createMetaVideo({
					size: "720x720",
					seconds: 4,
					reference_images: [image, image],
				});
				expect(res.status, await res.clone().text()).toBe(200);
				const body = mock.requests[0].body as {
					ratio: string;
					reference_images: Array<{ image_url: string }>;
				};
				expect(body.ratio).toBe("1:1");
				expect(body.reference_images).toHaveLength(2);
				expect(
					body.reference_images.every((item) =>
						item.image_url.startsWith("data:image/png;base64,"),
					),
				).toBe(true);
			} finally {
				await mock.close();
			}
		});

		test("rejects inputs Muse Video is not wired for before calling upstream", async () => {
			const mock = await startMetaVideoMock();
			const image = readFixtureImageDataUrl();
			try {
				for (const body of [
					{ size: "1280x720", seconds: 4, image },
					{ size: "1280x720", seconds: 4, audio: false },
					{ size: "1280x720", seconds: 3 },
					{ size: "1920x1080", seconds: 4 },
					{
						size: "1280x720",
						seconds: 4,
						reference_images: Array.from({ length: 21 }, () => image),
					},
					{
						size: "1280x720",
						seconds: 4,
						reference_images: [image],
						reference_audios: [{ audio_url: "https://example.com/a.mp3" }],
					},
				]) {
					const res = await createMetaVideo(body);
					expect(res.status, JSON.stringify(body)).toBe(400);
				}
				expect(mock.requests).toHaveLength(0);
			} finally {
				await mock.close();
			}
		});
	});

	describe("alibaba wan video", () => {
		async function startAlibabaVideoMock() {
			const requests: Array<{
				url?: string;
				authorization?: string;
				body: Record<string, unknown>;
			}> = [];
			const server = createServer((req, res) => {
				let body = "";
				req.on("data", (chunk) => {
					body += chunk;
				});
				req.on("end", () => {
					res.setHeader("Content-Type", "application/json");
					if (
						req.method === "POST" &&
						req.url === "/api/v1/services/aigc/video-generation/video-synthesis"
					) {
						requests.push({
							url: req.url,
							authorization: req.headers.authorization,
							body: JSON.parse(body),
						});
						if (req.headers.authorization?.includes("blocked")) {
							res.statusCode = 403;
							res.end(
								JSON.stringify({
									code: "identifier_blocked",
									message: "Request rejected",
									request_id: "mock-request",
								}),
							);
							return;
						}
						if (req.headers.authorization?.includes("revoked")) {
							res.statusCode = 401;
							res.end(
								JSON.stringify({
									code: "InvalidApiKey",
									message: "Invalid API-key provided.",
									request_id: "mock-request",
								}),
							);
							return;
						}
						res.end(
							JSON.stringify({
								output: {
									task_id: `task-${requests.length}`,
									task_status: "PENDING",
								},
								request_id: "mock-request",
							}),
						);
						return;
					}
					res.statusCode = 404;
					res.end("{}");
				});
			});
			await new Promise<void>((resolve) => {
				server.listen(0, "127.0.0.1", resolve);
			});
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-alibaba-video",
				...encryptProviderKeyForStorage(
					"alibaba-test-token",
					"provider-key-alibaba-video",
					"org-id",
				),
				provider: "alibaba",
				organizationId: "org-id",
				baseUrl: url,
			});

			return {
				url,
				requests,
				close: async () =>
					await new Promise<void>((resolve) => {
						server.close(() => resolve());
					}),
			};
		}

		async function createVideo(body: Record<string, unknown>) {
			return await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					prompt: "A paper boat drifting on a pond",
					...body,
				}),
			});
		}

		const image = readFixtureImageDataUrl();

		test("sends Wan 3.0 text-to-video as resolution tier, ratio and audio", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const res = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "480x854",
					seconds: 2,
					audio: false,
				});
				expect(res.status, await res.clone().text()).toBe(200);
				expect(mock.requests).toHaveLength(1);
				expect(mock.requests[0].body).toEqual({
					model: "wan3.0-video",
					input: { prompt: "A paper boat drifting on a pond" },
					parameters: {
						resolution: "480P",
						ratio: "9:16",
						duration: 2,
						audio: false,
					},
				});
			} finally {
				await mock.close();
			}
		});

		test("sends Wan 3.0 first and last frames as media", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const res = await createVideo({
					model: "alibaba/wan-3-0-video-prime",
					size: "1920x1080",
					seconds: 30,
					image,
					last_frame: image,
				});
				expect(res.status, await res.clone().text()).toBe(200);
				const body = mock.requests[0].body as {
					model: string;
					input: { media: Array<{ type: string; url: string }> };
					parameters: Record<string, unknown>;
				};
				expect(body.model).toBe("wan3.0-video-prime");
				expect(body.input.media.map((item) => item.type)).toEqual([
					"first_frame",
					"last_frame",
				]);
				expect(
					body.input.media.every((item) =>
						item.url.startsWith("data:image/png;base64,"),
					),
				).toBe(true);
				expect(body.parameters).toEqual({
					resolution: "1080P",
					ratio: "16:9",
					duration: 30,
					audio: true,
				});
			} finally {
				await mock.close();
			}
		});

		test("sends Wan 3.0 reference images as media", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const res = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 5,
					reference_images: [image, image],
				});
				expect(res.status, await res.clone().text()).toBe(200);
				const body = mock.requests[0].body as {
					input: { media: Array<{ type: string }> };
				};
				expect(body.input.media.map((item) => item.type)).toEqual([
					"reference_image",
					"reference_image",
				]);
			} finally {
				await mock.close();
			}
		});

		test("accepts 10 Wan 3.0 reference images and rejects 11", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const ten = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 5,
					reference_images: Array.from({ length: 10 }, () => image),
				});
				expect(ten.status, await ten.clone().text()).toBe(200);
				const eleven = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 5,
					reference_images: Array.from({ length: 11 }, () => image),
				});
				expect(eleven.status).toBe(400);
				expect(mock.requests).toHaveLength(1);
			} finally {
				await mock.close();
			}
		});

		test("retries a revoked managed credential on the next key", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				await harness.setProjectMode("credits");
				await cdb.insert(tables.providerKey).values([
					{
						id: "managed-alibaba-revoked",
						provider: "alibaba",
						...encryptProviderKeyForStorage(
							"alibaba-revoked-token",
							"managed-alibaba-revoked",
							null,
						),
						managed: true,
						organizationId: null,
						region: "singapore",
						sortOrder: 0,
						config: { baseUrl: mock.url },
					},
					{
						id: "managed-alibaba-live",
						provider: "alibaba",
						...encryptProviderKeyForStorage(
							"alibaba-live-token",
							"managed-alibaba-live",
							null,
						),
						managed: true,
						organizationId: null,
						region: "singapore",
						sortOrder: 1,
						config: { baseUrl: mock.url },
					},
				]);

				const res = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 2,
				});
				expect(res.status, await res.clone().text()).toBe(200);
				expect(
					mock.requests.map((request) =>
						request.authorization?.includes("revoked"),
					),
				).toEqual([true, false]);

				const json = await res.json();
				const videoJob = await db.query.videoJob.findFirst({
					where: { id: { eq: json.id } },
				});
				expect(videoJob?.managedProviderKeyId).toBe("managed-alibaba-live");
				expect(
					videoJob?.routingMetadata?.routing?.map((attempt) => [
						attempt.status_code,
						attempt.succeeded,
					]),
				).toEqual([
					[401, false],
					[200, true],
				]);
			} finally {
				await mock.close();
			}
		});

		test("does not retry a blocked safety identifier on the next key", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				await harness.setProjectMode("credits");
				await cdb.insert(tables.providerKey).values(
					["blocked", "live"].map((name, sortOrder) => ({
						id: `managed-alibaba-${name}`,
						provider: "alibaba",
						...encryptProviderKeyForStorage(
							`alibaba-${name}-token`,
							`managed-alibaba-${name}`,
							null,
						),
						managed: true,
						organizationId: null,
						region: "singapore",
						sortOrder,
						config: { baseUrl: mock.url },
					})),
				);

				const res = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 2,
				});
				expect(res.status).toBe(403);
				expect(await res.text()).toContain("safety identifier");
				expect(mock.requests).toHaveLength(1);
			} finally {
				await mock.close();
			}
		});

		test("retries a revoked BYOK key on the organization's next key", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				await db
					.update(tables.providerKey)
					.set({ createdAt: new Date("2026-01-02T00:00:00Z") })
					.where(eq(tables.providerKey.id, "provider-key-alibaba-video"));
				await db.insert(tables.providerKey).values({
					id: "provider-key-alibaba-revoked",
					createdAt: new Date("2026-01-01T00:00:00Z"),
					...encryptProviderKeyForStorage(
						"alibaba-revoked-token",
						"provider-key-alibaba-revoked",
						"org-id",
					),
					provider: "alibaba",
					organizationId: "org-id",
					baseUrl: mock.url,
				});

				const res = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 2,
				});
				expect(res.status, await res.clone().text()).toBe(200);
				expect(
					mock.requests.map((request) =>
						request.authorization?.includes("revoked"),
					),
				).toEqual([true, false]);

				const json = await res.json();
				const videoJob = await db.query.videoJob.findFirst({
					where: { id: { eq: json.id } },
				});
				expect(videoJob?.providerKeyId).toBe("provider-key-alibaba-video");
			} finally {
				await mock.close();
			}
		});

		test("returns the own-key error once every key has been tried", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				await db
					.update(tables.providerKey)
					.set({
						...encryptProviderKeyForStorage(
							"alibaba-revoked-token",
							"provider-key-alibaba-video",
							"org-id",
						),
					})
					.where(eq(tables.providerKey.id, "provider-key-alibaba-video"));

				const res = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 2,
				});
				expect(res.status).toBe(502);
				const { error } = await res.json();
				expect(error.code).toBe("provider_key_error");
				expect(error.message).toContain("Invalid API-key provided.");
				expect(mock.requests).toHaveLength(1);
			} finally {
				await mock.close();
			}
		});

		test("keeps the pixel size protocol for Wan 2.6", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const res = await createVideo({
					model: "alibaba/wan-2-6-t2v",
					size: "1280x720",
					seconds: 5,
				});
				expect(res.status, await res.clone().text()).toBe(200);
				expect(mock.requests[0].body).toEqual({
					model: "wan2.6-t2v",
					input: { prompt: "A paper boat drifting on a pond" },
					parameters: { size: "1280*720", duration: 5 },
				});
			} finally {
				await mock.close();
			}
		});

		test("sends HappyWan with the Wan 3.0 request shape", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const res = await createVideo({
					model: "alibaba/happywan-prime",
					size: "1280x720",
					seconds: 45,
					image,
					last_frame: image,
				});
				expect(res.status, await res.clone().text()).toBe(200);
				const body = mock.requests[0].body as {
					model: string;
					input: { media: Array<{ type: string }> };
					parameters: Record<string, unknown>;
				};
				expect(body.model).toBe("happywan-prime");
				expect(body.input.media.map((item) => item.type)).toEqual([
					"first_frame",
					"last_frame",
				]);
				expect(body.parameters).toEqual({
					resolution: "720P",
					ratio: "16:9",
					duration: 45,
					audio: true,
				});
			} finally {
				await mock.close();
			}
		});

		test("routes HappyHorse to its text, image and reference models", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const t2v = await createVideo({
					model: "alibaba/happyhorse-1-1",
					size: "480x854",
					seconds: 3,
				});
				expect(t2v.status, await t2v.clone().text()).toBe(200);
				const i2v = await createVideo({
					model: "alibaba/happyhorse-1-1",
					size: "1280x720",
					seconds: 15,
					image,
				});
				expect(i2v.status, await i2v.clone().text()).toBe(200);
				const r2v = await createVideo({
					model: "alibaba/happyhorse-1-0",
					size: "1920x1080",
					seconds: 5,
					reference_images: Array.from({ length: 9 }, () => image),
				});
				expect(r2v.status, await r2v.clone().text()).toBe(200);

				expect(mock.requests[0].body).toEqual({
					model: "happyhorse-1.1-t2v",
					input: { prompt: "A paper boat drifting on a pond" },
					parameters: {
						resolution: "480P",
						ratio: "9:16",
						duration: 3,
						watermark: false,
					},
				});
				const i2vBody = mock.requests[1].body as {
					model: string;
					input: { media: Array<{ type: string }> };
					parameters: Record<string, unknown>;
				};
				expect(i2vBody.model).toBe("happyhorse-1.1-i2v");
				expect(i2vBody.input.media.map((item) => item.type)).toEqual([
					"first_frame",
				]);
				expect(i2vBody.parameters).toEqual({
					resolution: "720P",
					duration: 15,
					watermark: false,
				});
				const r2vBody = mock.requests[2].body as {
					model: string;
					input: { media: Array<{ type: string }> };
					parameters: Record<string, unknown>;
				};
				expect(r2vBody.model).toBe("happyhorse-1.0-r2v");
				expect(r2vBody.input.media).toHaveLength(9);
				expect(r2vBody.parameters).toEqual({
					resolution: "1080P",
					ratio: "16:9",
					duration: 5,
					watermark: false,
				});
			} finally {
				await mock.close();
			}
		});

		test("rejects HappyHorse inputs it cannot serve", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const cases = [
					{ model: "alibaba/happyhorse-1-1", image, last_frame: image },
					{
						model: "alibaba/happyhorse-1-1",
						reference_images: Array.from({ length: 10 }, () => image),
					},
					{ model: "alibaba/happyhorse-1-1", audio: false },
					{ model: "alibaba/happyhorse-1-0", size: "854x480" },
					{ model: "alibaba/happyhorse-1-1", seconds: 2 },
				];
				for (const body of cases) {
					const res = await createVideo({
						size: "1280x720",
						seconds: 5,
						...body,
					});
					expect(res.status, JSON.stringify(body)).toBe(400);
				}
				expect(mock.requests).toHaveLength(0);
			} finally {
				await mock.close();
			}
		});

		test("rejects image inputs on Wan 2.6 and reference videos on Wan 3.0", async () => {
			const mock = await startAlibabaVideoMock();
			try {
				const frames = await createVideo({
					model: "alibaba/wan-2-6-t2v",
					size: "1280x720",
					seconds: 5,
					image,
				});
				expect(frames.status).toBe(400);
				expect(JSON.stringify(await frames.json())).toContain(
					"only supported on Alibaba Wan 3.0",
				);

				const referenceVideo = await createVideo({
					model: "alibaba/wan-3-0-video",
					size: "1280x720",
					seconds: 5,
					reference_videos: ["https://example.com/reference.mp4"],
				});
				expect(referenceVideo.status).toBe(400);
				expect(JSON.stringify(await referenceVideo.json())).toContain(
					"reference videos and audio are unsupported on alibaba",
				);
				expect(mock.requests).toHaveLength(0);
			} finally {
				await mock.close();
			}
		});
	});

	describe("provider account errors", () => {
		const prompt = "A paper boat drifting on a pond";
		const ownKeyToken = "own-key-token";
		const headers = {
			"Content-Type": "application/json",
			Authorization: "Bearer real-token",
		};
		const alibaba = {
			provider: "alibaba",
			body: { model: "alibaba/wan-3-0-video", size: "1280x720", seconds: 2 },
		};
		const atlascloud = {
			provider: "atlascloud",
			body: {
				model: "atlascloud/kling-v3-0",
				size: "1280x720",
				seconds: 5,
				audio: false,
			},
		};
		const kling = {
			provider: "atlascloud",
			body: { model: "atlascloud/kling-v4-5-preview" },
		};
		const fal = {
			provider: "fal-ai",
			body: { model: "fal-ai/flux-3-max", size: "1280x720", seconds: 5 },
		};
		const minimax = {
			provider: "minimax",
			body: { model: "minimax/minimax-hailuo-2-3", seconds: 6 },
		};
		type VideoCase = typeof alibaba | typeof kling | typeof minimax;

		beforeEach(async () => {
			// Only the seeded keys may serve these requests.
			for (const name of Object.keys(process.env)) {
				if (name.startsWith("LLM_")) {
					vi.stubEnv(name, "");
				}
			}
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
		});

		afterEach(() => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		});

		async function seedPlatformKeys(provider: string) {
			await harness.setProjectMode("credits");
			await cdb.insert(tables.providerKey).values(
				[0, 1].map((sortOrder) => {
					const id = `platform-key-${sortOrder}`;
					return {
						id,
						provider,
						managed: true,
						organizationId: null,
						sortOrder,
						selectionStrategy: "ordered" as const,
						...encryptProviderKeyForStorage(`token-${id}`, id, null),
						config: {
							baseUrl: mockServerUrl,
							...(provider === "google-vertex" && {
								project: "managed-video-project",
								region: "us-central1",
							}),
						},
					};
				}),
			);
		}

		async function seedOwnKey(provider: string) {
			await db.insert(tables.providerKey).values({
				id: "own-key",
				...encryptProviderKeyForStorage(ownKeyToken, "own-key", "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				...(provider === "google-vertex" && {
					options: { google_vertex_project_id: "own-video-project" },
				}),
			});
		}

		// Answers every upstream submission with the reply and returns the URLs
		// that were called.
		function mockUpstream(
			status: number,
			body: unknown,
			replyHeaders: Record<string, string> = {},
			matches: (url: string) => boolean = () => true,
		) {
			const calls: string[] = [];
			const original = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (!url.startsWith(mockServerUrl)) {
					return await original(input, init);
				}
				calls.push(url);
				return matches(url)
					? new Response(JSON.stringify(body), {
							status,
							headers: { "Content-Type": "application/json", ...replyHeaders },
						})
					: await original(input, init);
			});
			return calls;
		}

		async function submit(body: Record<string, unknown>) {
			return await app.request("/v1/videos", {
				method: "POST",
				headers,
				body: JSON.stringify({ prompt, ...body }),
			});
		}

		async function expectNeutral(response: Response, status = 502) {
			const text = await response.text();
			expect(response.status, text).toBe(status);
			expect(JSON.parse(text)).toEqual({
				error: {
					message: PLATFORM_PROVIDER_ERROR_MESSAGE,
					type: "upstream_error",
					param: null,
					code: "upstream_error",
				},
			});
		}

		async function expectOnlyLog(statusCode: number, upstreamText: string) {
			await waitForLogs(1);
			const logs = await db.query.log.findMany();
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				hasError: true,
				apiOrigin: "videos",
				errorDetails: { statusCode },
			});
			expect(logs[0].errorDetails?.responseText).toContain(upstreamText);
			expect(Number(logs[0].cost)).toBe(0);
			expect(await db.query.videoJob.findMany()).toHaveLength(0);
			return logs[0];
		}

		test("answers 502 with Retry-After once every platform key is rate limited", async () => {
			await seedPlatformKeys(alibaba.provider);
			const calls = mockUpstream(
				429,
				{ code: "Throttling.RateQuota", message: "Requests rate limit" },
				{ "Retry-After": "17" },
			);

			const response = await submit(alibaba.body);

			expect(calls).toHaveLength(2);
			expect(response.headers.get("Retry-After")).toBe("17");
			expect(response.headers.get("x-should-retry")).toBeNull();
			await expectNeutral(response);
			const log = await expectOnlyLog(429, "Requests rate limit");
			expect(log).toMatchObject({
				finishReason: "upstream_error",
				unifiedFinishReason: "upstream_error",
				errorCategory: "upstream",
				usedProvider: "alibaba",
			});
			expect(
				log.routingMetadata?.routing?.map((attempt) => attempt.status_code),
			).toEqual([429, 429]);
			// Nothing stays reserved for the failed submission.
			expect(Number(await redisClient.get("video:submitting:org-id"))).toBe(0);
		});

		test.each([
			{ status: 401, shouldRetry: "false", retryAfter: null },
			{ status: 402, shouldRetry: "false", retryAfter: "30" },
			{ status: 403, shouldRetry: "false", retryAfter: null },
			{ status: 409, shouldRetry: null, retryAfter: null },
		])(
			"answers 502 with neutral text for an upstream $status on platform keys",
			async ({ status, shouldRetry, retryAfter }) => {
				await seedPlatformKeys(alibaba.provider);
				const calls = mockUpstream(status, {
					error: { message: "Account state refused the call" },
				});

				const response = await submit(alibaba.body);

				expect(calls).toHaveLength(2);
				expect(response.headers.get("Retry-After")).toBe(retryAfter);
				expect(response.headers.get("x-should-retry")).toBe(shouldRetry);
				await expectNeutral(response);
				await expectOnlyLog(status, "Account state refused the call");
			},
		);

		test("keeps an upstream 5xx status but not its text on platform keys", async () => {
			await seedPlatformKeys(alibaba.provider);
			mockUpstream(503, {
				error: { message: "Billing backend down for projects/our-project" },
			});

			await expectNeutral(await submit(alibaba.body), 503);
			await expectOnlyLog(503, "projects/our-project");
		});

		test.each([
			{ key: "platform", seed: seedPlatformKeys, attempts: [500, 500] },
			{ key: "own", seed: seedOwnKey, attempts: [500] },
		])(
			"logs a content filter block the provider sent as a 5xx on a $key key",
			async ({ seed, attempts }) => {
				const text =
					"The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy.";
				await seed("google-ai-studio");
				mockUpstream(500, { error: { code: 13, message: text } });

				const response = await submit({
					model: "google-ai-studio/gemini-omni-1.1-flash",
					seconds: 5,
				});

				expect(response.status).toBe(500);
				expect(await response.text()).toContain(text);
				const log = await expectOnlyLog(500, text);
				expect(log).toMatchObject({
					finishReason: "content_filter",
					unifiedFinishReason: "content_filter",
				});
				expect(
					log.routingMetadata?.routing?.map((attempt) => attempt.status_code),
				).toEqual(attempts);
				expect(toCustomerLog(log).errorDetails?.responseText).toContain(text);
			},
		);

		test.each([400, 403])(
			"logs a content filter block sent as a %i once",
			async (status) => {
				const text =
					"The prompt contains sensitive words that violate a policy.";
				await seedPlatformKeys("google-ai-studio");
				const calls = mockUpstream(status, { error: { message: text } });

				const response = await submit({
					model: "google-ai-studio/gemini-omni-1.1-flash",
					seconds: 5,
				});

				expect(calls).toHaveLength(1);
				expect(response.status).toBe(status);
				await waitForLogs(1);
				const logs = await db.query.log.findMany();
				expect(logs).toHaveLength(1);
				expect(logs[0].errorDetails?.responseText).toContain(text);
			},
		);

		test.each([
			{
				name: "AtlasCloud code 401",
				target: atlascloud,
				reply: { code: 401, msg: "Invalid API key for project 123456789" },
				status: 401,
				retryAfter: null,
			},
			{
				name: "AtlasCloud code 429",
				target: atlascloud,
				reply: { code: 429, msg: "Too many requests on this account" },
				status: 429,
				retryAfter: "21",
			},
			{
				name: "MiniMax insufficient balance",
				target: minimax,
				reply: {
					task_id: "",
					base_resp: { status_code: 1008, status_msg: "insufficient balance" },
				},
				status: 402,
				retryAfter: "21",
			},
			{
				name: "MiniMax rejected key",
				target: minimax,
				reply: {
					base_resp: { status_code: 2049, status_msg: "invalid api key" },
				},
				status: 401,
				retryAfter: null,
			},
			{
				name: "Alibaba throttling",
				target: alibaba,
				reply: { code: "Throttling.RateQuota", message: "Rate quota hit" },
				status: 429,
				retryAfter: "21",
			},
		])(
			"treats an account error inside an HTTP 200 the same: $name",
			async ({ target, reply, status, retryAfter }) => {
				await seedPlatformKeys(target.provider);
				const calls = mockUpstream(200, reply, { "Retry-After": "21" });

				const response = await submit(target.body);

				expect(calls).toHaveLength(2);
				expect(response.headers.get("Retry-After")).toBe(retryAfter);
				await expectNeutral(response);
				await expectOnlyLog(status, JSON.stringify(reply));
			},
		);

		test.each([
			{
				target: alibaba,
				http: 401,
				reply: { code: "InvalidApiKey", message: "Invalid API-key provided." },
				text: "Invalid API-key provided.",
				upstream: 401,
			},
			{
				target: alibaba,
				http: 429,
				reply: { code: "Throttling", message: "Your plan is throttled" },
				text: "Your plan is throttled",
				upstream: 429,
			},
			{
				target: minimax,
				http: 200,
				reply: {
					base_resp: { status_code: 1008, status_msg: "insufficient balance" },
				},
				text: "insufficient balance",
				upstream: 402,
			},
		])(
			"tells the customer about their own $target.provider key: $http $text",
			async ({ target, http, reply, text, upstream }) => {
				await seedOwnKey(target.provider);
				mockUpstream(http, reply);

				const response = await submit(target.body);

				expect(response.status).toBe(502);
				expect(response.headers.get("Retry-After")).toBe(
					upstream === 401 ? null : "30",
				);
				const { error } = await response.json();
				expect(error.code).toBe("provider_key_error");
				expect(error.message).toContain(`your own ${target.provider}`);
				expect(error.message).toContain(text);
				await expectOnlyLog(upstream, text);
			},
		);

		test.each([
			{ status: 400, text: "Your credit balance is too low", answer: 502 },
			{
				status: 400,
				text: "Quota exceeded for projects/our-cloud-project",
				answer: 400,
			},
			{
				status: 403,
				text: "Billing is disabled for project 123456789012",
				answer: 502,
			},
			{
				status: 404,
				text: "projects/our-cloud-project/models/x was not found",
				answer: 502,
			},
			{ status: 422, text: "Check your billing plan", answer: 422 },
		])(
			"never shows account wording from a platform key: $status $text",
			async ({ status, text, answer }) => {
				await seedPlatformKeys(alibaba.provider);
				// Alibaba's own body shape: the wording is not in an `error` object.
				mockUpstream(status, { code: "Refused", message: text });

				const response = await submit(alibaba.body);
				const body = await response.text();

				expect(response.status, body).toBe(answer);
				expect([
					PLATFORM_PROVIDER_ERROR_MESSAGE,
					PLATFORM_PROVIDER_REJECTION_MESSAGE,
				]).toContain(JSON.parse(body).error.message);
				expect(body).not.toMatch(/project|billing|credit/i);
				await waitForLogs(1);
				const logs = await db.query.log.findMany();
				expect(logs.length).toBeGreaterThan(0);
				for (const log of logs) {
					expect(log.errorDetails?.statusCode).toBe(status);
					expect(log.errorDetails?.responseText).toContain(text);
					// The customer's log says what the API said.
					expect(toCustomerLog(log).errorDetails?.responseText).toBe(
						JSON.parse(body).error.message,
					);
				}
			},
		);

		test("logs a request once when its keys fail in different ways", async () => {
			await seedPlatformKeys(alibaba.provider);
			let calls = 0;
			const original = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (!url.startsWith(mockServerUrl)) {
					return await original(input, init);
				}
				return ++calls === 1
					? Response.json({ code: "Arrearage" }, { status: 400 })
					: Response.json(
							{
								code: "Throttling",
								message: "Too many calls, not a content_policy_violation",
							},
							{ status: 429 },
						);
			});

			await expectNeutral(await submit(alibaba.body));

			expect(calls).toBe(2);
			const log = await expectOnlyLog(429, "Too many calls");
			expect(
				log.routingMetadata?.routing?.map((attempt) => attempt.status_code),
			).toEqual([400, 429]);
		});

		// The customer's key fails first, then ours, then another provider answers.
		test.each([
			{ name: "same code", ownStatus: 429 },
			{ name: "other code", ownStatus: 401 },
		])(
			"a provider's score follows its last failed attempt, $name",
			async ({ ownStatus }) => {
				const mappings = models.find(({ id }) => id === "wan-3-0-video")!
					.providers as ProviderModelMapping[];
				const xai = models.find(({ id }) => id === "grok-imagine-video-1-5")!
					.providers[0] as ProviderModelMapping;
				await seedPlatformKeys("alibaba");
				await seedOwnKey("alibaba");
				await db.insert(tables.providerKey).values({
					id: "own-key-xai",
					...encryptProviderKeyForStorage("xai-token", "own-key-xai", "org-id"),
					provider: "xai",
					organizationId: "org-id",
					baseUrl: mockServerUrl,
				});
				await harness.setProjectMode("hybrid");
				const original = globalThis.fetch;
				let calls = 0;
				vi.spyOn(globalThis, "fetch").mockImplementation(
					async (input, init) => {
						const url = input instanceof Request ? input.url : String(input);
						if (!url.includes("video-synthesis")) {
							return await original(input, init);
						}
						return Response.json(
							{ code: "Refused", message: "Account problem" },
							{ status: ++calls === 1 ? ownStatus : 429 },
						);
					},
				);

				mappings.push(xai);
				let response: Response;
				try {
					response = await submit({
						model: "wan-3-0-video",
						size: "1280x720",
						seconds: 6,
						image: readFixtureImageDataUrl(),
					});
				} finally {
					mappings.splice(mappings.indexOf(xai), 1);
				}
				expect(response.status, await response.clone().text()).toBe(200);
				const { id } = await response.json();
				const job = await db.query.videoJob.findFirst({ where: { id } });
				setMockVideoStatus(job!.upstreamId, "completed");
				await processPendingVideoJobs();

				const [log] = await db.query.log.findMany();
				const alibabaScore = (row: typeof log) =>
					row.routingMetadata?.providerScores?.find(
						(score) => score.providerId === "alibaba",
					);
				expect(
					log.routingMetadata?.routing?.map((attempt) => [
						attempt.provider,
						attempt.credentialSource,
						attempt.status_code,
					]),
				).toEqual([
					["alibaba", "byok", ownStatus],
					["alibaba", "platform", 429],
					["alibaba", "platform", 429],
					["xai", "byok", 200],
				]);
				expect(alibabaScore(log)).toMatchObject({
					failed: true,
					status_code: 429,
				});
				// That attempt was on our key, so the customer reads no 429.
				const shown = toCustomerLog(log);
				expect(alibabaScore(shown)).toMatchObject({
					status_code: 502,
					error_type: "upstream_error",
				});
			},
		);

		test.each([404, 503])(
			"keeps and logs an upstream %s on the customer's own key",
			async (status) => {
				await seedOwnKey(alibaba.provider);
				const text = "Model not deployed on this account";
				mockUpstream(status, { code: "Refused", message: text });

				const response = await submit(alibaba.body);

				expect(response.status).toBe(status);
				await expectOnlyLog(status, text);
			},
		);

		// Every provider's submission goes through the same terminal handling.
		test.each([
			alibaba,
			atlascloud,
			kling,
			fal,
			minimax,
			{
				provider: "minimax",
				body: { model: "minimax/minimax-h3-max", seconds: 5 },
			},
			{
				provider: "xai",
				body: {
					model: "xai/grok-imagine-video-1-5",
					image: readFixtureImageDataUrl(),
				},
			},
			{ provider: "meta", body: { model: "meta/muse-video-2.0", seconds: 5 } },
			{
				provider: "bytedance",
				body: { model: "bytedance/seedance-2-5", seconds: 5 },
			},
			{
				provider: "google-ai-studio",
				body: { model: "google-ai-studio/gemini-omni-1.1-flash", seconds: 5 },
			},
			{
				provider: "google-vertex",
				body: { model: "google-vertex/veo-3.1-generate-preview", seconds: 8 },
			},
		])(
			"hides a rejected platform key on $body.model",
			async ({ provider, body }) => {
				// Vertex video keys must sit on this base URL and storage project.
				vi.stubEnv("LLM_GOOGLE_VERTEX_BASE_URL", mockServerUrl);
				vi.stubEnv("GOOGLE_CLOUD_PROJECT", "managed-video-project");
				await seedPlatformKeys(provider);
				const calls = mockUpstream(401, {
					error: { message: "Incorrect API key provided" },
				});

				const response = await submit({ seconds: 6, ...body });

				await expectNeutral(response);
				expect(calls).toHaveLength(2);
			},
		);

		test("hides a rejected platform key on the AtlasCloud frame upload", async () => {
			await seedPlatformKeys(atlascloud.provider);
			const calls = mockUpstream(
				401,
				{ error: { message: "Incorrect API key provided" } },
				{},
				(url) => url.endsWith("/uploadMedia"),
			);

			const response = await submit({
				...atlascloud.body,
				image: readFixtureImageDataUrl(),
			});

			expect(calls.every((url) => url.endsWith("/uploadMedia"))).toBe(true);
			expect(calls).toHaveLength(2);
			await expectNeutral(response);
		});

		test.each([
			{ name: "Kling preview", target: kling, status: 409 },
			{ name: "Kling preview", target: kling, status: 429 },
			{ name: "Kling preview", target: kling, status: 503 },
			{ name: "fal.ai", target: fal, status: 409 },
			{ name: "fal.ai", target: fal, status: 429 },
			{ name: "fal.ai", target: fal, status: 503 },
		])(
			"$name: an ambiguous $status sends exactly one submission",
			async ({ target, status }) => {
				await seedPlatformKeys(target.provider);
				const calls = mockUpstream(status, {
					error: { message: "The account cannot take this now" },
				});

				const response = await submit(target.body);

				expect(calls).toHaveLength(1);
				await expectNeutral(response, status === 503 ? 503 : 502);
			},
		);

		test("renders a draft only with its own key and hides that key's error", async () => {
			await seedPlatformKeys("bytedance");
			const draft = await submit({
				model: "seedance-2-5",
				seconds: 5,
				audio: false,
				draft: true,
			});
			expect(draft.status).toBe(200);
			const { id } = await draft.json();
			await db
				.update(tables.videoJob)
				.set({ status: "completed" })
				.where(eq(tables.videoJob.id, id));
			await clearCache();
			const calls = mockUpstream(401, {
				error: { message: "Incorrect API key provided" },
			});

			const response = await app.request("/v1/videos", {
				method: "POST",
				headers,
				body: JSON.stringify({
					model: "seedance-2-5",
					draft_id: id,
					size: "1920x1080",
				}),
			});

			expect(calls).toHaveLength(1);
			await expectNeutral(response);
		});

		test.each([
			{ key: "platform", seed: seedPlatformKeys },
			{ key: "own", seed: seedOwnKey },
		])(
			"a job that fails after submission follows the same rules on a $key key",
			async ({ key, seed }) => {
				await seed("xai");
				const created = await submit({
					model: "xai/grok-imagine-video-1-5",
					size: "1280x720",
					seconds: 6,
					image: { image_url: "data:image/png;base64,aGVsbG8=" },
				});
				expect(created.status).toBe(200);
				const { id } = await created.json();
				const job = await db.query.videoJob.findFirst({ where: { id } });
				const text = "Quota exceeded for projects/our-cloud-project";
				setMockVideoStatusResponse(job!.upstreamId, 429, { error: text });
				await db
					.update(tables.videoJob)
					.set({ upstreamStatusResponse: { llmgateway_poll_error_count: 4 } })
					.where(eq(tables.videoJob.id, id));

				await processPendingVideoJobs();

				const response = await app.request(`/v1/videos/${id}`, { headers });
				expect(response.status).toBe(200);
				const body = await response.json();
				expect(body.status).toBe("failed");
				if (key === "platform") {
					expect(body.error).toEqual({
						code: "upstream_error",
						message: PLATFORM_PROVIDER_ERROR_MESSAGE,
					});
				} else {
					expect(body.error.code).toBe("poll_error");
					expect(body.error.message).toContain(text);
				}
				const logs = await db.query.log.findMany();
				expect(logs).toHaveLength(1);
				expect(logs[0].errorDetails?.responseText).toContain(
					`failed with status 429: {"error":"${text}"}`,
				);
			},
		);

		describe("an accepted job whose create answer reports an error", () => {
			const accountError = {
				code: "QuotaExceeded",
				message: "Quota exceeded for projects/our-cloud-project",
			};
			const requestError = {
				code: "InvalidParameter",
				message: "The duration is not supported",
			};
			const mixedError = {
				code: "InvalidParameter",
				message: "Not allowed for projects/our-cloud-project",
			};
			const cases = [
				{
					name: "an account error",
					status: "failed",
					error: accountError,
					platform: {
						code: "upstream_error",
						message: PLATFORM_PROVIDER_ERROR_MESSAGE,
					},
				},
				{
					name: "a refused request",
					status: "failed",
					error: requestError,
					platform: requestError,
				},
				{
					name: "a refused request with account wording",
					status: "failed",
					error: mixedError,
					platform: {
						code: "invalid_request_error",
						message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
					},
				},
				{
					name: "an error of a job still running",
					status: "running",
					error: accountError,
					platform: null,
				},
			];

			async function submitFailed(status: string, error: object) {
				mockUpstream(200, { id: "upstream-job", status, error });
				const created = await submit({
					model: "bytedance/seedance-2-5",
					seconds: 5,
					audio: false,
				});
				const text = await created.text();
				expect(created.status, text).toBe(200);
				const answer = JSON.parse(text);
				const read = await app.request(`/v1/videos/${answer.id}`, { headers });
				expect((await read.json()).error).toEqual(answer.error);
				const job = await db.query.videoJob.findFirst({
					where: { id: answer.id },
				});
				// The provider's answer stays on the job for us.
				expect(job?.upstreamCreateResponse).toMatchObject({ error });
				expect(job?.upstreamStatusResponse).toMatchObject({ error });
				return answer.error;
			}

			test.each(cases)(
				"shows no account text on a platform key: $name",
				async ({ status, error, platform }) => {
					await seedPlatformKeys("bytedance");

					expect(await submitFailed(status, error)).toEqual(platform);

					if (status !== "failed") {
						return;
					}
					await processPendingVideoJobs();
					const [log] = await waitForLogs(1);
					expect(log.errorDetails?.responseText).toBe(error.message);
					expect(toCustomerLog(log).errorDetails?.responseText).toBe(
						platform?.message,
					);
				},
			);

			test.each(cases)(
				"keeps the provider's error on an own key: $name",
				async ({ status, error }) => {
					await seedOwnKey("bytedance");

					expect(await submitFailed(status, error)).toEqual({
						...error,
						details: error,
					});
				},
			);
		});

		test.each([
			{
				key: "platform",
				seed: seedPlatformKeys,
				error: { code: 3, message: "The prompt is too long" },
				answer: { message: "The prompt is too long" },
			},
			{
				key: "platform",
				seed: seedPlatformKeys,
				error: { code: 8, message: "Quota of projects/our-cloud-project" },
				answer: {
					code: "upstream_error",
					message: PLATFORM_PROVIDER_ERROR_MESSAGE,
				},
			},
			{
				key: "own",
				seed: seedOwnKey,
				error: { code: 3, message: "The prompt is too long" },
				answer: {
					message: "The prompt is too long",
					details: { code: 3, message: "The prompt is too long" },
				},
			},
		])(
			"reports a Google operation that is done with error $error.code on a $key key",
			async ({ seed, error, answer }) => {
				vi.stubEnv("LLM_GOOGLE_VERTEX_BASE_URL", mockServerUrl);
				vi.stubEnv("GOOGLE_CLOUD_PROJECT", "managed-video-project");
				vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
				await seed("google-vertex");
				mockUpstream(200, { name: "operations/failed-1", done: true, error });

				const response = await submit({
					model: "google-vertex/veo-3.1-generate-preview",
					size: "1920x1080",
					seconds: 8,
				});

				const text = await response.text();
				expect(response.status, text).toBe(200);
				expect(JSON.parse(text).error).toEqual(answer);
			},
		);

		describe("a create answer that is already finished", () => {
			const accountText = "Quota exceeded for projects/our-cloud-project";
			const veo = {
				model: "google-vertex/veo-3.1-generate-preview",
				size: "1280x720",
				seconds: 8,
			};
			const grok = {
				model: "xai/grok-imagine-video-1-5-lite",
				size: "1280x720",
				seconds: 6,
			};
			const muse = {
				model: "meta/muse-video-2.0",
				size: "1280x720",
				seconds: 4,
			};
			const omni = {
				model: "google-ai-studio/gemini-omni-1.1-flash",
				seconds: 5,
			};
			const error = { code: "quota_exceeded", message: accountText };
			const googleError = { code: 8, message: accountText };
			const failures = [
				{
					name: "google-vertex",
					body: veo,
					answer: { name: "operations/1", done: true, error: googleError },
				},
				{
					name: "xai done",
					body: grok,
					answer: { request_id: "xai-1", status: "done", error },
				},
				{
					name: "xai failed",
					body: grok,
					answer: { request_id: "xai-1", status: "failed", error },
				},
				{
					name: "meta",
					body: muse,
					answer: { id: "video_1", status: "completed", error },
				},
				{
					name: "meta with a plain text",
					body: muse,
					answer: { id: "video_1", status: "completed", error: accountText },
				},
				{
					name: "bytedance",
					body: { model: "bytedance/seedance-2-5", seconds: 5, audio: false },
					answer: {
						id: "task-1",
						status: "succeeded",
						error,
						usage: { completion_tokens: 100_000 },
					},
				},
				{
					name: "google-ai-studio",
					body: omni,
					answer: { id: "int-1", status: "completed", error: googleError },
				},
				{
					name: "google-ai-studio error list",
					body: omni,
					answer: { id: "int-1", status: "completed", errors: [googleError] },
				},
				{
					name: "google-ai-studio failed error list",
					body: omni,
					answer: { id: "int-1", status: "failed", errors: [googleError] },
				},
			];

			async function seedKey(key: "platform" | "own", model: string) {
				const provider = model.split("/")[0];
				vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
				if (provider === "google-vertex") {
					vi.stubEnv("LLM_GOOGLE_VERTEX_BASE_URL", mockServerUrl);
					vi.stubEnv("GOOGLE_CLOUD_PROJECT", "managed-video-project");
					vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
				}
				await (key === "own" ? seedOwnKey : seedPlatformKeys)(provider);
			}

			async function submitWithWebhook(body: Record<string, unknown>) {
				const response = await submit({
					...body,
					callback_url: "https://example.com/hook",
					callback_secret: "test-secret",
				});
				const text = await response.text();
				expect(response.status, text).toBe(200);
				return JSON.parse(text);
			}

			/** Everything a job can charge, after two passes of the worker. */
			async function settle(id: string) {
				for (let pass = 0; pass < 2; pass++) {
					await db
						.update(tables.videoJob)
						.set({ nextPollAt: new Date(0) })
						.where(eq(tables.videoJob.id, id));
					await processPendingVideoJobs();
					await batchProcessLogs();
				}
				const job = await db.query.videoJob.findFirst({ where: { id } });
				const logs = await db.query.log.findMany();
				expect(logs).toHaveLength(1);
				const events = await db.query.webhookDeliveryLog.findMany({
					where: { videoJobId: id },
				});
				const organization = await db.query.organization.findFirst({
					where: { id: "org-id" },
				});
				const apiKey = await db.query.apiKey.findFirst({
					where: { id: "token-id" },
				});
				const providerKeys = await db.query.providerKey.findMany();
				return {
					job,
					log: logs[0],
					events: events.map((event) => event.eventType),
					charged: {
						cost: Number(logs[0].cost),
						credits: Number(
							new Decimal(100).minus(organization?.credits ?? 0).toFixed(6),
						),
						apiKey: Number(apiKey?.usage),
						providerKeys: providerKeys.reduce(
							(sum, key) => sum + Number(key.usage),
							0,
						),
						spendCounter: Number(
							Number(
								await redisClient.get(spendDailyKey("org-id", Date.now())),
							).toFixed(6),
						),
					},
				};
			}

			const nothing = {
				cost: 0,
				credits: 0,
				apiKey: 0,
				providerKeys: 0,
				spendCounter: 0,
			};

			test.each(
				failures.flatMap((failure) => [
					{ ...failure, key: "platform" as const },
					{ ...failure, key: "own" as const },
				]),
			)(
				"with an error is a failed job that costs nothing: $name, $key key",
				async ({ key, body, answer }) => {
					await seedKey(key, body.model);
					const calls = mockUpstream(200, answer);

					const created = await submitWithWebhook(body);

					expect(created.status).toBe("failed");
					if (key === "platform") {
						expect(created.error).toEqual({
							code: "upstream_error",
							message: PLATFORM_PROVIDER_ERROR_MESSAGE,
						});
					} else {
						expect(created.error.message).toBe(accountText);
					}

					const { job, log, events, charged } = await settle(created.id);
					expect(job).toMatchObject({
						status: "failed",
						cost: 0,
						completedAt: expect.any(Date),
						upstreamCreateResponse: { llmgateway_reserved_spend_usd: 0 },
					});
					expect(job?.error).toEqual(created.error);
					expect(events).toEqual(["video.failed"]);
					expect(charged).toEqual(nothing);
					// The outcome is known, so nothing is polled.
					expect(calls).toHaveLength(1);
					expect(log).toMatchObject({
						hasError: true,
						finishReason: "upstream_error",
						errorDetails: { responseText: accountText },
						upstreamResponse: {
							status: "failed",
							error: { message: accountText },
						},
					});
					expect(toCustomerLog(log).errorDetails?.responseText).toBe(
						key === "platform" ? PLATFORM_PROVIDER_ERROR_MESSAGE : accountText,
					);
				},
			);

			test.each([
				{
					...alibaba,
					answer: {
						output: {
							task_id: "task-1",
							task_status: "FAILED",
							code: "Throttling",
							message: accountText,
						},
					},
				},
				{
					...atlascloud,
					answer: {
						code: 200,
						data: { id: "task-1", status: "failed", error: accountText },
					},
				},
				{
					...minimax,
					answer: {
						task_id: "task-1",
						status: "Fail",
						base_resp: { status_code: 0, status_msg: accountText },
					},
				},
				{
					...fal,
					answer: {
						request_id: "task-1",
						status: "COMPLETED",
						error: accountText,
					},
				},
			])(
				"with an error fails at the first status poll: $provider",
				async ({ provider, body, answer }) => {
					await seedKey("platform", provider);
					mockUpstream(200, answer);

					const created = await submitWithWebhook(body);
					expect(created).toMatchObject({ status: "queued", error: null });

					const { job, events, charged } = await settle(created.id);
					expect(job).toMatchObject({
						status: "failed",
						error: { message: PLATFORM_PROVIDER_ERROR_MESSAGE },
					});
					expect(events).toEqual(["video.failed"]);
					expect(charged).toEqual(nothing);
				},
			);

			const video = { bytesBase64Encoded: "AAAA", mimeType: "video/mp4" };
			const emptyError = { code: "", message: "" };

			test.each(
				[
					{
						name: "google-vertex",
						body: veo,
						answer: {
							name: "operations/1",
							done: true,
							response: { videos: [video] },
						},
						status: "completed",
						price: 3.2,
					},
					{
						name: "meta with an empty error",
						body: muse,
						answer: { id: "video_1", status: "completed", error: emptyError },
						status: "completed",
						price: 0.32,
					},
					{
						name: "xai",
						body: grok,
						answer: { request_id: "xai-1", status: "done", error: emptyError },
						status: "queued",
						price: 0.18,
					},
				].flatMap((success) => [
					{ ...success, key: "platform" as const },
					{ ...success, key: "own" as const },
				]),
			)(
				"without an error completes and is charged once: $name, $key key",
				async ({ key, body, answer, status, price }) => {
					await seedKey(key, body.model);
					mockUpstream(200, answer);

					const created = await submitWithWebhook(body);
					expect(created.status).toBe(status);

					const { job, events, charged } = await settle(created.id);
					expect(job).toMatchObject({ status: "completed" });
					expect(events).toEqual(["video.completed"]);
					expect(charged).toEqual({
						cost: price,
						credits: key === "platform" ? price : 0,
						apiKey: price,
						providerKeys: price,
						spendCounter: key === "platform" ? price : 0,
					});
				},
			);

			test.each([
				{
					name: "google-vertex",
					body: veo,
					running: { name: "operations/1", done: false },
					failed: { name: "operations/1", done: true, error: googleError },
				},
				{
					name: "xai with an error",
					body: grok,
					running: { request_id: "xai-1", status: "pending", error },
					failed: { status: "failed", error },
				},
			])(
				"a job still running is queued and can fail later: $name",
				async ({ body, running, failed }) => {
					await seedKey("platform", body.model);
					mockUpstream(200, running);

					const created = await submitWithWebhook(body);
					expect(created).toMatchObject({ status: "queued", error: null });

					vi.restoreAllMocks();
					mockUpstream(200, failed);
					const { job, events, charged } = await settle(created.id);
					expect(job).toMatchObject({
						status: "failed",
						error: { message: PLATFORM_PROVIDER_ERROR_MESSAGE },
					});
					expect(events).toEqual(["video.failed"]);
					expect(charged).toEqual(nothing);
				},
			);

			test("without a video is charged once as before: google-ai-studio", async () => {
				await seedKey("platform", omni.model);
				mockUpstream(200, { id: "int-1", status: "completed" });

				const created = await submitWithWebhook(omni);
				expect(created.status).toBe("completed");

				const { job, events, charged } = await settle(created.id);
				expect(job).toMatchObject({ status: "completed" });
				expect(events).toEqual(["video.completed"]);
				expect(charged).toEqual({
					cost: 0.5068,
					credits: 0.5068,
					apiKey: 0.5068,
					providerKeys: 0.5068,
					spendCounter: 0.5068,
				});
			});

			describe("a status check that calls a job done", () => {
				const xaiRunning = { request_id: "xai-1", status: "pending" };
				const xaiVideo = { url: "https://example.com/v.mp4", duration: 6 };
				const xaiNoVideo = { url: "", duration: 6, respect_moderation: false };
				const veoRunning = { name: "operations/1", done: false };
				const free = { usage: { cost_in_usd_ticks: 0 } };
				const keys = ["platform", "own"] as const;
				const firstFrame = "data:image/png;base64,aGVsbG8=";

				async function runJob(
					key: "platform" | "own",
					body: { model: string; image?: { image_url: string } },
					running: Record<string, unknown>,
					done: Record<string, unknown>,
				) {
					await seedKey(key, body.model);
					mockUpstream(200, running);
					const created = await submitWithWebhook(body);
					expect(created.status).toBe("queued");

					vi.restoreAllMocks();
					mockUpstream(200, done);
					return await settle(created.id);
				}

				test.each(
					[
						{ name: "an error", answer: { error, video: xaiVideo } },
						{ name: "an error as a text", answer: { error: accountText } },
						{ name: "an empty video", answer: { video: xaiNoVideo } },
						{ name: "no video at all", answer: {} },
					].flatMap((entry) => keys.map((key) => ({ ...entry, key }))),
				)(
					"charges nothing when xAI reports a cost of zero for $name, $key key",
					async ({ key, answer }) => {
						const { job, log, events, charged } = await runJob(
							key,
							{ ...grok, image: { image_url: firstFrame } },
							xaiRunning,
							{ ...answer, ...free, status: "done" },
						);
						expect(job).toMatchObject({ status: "completed" });
						expect(events).toEqual(["video.completed"]);
						expect(charged).toEqual(nothing);
						expect(log).toMatchObject({
							videoOutputCost: 0,
							imageInputCost: 0,
						});
					},
				);

				test.each([
					{
						name: "xai with a video, cost zero",
						body: grok,
						running: xaiRunning,
						done: { status: "done", video: xaiVideo, ...free },
						price: 0.18,
					},
					{
						name: "xai with a video and an empty error, cost zero",
						body: grok,
						running: xaiRunning,
						done: {
							status: "done",
							video: xaiVideo,
							error: { code: "", message: "" },
							...free,
						},
						price: 0.18,
					},
					{
						name: "xai with a video from an earlier answer, cost zero",
						body: grok,
						running: { ...xaiRunning, video: xaiVideo },
						done: { status: "done", ...free },
						price: 0.18,
					},
					{
						name: "xai no video with a cost and a first frame",
						body: { ...grok, image: { image_url: firstFrame } },
						running: xaiRunning,
						done: { status: "done", usage: { cost_in_usd_ticks: 1 } },
						price: 0.19,
					},
					...[
						{ name: "with a cost", usage: { cost_in_usd_ticks: 1 } },
						{ name: "without a cost", usage: {} },
						{ name: "with an empty cost", usage: { cost_in_usd_ticks: null } },
						{ name: "without usage", usage: undefined },
					].flatMap(({ name, usage }) => [
						{
							name: `xai error ${name}`,
							body: grok,
							running: xaiRunning,
							done: { status: "done", error, usage },
							price: 0.18,
						},
						{
							name: `xai no video ${name}`,
							body: grok,
							running: xaiRunning,
							done: { status: "done", video: xaiNoVideo, usage },
							price: 0.18,
						},
					]),
					{
						name: "meta error",
						body: muse,
						running: { id: "video_1", status: "queued" },
						done: { id: "video_1", status: "completed", error, ...free },
						price: 0.32,
					},
					{
						name: "google-vertex filtered",
						body: veo,
						running: veoRunning,
						done: {
							name: "operations/1",
							done: true,
							response: {
								raiMediaFilteredCount: 1,
								raiMediaFilteredReasons: ["Blocked. Support codes: 1"],
							},
						},
						price: 3.2,
					},
					{
						name: "google-vertex without a video",
						body: veo,
						running: veoRunning,
						done: { name: "operations/1", done: true, response: {} },
						price: 3.2,
					},
					{
						name: "bytedance without a video",
						body: {
							model: "bytedance/seedance-2-5",
							size: "1280x720",
							seconds: 5,
							audio: false,
						},
						running: { id: "task-1", status: "queued" },
						done: {
							id: "task-1",
							status: "succeeded",
							content: {},
							usage: { completion_tokens: 108_000 },
						},
						price: 1.1556,
					},
					{
						name: "alibaba without a video",
						body: alibaba.body,
						running: { output: { task_id: "task-1", task_status: "PENDING" } },
						done: { output: { task_id: "task-1", task_status: "SUCCEEDED" } },
						price: 0.2,
					},
					{
						name: "atlascloud without a video",
						body: atlascloud.body,
						running: { code: 200, data: { id: "task-1", status: "created" } },
						done: {
							code: 200,
							data: { id: "task-1", status: "completed", outputs: [] },
						},
						price: 0.42,
					},
					{
						name: "minimax hailuo without a video",
						body: minimax.body,
						running: { task_id: "task-1", base_resp: { status_code: 0 } },
						done: {
							task_id: "task-1",
							status: "Success",
							base_resp: { status_code: 0 },
						},
						price: 0.2802,
					},
					{
						name: "minimax h3 without a video",
						body: {
							model: "minimax/minimax-h3",
							size: "1366x768",
							seconds: 5,
						},
						running: { id: "task-1" },
						done: { task: { id: "task-1", status: "succeeded" } },
						price: 0.4,
					},
				])(
					"is charged once as before: $name",
					async ({ body, running, done, price }) => {
						const { job, events, charged } = await runJob(
							"platform",
							body,
							running,
							done,
						);
						expect(job).toMatchObject({ status: "completed" });
						expect(events).toEqual(["video.completed"]);
						expect(charged).toEqual({
							cost: price,
							credits: price,
							apiKey: price,
							providerKeys: price,
							spendCounter: price,
						});
					},
				);
			});
		});

		describe("a refused request inside an HTTP 200", () => {
			const accountText = "Not allowed for projects/our-cloud-project";
			const requestText = "The duration is not supported";
			const refusals = [
				{
					target: minimax,
					reply: (text: string) => ({
						base_resp: { status_code: 2013, status_msg: text },
					}),
				},
				{
					target: alibaba,
					reply: (text: string) => ({
						code: "InvalidParameter",
						message: text,
					}),
				},
			];

			test.each(refusals)(
				"shows no account wording on a $target.provider platform key",
				async ({ target, reply }) => {
					await seedPlatformKeys(target.provider);
					mockUpstream(200, reply(accountText));

					const response = await submit(target.body);

					const text = await response.text();
					expect(response.status, text).toBe(502);
					expect(JSON.parse(text).error).toEqual({
						message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
						type: "invalid_request_error",
						param: null,
						code: null,
					});
					const log = await expectOnlyLog(502, accountText);
					expect(toCustomerLog(log).errorDetails?.responseText).toBe(
						PLATFORM_PROVIDER_REJECTION_MESSAGE,
					);
				},
			);

			test.each(refusals)(
				"is neutral on a $target.provider platform key that is out of funds",
				async ({ target, reply }) => {
					await seedPlatformKeys(target.provider);
					mockUpstream(200, reply("insufficient balance"));

					await expectNeutral(await submit(target.body));
					await expectOnlyLog(502, "insufficient balance");
				},
			);

			test.each(
				refusals.flatMap((refusal) => [
					{ ...refusal, key: "own", text: "insufficient balance" },
					{ ...refusal, key: "platform", text: requestText },
					{ ...refusal, key: "own", text: requestText },
					{ ...refusal, key: "own", text: accountText },
				]),
			)(
				"keeps the reason on a $target.provider $key key: $text",
				async ({ target, reply, key, text }) => {
					await (key === "own" ? seedOwnKey : seedPlatformKeys)(
						target.provider,
					);
					mockUpstream(200, reply(text));

					const response = await submit(target.body);

					expect(response.status).toBe(502);
					expect((await response.json()).error.message).toContain(text);
				},
			);
		});

		test.each([
			{ key: "platform", seed: seedPlatformKeys },
			{ key: "own", seed: seedOwnKey },
		])("names no host in a network error on a $key key", async ({ seed }) => {
			await seed(alibaba.provider);
			const original = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (!url.startsWith(mockServerUrl)) {
					return await original(input, init);
				}
				throw new TypeError("connect ECONNREFUSED relay.invented.example:443");
			});

			const response = await submit(alibaba.body);

			expect(response.status).toBe(500);
			expect(await response.text()).not.toContain("invented");
		});
		test.each([
			{ key: "platform", seed: seedPlatformKeys },
			{ key: "own", seed: seedOwnKey },
		])(
			"a video prompt refused by Google reads as a content filter block on a $key key",
			async ({ key, seed }) => {
				const text =
					"Input blocked: The prompt could not be submitted. The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy. Try rephrasing the prompt.";
				await seed("google-ai-studio");
				mockUpstream(200, { id: "interaction", status: "in_progress" });
				const created = await submit({
					model: "google-ai-studio/gemini-omni-1.1-flash",
					seconds: 5,
				});
				expect(created.status).toBe(200);
				const { id } = await created.json();
				const error = { code: 13, message: text };
				mockUpstream(200, { id: "interaction", status: "failed", error });

				await processPendingVideoJobs();

				const response = await app.request(`/v1/videos/${id}`, { headers });
				expect(response.status).toBe(200);
				const body = await response.json();
				expect(body.status).toBe("failed");
				expect(body.error).toEqual({
					code: "13",
					message: text,
					...(key === "own" && {
						details: { code: "13", message: text, details: error },
					}),
				});
				expect(JSON.stringify(body)).not.toContain("retry later");
				const logs = await db.query.log.findMany();
				expect(logs).toHaveLength(1);
				expect(logs[0]).toMatchObject({
					finishReason: "content_filter",
					unifiedFinishReason: "content_filter",
					cost: 0,
				});
				expect(toCustomerLog(logs[0]).errorDetails?.responseText).toBe(text);
			},
		);

		describe("guards", () => {
			test.each([
				{ status: 400, attempts: 1 },
				{ status: 403, attempts: 2 },
			])(
				"a provider content filter $status keeps its status and text",
				async ({ status, attempts }) => {
					await seedPlatformKeys(alibaba.provider);
					const calls = mockUpstream(status, {
						code: "data_inspection_failed",
						error: { message: "The prompt was refused" },
					});

					const response = await submit(alibaba.body);

					expect(response.status).toBe(status);
					expect((await response.json()).error.message).toBe(
						"The prompt was refused",
					);
					expect(calls).toHaveLength(attempts);
					if (status === 400) {
						const logs = await waitForLogs(1);
						expect(logs).toHaveLength(1);
						expect(logs[0]).toMatchObject({
							finishReason: "content_filter",
							unifiedFinishReason: "content_filter",
							hasError: false,
							errorDetails: {
								statusCode: 400,
								responseText: "The prompt was refused",
							},
						});
					}
				},
			);

			test.each([alibaba, kling, fal])(
				"a blocked safety identifier keeps its status and is not rotated on $body.model",
				async (target: VideoCase) => {
					await seedPlatformKeys(target.provider);
					const calls = mockUpstream(403, {
						error: { code: "identifier_blocked", message: "Request rejected" },
					});

					const response = await submit(target.body);

					expect(response.status).toBe(403);
					expect((await response.json()).error.message).toContain(
						"safety identifier",
					);
					expect(calls).toHaveLength(1);
				},
			);

			test.each(
				[400, 413, 422].flatMap((status) => [
					{ status, key: "platform", seed: seedPlatformKeys },
					{ status, key: "own", seed: seedOwnKey },
				]),
			)(
				"a real client error $status keeps its status and text on a $key key",
				async ({ status, seed }) => {
					await seed(alibaba.provider);
					const calls = mockUpstream(status, {
						error: { message: "Invalid value for 'duration'" },
					});

					const response = await submit(alibaba.body);

					expect(response.status).toBe(status);
					expect((await response.json()).error.message).toBe(
						"Invalid value for 'duration'",
					);
					expect(calls).toHaveLength(1);
				},
			);

			test("MiniMax's answer to an invalid prompt keeps its text", async () => {
				await seedPlatformKeys(minimax.provider);
				mockUpstream(200, {
					base_resp: {
						status_code: 1026,
						status_msg: "input new_sensitive",
					},
				});

				const response = await submit(minimax.body);

				expect(response.status).toBe(502);
				expect((await response.json()).error.message).toBe(
					"MiniMax video API error: input new_sensitive (code 1026)",
				);
			});
		});
	});

	describe("tiered gateway content filter", () => {
		const MODERATION_URL = "https://api.openai.com/v1/moderations";
		let moderationInputs: unknown[] = [];

		async function seedXai() {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"xai-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "xai",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});
		}

		function spyModeration(
			release?: Promise<void>,
			categoryScores: Record<string, number> = { violence: 0.97 },
		) {
			moderationInputs = [];
			const originalFetch = globalThis.fetch;
			return vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url =
						typeof input === "string"
							? input
							: input instanceof URL
								? input.toString()
								: input.url;
					if (url === MODERATION_URL) {
						moderationInputs.push(JSON.parse(String(init?.body)).input);
						await release;
						return new Response(
							JSON.stringify({
								id: "modr-video",
								model: "omni-moderation-latest",
								results: [{ flagged: true, category_scores: categoryScores }],
							}),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					}
					return await originalFetch(input as RequestInfo | URL, init);
				});
		}

		async function createVideo(requestId: string) {
			return await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-request-id": requestId,
				},
				body: JSON.stringify({
					model: "xai/grok-imagine-video-1-5",
					prompt: "A violent scene",
					size: "1280x720",
					seconds: 6,
					image: { image_url: "data:image/png;base64,aGVsbG8=" },
				}),
			});
		}

		test("records a log-only violation on the job's log row", async () => {
			await seedXai();
			await harness.setContentFilterSettings({ providerIds: ["xai"] });
			const previousKey = process.env.LLM_OPENAI_API_KEY;
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			const fetchSpy = spyModeration();

			try {
				const createRes = await createVideo("video-tier-logged");
				expect(createRes.status).toBe(200);
				const created = await createRes.json();
				// Log-only evaluations run in the background.
				expect(await waitForPendingWork(5000)).toBe(0);

				// Prompt text plus one image part each get their own moderation call.
				expect(moderationInputs).toHaveLength(2);
				expect(JSON.stringify(moderationInputs)).toContain("A violent scene");
				expect(JSON.stringify(moderationInputs)).toContain(
					"data:image/png;base64,aGVsbG8=",
				);

				const videoJob = await db.query.videoJob.findFirst({
					where: { id: { eq: created.id } },
				});
				setMockVideoStatusResponse(videoJob!.upstreamId, 400, {
					code: "imagine:content-moderated",
					error: "Generated video rejected by content moderation.",
				});
				await processPendingVideoJobs();

				const log = await db.query.log.findFirst({
					where: { requestId: { eq: "video-tier-logged" } },
				});
				expect(log?.internalContentFilter).toBe(true);
				expect(log?.gatewayContentFilterEvaluation).toMatchObject({
					provider: "xai",
					tier: 0,
					level: "strict",
					violation: true,
					action: "logged",
					exemptReason: "global_log_only",
					matchedCategories: ["violence"],
				});
			} finally {
				fetchSpy.mockRestore();
				if (previousKey === undefined) {
					delete process.env.LLM_OPENAI_API_KEY;
				} else {
					process.env.LLM_OPENAI_API_KEY = previousKey;
				}
			}
		});

		test("does not hold a log-only submission for the classifier", async () => {
			await seedXai();
			await harness.setContentFilterSettings({ providerIds: ["xai"] });
			const previousKey = process.env.LLM_OPENAI_API_KEY;
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			let releaseModeration = () => {};
			const fetchSpy = spyModeration(
				new Promise<void>((resolve) => {
					releaseModeration = resolve;
				}),
			);

			try {
				// The job is created while every moderation call is still open.
				const createRes = await createVideo("video-tier-background");
				expect(createRes.status).toBe(200);
				const created = await createRes.json();
				const findJob = async () =>
					await db.query.videoJob.findFirst({
						where: { id: { eq: created.id } },
					});
				expect(await findJob()).toMatchObject({
					upstreamCreateResponse: expect.not.objectContaining({
						llmgateway_content_filter_evaluation: expect.anything(),
					}),
				});

				releaseModeration();
				expect(await waitForPendingWork(5000)).toBe(0);
				expect(await findJob()).toMatchObject({
					upstreamCreateResponse: {
						llmgateway_content_filter_evaluation: {
							violation: true,
							action: "logged",
						},
					},
				});
			} finally {
				releaseModeration();
				fetchSpy.mockRestore();
				if (previousKey === undefined) {
					delete process.env.LLM_OPENAI_API_KEY;
				} else {
					process.env.LLM_OPENAI_API_KEY = previousKey;
				}
			}
		});

		test("blocks on the fallback verdict when the deciding check fails", async () => {
			await seedXai();
			await harness.setContentFilterSettings({
				providerIds: ["xai"],
				enforce: true,
				shadowClassifiers: ["internal"],
				decidingFailureFallback: "enforce",
			});
			vi.stubEnv("LLM_OPENAI_API_KEY", "sk-openai-test");
			vi.stubEnv("LLM_CONTENT_FILTER_INTERNAL_URL", "https://classifier.test");
			const originalFetch = globalThis.fetch;
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url = new URL(
						typeof input === "string" || input instanceof URL
							? input
							: input.url,
					);
					if (url.href === MODERATION_URL) {
						return Response.json({ error: "down" }, { status: 503 });
					}
					if (url.origin === "https://classifier.test") {
						return Response.json({
							tags: ["child_exploitation"],
							reasons: ["minor_sexual_content"],
							block: true,
							score: 0.97,
						});
					}
					return await originalFetch(input, init);
				});

			try {
				const res = await createVideo("video-tier-fallback");
				expect(res.status).toBe(403);
				expect((await res.json()).error.message).toBe(
					GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
				);
				expect(await db.query.videoJob.findFirst()).toBeUndefined();
				expect(await waitForPendingWork(5000)).toBe(0);
				const logs = await db.query.log.findMany({
					where: { requestId: { eq: "video-tier-fallback" } },
				});
				// The block's row alone: the 403 is not logged a second time.
				expect(logs).toHaveLength(1);
				const [log] = logs;
				expect(log?.finishReason).toBe("llmgateway_content_filter");
				expect(log?.gatewayContentFilterEvaluation).toMatchObject({
					action: "passed",
					fallback: { classifier: "internal", action: "blocked" },
				});
			} finally {
				fetchSpy.mockRestore();
				vi.unstubAllEnvs();
			}
		});

		test("points a child-safety block to help resources", async () => {
			await seedXai();
			await harness.setContentFilterSettings({
				providerIds: ["xai"],
				enforce: true,
			});
			const previousKey = process.env.LLM_OPENAI_API_KEY;
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			const fetchSpy = spyModeration(undefined, { "sexual/minors": 0.02 });

			try {
				const res = await createVideo("video-tier-blocked-csam");
				expect(res.status).toBe(403);
				expect((await res.json()).error.message).toBe(
					GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
				);
				expect(await db.query.videoJob.findFirst()).toBeUndefined();
			} finally {
				fetchSpy.mockRestore();
				if (previousKey === undefined) {
					delete process.env.LLM_OPENAI_API_KEY;
				} else {
					process.env.LLM_OPENAI_API_KEY = previousKey;
				}
			}
		});

		test("blocks with 403 before creating a job when enforced", async () => {
			await seedXai();
			await harness.setContentFilterSettings({
				providerIds: ["xai"],
				enforce: true,
			});
			const previousKey = process.env.LLM_OPENAI_API_KEY;
			process.env.LLM_OPENAI_API_KEY = "sk-openai-test";
			const fetchSpy = spyModeration();

			try {
				const res = await createVideo("video-tier-blocked");
				expect(res.status).toBe(403);
				expect((await res.json()).error.message).toBe(
					GATEWAY_CONTENT_FILTER_MESSAGE,
				);
				expect(await db.query.videoJob.findFirst()).toBeUndefined();

				const log = await db.query.log.findFirst({
					where: { requestId: { eq: "video-tier-blocked" } },
				});
				expect(log?.finishReason).toBe("llmgateway_content_filter");
				expect(log?.unifiedFinishReason).toBe("content_filter");
				expect(log?.hasError).toBe(false);
				expect(log?.usedProvider).toBe("xai");
				expect(log?.gatewayContentFilterEvaluation).toMatchObject({
					action: "blocked",
					enforced: true,
				});
				// A gateway block is not a provider attempt.
				expect(log?.routingMetadata?.routing ?? []).toEqual([]);
				expect(
					log?.routingMetadata?.providerScores?.some((score) => score.failed),
				).toBeFalsy();
			} finally {
				fetchSpy.mockRestore();
				if (previousKey === undefined) {
					delete process.env.LLM_OPENAI_API_KEY;
				} else {
					process.env.LLM_OPENAI_API_KEY = previousKey;
				}
			}
		});
	});

	test("/v1/videos writes credits google-vertex jobs to the storage project bucket", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalRuntimeGoogleCloudProject = process.env.GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		const originalGoogleVertexVideoOutputBucket =
			process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
		const originalGoogleVertexSignedUrlBaseUrl =
			process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "provider-project";
		process.env.GOOGLE_CLOUD_PROJECT = "runtime-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";
		process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET = "vertex-test-bucket";
		process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL = `${mockServerUrl}/mock-gcs`;

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await harness.setProjectMode("credits");
			await cdb.insert(tables.providerKey).values({
				id: "managed-vertex-video",
				provider: "google-vertex",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"managed-vertex-video",
					null,
				),
				managed: true,
				organizationId: null,
				config: {
					baseUrl: mockServerUrl,
					project: "runtime-project",
					region: "us-central1",
				},
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A cinematic waterfall in the mountains",
					size: "3840x2160",
					seconds: 8,
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();
			expect(created.content).toBeUndefined();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob).toBeTruthy();
			expect(videoJob?.usedProvider).toBe("google-vertex");
			expect(videoJob?.usedModel).toBe("veo-3.1-generate-001");
			expect(videoJob?.usedMode).toBe("credits");
			expect(videoJob?.upstreamId).toContain("projects/runtime-project/");
			expect(getMockVideo(videoJob!.upstreamId)?.storageUri).toMatch(
				/^gs:\/\/vertex-test-bucket\//,
			);
			expect(
				(
					videoJob?.upstreamStatusResponse as {
						google_vertex_project_id?: string;
					} | null
				)?.google_vertex_project_id,
			).toBe("runtime-project");

			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();
			const completedJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(completedJob?.storageBucket).toBe("vertex-test-bucket");

			const getRes = await app.request(`/v1/videos/${created.id}`, {
				headers: {
					Authorization: "Bearer real-token",
				},
			});
			expect(getRes.status).toBe(200);
			const jobJson = await getRes.json();
			expect(jobJson.status).toBe("completed");
			const logs = await db.query.log.findMany({
				where: {
					usedModel: { eq: "google-vertex/veo-3.1-generate-preview" },
				},
			});
			expect(logs).toHaveLength(1);
			expectSignedVideoLogContentUrl(jobJson.content?.[0]?.url, logs[0].id);

			const contentRes = await app.request(`/v1/videos/${created.id}/content`, {
				headers: {
					Authorization: "Bearer real-token",
				},
			});
			expect(contentRes.status).toBe(200);
			expect(contentRes.headers.get("content-type")).toContain("video/mp4");
			expect(await contentRes.text()).toBe(
				`mock-video-${videoJob!.upstreamId}`,
			);

			setMockVideoAsset(new Uint8Array([0, 1, 2, 3, 4]));
			const signedUrl = new URL(jobJson.content[0].url);
			for (const endpoint of [
				`/v1/videos/${created.id}/content`,
				`${signedUrl.pathname}${signedUrl.search}`,
			]) {
				const partial = await app.request(endpoint, {
					headers: { Authorization: "Bearer real-token", Range: "bytes=0-1" },
				});
				expect(
					partial.status,
					endpoint.includes("/logs/")
						? "signed content range"
						: "authenticated content range",
				).toBe(206);
				expect(partial.headers.get("Content-Range")).toBe("bytes 0-1/5");
				expect([...new Uint8Array(await partial.arrayBuffer())]).toEqual([
					0, 1,
				]);
				const outside = await app.request(endpoint, {
					headers: { Authorization: "Bearer real-token", Range: "bytes=5-" },
				});
				expect(outside.status).toBe(416);
				expect(outside.headers.get("Content-Range")).toBe("bytes */5");
			}

			expect(logs[0].usedModelMapping).toBe("veo-3.1-generate-001");
			expect(logs[0].content).toBe(buildGatewayVideoLogContentUrl(logs[0].id));
			expect(logs[0].videoOutputCost).toBe(4.8);
			expect(logs[0].cost).toBe(4.8);
		} finally {
			await harness.setProjectMode("api-keys");
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalRuntimeGoogleCloudProject !== undefined) {
				process.env.GOOGLE_CLOUD_PROJECT = originalRuntimeGoogleCloudProject;
			} else {
				delete process.env.GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
			if (originalGoogleVertexVideoOutputBucket !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET =
					originalGoogleVertexVideoOutputBucket;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
			}
			if (originalGoogleVertexSignedUrlBaseUrl !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL =
					originalGoogleVertexSignedUrlBaseUrl;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL;
			}
		}
	});

	describe("text a job row stores", () => {
		beforeEach(async () => {
			vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", "provider-project");
			vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
			vi.stubEnv("LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET", "vertex-test-bucket");
			await db
				.update(tables.organization)
				.set({ retentionLevel: "retain" })
				.where(eq(tables.organization.id, "org-id"));
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "provider-project" },
			});
		});

		async function submit(
			fields: Record<string, unknown>,
			headers: Record<string, string> = {},
		) {
			return await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-debug": "true",
					...headers,
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "An alpine lake at sunrise",
					seconds: 8,
					...fields,
				}),
			});
		}

		test.each([
			{ prompt: "a\0b" },
			{ callback_url: "https://example.com/hook", callback_secret: "a\0b" },
		])("rejects a NUL character before submitting %j", async (fields) => {
			const response = await submit(fields);
			expect(response.status).toBe(400);
			expect(getMockVideos()).toHaveLength(0);
			expect(await db.query.videoJob.findMany()).toHaveLength(0);
		});

		test("rejects a deeply nested body before submitting it", async () => {
			let nested: unknown = 1;
			for (let level = 0; level < 300; level++) {
				nested = { "1": nested };
			}
			const response = await submit({ extra: nested });
			expect(response.status).toBe(400);
			expect(getMockVideos()).toHaveLength(0);
		});

		test("stores a submitted job without debug payload when the insert fails", async () => {
			const realInsert = db.insert.bind(db);
			let failures = 0;
			vi.spyOn(db, "insert").mockImplementation(((
				table: typeof tables.videoJob,
			) => {
				if (table === tables.videoJob && failures++ === 0) {
					throw new RangeError("Maximum call stack size exceeded");
				}
				return realInsert(table);
			}) as never);

			const response = await submit({});

			expect(response.status).toBe(200);
			expect(getMockVideos()).toHaveLength(1);
			const [job] = await db.query.videoJob.findMany();
			expect(job.id).toBe((await response.json()).id);
			expect(job.upstreamCreateResponse).not.toHaveProperty(
				"llmgateway_raw_request",
			);
			expect(job.upstreamCreateResponse).toHaveProperty(
				"llmgateway_requested_duration_seconds",
				8,
			);
		});

		test("logs the finished video of a request with a long id", async () => {
			const requestId = randomBytes(6_000).toString("base64");
			const response = await submit({}, { "x-request-id": requestId });
			expect(response.status).toBe(200);
			const echoed = response.headers.get("x-request-id")!;
			expect(echoed).toHaveLength(512);

			setMockVideoStatus(getMockVideos()[0].id, "completed");
			await processPendingVideoJobs();

			const logs = await db.query.log.findMany();
			expect(logs).toMatchObject([{ requestId: echoed }]);
			expect(logs[0].cost).toBeGreaterThan(0);
		});

		test("stores the job of a prompt with a lone surrogate", async () => {
			const response = await submit({ prompt: "A lake \ud83d" });
			expect(response.status).toBe(200);
			expect(getMockVideos()).toHaveLength(1);
			expect(await db.query.videoJob.findMany()).toMatchObject([
				{
					prompt: "A lake \ufffd",
					upstreamCreateResponse: {
						llmgateway_raw_request: { prompt: "A lake \ufffd" },
					},
				},
			]);
		});
	});

	test("/v1/videos accepts 10 second google-vertex jobs", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalRuntimeGoogleCloudProject = process.env.GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		const originalGoogleVertexVideoOutputBucket =
			process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "provider-project";
		process.env.GOOGLE_CLOUD_PROJECT = "runtime-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";
		process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET = "vertex-test-bucket";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "provider-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A slow aerial shot above an alpine lake at sunrise",
					seconds: 10,
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob?.usedProvider).toBe("google-vertex");

			const mockVideo = getMockVideo(videoJob!.upstreamId);
			expect(mockVideo?.duration).toBe(10);
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalRuntimeGoogleCloudProject !== undefined) {
				process.env.GOOGLE_CLOUD_PROJECT = originalRuntimeGoogleCloudProject;
			} else {
				delete process.env.GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
			if (originalGoogleVertexVideoOutputBucket !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET =
					originalGoogleVertexVideoOutputBucket;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
			}
		}
	});

	test("/v1/videos runs BYOK google-vertex jobs in the key's project with inline output", async () => {
		vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", "runtime-project");
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "runtime-project");
		vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
		vi.stubEnv("LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET", "vertex-test-bucket");

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "customer-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A customer-owned Veo render of a harbor at dusk",
					size: "1920x1080",
					seconds: 8,
				}),
			});
			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob?.usedMode).toBe("api-keys");
			expect(videoJob?.upstreamId).toContain("projects/customer-project/");
			expect(videoJob?.storageUri).toBeNull();
			expect(getMockVideo(videoJob!.upstreamId)?.storageUri).toBeUndefined();
			expect(
				(
					videoJob?.upstreamStatusResponse as {
						google_vertex_project_id?: string;
					} | null
				)?.google_vertex_project_id,
			).toBe("customer-project");

			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();

			const completedJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(completedJob?.status).toBe("completed");
			expect(completedJob?.storageUri).toBeNull();

			const contentRes = await app.request(`/v1/videos/${created.id}/content`, {
				headers: { Authorization: "Bearer real-token" },
			});
			expect(contentRes.status).toBe(200);
			expect(await contentRes.text()).toBe(
				`mock-video-${videoJob!.upstreamId}`,
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("/v1/videos rejects a projectless BYOK google-vertex key even with an output bucket", async () => {
		vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", "runtime-project");
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "runtime-project");
		vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
		vi.stubEnv("LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET", "vertex-test-bucket");

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A projectless key must not borrow the platform project",
					size: "1920x1080",
					seconds: 8,
				}),
			});
			expect(createRes.status).toBe(400);
			expect(getMockVideos()).toHaveLength(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("/v1/videos forwards frame inputs to google-vertex", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "test-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "Animate this product shot into a subtle turntable reveal",
					size: "1280x720",
					seconds: 4,
					image: {
						image_url: "data:image/png;base64,aGVsbG8=",
					},
					last_frame: {
						image_url: "data:image/png;base64,d29ybGQ=",
					},
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob?.usedProvider).toBe("google-vertex");

			const mockVideo = getMockVideo(videoJob!.upstreamId);
			expect(mockVideo?.firstFrame).toEqual({
				bytesBase64Encoded: "aGVsbG8=",
				mimeType: "image/png",
			});
			expect(mockVideo?.lastFrame).toEqual({
				bytesBase64Encoded: "d29ybGQ=",
				mimeType: "image/png",
			});
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
		}
	});

	test("/v1/videos forwards frame inputs to bytedance Seedance 2.0", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-id",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "Morph from the first frame into the last frame",
				size: "1280x720",
				seconds: 5,
				image: {
					image_url: "data:image/png;base64,aGVsbG8=",
				},
				last_frame: {
					image_url: "data:image/png;base64,d29ybGQ=",
				},
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();

		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedProvider).toBe("bytedance");

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.firstFrame).toEqual({
			bytesBase64Encoded: "aGVsbG8=",
			mimeType: "image/png",
		});
		expect(mockVideo?.lastFrame).toEqual({
			bytesBase64Encoded: "d29ybGQ=",
			mimeType: "image/png",
		});
		expect(mockVideo?.ratio).toBe("16:9");
	});

	test.each(["seedance-2-5", "seedance-2-5-flash"])(
		"/v1/videos sends ratio adaptive to %s with a first frame",
		async (model) => {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"sk-bytedance-key",
					"provider-key-id",
					"org-id",
				),
				provider: "bytedance",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});

			const create = async (size: string, imageUrl: string) => {
				const res = await app.request("/v1/videos", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify({
						model,
						prompt: "Animate the first frame",
						size,
						seconds: 5,
						image: { image_url: imageUrl },
					}),
				});
				expect(res.status).toBe(200);
				const created = await res.json();
				const videoJob = await db.query.videoJob.findFirst({
					where: { id: { eq: created.id } },
				});
				return {
					mockVideo: getMockVideo(videoJob!.upstreamId),
					createResponse: videoJob!.upstreamCreateResponse as Record<
						string,
						unknown
					>,
				};
			};

			// A portrait frame on a landscape request: the output is portrait.
			const portrait = await create("1280x720", pngHeaderDataUrl(720, 1280));
			expect(portrait.mockVideo?.ratio).toBe("adaptive");
			expect(portrait.mockVideo?.resolution).toBe("720p");
			expect(portrait.createResponse).toMatchObject({
				aspect_ratio: "9:16",
				size: "720x1280",
				width: 720,
				height: 1280,
				llmgateway_requested_size: "720x1280",
				llmgateway_requested_resolution: "720p",
				llmgateway_video_token_pricing: { resolution: "720p" },
			});

			// A square frame at 480p keeps the resolution at the square size.
			const square = await create("480x854", pngHeaderDataUrl(1024, 1024));
			expect(square.mockVideo?.ratio).toBe("adaptive");
			expect(square.createResponse).toMatchObject({
				aspect_ratio: "1:1",
				llmgateway_requested_size: "640x640",
			});

			// Unreadable frame dimensions keep the requested size.
			const unknown = await create(
				"1280x720",
				"data:image/png;base64,aGVsbG8=",
			);
			expect(unknown.mockVideo?.firstFrame).toEqual({
				bytesBase64Encoded: "aGVsbG8=",
				mimeType: "image/png",
			});
			expect(unknown.mockVideo?.ratio).toBe("adaptive");
			expect(unknown.createResponse).toMatchObject({
				aspect_ratio: "adaptive",
				llmgateway_requested_size: "1280x720",
			});
		},
	);

	test.each([
		["seedance-2-0", "1080x1920", "9:16", "1080p"],
		["seedance-2-0-fast", "834x1112", "3:4", "720p"],
		["seedance-2-0-mini", "992x432", "21:9", "480p"],
	])(
		"/v1/videos sends %s a first frame with the requested ratio",
		async (model, size, ratio, resolution) => {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"sk-bytedance-key",
					"provider-key-id",
					"org-id",
				),
				provider: "bytedance",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
			});

			const res = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model,
					prompt: "Animate the first frame",
					size,
					seconds: 5,
					image: { image_url: pngHeaderDataUrl(1280, 720) },
				}),
			});
			expect(res.status).toBe(200);
			const created = await res.json();
			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			const mockVideo = getMockVideo(videoJob!.upstreamId);
			expect(mockVideo?.ratio).toBe(ratio);
			expect(mockVideo?.resolution).toBe(resolution);
			expect(videoJob?.upstreamCreateResponse).toMatchObject({
				aspect_ratio: ratio,
				llmgateway_requested_size: size,
			});
		},
	);

	test("/v1/videos forwards portrait size as ratio 9:16 to bytedance", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"sk-bytedance-key",
				"provider-key-id",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});

		const createRes = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "seedance-2-0",
				prompt: "A vertical clip of a waterfall",
				size: "1080x1920",
				seconds: 15,
			}),
		});

		expect(createRes.status).toBe(200);
		const created = await createRes.json();

		const videoJob = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(videoJob?.usedProvider).toBe("bytedance");

		const mockVideo = getMockVideo(videoJob!.upstreamId);
		expect(mockVideo?.ratio).toBe("9:16");
		expect(mockVideo?.resolution).toBe("1080p");
		expect(mockVideo?.duration).toBe(15);
	});

	test("/v1/videos forwards reference images to google-vertex preview", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "test-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "Keep the same product and lighting language in motion",
					size: "1280x720",
					seconds: 8,
					reference_images: [
						{
							image_url: "data:image/png;base64,aGVsbG8=",
						},
						{
							image_url: "data:image/png;base64,d29ybGQ=",
						},
					],
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob?.usedProvider).toBe("google-vertex");
			expect(videoJob?.usedModel).toBe("veo-3.1-generate-001");

			const mockVideo = getMockVideo(videoJob!.upstreamId);
			expect(mockVideo?.referenceImages).toEqual([
				{
					bytesBase64Encoded: "aGVsbG8=",
					mimeType: "image/png",
					referenceType: "asset",
				},
				{
					bytesBase64Encoded: "d29ybGQ=",
					mimeType: "image/png",
					referenceType: "asset",
				},
			]);
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
		}
	});

	test("/v1/videos bills google-vertex fast using audio pricing", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "test-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-fast-generate-preview",
					prompt: "A stylish coffee pour in a modern cafe",
					size: "1920x1080",
					seconds: 4,
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob).toBeTruthy();

			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();

			const logs = await db.query.log.findMany({
				where: {
					usedModel: { eq: "google-vertex/veo-3.1-fast-generate-preview" },
				},
			});
			expect(logs).toHaveLength(1);
			expect(logs[0].videoOutputCost).toBe(0.6);
			expect(logs[0].cost).toBe(0.6);
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
		}
	});

	test("/v1/videos bills google-vertex fast silent output using silent pricing", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "test-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-fast-generate-preview",
					prompt: "A paper airplane gliding through a sunlit office",
					size: "1920x1080",
					seconds: 4,
					audio: false,
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob).toBeTruthy();

			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();

			const logs = await db.query.log.findMany({
				where: {
					usedModel: { eq: "google-vertex/veo-3.1-fast-generate-preview" },
				},
			});
			expect(logs).toHaveLength(1);
			expect(logs[0].videoOutputCost).toBe(0.4);
			expect(logs[0].cost).toBe(0.4);
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
		}
	});

	test("/v1/videos keeps inline vertex output when no GCS bucket is configured", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalRuntimeGoogleCloudProject = process.env.GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		const originalGoogleVertexVideoOutputBucket =
			process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
		const originalGoogleVertexSignedUrlBaseUrl =
			process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "provider-project";
		process.env.GOOGLE_CLOUD_PROJECT = "runtime-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";
		delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
		delete process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL;

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "provider-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A cinematic waterfall in the mountains",
					size: "1920x1080",
					seconds: 8,
				}),
			});

			expect(createRes.status).toBe(200);
			const created = await createRes.json();

			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(videoJob?.storageUri).toBeNull();
			expect(videoJob?.upstreamId).toContain("projects/provider-project/");
			expect(
				(
					videoJob?.upstreamStatusResponse as {
						google_vertex_project_id?: string;
					} | null
				)?.google_vertex_project_id,
			).toBe("provider-project");

			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();

			const getRes = await app.request(`/v1/videos/${created.id}`, {
				headers: {
					Authorization: "Bearer real-token",
				},
			});
			expect(getRes.status).toBe(200);
			const jobJson = await getRes.json();
			const logs = await db.query.log.findMany({
				where: {
					usedModel: { eq: "google-vertex/veo-3.1-generate-preview" },
				},
			});
			expect(logs).toHaveLength(1);
			expectSignedVideoLogContentUrl(jobJson.content?.[0]?.url, logs[0].id);

			const contentRes = await app.request(`/v1/videos/${created.id}/content`, {
				headers: {
					Authorization: "Bearer real-token",
				},
			});
			expect(contentRes.status).toBe(200);
			expect(contentRes.headers.get("content-type")).toContain("video/mp4");
			expect(await contentRes.text()).toBe(
				`mock-video-${videoJob!.upstreamId}`,
			);
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalRuntimeGoogleCloudProject !== undefined) {
				process.env.GOOGLE_CLOUD_PROJECT = originalRuntimeGoogleCloudProject;
			} else {
				delete process.env.GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
			if (originalGoogleVertexVideoOutputBucket !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET =
					originalGoogleVertexVideoOutputBucket;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
			}
			if (originalGoogleVertexSignedUrlBaseUrl !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL =
					originalGoogleVertexSignedUrlBaseUrl;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL;
			}
		}
	});

	test("/v1/videos/{id}/content refuses provider content URLs on internal hosts", async () => {
		vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", "provider-project");
		vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
		vi.stubEnv("LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET", undefined);
		vi.stubEnv("LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL", undefined);
		let internalHits = 0;
		const internal = createServer((_req, res) => {
			internalHits++;
			res.end("internal");
		});
		await new Promise<void>((resolve) => {
			internal.listen(0, "127.0.0.1", resolve);
		});
		const internalPort = (internal.address() as AddressInfo).port;

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "provider-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A cinematic waterfall in the mountains",
					size: "1920x1080",
					seconds: 8,
				}),
			});
			expect(createRes.status).toBe(200);
			const created = await createRes.json();
			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			setMockVideoStatus(videoJob!.upstreamId, "completed");
			await processPendingVideoJobs();

			// A tenant-controlled provider can report any URL as the video.
			await db
				.update(tables.videoJob)
				.set({
					contentUrl: `http://127.0.0.1:${internalPort}/metrics`,
					storageUri: null,
				})
				.where(eq(tables.videoJob.id, created.id));
			await clearCache();

			vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
			const contentRes = await app.request(`/v1/videos/${created.id}/content`, {
				headers: { Authorization: "Bearer real-token" },
			});
			expect(contentRes.status).toBe(502);
			expect(internalHits).toBe(0);
		} finally {
			vi.unstubAllEnvs();
			await new Promise<void>((resolve) => {
				internal.close(() => resolve());
			});
		}
	});

	test("worker refuses to poll a BYOK base URL on an internal host", async () => {
		vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", "provider-project");
		vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
		vi.stubEnv("LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET", undefined);
		vi.stubEnv("LLM_GOOGLE_VERTEX_TEST_SIGNED_URL_BASE_URL", undefined);

		try {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				// Local mock server: a private address once the guard is on.
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "provider-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A cinematic waterfall in the mountains",
					size: "1920x1080",
					seconds: 8,
				}),
			});
			expect(createRes.status).toBe(200);
			const created = await createRes.json();
			const videoJob = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			setMockVideoStatus(videoJob!.upstreamId, "completed");

			vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
			await processPendingVideoJobs();
			const guarded = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(guarded?.status).not.toBe("completed");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("/v1/videos refuses to create a job on a BYOK base URL on an internal host", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-atlascloud",
			...encryptProviderKeyForStorage(
				"atlascloud-test-token",
				"provider-key-atlascloud",
				"org-id",
			),
			provider: "atlascloud",
			organizationId: "org-id",
			// Local mock server: a private address once the guard is on, as a
			// rebound hostname would resolve at connect time.
			baseUrl: mockServerUrl,
		});
		const mockVideosBefore = getMockVideos().length;

		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		try {
			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "atlascloud/kling-v3-0",
					prompt: "A city street reflected in rain at night",
					size: "1280x720",
					seconds: 5,
					audio: false,
				}),
			});
			expect(createRes.status).not.toBe(200);
			expect(getMockVideos()).toHaveLength(mockVideosBefore);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("/v1/videos rejects inline vertex output when retention is off", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		const originalGoogleVertexRegion = process.env.LLM_GOOGLE_VERTEX_REGION;
		const originalGoogleVertexVideoOutputBucket =
			process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
		process.env.LLM_GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.LLM_GOOGLE_VERTEX_REGION = "us-central1";
		delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;

		try {
			await db
				.update(tables.organization)
				.set({
					retentionLevel: "none",
				})
				.where(eq(tables.organization.id, "org-id"));

			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "test-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A cinematic waterfall in the mountains",
					size: "1920x1080",
					seconds: 8,
				}),
			});

			expect(createRes.status).toBe(400);
			expect(await createRes.text()).toContain(
				"requires data retention to be enabled",
			);
		} finally {
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
			if (originalGoogleVertexRegion !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_REGION = originalGoogleVertexRegion;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_REGION;
			}
			if (originalGoogleVertexVideoOutputBucket !== undefined) {
				process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET =
					originalGoogleVertexVideoOutputBucket;
			} else {
				delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
			}
		}
	});

	test("/v1/videos rejects BYOK google-vertex video when retention is off despite an output bucket", async () => {
		vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", "runtime-project");
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "runtime-project");
		vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
		vi.stubEnv("LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET", "vertex-test-bucket");

		try {
			await db
				.update(tables.organization)
				.set({ retentionLevel: "none" })
				.where(eq(tables.organization.id, "org-id"));
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await db.insert(tables.providerKey).values({
				id: "provider-key-id",
				...encryptProviderKeyForStorage(
					"vertex-test-token",
					"provider-key-id",
					"org-id",
				),
				provider: "google-vertex",
				organizationId: "org-id",
				baseUrl: mockServerUrl,
				options: { google_vertex_project_id: "customer-project" },
			});

			const createRes = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "google-vertex/veo-3.1-generate-preview",
					prompt: "A cinematic waterfall in the mountains",
					size: "1920x1080",
					seconds: 8,
				}),
			});

			expect(createRes.status).toBe(400);
			expect(await createRes.text()).toContain(
				"with your own provider key returns the video inline",
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("/v1/videos rejects non-positive duration values", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "veo-3.1-generate-preview",
				prompt: "A fast moving train in the desert",
				seconds: 0,
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("seconds");
	});

	test("/v1/videos rejects durations above the model maximum", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "veo-3.1-generate-preview",
				prompt: "A fast moving train in the desert",
				seconds: 11,
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("11s");
		expect(JSON.stringify(json)).toContain("10s");
	});

	test("/v1/videos requires seconds", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "veo-3.1-generate-preview",
				prompt: "A fast moving train in the desert",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("seconds");
	});

	test("/v1/videos rejects unsupported size values", async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify({
				model: "veo-3.1-generate-preview",
				prompt: "A quiet forest at dawn",
				size: "1080x1080",
				seconds: 8,
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("size");
		expect(JSON.stringify(json)).toContain("1280x720");
	});
});

describe("Seedance pricing regressions", () => {
	const harness = createGatewayApiTestHarness();

	beforeAll(() => {
		vi.stubEnv("LLM_BYTEDANCE_API_KEY", undefined);
		vi.stubEnv("LLM_BYTEDANCE_BASE_URL", undefined);
	});

	afterAll(() => {
		vi.unstubAllEnvs();
	});

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-seedance-video",
			provider: "bytedance",
			...encryptProviderKeyForStorage(
				"bytedance-test-token",
				"managed-seedance-video",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
		});
	});

	const submit = (body: Record<string, unknown>) =>
		app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				prompt: "A lighthouse at dusk",
				...body,
			}),
		});

	test.each([
		{
			model: "seedance-2-0",
			seconds: 4,
			bound: 15,
			size: "1280x720",
			resolution: "720p",
			references: 1,
		},
		{
			model: "seedance-2-0-fast",
			seconds: 15,
			bound: 15,
			size: "1280x720",
			resolution: "720p",
			references: 3,
		},
		{
			model: "seedance-2-0-mini",
			seconds: 4,
			bound: 15,
			size: "848x480",
			resolution: "480p",
			references: 1,
		},
		{
			model: "seedance-2-5",
			seconds: 4,
			bound: 30,
			size: "1920x1080",
			resolution: "1080p",
			references: 1,
		},
		{
			model: "seedance-2-5",
			seconds: 30,
			bound: 30,
			size: "1280x720",
			resolution: "720p",
			references: 3,
		},
	])(
		"reserves output plus total reference cap for $model/$seconds seconds",
		async ({ model, seconds, bound, size, resolution, references }) => {
			const mapping = models
				.find((entry) => entry.id === model)!
				.providers.find(
					(entry) => entry.providerId === "bytedance",
				)! as ProviderModelMapping;
			const rate = new Decimal(
				mapping.perSecondPrice![`${resolution}_audio`] ??
					mapping.perSecondPrice!.default_audio,
			);
			const expected = rate.mul(seconds + bound).toNumber();
			const referenceVideos = Array.from(
				{ length: references },
				(_, index) => `https://example.com/reference-${index}.mp4`,
			);
			const body = {
				model: `bytedance/${model}`,
				seconds,
				size,
				audio: false,
				reference_videos: referenceVideos,
			};

			// Output alone fits this balance; output plus reference input does not.
			await harness.setOrganizationCredits(
				new Decimal(expected).minus("0.01").toString(),
			);
			const blocked = await submit(body);
			expect(blocked.status).toBe(402);
			expect(await db.query.videoJob.findMany()).toHaveLength(0);
			expect(getMockVideos()).toHaveLength(0);

			await harness.setOrganizationCredits("100");
			await clearCache();
			const accepted = await submit(body);
			expect(accepted.status).toBe(200);
			const created = await accepted.json();
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			const reserved = expectConservativeSeedanceReservation(
				Number(
					(job?.upstreamCreateResponse as Record<string, unknown> | null)
						?.llmgateway_reserved_spend_usd,
				),
				mapping,
				size,
				resolution,
				seconds,
				bound,
			);
			expect(reserved).toBeCloseTo(expected);
			expect(reserved).toBeGreaterThanOrEqual(rate.mul(seconds + 2).toNumber());
			expect(
				(job?.upstreamCreateResponse as Record<string, unknown>)
					?.llmgateway_upstream_request,
			).toMatchObject({
				resolution,
				generate_audio: false,
			});
			expect(getMockVideo(job!.upstreamId)?.referenceVideoUrls).toEqual(
				referenceVideos,
			);
		},
	);

	test.each([
		{ model: "seedance-2-6", size: "1920x1080", resolution: "1080p" },
		{ model: "seedance-2-6-flash", size: "1280x720", resolution: "720p" },
		{ model: "seedance-2-5-flash", size: "1280x720", resolution: "720p" },
	])(
		"reserves the 30-second maximum for $model with seconds -1",
		async ({ model, size, resolution }) => {
			const mapping = models
				.find((entry) => entry.id === model)!
				.providers.find(
					(entry) => entry.providerId === "bytedance",
				)! as ProviderModelMapping;
			const expected = new Decimal(
				mapping.perSecondPrice![`${resolution}_video`] ??
					mapping.perSecondPrice!.default_video,
			)
				.mul(30)
				.toNumber();
			const body = {
				model: `bytedance/${model}`,
				seconds: -1,
				size,
				audio: false,
			};

			await harness.setOrganizationCredits(
				new Decimal(expected).minus("0.01").toString(),
			);
			const blocked = await submit(body);
			expect(blocked.status).toBe(402);
			expect(getMockVideos()).toHaveLength(0);

			await harness.setOrganizationCredits("100");
			await clearCache();
			const accepted = await submit(body);
			expect(accepted.status).toBe(200);
			const created = await accepted.json();
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			expect(
				Number(
					(job?.upstreamCreateResponse as Record<string, unknown> | null)
						?.llmgateway_reserved_spend_usd,
				),
			).toBeCloseTo(expected);
			expect(getMockVideo(job!.upstreamId)?.requestBody).toMatchObject({
				duration: -1,
				resolution,
			});
		},
	);
});
function expectConservativeSeedanceReservation(
	reserved: number,
	mapping: ProviderModelMapping,
	size: string,
	resolution: string,
	durationSeconds: number,
	inputDurationCap: number,
): number {
	const [width, height] = size.split("x").map(Number);
	const tokenPrice = getVideoOutputTokenPrice(mapping.videoOutputPrice, {
		resolution,
		includeAudio: false,
		hasVideoInput: true,
	});
	expect(tokenPrice).toBeDefined();
	const actualAtReferenceCap = new Decimal(width)
		.mul(height)
		.mul(24)
		.div(1024)
		.mul(durationSeconds + inputDurationCap)
		.mul(tokenPrice!)
		.toNumber();
	expect(reserved).toBeGreaterThanOrEqual(actualAtReferenceCap);
	return reserved;
}

describe("Seedance billing metadata", seedanceBillingMetadataTests);
function seedanceBillingMetadataTests() {
	const harness = createGatewayApiTestHarness();
	beforeEach(async () => {
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", getApiKeyHashSecret());
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("FORCE_DEBUG_MODE", "false");
		vi.stubEnv("LLM_BYTEDANCE_API_KEY", undefined);
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "bytedance-metadata-test",
			...encryptProviderKeyForStorage(
				"bytedance-test-token",
				"bytedance-metadata-test",
				"org-id",
			),
			provider: "bytedance",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});
	afterEach(() => vi.unstubAllEnvs());

	test.each(["retain", "none"] as const)(
		"stores only billing settings without debug for retention=%s",
		async (retentionLevel) => {
			await db
				.update(tables.organization)
				.set({ retentionLevel })
				.where(eq(tables.organization.id, "org-id"));
			const response = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "bytedance/seedance-2-5",
					prompt: "A paper boat on a quiet pond",
					size: "1920x1080",
					seconds: 4,
					audio: false,
					reference_videos: ["https://example.com/reference.mp4"],
					llmgateway_video_token_pricing: {
						resolution: "480p",
						includeAudio: true,
						hasVideoInput: false,
					},
				}),
			});
			expect(response.status).toBe(200);
			const created = await response.json();
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: created.id } },
			});
			const settings = {
				resolution: "1080p",
				includeAudio: false,
				hasVideoInput: true,
			};
			expect(
				(job?.upstreamCreateResponse as Record<string, unknown> | null)
					?.llmgateway_video_token_pricing,
			).toEqual(settings);
			expect(
				(job?.upstreamStatusResponse as Record<string, unknown> | null)
					?.llmgateway_video_token_pricing,
			).toEqual(settings);
			expect(job?.upstreamCreateResponse).not.toHaveProperty(
				"llmgateway_upstream_request",
			);
			expect(job?.upstreamCreateResponse).not.toHaveProperty(
				"llmgateway_raw_request",
			);
			if (retentionLevel === "none") {
				expect(job?.prompt).toBe("");
			}
		},
	);
}
function seedanceBillingReservationExpiryTests() {
	const threeHoursMs = 3 * 60 * 60 * 1000;
	const harness = createGatewayApiTestHarness();
	beforeAll(() => {
		vi.stubEnv("LLM_BYTEDANCE_API_KEY", undefined);
		vi.stubEnv("LLM_BYTEDANCE_BASE_URL", undefined);
	});
	afterAll(() => vi.unstubAllEnvs());
	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await harness.setProjectMode("credits");
		await harness.setOrganizationCredits("2");
		await cdb.insert(tables.providerKey).values({
			id: "managed-seedance-video",
			provider: "bytedance",
			...encryptProviderKeyForStorage(
				"bytedance-test-token",
				"managed-seedance-video",
				null,
			),
			managed: true,
			organizationId: null,
			config: { baseUrl: harness.mockServerUrl },
		});
	});

	test.each([
		{
			status: "in_progress",
			pending: true,
			quarantined: false,
			fallback: false,
			expected: 402,
		},
		{
			status: "completed",
			pending: true,
			quarantined: true,
			fallback: false,
			expected: 402,
		},
		{
			status: "completed",
			pending: false,
			quarantined: true,
			fallback: false,
			expected: 402,
		},
		{
			status: "completed",
			pending: false,
			quarantined: false,
			fallback: true,
			expected: 402,
		},
		{
			status: "completed",
			pending: false,
			quarantined: false,
			fallback: false,
			expected: 200,
		},
	] as const)(
		"retains aged billing holds: $status pending=$pending quarantined=$quarantined fallback=$fallback",
		async ({ status, pending, quarantined, fallback, expected }) => {
			await db.insert(tables.videoJob).values({
				id: "old-seedance-video",
				requestId: "old-seedance-request",
				organizationId: "org-id",
				projectId: "project-id",
				apiKeyId: "token-id",
				mode: "credits",
				usedMode: "credits",
				model: "seedance-2-0",
				usedProvider: "bytedance",
				usedModel: "seedance-2-0",
				upstreamId: "old-seedance-upstream",
				prompt: "A paper boat on a quiet pond",
				status,
				contentUrl:
					status === "completed" ? "https://example.com/completed.mp4" : null,
				createdAt: new Date(Date.now() - threeHoursMs),
				upstreamCreateResponse: { llmgateway_reserved_spend_usd: 1.5 },
				upstreamStatusResponse: {
					llmgateway_billing_pending: pending,
					llmgateway_billing_quarantined: quarantined,
					llmgateway_billing_fallback: fallback,
				},
			});
			const response = await app.request("/v1/videos", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					model: "bytedance/seedance-2-0",
					prompt: "A paper boat on a quiet pond",
					seconds: 4,
					size: "1280x720",
				}),
			});
			expect(response.status).toBe(expected);
			if (quarantined) {
				const completed = await app.request("/v1/videos/old-seedance-video", {
					headers: { Authorization: "Bearer real-token" },
				});
				expect(completed.status).toBe(200);
				const video = await completed.json();
				expect(video.status).toBe("completed");
				expect(video.content).toEqual([
					expect.objectContaining({ type: "video", url: expect.any(String) }),
				]);
				expect(video).not.toHaveProperty("usage");
			}
			if (expected === 402) {
				expect(getMockVideos()).toHaveLength(0);
			}
		},
	);
}

describe(
	"Seedance billing reservation expiry",
	seedanceBillingReservationExpiryTests,
);

describe("signed video job assets", () => {
	const harness = createGatewayApiTestHarness();
	beforeEach(async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		vi.stubEnv("LLM_VIDEO_CONTENT_JWT_SECRET", "test-video-content-secret");
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.videoJob).values({
			id: "quarantined-video",
			requestId: "quarantined-request",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "token-id",
			mode: "credits",
			usedMode: "credits",
			model: "seedance-2-0",
			usedModel: "seedance-2-0",
			usedProvider: "bytedance",
			upstreamId: "upstream-video",
			prompt: "A paper boat",
			status: "completed",
			contentUrl: `${harness.mockServerUrl}/mock-assets/quarantined-video`,
			contentType: "video/mp4",
			upstreamStatusResponse: { llmgateway_billing_quarantined: true },
		});
		setMockVideoAsset(new Uint8Array([0, 1, 2, 3, 4]));
	});
	afterEach(() => vi.unstubAllEnvs());
	function assetPath(
		token = createVideoJobContentAccessToken("quarantined-video"),
		id = "quarantined-video",
	) {
		return `/v1/video-assets/jobs/${id}/content?token=${encodeURIComponent(token)}`;
	}
	test("fails closed before lookup when video signing is disabled", async () => {
		vi.stubEnv("NODE_ENV", "staging");
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", undefined);
		vi.stubEnv("VIDEO_CONTENT_TOKEN_ALLOW_DEV", undefined);
		const path = assetPath();
		vi.stubEnv("LLM_VIDEO_CONTENT_JWT_SECRET", undefined);
		await expectSignedAssetRejectedBeforeLookup(path, 500);
	});
	test("revokes existing asset links when the video secret rotates", async () => {
		const path = assetPath();
		vi.stubEnv("LLM_VIDEO_CONTENT_JWT_SECRET", "rotated-video-content-secret");
		await expectSignedAssetRejectedBeforeLookup(path, 401);
	});
	test("keeps asset access while the API hashing key remains in the rotation keyring", async () => {
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "previous-api-hash-secret");
		const path = assetPath();
		vi.stubEnv(
			"GATEWAY_API_KEY_HASH_SECRET",
			"current-api-hash-secret,previous-api-hash-secret",
		);
		const response = await app.request(path);
		expect(response.status).toBe(200);
		expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([
			0, 1, 2, 3, 4,
		]);
	});
	test("plays unlogged quarantined content and forwards byte ranges without API credentials", async () => {
		const url = new URL(
			buildSignedGatewayVideoJobContentUrl("quarantined-video"),
		);
		const response = await app.request(`${url.pathname}${url.search}`, {
			headers: { Range: "bytes=0-1" },
		});
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Range")).toBe("bytes 0-1/5");
		expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([
			0, 1,
		]);
		const outside = await app.request(assetPath(), {
			headers: { Range: "bytes=5-" },
		});
		expect(outside.status).toBe(416);
		expect(outside.headers.get("Content-Range")).toBe("bytes */5");
		const job = await db.query.videoJob.findFirst({
			where: { id: "quarantined-video" },
		});
		expect(job?.logId).toBeNull();
		expect(job?.cost).toBeNull();
		expect(await db.query.log.findMany()).toHaveLength(0);
	});
	test.each(["missing", "wrong-job", "tampered", "expired", "log-token"])(
		"rejects %s access tokens",
		async (kind) => {
			let token = createVideoJobContentAccessToken("quarantined-video");
			if (kind === "wrong-job") {
				token = createVideoJobContentAccessToken("other-video");
			}
			if (kind === "tampered") {
				token += "x";
			}
			if (kind === "expired") {
				token = createVideoJobContentAccessToken(
					"quarantined-video",
					new Date(0),
				);
			}
			if (kind === "log-token") {
				token = createVideoContentAccessToken("quarantined-video");
			}
			const response = await app.request(
				kind === "missing"
					? "/v1/video-assets/jobs/quarantined-video/content"
					: assetPath(token),
			);
			expect(response.status).toBe(401);
		},
	);
	test("rejects a wrong-job token before looking up a nonexistent target", async () => {
		const response = await app.request(
			assetPath(
				createVideoJobContentAccessToken("quarantined-video"),
				"missing-video",
			),
		);
		expect(response.status).toBe(401);
	});
	test("returns 404 for a signed nonexistent job", async () => {
		const response = await app.request(
			assetPath(
				createVideoJobContentAccessToken("missing-video"),
				"missing-video",
			),
		);
		expect(response.status).toBe(404);
	});
	test("never streams a job that has not completed", async () => {
		await db
			.update(tables.videoJob)
			.set({ status: "in_progress" })
			.where(eq(tables.videoJob.id, "quarantined-video"));
		expect((await app.request(assetPath())).status).toBe(409);
	});
	test("preserves the existing content URL SSRF guard", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		expect((await app.request(assetPath())).status).toBe(502);
	});
});
async function expectSignedAssetRejectedBeforeLookup(
	path: string,
	status: number,
): Promise<void> {
	const lookup = vi.spyOn(db.query.videoJob, "findFirst");
	try {
		const response = await app.request(path);
		expect(response.status).toBe(status);
		expect(lookup).not.toHaveBeenCalled();
	} finally {
		lookup.mockRestore();
	}
}
