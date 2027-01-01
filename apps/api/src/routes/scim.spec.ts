import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import {
	EnterpriseSeatLimitError,
	withEnterpriseSeatForOrganization,
} from "@/lib/enterprise-seats.js";
import { recomputeUserRole } from "@/lib/sso-roles.js";
import { posthog } from "@/posthog.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

import type * as EnterpriseSeats from "@/lib/enterprise-seats.js";
import type * as SsoRoles from "@/lib/sso-roles.js";

vi.mock("@/lib/sso-roles.js", async (importOriginal) => {
	const actual = await importOriginal<typeof SsoRoles>();
	return {
		...actual,
		recomputeUserRole: vi.fn(actual.recomputeUserRole),
	};
});

vi.mock("@/lib/enterprise-seats.js", async (importOriginal) => {
	const actual = await importOriginal<typeof EnterpriseSeats>();
	return {
		...actual,
		withEnterpriseSeatForOrganization: vi.fn(
			actual.withEnterpriseSeatForOrganization,
		),
	};
});

const SCIM_TOKEN = "scim_test_token_abcdef0123456789";
const ORG_ID = "scim-test-org";
const ORIGINAL_HASH_SECRET = process.env.GATEWAY_API_KEY_HASH_SECRET;

function setHashSecret(value: string | undefined) {
	if (value === undefined) {
		delete process.env.GATEWAY_API_KEY_HASH_SECRET;
	} else {
		process.env.GATEWAY_API_KEY_HASH_SECRET = value;
	}
}

function scimHeaders(extra: Record<string, string> = {}) {
	return {
		Authorization: `Bearer ${SCIM_TOKEN}`,
		"Content-Type": "application/scim+json",
		...extra,
	};
}

