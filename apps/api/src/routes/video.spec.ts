import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables, eq } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { verifyVideoJobContentAccessToken } from "@llmgateway/shared/video-access";

import type { OrganizationRole } from "@llmgateway/shared/organization-roles";

const SECRET_ENV = "LLM_VIDEO_CONTENT_JWT_SECRET";
const ALLOW_DEV_ENV = "VIDEO_CONTENT_TOKEN_ALLOW_DEV";
const OVERDUE_MS = 10 * 60 * 1000;

async function seedCompletedVideoJob() {
	await db.insert(tables.organization).values({
		id: "org-id",
		name: "Test Organization",
		billingEmail: "user",
	});
	await db.insert(tables.userOrganization).values({
		id: "user-org-id",
		userId: "test-user-id",
		organizationId: "org-id",
	});
	await db.insert(tables.project).values({
		id: "project-id",
		name: "Test Project",
		organizationId: "org-id",
		mode: "credits",
	});
	await db.insert(tables.apiKey).values({
		id: "api-key-id",
		...hashApiKeyForStorage("real-token"),
		projectId: "project-id",
		description: "Test API Key",
		createdBy: "test-user-id",
	});
	await db.insert(tables.log).values({
		id: "log-id",
		requestId: "request-id",
		organizationId: "org-id",
		projectId: "project-id",
		apiKeyId: "api-key-id",
		duration: 1000,
		requestedModel: "seedance-2-5",
		usedModel: "dreamina-seedance-2-5-260628",
		usedProvider: "bytedance",
		responseSize: 0,
		mode: "credits",
		usedMode: "credits",
	});
	await db.insert(tables.videoJob).values({
		id: "video-id",
		requestId: "request-id",
		logId: "log-id",
		organizationId: "org-id",
		projectId: "project-id",
		apiKeyId: "api-key-id",
		mode: "credits",
		usedMode: "credits",
		model: "seedance-2-5",
		usedProvider: "bytedance",
		usedModel: "dreamina-seedance-2-5-260628",
		upstreamId: "upstream-id",
		prompt: "a paper boat drifting down a rain puddle",
		status: "completed",
		progress: 100,
	});
}

