import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import {
	createUnverifiedUser,
	expectRefused,
	MONTH_MS,
	openSession,
	send,
} from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";
import { ENTERPRISE_FEATURES } from "@llmgateway/shared/enterprise-features";
import {
	analyzeConversation,
	captureSharedSessionTurn,
	createSharedSessionRequest,
	sharedSessionId,
} from "@llmgateway/shared-sessions";

vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.STRIPE_SECRET_KEY ??= "sk_test_mock";
});

const stripe = vi.hoisted(() => ({
	subscriptions: { retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn() },
	invoices: { list: vi.fn() },
	customers: { update: vi.fn() },
	paymentMethods: { retrieve: vi.fn(), list: vi.fn(), detach: vi.fn() },
}));

vi.mock("stripe", () => ({
	default: function MockStripe() {
		return stripe;
	},
}));

const me = "unverified";
const email = "unverified@example.com";
// The cancel handlers wait for Stripe's webhook before they answer.
const CANCEL_TIMEOUT = 15_000;

let headers: { Cookie: string };

const act = async (method: string, path: string, body?: unknown) =>
	await send(method, path, body, headers);

async function expectOk(response: Response) {
	expect(response.status, await response.clone().text()).toBe(200);
}

const organization = async (id = "org") =>
	(await db.query.organization.findFirst({ where: { id: { eq: id } } }))!;

/**
 * What stops a charge or a leak has to work for an account that is held back.
 * Every test reaches the effect: Stripe, the row, or the stored session.
 */
