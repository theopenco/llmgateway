import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	readProviderKey,
	resolveProviderKey,
	validateProviderKey,
} from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type * as ActionsModule from "@llmgateway/actions";
import type * as SafetyModule from "@llmgateway/shared/url-safety-node";

vi.mock("@llmgateway/shared/url-safety-node", async (original) => ({
	...(await original<typeof SafetyModule>()),
	fetchSafeUserUrl: vi.fn(),
}));
vi.mock("@llmgateway/actions", async (original) => ({
	...(await original<typeof ActionsModule>()),
	validateProviderKey: vi.fn(),
}));

const vault = vi.mocked(fetchSafeUserUrl);
const validate = vi.mocked(validateProviderKey);
const organizationId = "test-org-id";
const vaultRef = "primary-fixture";
const provider = "openai";
const scope = `${organizationId}/${provider}/${vaultRef}`;
const auth = randomUUID();
const credential = randomUUID();

function containsSecret(value: unknown) {
	const json = JSON.stringify(value);
	return [vaultRef, auth, credential, credential.slice(0, 10)].some((s) =>
		json.includes(s),
	);
}

describe("organization vault keys", () => {
	let headers: Record<string, string>;
	beforeEach(async () => {
		headers = {
			Cookie: await createTestUser(),
			"Content-Type": "application/json",
		};
		await db.insert(tables.organization).values({
			id: organizationId,
			name: "Test Organization",
			billingEmail: "test@example.com",
			plan: "pro",
		});
		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId,
			role: "admin",
		});
		await db
			.insert(tables.project)
			.values({ id: "test-project-id", name: "Test Project", organizationId });
		vi.stubEnv("PROVIDER_KEY_VAULT_ADDR", "https://vault.example.com");
		vi.stubEnv("PROVIDER_KEY_VAULT_TOKEN", auth);
		vi.stubEnv("PROVIDER_KEY_VAULT_SCOPES", scope);
		vault
			.mockReset()
			.mockImplementation(async () =>
				Response.json({ data: { data: { token: credential } } }),
			);
		validate
			.mockReset()
			.mockResolvedValue({ valid: true, model: "gpt-4o-mini" });
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	function create(extra: Record<string, unknown> = {}) {
		return app.request("/keys/provider", {
			method: "POST",
			headers,
			body: JSON.stringify({ provider, organizationId, vaultRef, ...extra }),
		});
	}

	test("checks the latest KV v2 value and persists only the sealed, row-bound reference", async () => {
		const response = await create();
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(containsSecret(body)).toBe(false);
		expect(body.providerKey.credentialSource).toBe("vault");
		expect(body.providerKey.maskedToken).toBe("Vault");
		expect(vault.mock.calls.length).toBe(1);
		const [url, init] = vault.mock.calls[0];
		expect(
			String(url) ===
				`https://vault.example.com/v1/secret/data/llmgateway/byok/${scope}`,
		).toBe(true);
		expect(init?.redirect).toBe("error");
		expect(init?.signal).toBeDefined();
		expect(new Headers(init?.headers).get("X-Vault-Token") === auth).toBe(true);
		expect(validate.mock.calls[0]?.[1] === credential).toBe(true);
		expect(validate.mock.calls[0]?.[3]).toBe(false);
		const [row] = await db.query.providerKey.findMany({
			where: { organizationId: { eq: organizationId } },
		});
		expect(containsSecret(row)).toBe(false);
		expect(() => readProviderKey(row)).toThrow();
		const list = await app.request("/keys/provider", { headers });
		expect(containsSecret(await list.json())).toBe(false);
		for (const bad of [
			{ ...row, id: "other" },
			{ ...row, managed: true },
			{ ...row, baseUrl: "https://example.com" },
			{ ...row, organizationId: "other" },
			{ ...row, provider: "anthropic" },
		]) {
			await expect(
				resolveProviderKey(bad, organizationId, provider),
			).rejects.toThrow("unavailable");
		}
		expect(vault.mock.calls.length).toBe(1);
	});

	test("allows disabling or removing a broken reference but rechecks access before re-enabling", async () => {
		const { providerKey } = await (await create()).json();
		const path = `/keys/provider/${providerKey.id}`;
		vi.stubEnv("PROVIDER_KEY_VAULT_TOKEN", undefined);
		const patch = (status: string) =>
			app.request(path, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ status }),
			});
		expect((await patch("inactive")).status).toBe(200);
		expect((await patch("active")).status).toBe(400);
		expect((await db.query.providerKey.findFirst())?.status).toBe("inactive");
		expect(
			(await app.request(path, { method: "DELETE", headers })).status,
		).toBe(200);
		expect(vault.mock.calls.length).toBe(1);
	});

	test("requires admin membership before lookup and rejects cross-tenant, operator, unknown and custom endpoints", async () => {
		for (const extra of [
			{ organizationId: "other" },
			{ provider: "anthropic" },
			{ vaultRef: "other" },
			{ vaultRef: "../managed" },
			{ vaultRef: "managed%2fcredentials" },
			{ vaultRef: "other/path" },
			{ vaultRef: "https://example.com" },
			{ vaultRef: { vault: "unknown" } },
			{ token: credential },
			{ vaultRef: undefined },
			{ baseUrl: "https://example.com" },
			{
				provider: "custom",
				name: "custom-key",
				baseUrl: "https://example.com",
			},
			{ options: { azure_resource: "test" } },
		]) {
			expect([400, 403]).toContain((await create(extra)).status);
		}
		for (const scopes of [
			"",
			"*",
			`other/${provider}/${vaultRef}`,
			`${organizationId}/${provider}/*`,
			`${scope}-more`,
		]) {
			vi.stubEnv("PROVIDER_KEY_VAULT_SCOPES", scopes);
			expect((await create()).status).toBe(400);
		}
		vi.stubEnv("PROVIDER_KEY_VAULT_SCOPES", scope);
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.organizationId, organizationId));
		expect((await create()).status).toBe(403);
		expect(vault.mock.calls.length).toBe(0);
		expect(validate.mock.calls.length).toBe(0);
	});

	test("refuses missing, private or non-origin Vault addresses even with insecure provider URLs enabled", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		for (const address of [
			undefined,
			"http://vault.example.com",
			"https://127.0.0.1",
			"https://169.254.169.254",
			"https://user@vault.example.com",
			"https://vault.example.com/path",
			"https://vault.example.com?scope=other",
		]) {
			vi.stubEnv("PROVIDER_KEY_VAULT_ADDR", address);
			expect((await create()).status).toBe(400);
		}
		expect(vault.mock.calls.length).toBe(0);
	});

	test("requires a live probe within the requested model scope before registration", async () => {
		const restricted = await create({
			allowedModels: ["text-embedding-3-small"],
		});
		expect(restricted.status).toBe(400);
		expect((await restricted.text()).includes("supports live validation")).toBe(
			true,
		);
		expect(vault.mock.calls.length + validate.mock.calls.length).toBe(0);
		validate.mockResolvedValueOnce({ valid: true });
		expect((await create()).status).toBe(400);
		expect(await db.query.providerKey.findFirst()).toBeUndefined();
		const accepted = await create({ allowedModels: ["gpt-4o-mini"] });
		expect(accepted.status).toBe(200);
		expect(validate.mock.calls.at(-1)?.[5]).toBe("gpt-4o-mini");
	});

	test.each([16_384, 16_385])(
		"enforces the Vault response limit across chunks at %i bytes",
		async (size) => {
			const json = JSON.stringify({ data: { data: { token: credential } } });
			const bytes = Buffer.from(json.padEnd(size));
			vault.mockResolvedValueOnce(
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(bytes.subarray(0, -1));
							controller.enqueue(bytes.subarray(-1));
							controller.close();
						},
					}),
				),
			);
			const result = await create();
			const accepted = size === 16_384;
			expect(result.status).toBe(accepted ? 200 : 400);
			expect(containsSecret(await result.text())).toBe(false);
			expect(validate.mock.calls.length).toBe(accepted ? 1 : 0);
			expect(Boolean(await db.query.providerKey.findFirst())).toBe(accepted);
		},
	);

	test("denied reads, invalid values and rejected provider probes never expose secrets or write rows", async () => {
		for (const response of [
			new Response(auth, { status: 403 }),
			new Response(credential, { status: 302 }),

			Response.json({ data: { token: credential } }),
			Response.json({ data: { data: { token: "unsafe\nheader" } } }),
		]) {
			vault.mockResolvedValueOnce(response);
			const result = await create();
			expect(result.status).toBe(400);
			expect(containsSecret(await result.text())).toBe(false);
		}
		expect(validate.mock.calls.length).toBe(0);
		validate.mockResolvedValueOnce({
			valid: false,
			statusCode: 401,
			error: `${credential} ${vaultRef}`,
		});
		const rejected = await create();
		expect(rejected.status).toBe(400);
		expect(containsSecret(await rejected.text())).toBe(false);
		expect(await db.query.providerKey.findFirst()).toBeUndefined();
	});
});