describe("GET /video/{videoId}", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
		await seedCompletedVideoJob();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("quotes only completed, unexpired Kling drafts without exposing credential metadata", async () => {
		vi.stubEnv(SECRET_ENV, "video-content-secret");
		const read = async () => {
			const response = await app.request("/video/video-id", {
				headers: { Cookie: token },
			});
			expect(response.status).toBe(200);
			return await response.json();
		};
		expect((await read()).draft).toBeUndefined();
		await db
			.update(tables.videoJob)
			.set({
				model: "kling-v4-5-preview",
				usedProvider: "atlascloud",
				upstreamCreateResponse: {
					llmgateway_requested_duration_seconds: 10,
					llmgateway_requested_resolution: "480p",
					llmgateway_video_draft: true,
					llmgateway_video_credential_pin: "private-fixture",
				},
			})
			.where(eq(tables.videoJob.id, "video-id"));
		const draft = await read();
		expect(draft.draft).toEqual({
			projectId: "project-id",
			seconds: 10,
			estimatedCostUsd: 2.2386,
		});
		expect(JSON.stringify(draft)).not.toContain("private-fixture");
		await db
			.update(tables.videoJob)
			.set({ createdAt: new Date(0) })
			.where(eq(tables.videoJob.id, "video-id"));
		expect((await read()).draft).toBeUndefined();
	});

	test("returns a signed playback url for a completed job", async () => {
		vi.stubEnv(SECRET_ENV, "video-content-secret");

		const res = await app.request("/video/video-id", {
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.status).toBe("completed");
		expect(json.content[0].url).toContain("/v1/videos/logs/log-id/content");
		expect(json.content[0].url).toContain("token=");
	});

	// A finished job is already generated and billed. Losing the ability to sign
	// the playback url must not hide the terminal status from pollers, or the
	// client spins on "in progress" forever and never persists the result.
	test("still reports completion when the playback url cannot be signed", async () => {
		vi.stubEnv(SECRET_ENV, undefined);
		vi.stubEnv(ALLOW_DEV_ENV, undefined);

		const res = await app.request("/video/video-id", {
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.status).toBe("completed");
		expect(json.progress).toBe(100);
		expect(json.content).toBeUndefined();
	});

	async function getUnloggedJob(completedAt: Date) {
		vi.stubEnv(SECRET_ENV, "video-content-secret");
		await db.insert(tables.videoJob).values({
			id: "finishing-video-id",
			requestId: "finishing-request-id",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "api-key-id",
			mode: "credits",
			usedMode: "credits",
			model: "flux-3-max",
			usedProvider: "fal-ai",
			usedModel: "blackforestlabs/flux-3-max",
			upstreamId: "fal-request",
			prompt: "a paper plane over a night city",
			status: "completed",
			progress: 100,
			completedAt,
		});

		const res = await app.request("/video/finishing-video-id", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		return await res.json();
	}

	// The worker marks a job completed before it writes the log playback is
	// served from. A poller in that gap must keep polling instead of loading a
	// player that can only 404.
	test("reports a completed job without its result log as still in progress", async () => {
		const json = await getUnloggedJob(new Date());

		expect(json.status).toBe("in_progress");
		expect(json.progress).toBe(99);
		expect(json.completed_at).toBeNull();
		expect(json.content).toBeUndefined();
	});

	// Finalization is retried every worker tick. A job still unlogged long
	// after completion reports its terminal status so pollers stop.
	test("reports completion once the result log is overdue", async () => {
		const json = await getUnloggedJob(new Date(Date.now() - OVERDUE_MS));

		expect(json.status).toBe("completed");
		expect(json.progress).toBe(100);
		expect(json.content).toBeUndefined();
	});

	async function quarantineCompletedJob(quarantined = true) {
		await db
			.update(tables.videoJob)
			.set({
				logId: null,
				resultLoggedAt: null,
				cost: null,
				videoOutputCost: null,
				completedAt: new Date(),
				contentUrl: "https://example.com/generated.mp4",
				upstreamStatusResponse: {
					llmgateway_billing_pending: true,
					llmgateway_billing_quarantined: quarantined,
				},
			})
			.where(eq(tables.videoJob.id, "video-id"));
		await db.delete(tables.log).where(eq(tables.log.id, "log-id"));
	}

	test.each([true, false])(
		"serves unsettled completion through a signed job URL: quarantined=%s",
		async (quarantined) => {
			await quarantineCompletedJob(quarantined);
			const res = await app.request("/video/video-id", {
				headers: { Cookie: token },
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.status).toBe("completed");
			expect(json.progress).toBe(100);
			expect(json.completed_at).not.toBeNull();
			expect(json.usage).toBeUndefined();
			const url = new URL(json.content[0].url);
			expect(url.pathname).toBe("/v1/video-assets/jobs/video-id/content");
			expect(
				verifyVideoJobContentAccessToken(
					url.searchParams.get("token")!,
					"video-id",
				),
			).toBe(true);
			expect(json.content[0].url).not.toContain("example.com");
			expect(await db.query.log.findMany()).toHaveLength(0);
		},
	);

	describe("project access", () => {
		const read = async () => {
			vi.stubEnv(SECRET_ENV, "video-content-secret");
			const res = await app.request("/video/video-id", {
				headers: { Cookie: token },
			});
			return { status: res.status, content: (await res.json()).content };
		};

		const setRole = async (role: OrganizationRole) => {
			await db
				.update(tables.userOrganization)
				.set({ role })
				.where(eq(tables.userOrganization.id, "user-org-id"));
		};

		const setCreator = async (createdBy: string) => {
			await db
				.update(tables.apiKey)
				.set({ createdBy })
				.where(eq(tables.apiKey.id, "api-key-id"));
		};

		const grantProject = async (projectId: string) => {
			await db
				.insert(tables.userProject)
				.values({ userOrganizationId: "user-org-id", projectId });
		};

		beforeEach(async () => {
			await db.insert(tables.project).values({
				id: "other-project-id",
				name: "Other Project",
				organizationId: "org-id",
			});
			await db.insert(tables.user).values({
				id: "teammate-id",
				name: "Teammate",
				email: "teammate@example.com",
				emailVerified: true,
			});
			await setCreator("teammate-id");
		});

		const hidden = { status: 404, content: undefined };
		const signed = {
			status: 200,
			content: [expect.objectContaining({ type: "video" })],
		};

		test.each(["developer", "project_admin"] as const)(
			"hides a video of another project from a %s",
			async (role) => {
				await setRole(role);
				await setCreator("test-user-id");
				await grantProject("other-project-id");
				expect(await read()).toEqual(hidden);
			},
		);

		test("hides a video of a deleted project, like its logs", async () => {
			expect(await read()).toEqual(signed);
			await db
				.update(tables.project)
				.set({ status: "deleted" })
				.where(eq(tables.project.id, "project-id"));
			expect(await read()).toEqual(hidden);
		});

		test("shows a developer only the videos of their own keys", async () => {
			await setRole("developer");
			await grantProject("project-id");
			expect(await read()).toEqual(hidden);

			await setCreator("test-user-id");
			expect(await read()).toEqual(signed);
		});

		test("hides a video once the developer's team loses the project", async () => {
			await setRole("developer");
			await grantProject("project-id");
			await setCreator("test-user-id");
			await db.insert(tables.organizationTeam).values({
				id: "team-id",
				organizationId: "org-id",
				name: "Team",
			});
			await db
				.update(tables.userOrganization)
				.set({ teamId: "team-id" })
				.where(eq(tables.userOrganization.id, "user-org-id"));
			expect(await read()).toEqual(hidden);
		});

		test("shows a project admin every video of their projects", async () => {
			await setRole("project_admin");
			await grantProject("project-id");
			expect(await read()).toEqual(signed);
		});

		test.each(["owner", "admin"] as const)(
			"shows an %s every video of the organization",
			async (role) => {
				await setRole(role);
				expect(await read()).toEqual(signed);
			},
		);
	});

	test("does not sign quarantined playback for a caller outside the organization", async () => {
		await quarantineCompletedJob();
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.id, "user-org-id"));
		const res = await app.request("/video/video-id", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(404);
		expect((await res.json()).content).toBeUndefined();
	});
});