describe("scim audit logging", () => {
	let sessionCookie: string;

	beforeEach(async () => {
		// createTestUser seeds `test-user-id`; it is the SCIM token's creator and
		// therefore the audit-log actor for IdP-initiated syncs.
		sessionCookie = await createTestUser();

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "SCIM Org",
			billingEmail: "scim@example.com",
			plan: "enterprise",
			autoTopUpEnabled: false,
			autoTopUpThreshold: "10",
			autoTopUpAmount: "10",
		});

		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});

		await db.insert(tables.scimToken).values({
			tokenHash: getApiKeyFingerprint(SCIM_TOKEN),
			maskedToken: "scim_test...6789",
			organizationId: ORG_ID,
			createdBy: "test-user-id",
		});

		// The org's verified SSO domain: SCIM only vouches for emails on it.
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "example.com",
			providerId: "scim-test-sso",
			organizationId: ORG_ID,
			enforced: false,
			domainVerified: true,
		});
	});

	afterEach(async () => {
		setHashSecret(ORIGINAL_HASH_SECRET);
		await deleteAll();
	});

	async function provisionUser(email: string): Promise<string> {
		const response = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: email,
				emails: [{ value: email, primary: true }],
				active: true,
			}),
		});
		expect(response.status).toBe(201);
		return ((await response.json()) as { id: string }).id;
	}

	async function createTeamMapping(
		groupName: string,
		teamId: string,
		teamName = teamId,
	): Promise<void> {
		await db.insert(tables.organizationTeam).values({
			id: teamId,
			organizationId: ORG_ID,
			name: teamName,
		});
		await db.insert(tables.ssoTeamMapping).values({
			organizationId: ORG_ID,
			groupName,
			teamId,
		});
	}

	async function getMembership(userId: string) {
		return await db.query.userOrganization.findFirst({
			where: { userId: { eq: userId }, organizationId: { eq: ORG_ID } },
			columns: {
				id: true,
				role: true,
				roleAssignmentSource: true,
				teamId: true,
				teamAssignmentSource: true,
			},
		});
	}

	test("authenticates tokens hashed with a retained secret", async () => {
		setHashSecret("retained-secret");
		const retainedHash = getApiKeyFingerprint(SCIM_TOKEN);
		setHashSecret("current-secret,retained-secret");
		const token = await db.query.scimToken.findFirst({
			where: { organizationId: { eq: ORG_ID } },
		});
		if (!token) {
			throw new Error("SCIM token was not created");
		}
		await db
			.update(tables.scimToken)
			.set({ tokenHash: retainedHash })
			.where(eq(tables.scimToken.id, token.id));

		const response = await app.request("/scim/v2/Users", {
			headers: scimHeaders(),
		});
		expect(response.status).toBe(200);
	});

	test("POST /Users logs scim.user.provision", async () => {
		const response = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "jane@example.com",
				externalId: "ext-jane",
				name: { givenName: "Jane", familyName: "Doe" },
				emails: [{ value: "jane@example.com", primary: true }],
				active: true,
			}),
		});

		expect(response.status).toBe(201);

		const logs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.user.provision" },
			},
		});

		expect(logs).toHaveLength(1);
		expect(logs[0]?.userId).toBe("test-user-id");
		expect(logs[0]?.resourceType).toBe("scim_user");
		expect(logs[0]?.metadata?.source).toBe("scim");
		expect(logs[0]?.metadata?.actorType).toBe("system");
		expect(logs[0]?.metadata?.targetUserEmail).toBe("jane@example.com");
	});

	test("POST /Users reports account_created only for a new user", async () => {
		const capture = vi.spyOn(posthog, "capture");
		const provision = (email: string) =>
			app.request("/scim/v2/Users", {
				method: "POST",
				headers: scimHeaders(),
				body: JSON.stringify({
					userName: email,
					emails: [{ value: email, primary: true }],
					active: true,
				}),
			});
		try {
			await db.insert(tables.user).values({
				id: "existing-user-id",
				email: "existing@example.com",
				name: "Existing",
			});
			expect((await provision("existing@example.com")).status).toBe(201);
			const created = await provision("new@example.com");
			expect(created.status).toBe(201);
			const { id } = (await created.json()) as { id: string };

			expect(capture.mock.calls.map(([message]) => message)).toEqual([
				{
					distinctId: id,
					event: "account_created",
					properties: { method: "scim", app: "unknown" },
				},
			]);
		} finally {
			capture.mockRestore();
		}
	});

	test("POST /Users leaves an admin-allowlisted address unverified without DNS proof", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "staff@example.com");
		try {
			const created = await app.request("/scim/v2/Users", {
				method: "POST",
				headers: scimHeaders(),
				body: JSON.stringify({
					userName: "staff@example.com",
					emails: [{ value: "staff@example.com", primary: true }],
					active: true,
				}),
			});
			expect(created.status).toBe(201);
			const user = await db.query.user.findFirst({
				where: { email: { eq: "staff@example.com" } },
			});
			expect(user?.emailVerified).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("POST /Users creates the user without an account row", async () => {
		const created = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "eve@example.com",
				externalId: "ext-eve",
				emails: [{ value: "eve@example.com", primary: true }],
				active: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };

		const user = await db.query.user.findFirst({
			where: { id: { eq: id } },
		});
		expect(user?.emailVerified).toBe(true);

		// The account link is created by Better Auth on the user's first SAML
		// sign-in (implicit linking via the verified provider domain), not by
		// SCIM provisioning — a pre-created row could never match the id the
		// IdP asserts at login.
		const accounts = await db.query.account.findMany({
			where: { userId: { eq: id } },
		});
		expect(accounts).toHaveLength(0);
	});

	test("DELETE /Users logs scim.user.deprovision", async () => {
		const created = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "bob@example.com",
				emails: [{ value: "bob@example.com", primary: true }],
				active: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };

		const response = await app.request(`/scim/v2/Users/${id}`, {
			method: "DELETE",
			headers: scimHeaders(),
		});

		expect(response.status).toBe(204);

		const logs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.user.deprovision" },
			},
		});

		expect(logs).toHaveLength(1);
		expect(logs[0]?.metadata?.targetUserId).toBe(id);
	});

	test("DELETE /Users revokes the deprovisioned member's API keys", async () => {
		const created = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "erin@example.com",
				emails: [{ value: "erin@example.com", primary: true }],
				active: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };

		await db.insert(tables.project).values({
			id: "scim-test-project",
			name: "SCIM Project",
			organizationId: ORG_ID,
		});

		await db.insert(tables.apiKey).values({
			id: "scim-test-key",
			...hashApiKeyForStorage("scim-test-key-token"),
			description: "erin key",
			projectId: "scim-test-project",
			createdBy: id,
		});

		const response = await app.request(`/scim/v2/Users/${id}`, {
			method: "DELETE",
			headers: scimHeaders(),
		});

		expect(response.status).toBe(204);

		const key = await db.query.apiKey.findFirst({
			where: { id: { eq: "scim-test-key" } },
			columns: { status: true },
		});
		expect(key?.status).toBe("deleted");
	});

	test("PATCH /Users deactivation revokes the member's API keys", async () => {
		const created = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "frank@example.com",
				emails: [{ value: "frank@example.com", primary: true }],
				active: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };

		await db.insert(tables.project).values({
			id: "scim-test-project-2",
			name: "SCIM Project 2",
			organizationId: ORG_ID,
		});

		await db.insert(tables.apiKey).values({
			id: "scim-test-key-2",
			...hashApiKeyForStorage("scim-test-key-token-2"),
			description: "frank key",
			projectId: "scim-test-project-2",
			createdBy: id,
		});

		const response = await app.request(`/scim/v2/Users/${id}`, {
			method: "PATCH",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			}),
		});

		expect(response.status).toBe(200);

		const key = await db.query.apiKey.findFirst({
			where: { id: { eq: "scim-test-key-2" } },
			columns: { status: true },
		});
		expect(key?.status).toBe("deleted");
	});

	test("PATCH /Users deactivation logs scim.user.deactivate", async () => {
		const created = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "carol@example.com",
				emails: [{ value: "carol@example.com", primary: true }],
				active: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };

		const response = await app.request(`/scim/v2/Users/${id}`, {
			method: "PATCH",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			}),
		});

		expect(response.status).toBe(200);

		const logs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.user.deactivate" },
			},
		});

		expect(logs).toHaveLength(1);
		expect(logs[0]?.metadata?.targetUserId).toBe(id);
	});

	async function getProvisionFailures() {
		return await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.user.provision_failed" },
			},
		});
	}

	test("POST /Users at the seat limit logs scim.user.provision_failed", async () => {
		vi.mocked(withEnterpriseSeatForOrganization).mockRejectedValueOnce(
			new EnterpriseSeatLimitError(2, 2),
		);

		const response = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "full@example.com",
				emails: [{ value: "full@example.com", primary: true }],
				active: true,
			}),
		});

		expect(response.status).toBe(409);
		expect(((await response.json()) as { scimType: string }).scimType).toBe(
			"tooMany",
		);

		const logs = await getProvisionFailures();
		expect(logs).toHaveLength(1);
		expect(logs[0]?.userId).toBe("test-user-id");
		expect(logs[0]?.resourceType).toBe("scim_user");
		expect(logs[0]?.metadata).toMatchObject({
			source: "scim",
			targetUserEmail: "full@example.com",
			operation: "create",
			reason: "seat_limit",
		});
		// Deployment-wide seat counts must not leak into an org's audit log.
		expect(logs[0]?.metadata).not.toHaveProperty("maxSeats");
		expect(logs[0]?.metadata).not.toHaveProperty("seatsUsed");

		// Owners and admins get an org limit alert.
		const alerts = await db.query.notification.findMany({
			where: { userId: { eq: "test-user-id" }, type: { eq: "org_limit" } },
		});
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.organizationId).toBe(ORG_ID);
	});

	test("POST /Users for an existing member logs scim.user.provision_failed", async () => {
		const id = await provisionUser("dupe@example.com");

		const response = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "dupe@example.com",
				emails: [{ value: "dupe@example.com", primary: true }],
				active: true,
			}),
		});

		expect(response.status).toBe(409);

		const logs = await getProvisionFailures();
		expect(logs).toHaveLength(1);
		expect(logs[0]?.resourceId).toBe(id);
		expect(logs[0]?.metadata).toMatchObject({
			operation: "create",
			reason: "already_provisioned",
		});
	});

	test("PATCH /Users activation at the seat limit logs scim.user.provision_failed", async () => {
		const id = await provisionUser("react@example.com");
		const patch = async (active: boolean) =>
			await app.request(`/scim/v2/Users/${id}`, {
				method: "PATCH",
				headers: scimHeaders(),
				body: JSON.stringify({
					schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
					Operations: [{ op: "replace", path: "active", value: active }],
				}),
			});
		expect((await patch(false)).status).toBe(200);

		vi.mocked(withEnterpriseSeatForOrganization).mockRejectedValueOnce(
			new EnterpriseSeatLimitError(2, 2),
		);
		expect((await patch(true)).status).toBe(409);
		expect(await getMembership(id)).toBeUndefined();

		const logs = await getProvisionFailures();
		expect(logs).toHaveLength(1);
		expect(logs[0]?.metadata).toMatchObject({
			targetUserId: id,
			operation: "activate",
			reason: "seat_limit",
		});
	});

	describe("accounts with an unconfirmed email", () => {
		const email = "erin@example.com";
		const body = JSON.stringify({ userName: email, active: true });

		async function insertSession(createdAt: Date) {
			await db.insert(tables.session).values({
				token: "existing-session",
				userId: "existing-user",
				createdAt,
				expiresAt: new Date(Date.now() + 60_000),
			});
		}

		async function insertSsoLogin(organizationId: string, createdAt: Date) {
			const providerId = `sso-${organizationId}`;
			await db.insert(tables.ssoProvider).values({
				issuer: "https://idp.example.org",
				domain: "example.org",
				providerId,
				organizationId,
			});
			await db.insert(tables.account).values({
				accountId: email,
				providerId,
				userId: "existing-user",
				createdAt,
			});
		}

		async function insertAccount(options: {
			emailVerified: boolean;
			login?: "password" | "passkey" | "session";
		}) {
			await db.insert(tables.user).values({
				id: "existing-user",
				email,
				name: "Erin",
				emailVerified: options.emailVerified,
			});
			if (options.login === "password") {
				await db.insert(tables.account).values({
					accountId: "existing-user",
					providerId: "credential",
					userId: "existing-user",
				});
			}
			if (options.login === "session") {
				await insertSession(new Date());
			}
			if (options.login === "passkey") {
				await db.insert(tables.passkey).values({
					name: "key",
					publicKey: "key",
					userId: "existing-user",
					credentialID: "credential",
					counter: 0,
				});
			}
		}

		const send = {
			POST: async () =>
				await app.request("/scim/v2/Users", {
					method: "POST",
					headers: scimHeaders(),
					body,
				}),
			PUT: async () =>
				await app.request("/scim/v2/Users/existing-user", {
					method: "PUT",
					headers: scimHeaders(),
					body,
				}),
			PATCH: async () =>
				await app.request("/scim/v2/Users/existing-user", {
					method: "PATCH",
					headers: scimHeaders(),
					body: JSON.stringify({
						schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
						Operations: [{ op: "replace", value: { active: true } }],
					}),
				}),
		};
		const methods = ["POST", "PUT", "PATCH"] as const;
		const logins = ["password", "passkey", "session"] as const;

		test.each(
			methods.flatMap((method) =>
				logins.map((login) => [method, login] as const),
			),
		)(
			"%s /Users asks for a confirmed email first (%s login)",
			async (method, login) => {
				await insertAccount({ emailVerified: false, login });

				const response = await send[method]();

				expect(response.status).toBe(409);
				expect(((await response.json()) as { detail: string }).detail).toBe(
					"The email address of the existing account is not confirmed. Ask the person to reset their password, then retry. If the address is on an admin list or the deployment sends no email, the operator verifies it instead.",
				);
				expect(await getMembership("existing-user")).toBeUndefined();
				const logs = await getProvisionFailures();
				expect(logs).toHaveLength(1);
				expect(logs[0]?.metadata).toMatchObject({
					targetUserId: "existing-user",
					operation: method === "POST" ? "create" : "activate",
					reason: "email_unverified",
				});

				// The next sync succeeds once the user has confirmed the address.
				await db
					.update(tables.user)
					.set({ emailVerified: true })
					.where(eq(tables.user.id, "existing-user"));
				expect((await send[method]()).ok).toBe(true);
				expect((await getMembership("existing-user"))?.role).toBe("developer");
			},
		);

		test("names the operator for a blocked account", async () => {
			await insertAccount({ emailVerified: false, login: "password" });
			await db
				.update(tables.user)
				.set({ status: "deactivated" })
				.where(eq(tables.user.id, "existing-user"));

			const response = await send.POST();

			expect(response.status).toBe(409);
			expect(((await response.json()) as { detail: string }).detail).toBe(
				"The email address of the existing account is not confirmed, and a password reset does not confirm it. Contact the operator, then retry.",
			);
		});

		test.each(methods)(
			"%s /Users adds an account without a sign-in method",
			async (method) => {
				await insertAccount({ emailVerified: false });

				expect((await send[method]()).ok).toBe(true);
				expect((await getMembership("existing-user"))?.role).toBe("developer");
			},
		);

		describe.each(methods)("%s /Users with an SSO login", (method) => {
			const loginAt = new Date(Date.now() - 60_000);

			beforeEach(async () => {
				await insertAccount({ emailVerified: false });
			});

			test("adds a user of the organization's own connection", async () => {
				await insertSsoLogin(ORG_ID, loginAt);
				await insertSession(new Date());

				expect((await send[method]()).ok).toBe(true);
				expect((await getMembership("existing-user"))?.role).toBe("developer");
			});

			test("asks for a confirmed email with another organization's connection", async () => {
				await db
					.insert(tables.organization)
					.values({ id: "other-org", name: "Other", billingEmail: "o@e.org" });
				await insertSsoLogin("other-org", loginAt);

				expect((await send[method]()).status).toBe(409);
			});

			test("asks for a confirmed email when another login exists too", async () => {
				await insertSsoLogin(ORG_ID, loginAt);
				await db.insert(tables.account).values({
					accountId: "existing-user",
					providerId: "credential",
					userId: "existing-user",
				});

				expect((await send[method]()).status).toBe(409);
			});

			test("asks for a confirmed email when a session is older than the login", async () => {
				await insertSsoLogin(ORG_ID, loginAt);
				await insertSession(new Date(loginAt.getTime() - 60_000));

				expect((await send[method]()).status).toBe(409);
			});
		});

		test.each(["PUT", "PATCH"] as const)(
			"%s /Users keeps an existing member",
			async (method) => {
				await insertAccount({ emailVerified: false, login: "password" });
				await db.insert(tables.userOrganization).values({
					userId: "existing-user",
					organizationId: ORG_ID,
					role: "developer",
				});

				expect((await send[method]()).status).toBe(200);
				expect(await getProvisionFailures()).toHaveLength(0);
			},
		);
	});

	test("POST /Groups logs scim.group.create", async () => {
		const response = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "Engineering",
			}),
		});

		expect(response.status).toBe(201);

		const logs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.group.create" },
			},
		});

		expect(logs).toHaveLength(1);
		expect(logs[0]?.resourceType).toBe("scim_group");
		expect(logs[0]?.metadata?.actorType).toBe("system");
		expect(logs[0]?.metadata?.resourceName).toBe("Engineering");
	});

	test("group role mapping logs scim.user.role_change", async () => {
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Admins",
			role: "admin",
		});

		const created = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "dave@example.com",
				emails: [{ value: "dave@example.com", primary: true }],
				active: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };

		const response = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Admins",
				members: [{ value: id }],
			}),
		});

		expect(response.status).toBe(201);

		const logs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.user.role_change" },
			},
		});

		expect(logs).toHaveLength(1);
		expect(logs[0]?.metadata?.targetUserId).toBe(id);
		expect(logs[0]?.metadata?.changes).toMatchObject({
			role: { old: "developer", new: "admin" },
		});

		const membership = await db.query.userOrganization.findFirst({
			where: { userId: { eq: id }, organizationId: { eq: ORG_ID } },
			columns: { role: true },
		});
		expect(membership?.role).toBe("admin");
	});

	async function pushOwnersGroup(email: string): Promise<string> {
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Owners",
			role: "owner",
		});
		const id = await provisionUser(email);
		const response = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Owners",
				members: [{ value: id }],
			}),
		});
		expect(response.status).toBe(201);
		return id;
	}

	test("an owner mapping grants owner through an owner-issued token", async () => {
		const id = await pushOwnersGroup("olive@example.com");

		expect((await getMembership(id))?.role).toBe("owner");
	});

	test("an owner mapping is capped at admin for an admin-issued token", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));

		const id = await pushOwnersGroup("oscar@example.com");

		expect((await getMembership(id))?.role).toBe("admin");
		// The token issuer cannot promote themselves either.
		const group = await db.query.scimGroup.findFirst({
			where: { organizationId: { eq: ORG_ID } },
			columns: { id: true },
		});
		const patched = await app.request(`/scim/v2/Groups/${group?.id}`, {
			method: "PATCH",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [
					{ op: "add", path: "members", value: [{ value: "test-user-id" }] },
				],
			}),
		});
		expect(patched.status).toBeLessThan(300);
		expect(
			await db.query.scimGroupMember.findFirst({
				where: { userId: { eq: "test-user-id" } },
			}),
		).toBeDefined();
		expect((await getMembership("test-user-id"))?.role).toBe("admin");
	});

	test("an owner mapping is capped while any active token is not owner-issued", async () => {
		await db.insert(tables.user).values({
			id: "scim-admin-issuer",
			name: "Admin Issuer",
			email: "admin-issuer@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "scim-admin-issuer",
			organizationId: ORG_ID,
			role: "admin",
		});
		await db.insert(tables.scimToken).values({
			tokenHash: getApiKeyFingerprint("scim_second_active_token"),
			maskedToken: "scim_seco...oken",
			organizationId: ORG_ID,
			createdBy: "scim-admin-issuer",
		});

		const id = await pushOwnersGroup("otto@example.com");

		expect((await getMembership(id))?.role).toBe("admin");
	});

	test("an owner mapping is capped for a request from a rotated non-owner token", async () => {
		const id = await provisionUser("orla@example.com");
		await db.insert(tables.user).values({
			id: "scim-old-issuer",
			name: "Old Issuer",
			email: "old-issuer@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "scim-old-issuer",
			organizationId: ORG_ID,
			role: "admin",
		});
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Owners",
			role: "owner",
		});
		await db.insert(tables.scimGroup).values({
			id: "owners-group",
			organizationId: ORG_ID,
			displayName: "Owners",
		});
		await db
			.insert(tables.scimGroupMember)
			.values({ scimGroupId: "owners-group", userId: id });

		// The only active token is owner-issued, as after a mid-request rotation.
		await recomputeUserRole(id, ORG_ID, "scim-old-issuer");
		expect((await getMembership(id))?.role).toBe("admin");

		await recomputeUserRole(id, ORG_ID, "test-user-id");
		expect((await getMembership(id))?.role).toBe("owner");
	});

	test("SCIM requests pass their token issuer to the role check", async () => {
		await db.insert(tables.user).values({
			id: "scim-new-issuer",
			name: "New Issuer",
			email: "new-issuer@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "scim-new-issuer",
			organizationId: ORG_ID,
			role: "admin",
		});
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Owners",
			role: "owner",
		});
		const id = await provisionUser("opal@example.com");
		vi.mocked(recomputeUserRole).mockClear();
		// The request authenticates with a token issued by a non-owner, which is
		// rotated to an owner-issued one before the role check runs.
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));
		vi.mocked(recomputeUserRole).mockImplementationOnce(async (...args) => {
			await db
				.update(tables.userOrganization)
				.set({ role: "owner" })
				.where(eq(tables.userOrganization.userId, "scim-new-issuer"));
			await db
				.update(tables.scimToken)
				.set({ createdBy: "scim-new-issuer" })
				.where(eq(tables.scimToken.organizationId, ORG_ID));
			const actual =
				await vi.importActual<typeof SsoRoles>("@/lib/sso-roles.js");
			return await actual.recomputeUserRole(...args);
		});

		const response = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Owners",
				members: [{ value: id }],
			}),
		});

		expect(response.status).toBe(201);
		expect(recomputeUserRole).toHaveBeenCalledWith(id, ORG_ID, "test-user-id");
		expect((await getMembership(id))?.role).toBe("admin");
	});

	test("only owners can generate a SCIM token", async () => {
		const mint = async () =>
			await app.request("/sso/scim", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: sessionCookie },
				body: JSON.stringify({ organizationId: ORG_ID }),
			});

		expect((await mint()).status).toBe(201);

		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));
		const before = await db.query.scimToken.findFirst({
			where: { organizationId: { eq: ORG_ID }, status: { eq: "active" } },
			columns: { id: true },
		});

		expect((await mint()).status).toBe(403);
		const after = await db.query.scimToken.findFirst({
			where: { organizationId: { eq: ORG_ID }, status: { eq: "active" } },
			columns: { id: true },
		});
		expect(after?.id).toBe(before?.id);
	});

	test("manual roles survive a SCIM update without role mappings", async () => {
		const userId = await provisionUser("manual-admin@example.com");
		const membership = await getMembership(userId);
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.id, membership!.id));

		const response = await app.request(`/scim/v2/Users/${userId}`, {
			method: "PUT",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "manual-admin@example.com",
				active: true,
			}),
		});
		expect(response.status).toBe(200);
		expect(await getMembership(userId)).toMatchObject({
			role: "admin",
			roleAssignmentSource: "manual",
		});
		expect(
			await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: ORG_ID },
					action: { eq: "scim.user.role_change" },
				},
			}),
		).toHaveLength(0);
	});

	test("manual roles are not lowered by a lower group mapping", async () => {
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Leads",
			role: "project_admin",
		});
		const userId = await provisionUser("manual-lead@example.com");
		const membership = await getMembership(userId);
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.id, membership!.id));

		const response = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Leads",
				members: [{ value: userId }],
			}),
		});
		expect(response.status).toBe(201);
		expect(await getMembership(userId)).toMatchObject({
			role: "admin",
			roleAssignmentSource: "manual",
		});
	});

	test("a group update of more than 1 MiB is applied", async () => {
		const userId = await provisionUser("large-group@example.com");
		const created = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({ displayName: "Everyone" }),
		});
		const { id: groupId } = (await created.json()) as { id: string };

		const updated = await app.request(`/scim/v2/Groups/${groupId}`, {
			method: "PUT",
			headers: scimHeaders(),
			body: JSON.stringify({
				members: [{ value: userId, display: "a".repeat(2 * 1024 * 1024) }],
			}),
		});
		expect(updated.status).toBe(200);
		expect(await updated.json()).toMatchObject({
			members: [{ value: userId }],
		});
	});

	test("mapped roles are revoked when the member leaves the group", async () => {
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Admins",
			role: "admin",
		});
		const userId = await provisionUser("mapped-admin@example.com");

		const created = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Admins",
				members: [{ value: userId }],
			}),
		});
		expect(created.status).toBe(201);
		const { id: groupId } = (await created.json()) as { id: string };
		expect(await getMembership(userId)).toMatchObject({
			role: "admin",
			roleAssignmentSource: "sso",
		});

		const removed = await app.request(`/scim/v2/Groups/${groupId}`, {
			method: "DELETE",
			headers: scimHeaders(),
		});
		expect(removed.status).toBe(204);
		expect(await getMembership(userId)).toMatchObject({
			role: "developer",
			roleAssignmentSource: "manual",
		});
	});

	test("a mapped promotion falls back to the manual role", async () => {
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Admins",
			role: "admin",
		});
		const userId = await provisionUser("manual-project-admin@example.com");
		const membership = await getMembership(userId);
		await db
			.update(tables.userOrganization)
			.set({ role: "project_admin" })
			.where(eq(tables.userOrganization.id, membership!.id));

		const created = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Admins",
				members: [{ value: userId }],
			}),
		});
		expect(created.status).toBe(201);
		const { id: groupId } = (await created.json()) as { id: string };
		expect(await getMembership(userId)).toMatchObject({
			role: "admin",
			roleAssignmentSource: "sso",
		});

		const removed = await app.request(`/scim/v2/Groups/${groupId}`, {
			method: "DELETE",
			headers: scimHeaders(),
		});
		expect(removed.status).toBe(204);
		expect(await getMembership(userId)).toMatchObject({
			role: "project_admin",
			roleAssignmentSource: "manual",
		});
	});

	test("a mapping that does not raise the role is not marked sso", async () => {
		await db.insert(tables.ssoRoleMapping).values({
			organizationId: ORG_ID,
			groupName: "Engineers",
			role: "developer",
		});
		const userId = await provisionUser("mapped-developer@example.com");

		const created = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Engineers",
				members: [{ value: userId }],
			}),
		});
		expect(created.status).toBe(201);
		expect(await getMembership(userId)).toMatchObject({
			role: "developer",
			roleAssignmentSource: "manual",
		});
	});

	test("group team mapping follows membership and logs changes", async () => {
		await createTeamMapping("Engineering", "engineering-team");
		const userId = await provisionUser("engineer@example.com");

		const created = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Engineering",
				members: [{ value: userId }],
			}),
		});
		expect(created.status).toBe(201);
		const { id: groupId } = (await created.json()) as { id: string };
		expect(await getMembership(userId)).toMatchObject({
			teamId: "engineering-team",
			teamAssignmentSource: "sso",
		});

		const removed = await app.request(`/scim/v2/Groups/${groupId}`, {
			method: "DELETE",
			headers: scimHeaders(),
		});
		expect(removed.status).toBe(204);
		expect(await getMembership(userId)).toMatchObject({
			teamId: null,
			teamAssignmentSource: "manual",
		});

		const logs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "scim.user.team_change" },
			},
		});
		expect(logs).toHaveLength(2);
		expect(logs.map((log) => log.metadata?.changes)).toEqual(
			expect.arrayContaining([
				{ teamId: { old: null, new: "engineering-team" } },
				{ teamId: { old: "engineering-team", new: null } },
			]),
		);
	});

	test("manual team assignments survive SCIM group changes", async () => {
		await createTeamMapping("Engineering", "mapped-team", "Mapped");
		await db.insert(tables.organizationTeam).values({
			id: "manual-team",
			organizationId: ORG_ID,
			name: "Manual",
		});
		const userId = await provisionUser("manual-team@example.com");
		const membership = await getMembership(userId);
		await db
			.update(tables.userOrganization)
			.set({ teamId: "manual-team", teamAssignmentSource: "manual" })
			.where(eq(tables.userOrganization.id, membership!.id));

		const response = await app.request("/scim/v2/Groups", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				displayName: "Engineering",
				members: [{ value: userId }],
			}),
		});
		expect(response.status).toBe(201);
		expect(await getMembership(userId)).toMatchObject({
			teamId: "manual-team",
			teamAssignmentSource: "manual",
		});
	});

	test.each(["admin", "project_admin"] as const)(
		"%s role mappings take precedence over team mappings",
		async (role) => {
			await createTeamMapping("Engineering", "admin-mapped-team");
			await db.insert(tables.ssoRoleMapping).values({
				organizationId: ORG_ID,
				groupName: "Admins",
				role,
			});
			const userId = await provisionUser("mapped-admin@example.com");

			for (const displayName of ["Engineering", "Admins"]) {
				const response = await app.request("/scim/v2/Groups", {
					method: "POST",
					headers: scimHeaders(),
					body: JSON.stringify({
						displayName,
						members: [{ value: userId }],
					}),
				});
				expect(response.status).toBe(201);
			}
			expect(await getMembership(userId)).toMatchObject({
				role,
				teamId: null,
			});
		},
	);

	test("the first mapped group name wins and reactivation restores it", async () => {
		await createTeamMapping("Zulu", "zulu-team");
		await createTeamMapping("Alpha", "alpha-team");
		const userId = await provisionUser("multi-group@example.com");

		for (const displayName of ["Zulu", "Alpha"]) {
			const response = await app.request("/scim/v2/Groups", {
				method: "POST",
				headers: scimHeaders(),
				body: JSON.stringify({
					displayName,
					members: [{ value: userId }],
				}),
			});
			expect(response.status).toBe(201);
		}
		expect((await getMembership(userId))?.teamId).toBe("alpha-team");

		const deactivate = await app.request(`/scim/v2/Users/${userId}`, {
			method: "PATCH",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			}),
		});
		expect(deactivate.status).toBe(200);
		expect(await getMembership(userId)).toBeUndefined();

		const reactivate = await app.request(`/scim/v2/Users/${userId}`, {
			method: "PATCH",
			headers: scimHeaders(),
			body: JSON.stringify({
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: true }],
			}),
		});
		expect(reactivate.status).toBe(200);
		expect(await getMembership(userId)).toMatchObject({
			teamId: "alpha-team",
			teamAssignmentSource: "sso",
		});
	});

	test("POST /Users auto-accepts pending team invites for the new user", async () => {
		// A second org invited this email before the account existed.
		await db.insert(tables.organization).values({
			id: "invite-org",
			name: "Inviting Org",
			billingEmail: "inviting@example.com",
			autoTopUpEnabled: false,
			autoTopUpThreshold: "10",
			autoTopUpAmount: "10",
		});
		await db.insert(tables.organizationInvite).values({
			id: "scim-invite-id",
			organizationId: "invite-org",
			email: "carol@example.com",
			role: "admin",
			expiresAt: new Date(Date.now() + 86_400_000),
		});

		const response = await app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: "carol@example.com",
				emails: [{ value: "carol@example.com", primary: true }],
				active: true,
			}),
		});

		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };

		// Provisioned in the SCIM org AND auto-joined the inviting org.
		const memberships = await db.query.userOrganization.findMany({
			where: { userId: { eq: id } },
		});
		expect(memberships).toHaveLength(2);
		const invitedMembership = memberships.find(
			(m) => m.organizationId === "invite-org",
		);
		expect(invitedMembership?.role).toBe("admin");

		const invite = await db.query.organizationInvite.findFirst({
			where: { id: { eq: "scim-invite-id" } },
		});
		expect(invite?.status).toBe("accepted");
		expect(invite?.acceptedByUserId).toBe(id);
	});

	async function insertInvite(email: string) {
		await db.insert(tables.organization).values({
			id: "invite-org",
			name: "Inviting Org",
			billingEmail: "inviting@example.com",
			autoTopUpEnabled: false,
			autoTopUpThreshold: "10",
			autoTopUpAmount: "10",
		});
		await db.insert(tables.organizationInvite).values({
			id: "scim-invite-id",
			organizationId: "invite-org",
			email,
			role: "owner",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
	}

	function postUser(email: string) {
		return app.request("/scim/v2/Users", {
			method: "POST",
			headers: scimHeaders(),
			body: JSON.stringify({
				userName: email,
				emails: [{ value: email, primary: true }],
				active: true,
			}),
		});
	}

	test("POST /Users trusts emails on a subdomain of the verified SSO domain", async () => {
		await insertInvite("dana@eu.example.com");

		const response = await postUser("dana@eu.example.com");
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };

		const user = await db.query.user.findFirst({ where: { id: { eq: id } } });
		expect(user?.emailVerified).toBe(true);
		const invite = await db.query.organizationInvite.findFirst({
			where: { id: { eq: "scim-invite-id" } },
		});
		expect(invite?.status).toBe("accepted");
	});

	test("POST /Users does not trust the unproven Google auto-join domain", async () => {
		await db
			.update(tables.organization)
			.set({ ssoAutoJoinDomain: "autojoin.test" })
			.where(eq(tables.organization.id, ORG_ID));

		const response = await postUser("erin@autojoin.test");
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };

		const user = await db.query.user.findFirst({ where: { id: { eq: id } } });
		expect(user?.emailVerified).toBe(false);
	});

	test("POST /Users creates an off-domain user unverified and leaves their invites pending", async () => {
		await insertInvite("ceo@victim.test");

		const response = await postUser("ceo@victim.test");
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };

		const user = await db.query.user.findFirst({ where: { id: { eq: id } } });
		expect(user?.emailVerified).toBe(false);

		// Still provisioned into the token's own org...
		const memberships = await db.query.userOrganization.findMany({
			where: { userId: { eq: id } },
		});
		expect(memberships.map((m) => m.organizationId)).toEqual([ORG_ID]);

		// ...but cannot claim another org's invite for that address.
		const invite = await db.query.organizationInvite.findFirst({
			where: { id: { eq: "scim-invite-id" } },
		});
		expect(invite?.status).toBe("pending");
		expect(invite?.acceptedByUserId).toBeNull();
	});

	test("POST /Users ignores SSO domains that are not verified", async () => {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.unverified.test",
			domain: "unverified.test",
			providerId: "scim-test-sso-unverified",
			organizationId: ORG_ID,
			domainVerified: false,
		});

		const response = await postUser("finn@unverified.test");
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };

		const user = await db.query.user.findFirst({ where: { id: { eq: id } } });
		expect(user?.emailVerified).toBe(false);
	});

	test("POST /Users adopts an existing on-domain user", async () => {
		await db.insert(tables.user).values({
			id: "existing-on-domain",
			name: "Gail",
			email: "gail@example.com",
			emailVerified: true,
		});

		const response = await postUser("gail@example.com");
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };
		expect(id).toBe("existing-on-domain");
		expect(await getMembership(id)).toBeDefined();
	});

	test("POST /Users still adopts an existing off-domain user without touching the account", async () => {
		await db.insert(tables.user).values({
			id: "existing-off-domain",
			name: "Contractor",
			email: "contractor@other.test",
			emailVerified: false,
		});

		const response = await postUser("contractor@other.test");
		expect(response.status).toBe(201);
		expect(await getMembership("existing-off-domain")).toBeDefined();
		const user = await db.query.user.findFirst({
			where: { id: { eq: "existing-off-domain" } },
		});
		expect(user?.emailVerified).toBe(false);
	});
});
