import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import {
	createTestUser,
	deleteAll,
	holdWalletVideoForTests,
} from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

const PLATFORM_SECRET = "sk_test_platform";

interface SessionResponse {
	sessionToken: string;
	publishableKey: string | null;
	walletId: string;
	endCustomerId: string;
	expiresAt: string;
}

async function mintSession(
	customer: string | { externalId: string; email?: string; name?: string },
): Promise<SessionResponse> {
	const res = await app.request("/v1/sessions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${PLATFORM_SECRET}`,
		},
		body: JSON.stringify({ customer }),
	});

	expect(res.status).toBe(201);
	return (await res.json()) as SessionResponse;
}

describe("platform sessions", () => {
	beforeEach(async () => {
		await createTestUser();

		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
		});

		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId: "test-org-id",
			role: "owner",
		});

		await db.insert(tables.project).values({
			id: "test-project-id",
			name: "Test Project",
			organizationId: "test-org-id",
			endUserEnabled: true,
		});

		await db.insert(tables.apiKey).values({
			id: "test-platform-secret-key-id",
			...hashApiKeyForStorage(PLATFORM_SECRET),
			projectId: "test-project-id",
			description: "Platform secret",
			keyType: "platform_secret",
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("reuses one hidden aggregate API key per end customer", async () => {
		const firstSession = await mintSession("customer-a");
		const secondSession = await mintSession("customer-a");

		expect(secondSession.walletId).toBe(firstSession.walletId);
		expect(secondSession.endCustomerId).toBe(firstSession.endCustomerId);

		const aggregateKeys = await db.query.apiKey.findMany({
			where: {
				projectId: { eq: "test-project-id" },
				keyType: { eq: "end_user_customer" },
			},
		});
		expect(aggregateKeys).toHaveLength(1);
		expect(aggregateKeys[0].description).toBe("Embedded end-user: customer-a");
		expect(aggregateKeys[0].endCustomerWalletId).toBe(firstSession.walletId);
		expect(aggregateKeys[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
		expect(aggregateKeys[0].tokenMasked).toMatch(/^euck_/);

		const sessions = await db.query.endUserSession.findMany({
			where: {
				endCustomerId: { eq: firstSession.endCustomerId },
			},
		});
		expect(sessions).toHaveLength(2);
		for (const session of sessions) {
			expect(session.tokenHash).toMatch(/^[0-9a-f]{64}$/);
		}
	});

	test("backfills the end customer email on a later session", async () => {
		// Without this an integration that starts with a bare externalId can never
		// acquire an address, and we can never send the payer a receipt.
		const first = await mintSession("customer-a");
		let endCustomer = await db.query.endCustomer.findFirst({
			where: { id: { eq: first.endCustomerId } },
		});
		expect(endCustomer?.email).toBeNull();

		await mintSession({
			externalId: "customer-a",
			email: "ada@acme.test",
			name: "Ada Lovelace",
		});

		endCustomer = await db.query.endCustomer.findFirst({
			where: { id: { eq: first.endCustomerId } },
		});
		expect(endCustomer?.email).toBe("ada@acme.test");
		expect(endCustomer?.name).toBe("Ada Lovelace");
	});

	test("leaves a stored email alone when a later session omits it", async () => {
		const first = await mintSession({
			externalId: "customer-b",
			email: "ada@acme.test",
		});

		await mintSession("customer-b");

		const endCustomer = await db.query.endCustomer.findFirst({
			where: { id: { eq: first.endCustomerId } },
		});
		expect(endCustomer?.email).toBe("ada@acme.test");
	});

	test("stores session tokens hash-only and authenticates the returned token", async () => {
		const session = await mintSession("customer-a");
		const stored = await db.query.endUserSession.findFirst({
			where: { walletId: { eq: session.walletId } },
		});

		expect(stored?.tokenHash).toBe(getApiKeyFingerprint(session.sessionToken));

		const balance = await app.request("/v1/wallet/balance", {
			headers: { Authorization: `Bearer ${session.sessionToken}` },
		});
		expect(balance.status).toBe(200);
	});

	test("refreshes to another hash-only token and rejects the old token", async () => {
		const session = await mintSession("customer-a");
		const original = await db.query.endUserSession.findFirst({
			where: { tokenHash: { eq: getApiKeyFingerprint(session.sessionToken) } },
		});
		const refresh = await app.request("/v1/sessions/refresh", {
			method: "POST",
			headers: { Authorization: `Bearer ${session.sessionToken}` },
		});
		expect(refresh.status).toBe(200);
		const refreshed = (await refresh.json()) as {
			sessionToken: string;
			walletId: string;
			expiresAt: string;
		};

		// The token rotates on the same row, so usage booked for requests made
		// with the old token still counts against the session's spend cap.
		const sessions = await db.query.endUserSession.findMany({
			where: { walletId: { eq: session.walletId } },
		});
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			id: original?.id,
			status: "active",
			tokenHash: getApiKeyFingerprint(refreshed.sessionToken),
		});

		const oldToken = await app.request("/v1/wallet/balance", {
			headers: { Authorization: `Bearer ${session.sessionToken}` },
		});
		expect(oldToken.status).toBe(401);

		const newToken = await app.request("/v1/wallet/balance", {
			headers: { Authorization: `Bearer ${refreshed.sessionToken}` },
		});
		expect(newToken.status).toBe(200);
	});

	test("rotates a token into exactly one successor", async () => {
		const session = await mintSession("customer-race");
		const responses = await Promise.all(
			Array.from(
				{ length: 4 },
				async () =>
					await app.request("/v1/sessions/refresh", {
						method: "POST",
						headers: { Authorization: `Bearer ${session.sessionToken}` },
					}),
			),
		);
		expect(responses.filter((res) => res.status === 200)).toHaveLength(1);

		const active = await db.query.endUserSession.findMany({
			where: {
				walletId: { eq: session.walletId },
				status: { eq: "active" },
			},
		});
		expect(active).toHaveLength(1);
	});

	test("disabling end-user sessions revokes outstanding tokens", async () => {
		const session = await mintSession("disabled-customer");
		await db
			.update(tables.project)
			.set({ endUserEnabled: false })
			.where(eq(tables.project.id, "test-project-id"));
		const headers = { Authorization: `Bearer ${session.sessionToken}` };

		const refresh = await app.request("/v1/sessions/refresh", {
			method: "POST",
			headers,
		});
		expect(refresh.status).toBe(401);
		const balance = await app.request("/v1/wallet/balance", { headers });
		expect(balance.status).toBe(401);
	});

	test("returns the intentionally public publishable key", async () => {
		await db.insert(tables.apiKey).values({
			id: "test-platform-publishable-key-id",
			tokenHash: null,
			tokenMasked: "pk_test_public",
			projectId: "test-project-id",
			description: "Platform publishable",
			keyType: "platform_publishable",
			createdBy: "test-user-id",
		});

		const session = await mintSession("customer-a");
		expect(session.publishableKey).toBe("pk_test_public");
	});

	test("creates distinct hidden aggregate API keys for different end customers", async () => {
		const firstSession = await mintSession("customer-a");
		const secondSession = await mintSession("customer-b");

		expect(secondSession.walletId).not.toBe(firstSession.walletId);
		expect(secondSession.endCustomerId).not.toBe(firstSession.endCustomerId);

		const aggregateKeys = await db.query.apiKey.findMany({
			where: {
				projectId: { eq: "test-project-id" },
				keyType: { eq: "end_user_customer" },
			},
		});

		expect(aggregateKeys).toHaveLength(2);
		expect(aggregateKeys.map((key) => key.endCustomerWalletId).sort()).toEqual(
			[firstSession.walletId, secondSession.walletId].sort(),
		);
		expect(aggregateKeys.map((key) => key.description).sort()).toEqual([
			"Embedded end-user: customer-a",
			"Embedded end-user: customer-b",
		]);
	});

	test("test-mode secret keys mint test-mode sessions and wallets", async () => {
		const session = await mintSession("customer-a");

		expect(session.sessionToken.startsWith("es_test_")).toBe(true);

		const wallet = await db.query.wallet.findFirst({
			where: { id: { eq: session.walletId } },
		});
		expect(wallet?.mode).toBe("test");

		const endCustomer = await db.query.endCustomer.findFirst({
			where: { id: { eq: session.endCustomerId } },
		});
		expect(endCustomer?.mode).toBe("test");
	});

	test("live and test keys give the same externalId independent wallets", async () => {
		await db.insert(tables.apiKey).values({
			id: "test-live-platform-key-id",
			...hashApiKeyForStorage("sk_live_platform"),
			projectId: "test-project-id",
			description: "Live platform secret",
			keyType: "platform_secret",
			createdBy: "test-user-id",
		});

		const testSession = await mintSession("shared-customer");

		const liveRes = await app.request("/v1/sessions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sk_live_platform",
			},
			body: JSON.stringify({ customer: "shared-customer" }),
		});
		expect(liveRes.status).toBe(201);
		const liveSession = (await liveRes.json()) as SessionResponse;

		expect(liveSession.sessionToken.startsWith("es_test_")).toBe(false);
		expect(liveSession.walletId).not.toBe(testSession.walletId);
		expect(liveSession.endCustomerId).not.toBe(testSession.endCustomerId);

		const liveWallet = await db.query.wallet.findFirst({
			where: { id: { eq: liveSession.walletId } },
		});
		expect(liveWallet?.mode).toBe("live");
	});

	async function createLiveKey() {
		await db.insert(tables.apiKey).values({
			id: "test-live-platform-key-id",
			...hashApiKeyForStorage("sk_live_platform"),
			projectId: "test-project-id",
			description: "Live platform secret",
			keyType: "platform_secret",
			createdBy: "test-user-id",
		});
	}

	test("a test key cannot read or credit a live wallet (cross-mode)", async () => {
		await createLiveKey();

		const liveRes = await app.request("/v1/sessions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sk_live_platform",
			},
			body: JSON.stringify({ customer: "live-customer" }),
		});
		expect(liveRes.status).toBe(201);
		const liveSession = (await liveRes.json()) as SessionResponse;

		// PLATFORM_SECRET is a test key; the wallet belongs to a live customer.
		const retrieve = await app.request(`/v1/wallets/${liveSession.walletId}`, {
			headers: { Authorization: `Bearer ${PLATFORM_SECRET}` },
		});
		expect(retrieve.status).toBe(404);

		const credit = await app.request(
			`/v1/wallets/${liveSession.walletId}/credit`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${PLATFORM_SECRET}`,
				},
				body: JSON.stringify({ amount: 5 }),
			},
		);
		expect(credit.status).toBe(404);

		const liveWallet = await db.query.wallet.findFirst({
			where: { id: { eq: liveSession.walletId } },
		});
		expect(liveWallet?.balance).toBe("0");
	});

	test("live wallet grants are funded from organization credits", async () => {
		await createLiveKey();
		const res = await app.request("/v1/sessions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sk_live_platform",
			},
			body: JSON.stringify({ customer: "live-grant-customer" }),
		});
		expect(res.status).toBe(201);
		const { walletId } = (await res.json()) as SessionResponse;

		function grant(amount: number) {
			return app.request(`/v1/wallets/${walletId}/credit`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer sk_live_platform",
				},
				body: JSON.stringify({ amount }),
			});
		}
		async function balances() {
			const org = await db.query.organization.findFirst({
				where: { id: { eq: "test-org-id" } },
			});
			const wallet = await db.query.wallet.findFirst({
				where: { id: { eq: walletId } },
			});
			return { org: Number(org?.credits), wallet: Number(wallet?.balance) };
		}

		expect((await grant(5)).status).toBe(402);
		expect(await balances()).toEqual({ org: 0, wallet: 0 });

		await db
			.update(tables.organization)
			.set({ credits: "10" })
			.where(eq(tables.organization.id, "test-org-id"));
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		const orgPart = await holdWalletVideoForTests("test-org-id", walletId);
		expect((await grant(5)).status).toBe(200);
		expect(await balances()).toEqual({ org: 5, wallet: 5 });
		await vi.waitFor(async () => expect(await orgPart()).toBe(15));
		// Without caps nothing is written.
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "false");
		expect((await grant(5)).status).toBe(200);
		expect(await orgPart()).toBe(15);

		// Redis does not answer any more; the grant does, and is paid once.
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		await db
			.update(tables.organization)
			.set({ credits: "10" })
			.where(eq(tables.organization.id, "test-org-id"));
		const redis = vi
			.spyOn(redisClient, "sendCommand")
			.mockReturnValue(new Promise(() => undefined));
		expect((await grant(5)).status).toBe(200);
		expect(await balances()).toEqual({ org: 5, wallet: 15 });
		await vi.waitFor(() => expect(redis).toHaveBeenCalled());
	});

	test("live wallet grants reject keys created by a project admin", async () => {
		await db.insert(tables.user).values({
			id: "project-admin-user-id",
			name: "Project Admin",
			email: "project-admin@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "project-admin-user-id",
			organizationId: "test-org-id",
			role: "project_admin",
		});
		await db.insert(tables.apiKey).values({
			id: "project-admin-live-key-id",
			...hashApiKeyForStorage("sk_live_project_admin"),
			projectId: "test-project-id",
			description: "Live platform secret",
			keyType: "platform_secret",
			createdBy: "project-admin-user-id",
		});
		await db
			.update(tables.organization)
			.set({ credits: "10" })
			.where(eq(tables.organization.id, "test-org-id"));
		const session = await app.request("/v1/sessions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sk_live_project_admin",
			},
			body: JSON.stringify({ customer: "project-admin-customer" }),
		});
		expect(session.status).toBe(201);
		const { walletId } = (await session.json()) as SessionResponse;

		const grant = await app.request(`/v1/wallets/${walletId}/credit`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sk_live_project_admin",
			},
			body: JSON.stringify({ amount: 5 }),
		});
		expect(grant.status).toBe(403);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(Number(org?.credits)).toBe(10);
	});

	test("Connect routes reject live keys created by a project admin", async () => {
		await db.insert(tables.user).values({
			id: "project-admin-user-id",
			name: "Project Admin",
			email: "project-admin@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "project-admin-user-id",
			organizationId: "test-org-id",
			role: "project_admin",
		});
		await db.insert(tables.apiKey).values({
			id: "project-admin-live-key-id",
			...hashApiKeyForStorage("sk_live_project_admin"),
			projectId: "test-project-id",
			description: "Live platform secret",
			keyType: "platform_secret",
			createdBy: "project-admin-user-id",
		});

		const onboard = await app.request("/v1/connect/onboard", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer sk_live_project_admin",
			},
			body: JSON.stringify({
				refreshUrl: "https://example.com/refresh",
				returnUrl: "https://example.com/return",
			}),
		});
		expect(onboard.status).toBe(403);
		const payouts = await app.request("/v1/connect/payouts", {
			method: "POST",
			headers: { Authorization: "Bearer sk_live_project_admin" },
		});
		expect(payouts.status).toBe(403);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(org?.stripeConnectAccountId).toBeNull();
	});

	test("test keys are rejected from Connect routes", async () => {
		const res = await app.request("/v1/connect/status", {
			headers: { Authorization: `Bearer ${PLATFORM_SECRET}` },
		});
		expect(res.status).toBe(403);
	});

	test("test keys are rejected from webhook-endpoint management", async () => {
		const res = await app.request("/v1/webhooks", {
			headers: { Authorization: `Bearer ${PLATFORM_SECRET}` },
		});
		expect(res.status).toBe(403);
	});
});
