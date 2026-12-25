import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { batchProcessLogs, processPendingVideoJobs } from "worker";

import { app } from "@/app.js";
import {
	releaseVideoSubmission,
	reserveVideoSubmission,
} from "@/lib/video-submission-reservation.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { setMockVideoStatus } from "@/test-utils/mock-openai-server.js";

import {
	changeWalletHolds,
	encryptProviderKeyForStorage,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { cdb, db, eq, sql, tables } from "@llmgateway/db";
import {
	spendHoldKey,
	VIDEO_WALLET_DEBIT_PENDING_KEY,
	walletHoldKey,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

// Credits-billed video jobs are gated on their estimated cost, minus what the
// org's still-running jobs already reserve, so a burst of submissions cannot
// overshoot the balance before the worker bills them.
describe("video credit estimate gate", () => {
	const harness = createGatewayApiTestHarness();

	// No LLM_* Vertex credential: the managed credential inserted per test is
	// what makes the provider routable in credits mode.
	beforeAll(() => {
		vi.stubEnv("LLM_GOOGLE_VERTEX_BASE_URL", harness.mockServerUrl);
		vi.stubEnv("LLM_GOOGLE_CLOUD_PROJECT", undefined);
		vi.stubEnv("LLM_GOOGLE_VERTEX_API_KEY", undefined);
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "gate-video-project");
		vi.stubEnv("LLM_GOOGLE_VERTEX_REGION", "us-central1");
	});

	afterAll(() => {
		vi.unstubAllEnvs();
	});

	beforeEach(async () => {
		// These tests submit several jobs for one fresh (tier-0) org; the video
		// concurrency budget has its own coverage in the org limiter specs.
		vi.stubEnv("GATEWAY_SPEND_TIER_0_VIDEO_INFLIGHT_LIMIT", "0");
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await harness.setProjectMode("credits");
		await cdb.insert(tables.providerKey).values({
			id: "managed-vertex-gate",
			provider: "google-vertex",
			...encryptProviderKeyForStorage(
				"vertex-test-token",
				"managed-vertex-gate",
				null,
			),
			managed: true,
			organizationId: null,
			config: {
				baseUrl: harness.mockServerUrl,
				project: "gate-video-project",
				region: "us-central1",
			},
		});
	});

	// Veo 3.1 at 1080p with audio: 8s × $0.40 = $3.20.
	const submit = (
		body: Record<string, unknown> = {},
		headers: Record<string, string> = {},
	) =>
		app.request("/v1/videos", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				...headers,
			},
			body: JSON.stringify({
				model: "google-vertex/veo-3.1-generate-preview",
				prompt: "A lighthouse at dusk",
				size: "1920x1080",
				seconds: 8,
				...body,
			}),
		});

	test("rejects a job whose estimated cost exceeds the available credits", async () => {
		await harness.setOrganizationCredits("2.00");

		const res = await submit();
		expect(res.status).toBe(402);
		const message = (await res.json()).error.message as string;
		expect(message).toContain("estimated $3.20");
		expect(message).toContain("$2.00 available");
		expect(await db.query.videoJob.findMany()).toHaveLength(0);
	});

	test("keeps the flat minimum balance for cheap jobs", async () => {
		await harness.setOrganizationCredits("0.50");

		const res = await submit({
			model: "google-vertex/veo-3.1-fast-generate-preview",
			size: "1280x720",
			seconds: 4,
		});
		expect(res.status).toBe(402);
		expect((await res.json()).error.message).toContain("minimum $1.00");
	});

	test("does not count PAYG credits once the dev-plan allowance is exhausted and overflow is off", async () => {
		await harness.setDevPlan({
			devPlan: "pro",
			creditsLimit: "100",
			creditsUsed: "100",
			paygEnabled: false,
		});
		await db
			.update(tables.organization)
			.set({ kind: "default", credits: "50.00" })
			.where(eq(tables.organization.id, "org-id"));

		const res = await submit();
		expect(res.status).toBe(402);
		expect((await res.json()).error.message).toContain("$0.00 available");
		expect(await db.query.videoJob.findMany()).toHaveLength(0);
	});

	test("holds a tier-0 org to one running video job until it finishes", async () => {
		vi.stubEnv("GATEWAY_SPEND_TIER_0_VIDEO_INFLIGHT_LIMIT", undefined);
		await harness.setOrganizationCredits("100.00");

		const first = await submit();
		expect(first.status).toBe(200);
		const firstJob = await db.query.videoJob.findFirst({
			where: { id: { eq: (await first.json()).id } },
		});

		// The submission returned, but its job still runs upstream.
		const second = await submit({ prompt: "The same lighthouse at dawn" });
		expect(second.status).toBe(429);
		expect(second.headers.get("Retry-After")).toBe("15");
		expect((await second.json()).error.message).toContain(
			"Too many concurrent video generations for this organization (limit: 1)",
		);
		expect(await db.query.videoJob.findMany()).toHaveLength(1);

		setMockVideoStatus(firstJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const third = await submit({ prompt: "The lighthouse at noon" });
		expect(third.status).toBe(200);
	});

	test("counts reservations of in-flight jobs until the worker finalizes them", async () => {
		await harness.setOrganizationCredits("5.00");

		const first = await submit();
		expect(first.status).toBe(200);
		const firstJob = await db.query.videoJob.findFirst({
			where: { id: { eq: (await first.json()).id } },
		});
		expect(firstJob?.usedMode).toBe("credits");

		const second = await submit({ prompt: "The same lighthouse at dawn" });
		expect(second.status).toBe(402);
		const message = (await second.json()).error.message as string;
		expect(message).toContain("$1.80 available");
		expect(message).toContain("$3.20 reserved for videos still in progress");

		// Finalization moves the job onto a log row and releases its
		// reservation; the balance itself is settled by billing separately.
		setMockVideoStatus(firstJob!.upstreamId, "completed");
		await processPendingVideoJobs();

		const third = await submit({ prompt: "The lighthouse at noon" });
		expect(third.status).toBe(200);
	});

	test("reserves the maximum length for lip-sync video that follows its audio", async () => {
		vi.stubEnv("LLM_ATLASCLOUD_API_KEY", "atlascloud-test-token");
		vi.stubEnv("LLM_ATLASCLOUD_BASE_URL", harness.mockServerUrl);
		await harness.setOrganizationCredits("20.00");

		// 300s maximum × $0.088 at 480p, regardless of the requested 5s.
		const res = await submit({
			model: "atlascloud/veed-fabric-1-0",
			size: "854x480",
			seconds: 5,
			input_reference: { image_url: "data:image/png;base64,aGVsbG8=" },
			reference_audios: ["https://example.com/speech.mp3"],
		});
		expect(res.status).toBe(402);
		expect((await res.json()).error.message).toContain("estimated $26.40");
	});

	describe("end-user wallets", () => {
		beforeEach(async () => {
			vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
			await redisClient.del(walletHoldKey("wallet-id"), spendHoldKey("org-id"));
			await harness.setOrganizationCredits("100.00");
			await db
				.update(tables.project)
				.set({ endUserEnabled: true })
				.where(eq(tables.project.id, "project-id"));
			await db.insert(tables.endCustomer).values({
				id: "end-customer",
				organizationId: "org-id",
				projectId: "project-id",
				externalId: "external-user",
			});
			await db.insert(tables.apiKey).values({
				id: "wallet-key",
				...hashApiKeyForStorage("euck_wallet-key"),
				projectId: "project-id",
				description: "Embedded end user",
				keyType: "end_user_customer",
				createdBy: "user-id",
			});
		});

		const addWallet = async (balance: string) => {
			await db.insert(tables.wallet).values({
				id: "wallet-id",
				endCustomerId: "end-customer",
				organizationId: "org-id",
				projectId: "project-id",
				balance,
			});
			await db
				.update(tables.apiKey)
				.set({ endCustomerWalletId: "wallet-id" })
				.where(eq(tables.apiKey.id, "wallet-key"));
			await db.insert(tables.endUserSession).values({
				tokenHash: hashApiKeyForStorage("es_wallet-session").tokenHash,
				organizationId: "org-id",
				projectId: "project-id",
				endCustomerId: "end-customer",
				walletId: "wallet-id",
				createdBy: "user-id",
				expiresAt: new Date(Date.now() + 60_000),
			});
		};
		const session = { Authorization: "Bearer es_wallet-session" };

		test("rejects a job whose estimated cost exceeds the wallet balance", async () => {
			await addWallet("2.00");

			const res = await submit({}, session);
			expect(res.status).toBe(402);
			const message = (await res.json()).error.message as string;
			expect(message).toContain("estimated $3.20");
			expect(message).toContain("your wallet has $2.00 available");
			expect(await db.query.videoJob.findMany()).toHaveLength(0);
		});

		test("counts the wallet's own jobs until the wallet has paid", async () => {
			await addWallet("5.00");
			expect((await submit()).status).toBe(200);

			const first = await submit({}, session);
			expect(first.status).toBe(200);
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: (await first.json()).id } },
			});
			expect(job?.endCustomerWalletId).toBe("wallet-id");

			const second = await submit(
				{ prompt: "The lighthouse at dawn" },
				session,
			);
			expect(second.status).toBe(402);
			const message = (await second.json()).error.message as string;
			expect(message).toContain("$1.80 available");
			expect(message).toContain("$3.20 reserved for videos still in progress");

			setMockVideoStatus(job!.upstreamId, "completed");
			await processPendingVideoJobs();
			// Finished, but the wallet still holds its $5.
			const third = await submit({ prompt: "The lighthouse at noon" }, session);
			expect(third.status).toBe(402);
			expect((await third.json()).error.message).toContain(
				"your wallet has $1.80 available",
			);

			await batchProcessLogs();
			const fourth = await submit({ prompt: "The lighthouse at six" }, session);
			expect(fourth.status).toBe(402);
			expect((await fourth.json()).error.message).toContain(
				"your wallet has $1.80 available",
			);

			// A top-up counts at once.
			await db
				.update(tables.wallet)
				.set({ balance: "3.20" })
				.where(eq(tables.wallet.id, "wallet-id"));
			expect(
				(await submit({ prompt: "The lighthouse at nine" }, session)).status,
			).toBe(200);
		});

		const holds = async () => {
			const { balance: _, ...fields } = await redisClient.hgetall(
				walletHoldKey("wallet-id"),
			);
			return fields;
		};

		test("counts the running and unbilled requests of the wallet", async () => {
			await addWallet("5.00");
			const minute = Date.now() + 60_000;
			const chat = {
				running: `1000000|${minute}`,
				"log:a": `900000|${minute}`,
			};
			await redisClient.hset(walletHoldKey("wallet-id"), {
				...chat,
				balance: `5000000|${minute}|0`,
				expired: "5000000|1",
			});
			const refused = await submit({}, session);
			expect(refused.status).toBe(402);
			expect((await refused.json()).error.message).toContain(
				"your wallet has $3.10 available",
			);
			expect(Object.keys(await holds())).not.toContainEqual(
				expect.stringContaining("video:"),
			);

			await redisClient.hdel(walletHoldKey("wallet-id"), "log:a");
			expect((await submit({}, session)).status).toBe(200);
		});

		test("counts a video once that is billed during the check", async () => {
			await addWallet("6.50");
			const { id } = await (await submit({}, session)).json();
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: id } },
			});
			setMockVideoStatus(job!.upstreamId, "completed");
			await processPendingVideoJobs();

			let checking: Promise<Response> | undefined;
			await db.transaction(async (tx) => {
				// The check reads the videos and then waits here for the balance.
				await tx.execute(sql`LOCK TABLE wallet IN ACCESS EXCLUSIVE MODE`);
				checking = Promise.resolve(
					submit({ prompt: "The lighthouse" }, session),
				);
				await vi.waitFor(async () => {
					const waiting = await db.execute(
						sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
					);
					expect(waiting).toMatchObject({ rowCount: 1 });
				});
				// What the worker does when it bills the first video.
				await tx.update(tables.wallet).set({ balance: "3.30" });
				await tx.update(tables.videoJob).set({
					upstreamCreateResponse: sql`${tables.videoJob.upstreamCreateResponse} - ${VIDEO_WALLET_DEBIT_PENDING_KEY}::text`,
				});
			});
			const res = await checking;
			expect(res?.status, await res?.clone().text()).toBe(200);
		});

		test("holds a video of the wallet until it is billed", async () => {
			await addWallet("6.50");
			const { id } = await (await submit({}, session)).json();
			const [micros, expiresAt] = (await holds())[`video:${id}`].split("|");
			expect(Number(micros)).toBe(3_200_000);
			const left = Number(expiresAt) - Date.now();
			expect(left).toBeGreaterThan(115 * 60_000);
			expect(left).toBeLessThanOrEqual(120 * 60_000);

			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: id } },
			});
			// An estimate that differs from the cost.
			await redisClient.hset(walletHoldKey("wallet-id"), {
				[`video:${id}`]: `4000000|${expiresAt}`,
			});
			setMockVideoStatus(job!.upstreamId, "completed");
			await processPendingVideoJobs();
			expect(await holds()).toEqual({
				[`video:${id}`]: `3200000|${expiresAt}`,
			});
			// Its own hold and what the job still owes count once: $3.30 are left.
			const second = await submit({ prompt: "The lighthouse" }, session);
			expect(second.status).toBe(200);

			await batchProcessLogs();
			expect(Object.keys(await holds())).not.toContain(`video:${id}`);
		});

		test("holds no video for an organization without caps", async () => {
			vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "false");
			await addWallet("5.00");
			await redisClient.hset(walletHoldKey("wallet-id"), {
				running: `5000000|${Date.now() + 60_000}`,
			});
			expect((await submit({}, session)).status).toBe(200);
			expect(Object.keys(await holds())).toEqual(["running"]);
		});

		test("a failed job leaves the wallet's balance available", async () => {
			await addWallet("5.00");
			const first = await submit({}, session);
			const job = await db.query.videoJob.findFirst({
				where: { id: { eq: (await first.json()).id } },
			});
			expect(Object.keys(await holds())).toEqual([`video:${job!.id}`]);
			// The organization covers what the wallet does not have anymore.
			await changeWalletHolds(
				{ walletId: "wallet-id", organizationId: "org-id" },
				{ wallet: { balance: "1", updatedAt: new Date() } },
			);
			expect(await redisClient.hvals(spendHoldKey("org-id"))).toEqual([
				expect.stringMatching(/^2200000\|/),
			]);
			setMockVideoStatus(job!.upstreamId, "failed");
			await processPendingVideoJobs();
			expect(await holds()).toEqual({});
			expect(await redisClient.exists(spendHoldKey("org-id"))).toBe(0);
			await redisClient.del(walletHoldKey("wallet-id"));
			expect(
				(await submit({ prompt: "The lighthouse at noon" }, session)).status,
			).toBe(200);
		});

		// Each may see the other's estimate, so both can be refused.
		test("accepts at most one of two jobs submitted together", async () => {
			await addWallet("5.00");

			const responses = await Promise.all([
				submit({ prompt: "The lighthouse at dawn" }, session),
				submit({ prompt: "The lighthouse at noon" }, session),
			]);
			const accepted = responses.filter((res) => res.status === 200);
			expect(accepted.length).toBeLessThanOrEqual(1);
			expect(responses.filter((res) => res.status === 402)).toHaveLength(
				2 - accepted.length,
			);
			expect(await db.query.videoJob.findMany()).toHaveLength(accepted.length);
		});
	});

	test("counts submissions still between the gate and their job row", async () => {
		await harness.setOrganizationCredits("5.00");
		const inFlightKey = "video:submitting:org-id";
		await redisClient.del(inFlightKey);

		// Another request of this org has passed the gate but not inserted yet.
		await reserveVideoSubmission("org-id", 3.2);
		const blocked = await submit();
		expect(blocked.status).toBe(402);
		expect((await blocked.json()).error.message).toContain(
			"$3.20 reserved for videos still in progress",
		);
		// A rejected submission leaves only the other request's amount behind.
		expect(Number(await redisClient.get(inFlightKey))).toBeCloseTo(3.2);

		await releaseVideoSubmission("org-id", 3.2);
		const accepted = await submit();
		expect(accepted.status).toBe(200);
		// The job row now carries the reservation, so the in-flight amount is
		// released.
		expect(Number((await redisClient.get(inFlightKey)) ?? 0)).toBe(0);
	});
});