describe("an unverified account can still stop", () => {
	beforeEach(async () => {
		await deleteAll();
		vi.clearAllMocks();
		stripe.subscriptions.retrieve.mockResolvedValue({
			id: "sub",
			status: "active",
		});
		stripe.subscriptions.update.mockResolvedValue({
			id: "sub",
			status: "active",
			cancel_at_period_end: true,
		});
		stripe.invoices.list.mockResolvedValue({ data: [], has_more: false });
		stripe.paymentMethods.retrieve.mockResolvedValue({ card: { last4: "1" } });
		await createUnverifiedUser(me, email);
		headers = (await openSession(email)).cookie;
		await db.insert(tables.organization).values({
			id: "org",
			name: "Organization",
			billingEmail: email,
			plan: "enterprise",
			enterpriseFeatures: [...ENTERPRISE_FEATURES],
			dataStreamsEnabled: true,
			stripeCustomerId: "cus",
			stripeSubscriptionId: "sub",
			autoTopUpEnabled: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: me,
			organizationId: "org",
			role: "owner",
		});
		await db.insert(tables.project).values({
			id: "project",
			name: "Project",
			organizationId: "org",
		});
		await setSignInProtection({ unverifiedActions: "all" });
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function addPlan(kind: "devpass" | "chat") {
		await db.insert(tables.organization).values({
			id: kind,
			name: kind,
			billingEmail: email,
			kind,
			stripeCustomerId: "cus_plan",
			...(kind === "devpass"
				? {
						devPlan: "pro",
						devPlanStripeSubscriptionId: "sub",
						devPlanPaygEnabled: true,
						autoTopUpEnabled: true,
					}
				: { chatPlan: "pro", chatPlanStripeSubscriptionId: "sub" }),
		});
		await db.insert(tables.userOrganization).values({
			userId: me,
			organizationId: kind,
			role: "owner",
		});
	}

	describe("a charge:", () => {
		test.each([
			["/subscriptions/cancel-pro-subscription?organizationId=org", undefined],
			["/dev-plans/cancel", "devpass"],
			["/chat-plans/cancel", "chat"],
		] as const)(
			"%s cancels at Stripe",
			async (path, plan) => {
				if (plan) {
					await addPlan(plan);
				}
				await expectOk(await act("POST", path, {}));
				expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub", {
					cancel_at_period_end: true,
				});
			},
			CANCEL_TIMEOUT,
		);

		test("removes a saved card, also behind a DevPass", async () => {
			await db.insert(tables.paymentMethod).values({
				id: "card",
				stripePaymentMethodId: "pm_org",
				organizationId: "org",
				type: "card",
				isDefault: true,
			});
			await expectOk(
				await act(
					"DELETE",
					"/payments/payment-methods/card?organizationId=org",
				),
			);
			expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_org");
			expect(await db.query.paymentMethod.findFirst()).toBeUndefined();

			await addPlan("devpass");
			stripe.subscriptions.retrieve.mockResolvedValue({
				id: "sub",
				status: "active",
				cancel_at_period_end: true,
				customer: "cus_plan",
				default_payment_method: null,
			});
			stripe.paymentMethods.list.mockResolvedValue({
				data: [
					{ id: "pm_devpass", customer: "cus_plan", card: { last4: "2" } },
				],
				has_more: false,
			});
			await expectOk(await act("DELETE", "/dev-plans/payment-method"));
			expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_devpass");
		});

		test("switches automatic top-up off, but not on, and changes nothing along with it", async () => {
			await expectOk(
				await act("PATCH", "/orgs/org", {
					autoTopUpEnabled: false,
					autoTopUpThreshold: 10,
					autoTopUpAmount: 10,
				}),
			);
			expect((await organization()).autoTopUpEnabled).toBe(false);
			for (const body of [
				{ autoTopUpEnabled: true },
				{ autoTopUpAmount: 500 },
				{ autoTopUpEnabled: false, name: "Renamed" },
			]) {
				await expectRefused(await act("PATCH", "/orgs/org", body));
			}
			expect(await organization()).toMatchObject({
				name: "Organization",
				autoTopUpEnabled: false,
			});
		});

		test("switches DevPass overflow and auto-reload off, but not on", async () => {
			await addPlan("devpass");
			await expectOk(
				await act("PATCH", "/dev-plans/settings", {
					autoTopUpEnabled: false,
				}),
			);
			expect(await organization("devpass")).toMatchObject({
				autoTopUpEnabled: false,
				devPlanPaygEnabled: true,
			});
			await expectOk(
				await act("PATCH", "/dev-plans/settings", {
					devPlanPaygEnabled: false,
				}),
			);
			expect((await organization("devpass")).devPlanPaygEnabled).toBe(false);
			for (const body of [
				{ devPlanPaygEnabled: true },
				{ devPlanPaygEnabled: false, autoTopUpEnabled: true },
				{ devPlanPaygEnabled: false, devPlanServiceTier: "flex" },
			]) {
				await expectRefused(await act("PATCH", "/dev-plans/settings", body));
			}
		});
	});

	describe("a leaked key:", () => {
		beforeEach(async () => {
			await db.insert(tables.apiKey).values(
				["one", "two", "three", "four"].map((id) => ({
					id,
					...hashApiKeyForStorage(`token-${id}`),
					projectId: "project",
					description: id,
					createdBy: me,
				})),
			);
			await db.insert(tables.apiKey).values({
				id: "platform",
				...hashApiKeyForStorage("sk_leaked"),
				projectId: "project",
				description: "Platform",
				keyType: "platform_secret",
				createdBy: me,
			});
			await db.insert(tables.providerKey).values(
				["openai", "anthropic"].map((provider) => ({
					id: provider,
					...encryptProviderKeyForStorage(`key-${provider}`, provider, "org"),
					provider,
					organizationId: "org",
				})),
			);
			await db.insert(tables.masterKey).values(
				["master-one", "master-two"].map((id) => ({
					id,
					tokenHash: getApiKeyFingerprint(id),
					maskedToken: "mk-****",
					description: id,
					organizationId: "org",
					createdBy: me,
				})),
			);
		});

		const statusOf = async (id: string) =>
			(await db.query.apiKey.findFirst({ where: { id: { eq: id } } }))!.status;

		test("deletes and deactivates API keys, one by one and in bulk", async () => {
			await expectOk(await act("DELETE", "/keys/api/one"));
			await expectOk(
				await act("PATCH", "/keys/api/two", { status: "inactive" }),
			);
			await expectOk(
				await act("POST", "/keys/api/bulk", {
					action: "deactivate",
					ids: ["three"],
				}),
			);
			await expectOk(
				await act("POST", "/keys/api/bulk", {
					action: "delete",
					ids: ["four"],
				}),
			);
			await expectOk(await act("DELETE", "/keys/platform/platform"));
			expect(
				await Promise.all(
					["one", "two", "three", "four", "platform"].map(statusOf),
				),
			).toEqual(["deleted", "inactive", "inactive", "deleted", "deleted"]);
			await expectRefused(
				await act("PATCH", "/keys/api/two", { status: "active" }),
			);
			await expectRefused(
				await act("POST", "/keys/api/bulk", {
					action: "activate",
					ids: ["three"],
				}),
			);
			expect(await statusOf("two")).toBe("inactive");
		});

		test("deletes and deactivates provider and master keys", async () => {
			const providerStatus = async (id: string) =>
				(await db.query.providerKey.findFirst({ where: { id: { eq: id } } }))!
					.status;
			await expectOk(await act("DELETE", "/keys/provider/openai"));
			await expectOk(
				await act("PATCH", "/keys/provider/anthropic", { status: "inactive" }),
			);
			expect(await providerStatus("openai")).toBe("pending_deletion");
			expect(await providerStatus("anthropic")).toBe("inactive");
			await expectRefused(
				await act("PATCH", "/keys/provider/anthropic", { status: "active" }),
			);

			const masterStatus = async (id: string) =>
				(await db.query.masterKey.findFirst({ where: { id: { eq: id } } }))
					?.status;
			await expectOk(await act("DELETE", "/master-keys/master-one"));
			await expectOk(
				await act("PATCH", "/master-keys/master-two", { status: "inactive" }),
			);
			expect(await masterStatus("master-one")).not.toBe("active");
			expect(await masterStatus("master-two")).toBe("inactive");
		});

		test("revokes the SCIM token", async () => {
			await db.insert(tables.scimToken).values({
				id: "scim",
				tokenHash: "scim-hash",
				maskedToken: "scim_****",
				organizationId: "org",
				createdBy: me,
			});
			await expectOk(await act("DELETE", "/sso/scim?organizationId=org"));
			expect((await db.query.scimToken.findFirst())!.status).toBe("deleted");
		});

		test("takes back a provider key filed for an Airside carrier", async () => {
			await db.insert(tables.providerCompany).values({
				id: "company",
				name: "Carrier",
			});
			await db.insert(tables.providerCompanyMember).values({
				providerCompanyId: "company",
				userId: me,
				role: "owner",
			});
			await db.insert(tables.providerKey).values(
				["active", "pending"].map((kind) => ({
					id: `carrier-${kind}`,
					...encryptProviderKeyForStorage(kind, `carrier-${kind}`, null),
					provider: "carrier",
					managed: true,
					carrierSubmitted: true,
					status:
						kind === "active" ? ("active" as const) : ("inactive" as const),
				})),
			);
			await db.insert(tables.providerClaim).values({
				id: "claim",
				providerCompanyId: "company",
				providerId: "carrier",
				kind: "custom",
				status: "active",
				claimedBy: me,
				matchedDomain: "example.com",
				providerKeyId: "carrier-active",
				pendingProviderKeyId: "carrier-pending",
			});
			await expectOk(await act("DELETE", "/airside/claims/claim/provider-key"));
			expect(await db.query.providerClaim.findFirst()).toMatchObject({
				providerKeyId: "carrier-active",
				pendingProviderKeyId: null,
			});
		});
	});

	describe("a leak of data:", () => {
		async function addShare(id: string, organizationId: string | null) {
			await db.insert(tables.chatShare).values({
				id,
				chatId: "chat",
				organizationId,
				userId: me,
				title: "Shared",
				model: "auto",
				messages: [],
			});
		}

		test("closes public and organization shares of a chat", async () => {
			await db.insert(tables.chat).values({
				id: "chat",
				title: "Chat",
				userId: me,
				model: "auto",
			});
			await addShare("public-share", null);
			await addShare("org-share", "org");
			await expectOk(await act("DELETE", "/chats/chat/share"));
			await expectOk(await act("DELETE", "/chats/org-share/org-share"));
			const shares = await db.query.chatShare.findMany();
			expect(shares).toHaveLength(2);
			expect(shares.every(({ deletedAt }) => deletedAt)).toBe(true);
		});

		test("disconnects a connector", async () => {
			await db.insert(tables.loungeConnection).values({
				userId: me,
				connectorId: "github",
				credentials: "sealed",
			});
			await expectOk(await act("DELETE", "/connectors/github"));
			expect(await db.query.loungeConnection.findFirst()).toBeUndefined();
		});

		test("removes a data stream", async () => {
			await db.insert(tables.dataStream).values({
				id: "stream",
				organizationId: "org",
				name: "Stream",
				source: "audit_logs",
				destination: "webhook",
			});
			await expectOk(await act("DELETE", "/data-streams/stream"));
			expect(await db.query.dataStream.findFirst()).toBeUndefined();
		});

		test("withdraws a team invite", async () => {
			await db.insert(tables.organizationInvite).values({
				id: "invite",
				organizationId: "org",
				email: "mistake@example.com",
				role: "admin",
				expiresAt: new Date(Date.now() + MONTH_MS),
			});
			await expectOk(await act("DELETE", "/team/org/invites/invite"));
			expect((await db.query.organizationInvite.findFirst())!.status).toBe(
				"revoked",
			);
		});

		test("takes a public profile down, but does not publish one", async () => {
			await db
				.update(tables.user)
				.set({ username: "someone", profilePublic: true })
				.where(eq(tables.user.id, me));
			await expectOk(await act("PATCH", "/user/me", { profilePublic: false }));
			const user = async () => (await db.query.user.findFirst())!.profilePublic;
			expect(await user()).toBe(false);
			await expectRefused(
				await act("PATCH", "/user/me", { profilePublic: true }),
			);
			expect(await user()).toBe(false);
		});

		test("hides the profile picture, but does not show it again", async () => {
			const hidden = async () =>
				(await db.query.user.findFirst())!.profileHidePicture;
			await expectOk(
				await act("PATCH", "/user/me", { profileHidePicture: true }),
			);
			expect(await hidden()).toBe(true);
			await expectRefused(
				await act("PATCH", "/user/me", { profileHidePicture: false }),
			);
			expect(await hidden()).toBe(true);
		});

		test("deletes shared coding sessions and switches sharing off", async () => {
			const config = {
				enabled: true,
				scope: "project" as const,
				injectContext: true,
				retentionDays: 30,
			};
			await db
				.update(tables.project)
				.set({ sharedSessions: config })
				.where(eq(tables.project.id, "project"));
			const capture = async (id: string) => {
				await captureSharedSessionTurn(
					createSharedSessionRequest({
						projectId: "project",
						ownerId: me,
						apiKeyId: "one",
						sessionId: id,
						agent: "codex",
						config,
						snapshot: analyzeConversation([{ role: "user", content: id }])!,
					}),
					{
						model: "auto",
						content: "Answer",
						toolCalls: null,
						completed: true,
					},
				);
				return sharedSessionId(me, id);
			};
			const stored = async () =>
				(await storageRedisClient.keys("shared_sessions:*")).length;
			try {
				const first = await capture("first");
				await capture("second");
				const before = await stored();
				await expectOk(
					await act("DELETE", `/projects/project/shared-sessions/${first}`),
				);
				expect(await stored()).toBeLessThan(before);
				const all = await act("DELETE", "/projects/project/shared-sessions");
				expect(await all.json()).toEqual({ deleted: 1 });
				await expectRefused(
					await act(
						"PUT",
						"/projects/project/shared-sessions/settings",
						config,
					),
				);
				await expectOk(
					await act("PUT", "/projects/project/shared-sessions/settings", {
						...config,
						enabled: false,
					}),
				);
				expect(
					(await db.query.project.findFirst({ where: { id: "project" } }))!
						.sharedSessions?.enabled,
				).toBeFalsy();
			} finally {
				const keys = await storageRedisClient.keys("shared_sessions:*");
				if (keys.length) {
					await storageRedisClient.del(...keys);
				}
			}
		});
	});
});
