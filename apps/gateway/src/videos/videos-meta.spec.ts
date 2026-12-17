import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { processPendingVideoJobs } from "worker";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { getOrganizationSafetyIdentifier } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("Meta Muse Video 2 safety handling", () => {
	const harness = createGatewayApiTestHarness();
	let requests: Array<{
		method: string;
		path: string;
		authorization: string | null;
		body: Record<string, unknown>;
	}>;
	let jobStatus: Record<string, unknown>;

	const queuedJob = {
		type: "video",
		id: "video_abc123",
		object: "video",
		model: "muse-video-2.0",
		status: "queued",
		progress: 0,
		created_at: 1797465600,
		size: "1280x720",
		seconds: "10",
	};

	beforeEach(async () => {
		requests = [];
		jobStatus = { ...queuedJob, status: "completed", progress: 100 };
		await db.insert(tables.apiKey).values({
			id: "meta-video-token",
			...hashApiKeyForStorage("meta-video-token"),
			projectId: "project-id",
			description: "Meta mock",
			createdBy: "user-id",
		});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (url.origin !== "https://api.meta.ai") {
				return await originalFetch(input, init);
			}
			const method = init?.method ?? "GET";
			requests.push({
				method,
				path: url.pathname,
				authorization: new Headers(init?.headers).get("authorization"),
				body: init?.body
					? (JSON.parse(String(init.body)) as Record<string, unknown>)
					: {},
			});
			return Response.json(method === "POST" ? queuedJob : jobStatus);
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function create() {
		const response = await app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer meta-video-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "meta/muse-video-2.0",
				prompt: "A lighthouse keeper climbs the stairs at dawn",
				seconds: 10,
			}),
		});
		expect(response.status, await response.clone().text()).toBe(200);
		return (await response.json()) as { id: string };
	}

	async function useByokKey() {
		await db.insert(tables.providerKey).values({
			id: "meta-key",
			...encryptProviderKeyForStorage("meta-byok-key", "meta-key", "org-id"),
			provider: "meta",
			organizationId: "org-id",
		});
	}

	test("forwards the organization identifier on a platform credential", async () => {
		await harness.setProjectMode("credits");
		vi.stubEnv("LLM_META_API_KEY", "meta-platform-key");

		await create();

		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			method: "POST",
			path: "/v1/videos",
			authorization: "Bearer meta-platform-key",
		});
		expect(requests[0].body.safety_identifier).toBe(
			await getOrganizationSafetyIdentifier("org-id"),
		);
	});

	test("sends no identifier with a BYOK key", async () => {
		await useByokKey();

		await create();

		expect(requests).toHaveLength(1);
		expect(requests[0].authorization).toBe("Bearer meta-byok-key");
		expect(requests[0].body).not.toHaveProperty("safety_identifier");
	});

	test("logs a job Meta's content policy blocked as an unbilled content filter", async () => {
		await useByokKey();
		const created = await create();
		jobStatus = {
			...queuedJob,
			status: "failed",
			progress: 100,
			error: {
				code: "content_policy_violation",
				message: "The generated video was blocked by the content policy.",
				retryable: false,
			},
		};

		await db
			.update(tables.videoJob)
			.set({ nextPollAt: new Date(0) })
			.where(eq(tables.videoJob.id, created.id));
		await processPendingVideoJobs();

		const job = await db.query.videoJob.findFirst({
			where: { id: { eq: created.id } },
		});
		expect(job?.status).toBe("failed");
		expect(job?.error).toMatchObject({ code: "content_policy_violation" });
		const logs = await db.query.log.findMany({
			where: { usedModel: { eq: "meta/muse-video-2.0" } },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0].unifiedFinishReason).toBe("content_filter");
		expect(Number(logs[0].cost ?? 0)).toBe(0);
	});
});
