import { createServer } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { processPendingVideoJobs } from "worker";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { getOrganizationSafetyIdentifier } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { AddressInfo } from "node:net";

describe("Meta Muse Video 2", () => {
	const harness = createGatewayApiTestHarness();
	let baseUrl: string;
	let jobStatus: Record<string, unknown>;
	let requests: Array<{
		path: string;
		method: string;
		authorization: string | undefined;
		contentType: string | undefined;
		body: Record<string, unknown>;
	}>;
	const headers = {
		"Content-Type": "application/json",
		Authorization: "Bearer meta-video-token",
		"x-no-fallback": "true",
	};
	const image = "data:image/png;base64,aGVsbG8=";
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(Buffer.from(chunk));
		}
		const text = Buffer.concat(chunks).toString();
		const path = req.url ?? "/";
		const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
		requests.push({
			path,
			method: req.method ?? "GET",
			authorization: req.headers.authorization,
			contentType: req.headers["content-type"],
			body,
		});
		if (req.headers.authorization !== "Bearer meta-mock-key") {
			res.statusCode = 401;
			res.end("{}");
		} else if (req.method === "POST" && path === "/v1/videos") {
			res.setHeader("Content-Type", "application/json");
			res.end(
				JSON.stringify({
					type: "video",
					id: "video_abc123",
					object: "video",
					model: "muse-video-2.0",
					status: "queued",
					progress: 0,
					created_at: 1797465600,
					size: body.ratio === "9:16" ? "720x1280" : "1280x720",
					seconds: String(body.duration),
				}),
			);
		} else if (path === "/v1/videos/video_abc123") {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify(jobStatus));
		} else if (path === "/v1/videos/video_abc123/content") {
			res.setHeader("Content-Type", "video/mp4");
			res.end("mock-mp4");
		} else {
			res.statusCode = 404;
			res.end("{}");
		}
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	});
	beforeEach(async () => {
		requests = [];
		jobStatus = {
			type: "video",
			id: "video_abc123",
			object: "video",
			model: "muse-video-2.0",
			status: "completed",
			progress: 100,
			created_at: 1797465600,
			completed_at: 1797465655,
			size: "1280x720",
			seconds: "10",
		};
		await db.insert(tables.apiKey).values({
			id: "meta-video-token",
			...hashApiKeyForStorage("meta-video-token"),
			projectId: "project-id",
			description: "Meta mock",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "meta-key",
			...encryptProviderKeyForStorage("meta-mock-key", "meta-key", "org-id"),
			provider: "meta",
			organizationId: "org-id",
			baseUrl,
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function submit(extra: Record<string, unknown> = {}) {
		return await app.request("/v1/videos", {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: "meta/muse-video-2.0",
				prompt: "A lighthouse keeper climbs the stairs at dawn",
				seconds: 10,
				...extra,
			}),
		});
	}
	async function create(extra: Record<string, unknown> = {}) {
		const response = await submit(extra);
		expect(response.status, await response.clone().text()).toBe(200);
		return (await response.json()) as { id: string; status: string };
	}
	async function poll(id: string) {
		await db
			.update(tables.videoJob)
			.set({ nextPollAt: new Date(0) })
			.where(eq(tables.videoJob.id, id));
		await processPendingVideoJobs();
		return await db.query.videoJob.findFirst({ where: { id: { eq: id } } });
	}

	test.each([
		{ size: undefined, ratio: "16:9" },
		{ size: "1280x720", ratio: "16:9" },
		{ size: "720x1280", ratio: "9:16" },
	])(
		"sends $size as a JSON body with ratio $ratio",
		async ({ size, ratio }) => {
			await create(size ? { size } : {});

			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({
				path: "/v1/videos",
				method: "POST",
				contentType: "application/json",
			});
			expect(requests[0].body).toEqual({
				model: "muse-video-2.0",
				prompt: "A lighthouse keeper climbs the stairs at dawn",
				duration: 10,
				ratio,
				resolution: "720p",
			});
		},
	);

	test("sends reference images and audio clips in order", async () => {
		await create({
			reference_images: [{ image_url: image }, { image_url: image }],
			reference_audios: [{ audio_url: "https://example.com/voice.wav" }],
		});

		expect(requests[0].body).toMatchObject({
			reference_images: [{ image_url: image }, { image_url: image }],
			reference_audios: [{ audio_url: "https://example.com/voice.wav" }],
		});
	});

	test("forwards the organization identifier on a platform credential", async () => {
		await harness.setProjectMode("credits");
		vi.stubEnv("LLM_META_API_KEY", "meta-platform-key");
		const platformRequests: Array<{
			url: string;
			authorization: string | null;
			body: Record<string, unknown>;
		}> = [];
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url =
				typeof input === "string" || input instanceof URL
					? String(input)
					: input.url;
			if (!url.startsWith("https://api.meta.ai/")) {
				return await originalFetch(input, init);
			}
			platformRequests.push({
				url,
				authorization: new Headers(init?.headers).get("authorization"),
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
			});
			return Response.json({
				type: "video",
				id: "video_platform",
				object: "video",
				model: "muse-video-2.0",
				status: "queued",
				progress: 0,
				created_at: 1797465600,
				size: "1280x720",
				seconds: "10",
			});
		});

		await create();

		expect(platformRequests).toHaveLength(1);
		expect(platformRequests[0]).toMatchObject({
			url: "https://api.meta.ai/v1/videos",
			authorization: "Bearer meta-platform-key",
		});
		expect(platformRequests[0].body.safety_identifier).toBe(
			await getOrganizationSafetyIdentifier("org-id"),
		);
	});

	test("refuses a reference audio URL that points at an internal host", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		const response = await submit({
			reference_audios: [{ audio_url: "https://169.254.169.254/voice.wav" }],
		});

		expect(response.status).toBe(400);
		expect(JSON.stringify(await response.json())).toContain(
			"Invalid audio URL",
		);
		expect(requests).toHaveLength(0);
	});

	test("bills the requested seconds once the job completes", async () => {
		const created = await create({ seconds: 12 });
		jobStatus = { ...jobStatus, seconds: "12" };
		const job = await poll(created.id);

		expect(job?.status).toBe("completed");
		expect(requests.map((request) => request.path)).toEqual([
			"/v1/videos",
			"/v1/videos/video_abc123",
		]);
		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "meta/muse-video-2.0" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].videoOutputCost).toBe(0.96);
		expect(logs[0].cost).toBe(0.96);
	});

	test("proxies the MP4 from Meta's content endpoint with the provider key", async () => {
		const created = await create();
		await poll(created.id);

		const response = await app.request(`/v1/videos/${created.id}/content`, {
			headers: { Authorization: "Bearer meta-video-token" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		expect(await response.text()).toBe("mock-mp4");
		expect(requests.at(-1)).toMatchObject({
			path: "/v1/videos/video_abc123/content",
			authorization: "Bearer meta-mock-key",
		});
	});

	test("fails the job without billing when Meta blocks the video", async () => {
		const created = await create();
		jobStatus = {
			...jobStatus,
			status: "failed",
			completed_at: undefined,
			error: {
				code: "content_policy_violation",
				message: "The generated video was blocked by the content policy.",
				retryable: false,
			},
		};
		const job = await poll(created.id);

		expect(job?.status).toBe("failed");
		expect(job?.error).toMatchObject({ code: "content_policy_violation" });
		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "meta/muse-video-2.0" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].unifiedFinishReason).toBe("content_filter");
		expect(Number(logs[0].cost ?? 0)).toBe(0);
	});

	test.each([
		{
			name: "a first frame",
			extra: { image: { image_url: image } },
			reason: "takes no image or last_frame input",
		},
		{
			name: "reference videos",
			extra: {
				reference_videos: [{ video_url: "https://example.com/clip.mp4" }],
			},
			reason: "reference videos are unsupported",
		},
		{
			name: "21 reference images",
			extra: {
				reference_images: Array.from({ length: 21 }, () => ({
					image_url: image,
				})),
			},
			reason: "at most 20 reference images",
		},
		{
			name: "6 reference audio clips",
			extra: {
				reference_audios: Array.from({ length: 6 }, (_, index) => ({
					audio_url: `https://example.com/voice-${index}.wav`,
				})),
			},
			reason: "at most 5 reference audio clips",
		},
		{
			name: "a silent clip",
			extra: { audio: false },
			reason: "always generates audio",
		},
		{
			name: "a 1080p size",
			extra: { size: "1920x1080" },
			reason: "size 1920x1080 is unsupported",
		},
		{
			name: "a 3 second clip",
			extra: { seconds: 3 },
			reason: "duration 3s is unsupported",
		},
		{
			name: "a 31 second clip",
			extra: { seconds: 31 },
			reason: "duration 31s exceeds the maximum supported duration of 30s",
		},
	])("rejects $name before calling Meta", async ({ extra, reason }) => {
		const response = await submit(extra);

		expect(response.status).toBe(400);
		expect(JSON.stringify(await response.json())).toContain(reason);
		expect(requests).toHaveLength(0);
	});
});
