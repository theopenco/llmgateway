import { expect, test, beforeEach, describe, afterEach, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	encryptProviderKeyForStorage,
	runProviderKeySmokeTest,
} from "@llmgateway/actions";
import { decryptProviderKey, validateProviderKey } from "@llmgateway/actions";
import {
	redisClient,
	swrMirrorKey,
	swrWrap,
	waitForSwrMirrorWrites,
} from "@llmgateway/cache";
import { and, asc, cdb, db, eq, getTableName, tables } from "@llmgateway/db";
import { providers, type ProviderDefinition } from "@llmgateway/models";
import { getProviderModelIds } from "@llmgateway/shared";

import type * as ActionsModule from "@llmgateway/actions";

// Validation is skipped in the test env, so the only way to exercise the
// upstream-failure branches is to stand in for the validator. Delegates to the
// real implementation unless a test overrides it, keeping every other case on
// the normal path.
vi.mock("@llmgateway/actions", async (importOriginal) => {
	const actual = await importOriginal<typeof ActionsModule>();
	return {
		...actual,
		validateProviderKey: vi.fn(actual.validateProviderKey),
		runProviderKeySmokeTest: vi.fn(actual.runProviderKeySmokeTest),
	};
});

describe("provider keys route", () => {
	let token: string;

	async function setPlan(plan: "free" | "pro" | "enterprise") {
		await db
			.update(tables.organization)
			.set({
				plan,
				enterpriseFeatures: plan === "enterprise" ? ["custom_providers"] : null,
			})
			.where(eq(tables.organization.id, "test-org-id"));
	}

	afterEach(async () => {
		await deleteAll();
	});

	beforeEach(async () => {
		token = await createTestUser();

		// Create test organization
		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
			plan: "pro",
		});

		// Associate user with organization
		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId: "test-org-id",
		});

		// Create test project
		await db.insert(tables.project).values({
			id: "test-project-id",
			name: "Test Project",
			organizationId: "test-org-id",
		});

		// Create test provider key
		await db.insert(tables.providerKey).values({
			id: "test-provider-key-id",
			...encryptProviderKeyForStorage(
				"test-provider-token",
				"test-provider-key-id",
				"test-org-id",
			),
			provider: "openai",
			organizationId: "test-org-id",
		});
	});

	test("rejects the removed azure-ai-foundry provider", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({
				provider: "azure-ai-foundry",
				token: "test-token",
				organizationId: "test-org-id",
				allowedModels: ["grok-4-3"],
			}),
		});
		expect(res.status).toBe(400);
	});

	test("does not expose or accept managed selection strategy on BYOK keys", async () => {
		const headers = { Cookie: token, "Content-Type": "application/json" };
		const created = await app.request("/keys/provider", {
			method: "POST",
			headers,
			body: JSON.stringify({
				provider: "inference.net",
				token: "test-selection-token",
				organizationId: "test-org-id",
				selectionStrategy: "round_robin",
			}),
		});
		expect(created.status).toBe(200);
		const { providerKey } = await created.json();
		expect(providerKey).not.toHaveProperty("selectionStrategy");
		const updated = await app.request(`/keys/provider/${providerKey.id}`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({
				status: "active",
				selectionStrategy: "round_robin",
			}),
		});
		expect(updated.status).toBe(200);
		expect((await updated.json()).providerKey).not.toHaveProperty(
			"selectionStrategy",
		);
		const listed = await app.request("/keys/provider", { headers });
		expect(listed.status).toBe(200);
		for (const key of (await listed.json()).providerKeys) {
			expect(key).not.toHaveProperty("selectionStrategy");
		}
		const stored = await db.query.providerKey.findFirst({
			where: { id: { eq: providerKey.id } },
		});
		expect(stored?.selectionStrategy).toBe("ordered");
	});

	test("does not expose or accept the managed-only safety identifier setting", async () => {
		const headers = { Cookie: token, "Content-Type": "application/json" };
		const updated = await app.request("/keys/provider/test-provider-key-id", {
			method: "PATCH",
			headers,
			body: JSON.stringify({
				status: "active",
				forwardSafetyIdentifier: false,
			}),
		});
		expect(updated.status).toBe(200);
		expect((await updated.json()).providerKey).not.toHaveProperty(
			"forwardSafetyIdentifier",
		);
		const listed = await app.request("/keys/provider", { headers });
		expect(listed.status).toBe(200);
		for (const key of (await listed.json()).providerKeys) {
			expect(key).not.toHaveProperty("forwardSafetyIdentifier");
		}
		const stored = await db.query.providerKey.findFirst({
			where: { id: { eq: "test-provider-key-id" } },
		});
		expect(stored?.forwardSafetyIdentifier).toBe(true);
	});

	test("GET /keys/provider unauthorized", async () => {
		const res = await app.request("/keys/provider");
		expect(res.status).toBe(401);
	});

	test("POST /keys/provider unauthorized", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				provider: "openai",
			}),
		});
		expect(res.status).toBe(401);
	});

	test("DELETE /keys/provider/test-provider-key-id unauthorized", async () => {
		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "DELETE",
		});
		expect(res.status).toBe(401);
	});

	test("PATCH /keys/provider/test-provider-key-id unauthorized", async () => {
		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				status: "inactive",
			}),
		});
		expect(res.status).toBe(401);
	});

	test("GET /keys/provider", async () => {
		const res = await app.request("/keys/provider", {
			headers: {
				Cookie: token,
			},
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json).toHaveProperty("providerKeys");
		expect(json.providerKeys.length).toBe(1);
		expect(json.providerKeys[0].provider).toBe("openai");
	});

	test("POST /keys/provider", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "inference.net",
				token: "inference-test-token",
				organizationId: "test-org-id",
				description: "Production inference",
			}),
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json).toHaveProperty("providerKey");
		expect(json.providerKey.provider).toBe("inference.net");
		expect(json.providerKey.description).toBe("Production inference");
		expect(json.providerKey.maskedToken).toBeDefined();
		expect(json.providerKey.maskedToken).toContain("•");
		expect(json.providerKey.token).toBeUndefined();
		// Response must never expose the ciphertext column either.
		expect(json.providerKey.tokenCiphertext).toBeUndefined();
		expect(json.providerKey.tokenMasked).toBeUndefined();

		// Verify the key was created in the database AND that the plaintext
		// was never persisted — only the ciphertext + masked form should remain.
		const providerKey = await db.query.providerKey.findFirst({
			where: {
				provider: {
					eq: "inference.net",
				},
			},
		});
		expect(providerKey).not.toBeNull();
		expect(providerKey?.provider).toBe("inference.net");
		// A DB dump must not reveal the submitted key.
		expect(providerKey?.tokenCiphertext).toMatch(/^llmgw:v2:/);
		expect(providerKey?.tokenMasked).toBeTruthy();
		expect(providerKey?.tokenMasked).not.toBe("inference-test-token");
	});

	test.each([null, "https://future.example.com"])(
		"validates catalogue BYOK listings independently of the Airside endpoint %s",
		async (customBaseUrl) => {
			const modelId = "byok-catalogue-listing";
			await db
				.insert(tables.provider)
				.values({ id: "openai", name: "OpenAI", description: "Test" })
				.onConflictDoNothing();
			await db.insert(tables.providerCompany).values({
				id: "byok-catalogue-company",
				name: "Test Carrier",
			});
			await cdb.insert(tables.providerClaim).values({
				providerCompanyId: "byok-catalogue-company",
				providerId: "openai",
				kind: "catalogue",
				matchedDomain: "example.com",
				status: "active",
				customBaseUrl,
			});
			await db.insert(tables.model).values({ id: modelId, family: "test" });
			await db.insert(tables.modelProviderMapping).values({
				providerId: "openai",
				modelId,
				externalId: "upstream-model",
				source: "airside",
				apiFormat: "openai-chat-completions",
				status: "active",
			});
			try {
				vi.mocked(runProviderKeySmokeTest)
					.mockClear()
					.mockResolvedValueOnce(null);
				const created = await app.request("/keys/provider", {
					method: "POST",
					headers: { "Content-Type": "application/json", Cookie: token },
					body: JSON.stringify({
						provider: "openai",
						token: "test-carrier-key",
						organizationId: "test-org-id",
						allowedModels: [modelId],
					}),
				});
				expect(created.status).toBe(200);
				expect(runProviderKeySmokeTest).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						target: expect.objectContaining({
							providerId: "openai",
							modelName: modelId,
						}),
						baseUrl: undefined,
						skipEnvVars: false,
					}),
				);
			} finally {
				await db
					.delete(tables.modelProviderMapping)
					.where(eq(tables.modelProviderMapping.modelId, modelId));
				await db.delete(tables.model).where(eq(tables.model.id, modelId));
			}
		},
	);

	test("creates and edits restricted BYOK keys for a removed catalogue provider", async () => {
		const providerId = "byok-airside-test";
		const modelId = "byok-airside-model";
		await db
			.insert(tables.providerCompany)
			.values({ id: "byok-airside-company", name: "Test Carrier" });
		await cdb.insert(tables.providerClaim).values({
			providerCompanyId: "byok-airside-company",
			providerId,
			kind: "catalogue",
			matchedDomain: "example.com",
			status: "active",
			customBaseUrl: "https://api.example.com",
		});
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Test Carrier", description: "Test" });
		await db.insert(tables.model).values({ id: modelId, family: providerId });
		await db.insert(tables.modelProviderMapping).values({
			providerId,
			modelId,
			externalId: "upstream-model",
			source: "airside",
			apiFormat: "openai-chat-completions",
			status: "active",
		});
		const headers = { "Content-Type": "application/json", Cookie: token };
		try {
			const discovery = await app.request("/internal/provider-facts");
			expect(discovery.status).toBe(200);
			expect((await discovery.json()).providers).toContainEqual(
				expect.objectContaining({ id: providerId, modelIds: [modelId] }),
			);
			vi.mocked(runProviderKeySmokeTest).mockResolvedValueOnce(null);
			const created = await app.request("/keys/provider", {
				method: "POST",
				headers,
				body: JSON.stringify({
					provider: providerId,
					token: "test-carrier-key",
					organizationId: "test-org-id",
					allowedModels: [modelId],
				}),
			});
			expect(created.status).toBe(200);
			expect(runProviderKeySmokeTest).toHaveBeenCalledWith(
				expect.objectContaining({
					target: expect.objectContaining({
						modelName: modelId,
						externalId: "upstream-model",
					}),
					baseUrl: "https://api.example.com",
					skipEnvVars: true,
				}),
			);
			const key = await db.query.providerKey.findFirst({
				where: { provider: providerId, organizationId: "test-org-id" },
			});
			const edited = await app.request(`/keys/provider/${key!.id}`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ allowedModels: [modelId] }),
			});
			expect(edited.status).toBe(200);
			await db
				.update(tables.modelProviderMapping)
				.set({ status: "inactive" })
				.where(eq(tables.modelProviderMapping.modelId, modelId));
			const invalid = await app.request(`/keys/provider/${key!.id}`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ allowedModels: [modelId] }),
			});
			expect(invalid.status).toBe(400);
		} finally {
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.modelId, modelId));
			await db.delete(tables.model).where(eq(tables.model.id, modelId));
			await db
				.delete(tables.provider)
				.where(eq(tables.provider.id, providerId));
		}
	});

	test("validates removed catalogue providers on the carrier endpoint despite orphaned static mappings", async () => {
		const modelId = "byok-orphan-listing";
		const catalogue = providers as ProviderDefinition[];
		const index = catalogue.findIndex((provider) => provider.id === "openai");
		const definition = catalogue[index];
		await db
			.insert(tables.provider)
			.values({ id: "openai", name: "OpenAI", description: "Test" })
			.onConflictDoNothing();
		await db
			.insert(tables.providerCompany)
			.values({ id: "byok-orphan-company", name: "Test Carrier" });
		await cdb.insert(tables.providerClaim).values({
			providerCompanyId: "byok-orphan-company",
			providerId: "openai",
			kind: "catalogue",
			matchedDomain: "example.com",
			status: "active",
			customBaseUrl: "https://carrier.example.com",
		});
		await db.insert(tables.model).values({ id: modelId, family: "test" });
		await db.insert(tables.modelProviderMapping).values({
			providerId: "openai",
			modelId,
			externalId: "upstream-model",
			source: "airside",
			apiFormat: "openai-chat-completions",
			status: "active",
		});
		catalogue.splice(index, 1);
		try {
			const discovery = await app.request("/internal/provider-facts");
			const openai = (
				(await discovery.json()) as {
					providers: { id: string; modelIds: string[] }[];
				}
			).providers.find((provider) => provider.id === "openai");
			expect(openai?.modelIds).toEqual([modelId]);
			vi.mocked(validateProviderKey).mockClear();
			vi.mocked(runProviderKeySmokeTest)
				.mockClear()
				.mockResolvedValueOnce(null);
			const created = await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "openai",
					token: "test-carrier-key",
					organizationId: "test-org-id",
				}),
			});
			expect(created.status).toBe(200);
			expect(validateProviderKey).not.toHaveBeenCalled();
			expect(runProviderKeySmokeTest).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					target: expect.objectContaining({ modelName: modelId }),
					baseUrl: "https://carrier.example.com",
					skipEnvVars: true,
				}),
			);
		} finally {
			if (!catalogue.some((provider) => provider.id === "openai")) {
				catalogue.splice(index, 0, definition);
			}
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.modelId, modelId));
			await db.delete(tables.model).where(eq(tables.model.id, modelId));
		}
	});

	test("POST /keys/provider AAD binds ciphertext to row id + organization", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "inference.net",
				token: "aad-bound-token",
				organizationId: "test-org-id",
			}),
		});
		expect(res.status).toBe(200);

		const row = await db.query.providerKey.findFirst({
			where: { provider: { eq: "inference.net" } },
		});
		expect(row?.tokenCiphertext).toMatch(/^llmgw:v2:/);

		// Correct row id + org → decrypts.
		expect(
			decryptProviderKey(row!.tokenCiphertext!, row!.id, row!.organizationId!),
		).toBe("aad-bound-token");

		// Tampered row id → throws (cross-row copy fails).
		expect(() =>
			decryptProviderKey(
				row!.tokenCiphertext!,
				"different-row-id",
				row!.organizationId!,
			),
		).toThrow();

		// Tampered organization id → throws (cross-org copy fails).
		expect(() =>
			decryptProviderKey(row!.tokenCiphertext!, row!.id, "different-org"),
		).toThrow();
	});

	test("POST /keys/provider rejects token with non-ASCII characters", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "openai",
				token: "sk-realprefix••••••••",
				organizationId: "test-org-id",
			}),
		});
		expect(res.status).toBe(400);
	});

	describe("POST /keys/provider workspace-scoped regions", () => {
		const postAlibabaKey = (options: Record<string, string>) =>
			app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "alibaba",
					token: "sk-alibaba-test-key",
					organizationId: "test-org-id",
					options,
				}),
			});

		// Frankfurt reaches a shared entry point without one, so the workspace id
		// is an upgrade rather than a requirement.
		test("accepts eu-frankfurt without a workspace id", async () => {
			const res = await postAlibabaKey({ alibaba_region: "eu-frankfurt" });
			expect(res.status).not.toBe(400);
		});

		test("rejects a workspace id that is not a bare hostname label", async () => {
			const res = await postAlibabaKey({
				alibaba_region: "eu-frankfurt",
				alibaba_workspace_id: "evil.example.com/x",
			});
			expect(res.status).toBe(400);
		});

		test("accepts regions served by a shared host without a workspace id", async () => {
			const res = await postAlibabaKey({ alibaba_region: "singapore" });
			expect(res.status).not.toBe(400);
		});
	});

	describe("POST /keys/provider aws bedrock regions", () => {
		const bedrockRegions =
			providers
				.find((provider) => provider.id === "aws-bedrock")
				?.regionConfig?.regions.map(({ id }) => id) ?? [];

		test.each(bedrockRegions)("accepts the %s region", async (region) => {
			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "aws-bedrock",
					token: "ABSK-test-key",
					organizationId: "test-org-id",
					options: { aws_bedrock_region: region },
				}),
			});
			expect(res.status).toBe(200);
		});
	});

	describe("POST /keys/provider cloudflare account id", () => {
		const postCloudflareKey = (options?: Record<string, string>) =>
			app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "cloudflare",
					token: "cloudflare-test-token",
					organizationId: "test-org-id",
					options,
				}),
			});

		test("requires an account id", async () => {
			const res = await postCloudflareKey();
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("account ID");
		});

		test.each(["../evil", "0123456789ABCDEF0123456789ABCDEF", "abc"])(
			"rejects an account id that is not 32 lowercase hex chars (%s)",
			async (cloudflare_account_id) => {
				const res = await postCloudflareKey({ cloudflare_account_id });
				expect(res.status).toBe(400);
			},
		);
	});

	test("POST /keys/provider with invalid provider", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "invalid-provider",
				organizationId: "test-org-id",
			}),
		});
		expect(res.status).toBe(400);
	});

	describe("POST /keys/provider upstream validation failures", () => {
		// A provider can answer 401 for a key that is perfectly valid but not
		// entitled to the validation model — AWS Bedrock does exactly this. The
		// response must carry that reason instead of a generic "invalid key",
		// which would send the user chasing the wrong problem.
		test("surfaces the provider reason behind a 401", async () => {
			const reason =
				"openai.gpt-5.6-luna is not available for this account. You can explore other available models on Amazon Bedrock.";
			vi.mocked(validateProviderKey).mockResolvedValueOnce({
				valid: false,
				statusCode: 401,
				model: "gpt-5.6-luna",
				error: reason,
			});

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "aws-mantle",
					token: "ABSKtest",
					organizationId: "test-org-id",
				}),
			});

			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain(reason);
			expect(json.message).toContain("aws-mantle");
			expect(json.message).toContain("gpt-5.6-luna");
			expect(json.message).toContain("status 401");
			// The old generic wording is what this fix removes.
			expect(json.message).not.toContain("Invalid API key");
			// A 401 never resolves by waiting, so it must not advise retrying.
			expect(json.message).not.toContain("try again later");

			const stored = await db.query.providerKey.findFirst({
				where: { provider: { eq: "aws-mantle" } },
			});
			expect(stored).toBeUndefined();
		});

		test("keeps the retryable wording for non-401 upstream errors", async () => {
			vi.mocked(validateProviderKey).mockResolvedValueOnce({
				valid: false,
				statusCode: 429,
				model: "gpt-4o-mini",
				error: "Rate limit exceeded",
			});

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "inference.net",
					token: "inference-test-token",
					organizationId: "test-org-id",
				}),
			});

			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain("Rate limit exceeded");
			expect(json.message).toContain("status 429");
			expect(json.message).toContain("try again later");
		});

		// A host that does not resolve (a mistyped Azure resource name, a custom
		// base URL pointing nowhere) means the key was never judged at all, so
		// the response must not claim the provider rejected it.
		test("reports an unreachable endpoint as such", async () => {
			vi.mocked(validateProviderKey).mockResolvedValueOnce({
				valid: false,
				model: "gpt-5.6-sol",
				unreachable: true,
				error:
					"Could not resolve typo.openai.azure.com (DNS lookup failed: ENOTFOUND). Check the base URL / resource name configured for this credential.",
			});

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "azure",
					token: "azure-test-token",
					organizationId: "test-org-id",
				}),
			});

			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain("Could not reach provider azure");
			expect(json.message).toContain("typo.openai.azure.com");
			expect(json.message).not.toContain("rejected the key");
			expect(json.message).not.toContain("Invalid API key");
			// "fetch failed" is exactly the useless wording this replaces.
			expect(json.message).not.toContain("fetch failed");

			const stored = await db.query.providerKey.findFirst({
				where: { provider: { eq: "azure" } },
			});
			expect(stored).toBeUndefined();
		});
	});

	test("POST /keys/provider rejects stealth providers", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "quartz",
				token: "quartz-test-token",
				organizationId: "test-org-id",
			}),
		});
		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.message).toContain("cannot be configured with a provider key");

		// Verify no key was created
		const providerKey = await db.query.providerKey.findFirst({
			where: {
				provider: {
					eq: "quartz",
				},
			},
		});
		expect(providerKey).toBeUndefined();
	});

	describe("base URL overrides", () => {
		beforeEach(() => {
			vi.stubEnv("ALLOW_PROVIDER_BASE_URL_OVERRIDE", "");
		});

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		test("rejects a base URL on a catalogue provider when hosted", async () => {
			vi.stubEnv("HOSTED", "true");
			// Enterprise, so the rejection is the hosted restriction and not the plan
			// gate on custom base URLs.
			await setPlan("enterprise");

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "azure",
					token: "azure-test-token",
					baseUrl: "https://my-own-endpoint.example.com",
					options: { azure_resource: "my-resource" },
					organizationId: "test-org-id",
				}),
			});
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain("custom base URL cannot be set");

			const stored = await db.query.providerKey.findFirst({
				where: { provider: { eq: "azure" } },
			});
			expect(stored).toBeUndefined();
		});

		test("still accepts a catalogue provider without a base URL when hosted", async () => {
			vi.stubEnv("HOSTED", "true");

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "azure",
					token: "azure-test-token",
					options: { azure_resource: "my-resource" },
					organizationId: "test-org-id",
				}),
			});
			expect(res.status).toBe(200);
		});

		test("keeps the custom provider base URL when hosted", async () => {
			vi.stubEnv("HOSTED", "true");
			await setPlan("enterprise");

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "custom",
					token: "custom-test-token",
					name: "mycustomprovider",
					baseUrl: "https://api.example.com",
					organizationId: "test-org-id",
				}),
			});
			expect(res.status).toBe(200);
		});

		test("allows the override on a self-hosted deployment", async () => {
			vi.stubEnv("HOSTED", "");
			await setPlan("enterprise");

			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "azure",
					token: "azure-test-token",
					baseUrl: "https://my-own-endpoint.example.com",
					organizationId: "test-org-id",
				}),
			});
			expect(res.status).toBe(200);
		});

		test.each([
			["azure_resource", "evil.example.com/x"],
			["azure_deployment_name", "gpt-4o/../../foo"],
			["azure_api_version", "2024-10-21&foo=bar"],
			["google_vertex_project_id", "../../project"],
		])(
			"rejects an option that reshapes the endpoint URL (%s)",
			async (option, value) => {
				vi.stubEnv("HOSTED", "true");

				const res = await app.request("/keys/provider", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Cookie: token,
					},
					body: JSON.stringify({
						provider: "azure",
						token: "azure-test-token",
						options: { azure_resource: "my-resource", [option]: value },
						organizationId: "test-org-id",
					}),
				});
				expect(res.status).toBe(400);

				const stored = await db.query.providerKey.findFirst({
					where: { provider: { eq: "azure" } },
				});
				expect(stored).toBeUndefined();
			},
		);
	});

	test("POST /keys/provider with duplicate provider", async () => {
		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "openai",
				token: "test-provider-token-2",
				organizationId: "test-org-id",
			}),
		});
		expect(res.status).toBe(200);

		const providerKeys = await db.query.providerKey.findMany({
			where: {
				provider: {
					eq: "openai",
				},
			},
		});
		expect(providerKeys).toHaveLength(2);
	});

	test("POST /keys/provider rejects duplicate custom provider names", async () => {
		await setPlan("enterprise");
		await db.insert(tables.providerKey).values({
			id: "test-custom-provider-key-id",
			...encryptProviderKeyForStorage(
				"test-custom-provider-token",
				"test-custom-provider-key-id",
				"test-org-id",
			),
			provider: "custom",
			name: "mycustomprovider",
			baseUrl: "https://example.com",
			organizationId: "test-org-id",
		});

		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "custom",
				token: "test-custom-provider-token-2",
				name: "mycustomprovider",
				baseUrl: "https://example-2.com",
				organizationId: "test-org-id",
			}),
		});
		expect(res.status).toBe(400);
	});

	test("PATCH /keys/provider/{id}", async () => {
		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				status: "inactive",
			}),
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json).toHaveProperty("message");
		expect(json).toHaveProperty("providerKey");
		expect(json.providerKey.status).toBe("inactive");

		// Verify the key was updated in the database
		const providerKey = await db.query.providerKey.findFirst({
			where: {
				id: {
					eq: "test-provider-key-id",
				},
			},
		});
		expect(providerKey).not.toBeNull();
		expect(providerKey?.status).toBe("inactive");
	});

	test("PATCH /keys/provider/{id} updates its description", async () => {
		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ description: "Batch jobs" }),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.providerKey.description).toBe("Batch jobs");

		const providerKey = await db.query.providerKey.findFirst({
			where: { id: { eq: "test-provider-key-id" } },
		});
		expect(providerKey?.description).toBe("Batch jobs");
	});

	describe("spend limits", () => {
		async function patchKey(body: Record<string, unknown>) {
			return await app.request("/keys/provider/test-provider-key-id", {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify(body),
			});
		}

		test("POST /keys/provider stores an optional spend limit", async () => {
			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "inference.net",
					token: "inference-test-token",
					organizationId: "test-org-id",
					usageLimit: "25.50",
				}),
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.usageLimit).toBe("25.50");
			expect(Number(json.providerKey.usage)).toBe(0);
		});

		test("POST /keys/provider rejects a malformed spend limit", async () => {
			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({
					provider: "inference.net",
					token: "inference-test-token",
					organizationId: "test-org-id",
					usageLimit: "not-a-number",
				}),
			});
			expect(res.status).toBe(400);
		});

		test("PATCH sets and clears the spend limit", async () => {
			const set = await patchKey({ usageLimit: "10" });
			expect(set.status).toBe(200);
			expect((await set.json()).providerKey.usageLimit).toBe("10");

			const clear = await patchKey({ usageLimit: null });
			expect(clear.status).toBe(200);
			expect((await clear.json()).providerKey.usageLimit).toBeNull();
		});

		test("refuses to re-enable a key still at its spend limit", async () => {
			// Simulate the worker's auto-deactivation at the cap.
			await db
				.update(tables.providerKey)
				.set({ usageLimit: "5", usage: "5.10", status: "inactive" })
				.where(eq(tables.providerKey.id, "test-provider-key-id"));

			const rejected = await patchKey({ status: "active" });
			expect(rejected.status).toBe(400);
			expect(await rejected.text()).toContain("spend limit");

			// Raising the limit in the same request is the intended path back.
			const raised = await patchKey({ status: "active", usageLimit: "50" });
			expect(raised.status).toBe(200);
			const json = await raised.json();
			expect(json.providerKey.status).toBe("active");
			expect(json.providerKey.usageLimit).toBe("50");
		});
	});

	test("refuses to re-enable a key whose stored options are invalid", async () => {
		// A row stored before the Azure resource was validated on create.
		await db
			.update(tables.providerKey)
			.set({
				provider: "azure",
				status: "inactive",
				options: { azure_resource: "my-resource.openai.azure.com" },
			})
			.where(eq(tables.providerKey.id, "test-provider-key-id"));

		const patchKey = async (body: Record<string, unknown>) =>
			await app.request("/keys/provider/test-provider-key-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify(body),
			});

		const rejected = await patchKey({ status: "active" });
		expect(rejected.status).toBe(400);
		expect(await rejected.text()).toContain("azure_resource");

		// Other edits, including deactivation, stay possible.
		expect((await patchKey({ status: "inactive" })).status).toBe(200);
	});

	test("re-enables a key whose stored options predate the create schema", async () => {
		// Create stores the Vertex project number it detects from the key, which
		// the user-facing project ID format rejects; the gateway accepts it.
		await db
			.update(tables.providerKey)
			.set({
				provider: "google-vertex",
				status: "inactive",
				options: { google_vertex_project_id: "123456789012" },
			})
			.where(eq(tables.providerKey.id, "test-provider-key-id"));

		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "PATCH",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ status: "active" }),
		});
		expect(res.status).toBe(200);
	});

	describe("rate limits", () => {
		async function patchKey(body: Record<string, unknown>) {
			return await app.request("/keys/provider/test-provider-key-id", {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify(body),
			});
		}

		test("PATCH sets, keeps and clears request and token caps", async () => {
			const set = await patchKey({ maxRpm: 60, maxTpd: 1_000_000 });
			expect(set.status).toBe(200);
			expect((await set.json()).providerKey).toMatchObject({
				maxRpm: 60,
				maxRpd: null,
				maxTpm: null,
				maxTpd: 1_000_000,
			});

			const partial = await patchKey({ maxTpm: 50_000 });
			expect(partial.status).toBe(200);
			expect((await partial.json()).providerKey).toMatchObject({
				maxRpm: 60,
				maxTpm: 50_000,
				maxTpd: 1_000_000,
			});

			const clear = await patchKey({ maxRpm: null });
			expect(clear.status).toBe(200);
			expect((await clear.json()).providerKey.maxRpm).toBeNull();
		});

		test("PATCH sets the cap mode, defaulting to strict", async () => {
			const before = await patchKey({ maxRpm: 60 });
			expect((await before.json()).providerKey.rateLimitMode).toBe("strict");

			const soft = await patchKey({ rateLimitMode: "soft" });
			expect(soft.status).toBe(200);
			expect((await soft.json()).providerKey).toMatchObject({
				maxRpm: 60,
				rateLimitMode: "soft",
			});

			expect((await patchKey({ rateLimitMode: "loose" })).status).toBe(400);
		});

		test("PATCH rejects caps below 1", async () => {
			const res = await patchKey({ maxRpm: 0 });
			expect(res.status).toBe(400);
		});

		describe("per model", () => {
			const [first, second] = getProviderModelIds("openai");

			test("PATCH sets, normalizes and clears per-model caps", async () => {
				const valid = await patchKey({
					modelRateLimits: {
						[second]: { maxRpm: 12, maxTpd: null },
						[first]: { maxTpm: 5000 },
						// A model with no cap left is dropped before validation.
						"not-an-openai-model": { maxRpm: null },
					},
				});
				expect(valid.status).toBe(200);
				const json = await valid.json();
				expect(json.providerKey.modelRateLimits).toEqual({
					[first]: { maxTpm: 5000 },
					[second]: { maxRpm: 12 },
				});
				// Key-wide caps are untouched.
				expect(json.providerKey.maxRpm).toBeNull();

				const emptied = await patchKey({
					modelRateLimits: { [first]: { maxRpm: null } },
				});
				expect((await emptied.json()).providerKey.modelRateLimits).toBeNull();

				await patchKey({ modelRateLimits: { [first]: { maxRpm: 1 } } });
				const cleared = await patchKey({ modelRateLimits: null });
				expect(cleared.status).toBe(200);
				expect((await cleared.json()).providerKey.modelRateLimits).toBeNull();
			});

			test("PATCH rejects models the provider does not serve and invalid caps", async () => {
				const unknown = await patchKey({
					modelRateLimits: { "not-an-openai-model": { maxRpm: 1 } },
				});
				expect(unknown.status).toBe(400);
				expect(await unknown.text()).toContain("not-an-openai-model");

				expect(
					(await patchKey({ modelRateLimits: { [first]: { maxRpm: 0 } } }))
						.status,
				).toBe(400);
				expect(
					(await patchKey({ modelRateLimits: { [first]: { maxRpx: 1 } } }))
						.status,
				).toBe(400);
			});

			test("PATCH audits per-model cap changes", async () => {
				const res = await patchKey({
					modelRateLimits: { [first]: { maxRpm: 12 } },
				});
				expect(res.status).toBe(200);

				const entry = await db.query.auditLog.findFirst({
					where: {
						resourceId: { eq: "test-provider-key-id" },
						action: { eq: "provider_key.update" },
					},
				});
				expect(
					(
						entry?.metadata as {
							changes?: { modelRateLimits?: { old: unknown; new: unknown } };
						}
					)?.changes?.modelRateLimits,
				).toEqual({ old: null, new: { [first]: { maxRpm: 12 } } });
			});
		});
	});

	describe("allowed models", () => {
		// Taken from the catalogue rather than hardcoded so the assertions do not
		// rot when a model is retired.
		const openaiModels = getProviderModelIds("openai");

		async function createKey(body: Record<string, unknown>) {
			return await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "openai",
					token: "sk-restricted",
					organizationId: "test-org-id",
					...body,
				}),
			});
		}

		async function patchKey(body: Record<string, unknown>) {
			return await app.request("/keys/provider/test-provider-key-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify(body),
			});
		}

		test("stores a normalized list on create and returns it", async () => {
			const [first, second] = openaiModels;
			const res = await createKey({
				allowedModels: [` ${first} `, second, first, ""],
			});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.allowedModels).toEqual([first, second]);

			const stored = await db.query.providerKey.findFirst({
				where: { id: { eq: json.providerKey.id } },
			});
			expect(stored?.allowedModels).toEqual([first, second]);
		});

		test("treats an empty list as no restriction", async () => {
			const res = await createKey({ allowedModels: [] });
			expect(res.status).toBe(200);
			expect((await res.json()).providerKey.allowedModels).toBeNull();
		});

		test("rejects a model the provider does not serve", async () => {
			const res = await createKey({
				allowedModels: ["definitely-not-a-model"],
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("definitely-not-a-model");
		});

		test("validates the key against one of its own allowed models", async () => {
			const validate = vi.mocked(validateProviderKey);
			validate.mockClear();

			const res = await createKey({ allowedModels: [openaiModels[0]] });
			expect(res.status).toBe(200);
			// Sixth argument is the pinned model: a restricted key must not be
			// probed with the provider's default validation model, which the
			// upstream account may not have.
			expect(validate.mock.calls[0]?.[5]).toBe(openaiModels[0]);
		});

		test("rejects allowed models on a custom provider key", async () => {
			await setPlan("enterprise");
			const res = await createKey({
				provider: "custom",
				name: "myprovider",
				baseUrl: "https://api.example.com",
				allowedModels: [openaiModels[0]],
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("custom provider keys");
		});

		test("PATCH sets, lists and clears the restriction", async () => {
			const set = await patchKey({ allowedModels: [openaiModels[0]] });
			expect(set.status).toBe(200);
			expect((await set.json()).providerKey.allowedModels).toEqual([
				openaiModels[0],
			]);

			const listed = await app.request("/keys/provider", {
				headers: { Cookie: token },
			});
			const listJson = await listed.json();
			expect(
				listJson.providerKeys.find(
					(key: { id: string }) => key.id === "test-provider-key-id",
				).allowedModels,
			).toEqual([openaiModels[0]]);

			const clear = await patchKey({ allowedModels: null });
			expect(clear.status).toBe(200);
			expect((await clear.json()).providerKey.allowedModels).toBeNull();
		});

		test("PATCH rejects a model the provider does not serve", async () => {
			const res = await patchKey({ allowedModels: ["not-an-openai-model"] });
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("not-an-openai-model");
		});

		test("PATCH audits the change", async () => {
			const res = await patchKey({ allowedModels: [openaiModels[0]] });
			expect(res.status).toBe(200);

			const entry = await db.query.auditLog.findFirst({
				where: {
					resourceId: { eq: "test-provider-key-id" },
					action: { eq: "provider_key.update" },
				},
			});
			expect(
				(
					entry?.metadata as {
						changes?: { allowedModels?: { new: string[] } };
					}
				)?.changes?.allowedModels?.new,
			).toEqual([openaiModels[0]]);
		});
	});

	test("DELETE /keys/provider/{id}", async () => {
		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "DELETE",
			headers: {
				Cookie: token,
			},
		});
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json).toHaveProperty("message");
		expect(json.message).toBe("Provider key deleted successfully");

		// Verify the key was soft-deleted in the database
		const providerKey = await db.query.providerKey.findFirst({
			where: {
				id: {
					eq: "test-provider-key-id",
				},
			},
		});
		expect(providerKey).not.toBeNull();
		// Non-custom keys first enter their teardown grace period.
		expect(providerKey?.status).toBe("pending_deletion");
		expect(providerKey?.deletionRequestedAt).toBeInstanceOf(Date);

		// Its owner sees it as deleted and can no longer edit it.
		const list = await app.request("/keys/provider", {
			headers: { Cookie: token },
		});
		const { providerKeys } = await list.json();
		expect(
			providerKeys.find(
				(key: { id: string }) => key.id === "test-provider-key-id",
			)?.status,
		).toBe("deleted");
		const patch = await app.request("/keys/provider/test-provider-key-id", {
			method: "PATCH",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({ status: "active" }),
		});
		expect(patch.status).toBe(404);
	});

	test("DELETE /keys/provider/{id} skips the grace period for a disabled key", async () => {
		await cdb
			.update(tables.providerKey)
			.set({ status: "inactive" })
			.where(eq(tables.providerKey.id, "test-provider-key-id"));

		const res = await app.request("/keys/provider/test-provider-key-id", {
			method: "DELETE",
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		const providerKey = await db.query.providerKey.findFirst({
			where: { id: { eq: "test-provider-key-id" } },
		});
		expect(providerKey?.status).toBe("deleted");
	});

	describe("PATCH /keys/provider/{id} complianceAttestation", () => {
		async function seedCustomKey(plan: "pro" | "enterprise" = "enterprise") {
			await db
				.update(tables.organization)
				.set({ plan })
				.where(eq(tables.organization.id, "test-org-id"));
			await db.insert(tables.providerKey).values({
				id: "test-custom-key-id",
				...encryptProviderKeyForStorage(
					"test-custom-token",
					"test-custom-key-id",
					"test-org-id",
				),
				provider: "custom",
				name: "mycustom",
				baseUrl: "https://example.com",
				organizationId: "test-org-id",
			});
		}

		async function patchAttestation(
			id: string,
			complianceAttestation: unknown,
		) {
			return await app.request(`/keys/provider/${id}`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({ complianceAttestation }),
			});
		}

		test("rejects attestation on a non-custom key", async () => {
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "test-org-id"));

			const res = await patchAttestation("test-provider-key-id", { soc2: 2 });
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain(
				"complianceAttestation can only be set on custom provider keys",
			);
		});

		test("rejects attestation for non-enterprise organizations", async () => {
			await seedCustomKey("pro");

			const res = await patchAttestation("test-custom-key-id", { soc2: 2 });
			expect(res.status).toBe(403);
			const json = await res.json();
			expect(json.message).toContain("enterprise plan");
		});

		test("stores server-side provenance and ignores client-supplied attestedByUserId", async () => {
			await seedCustomKey();

			const res = await patchAttestation("test-custom-key-id", {
				soc2: 2,
				apiTraining: false,
				headquarters: "US",
				attestedByUserId: "forged-user-id",
				attestedAt: "1999-01-01T00:00:00.000Z",
			});
			expect(res.status).toBe(200);

			const providerKey = await db.query.providerKey.findFirst({
				where: { id: { eq: "test-custom-key-id" } },
			});
			expect(providerKey?.complianceAttestation).toMatchObject({
				soc2: 2,
				apiTraining: false,
				headquarters: "US",
				attestedByUserId: "test-user-id",
			});
			expect(providerKey?.complianceAttestation?.attestedAt).not.toBe(
				"1999-01-01T00:00:00.000Z",
			);
			expect(
				new Date(providerKey!.complianceAttestation!.attestedAt!).getTime(),
			).toBeGreaterThan(Date.now() - 60_000);
		});

		test("null clears the attestation", async () => {
			await seedCustomKey();

			const set = await patchAttestation("test-custom-key-id", { soc2: 1 });
			expect(set.status).toBe(200);

			const clear = await patchAttestation("test-custom-key-id", null);
			expect(clear.status).toBe(200);

			const providerKey = await db.query.providerKey.findFirst({
				where: { id: { eq: "test-custom-key-id" } },
			});
			expect(providerKey?.complianceAttestation).toBeNull();
		});

		test("writes an audit log entry with old and new values", async () => {
			await seedCustomKey();

			const res = await patchAttestation("test-custom-key-id", { soc2: 2 });
			expect(res.status).toBe(200);

			const entries = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: "test-org-id" },
					action: { eq: "provider_key.update" },
				},
			});
			const entry = entries.find(
				(e) =>
					(
						e.metadata as {
							changes?: Record<string, { old: unknown; new: unknown }>;
						}
					)?.changes?.complianceAttestation,
			);
			expect(entry).toBeDefined();
			const change = (
				entry!.metadata as {
					changes: Record<string, { old: unknown; new: unknown }>;
				}
			).changes.complianceAttestation;
			expect(change.old).toBeNull();
			expect(change.new).toMatchObject({
				soc2: 2,
				attestedByUserId: "test-user-id",
			});
		});

		test("rejects invalid headquarters country codes", async () => {
			await seedCustomKey();

			for (const headquarters of ["USA", "us"]) {
				const res = await patchAttestation("test-custom-key-id", {
					headquarters,
				});
				expect(res.status).toBe(400);
			}
		});
	});

	describe("forwardCacheControl", () => {
		async function createCustom(body: Record<string, unknown>) {
			return await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "custom",
					token: "custom-test-token",
					name: "mycustom",
					baseUrl: "https://api.example.com",
					organizationId: "test-org-id",
					...body,
				}),
			});
		}

		async function patchKey(id: string, forwardCacheControl: boolean) {
			return await app.request(`/keys/provider/${id}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({ forwardCacheControl }),
			});
		}

		test("defaults to on for new custom keys", async () => {
			await setPlan("enterprise");
			const res = await createCustom({});
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.forwardCacheControl).toBe(true);
		});

		test("stores an explicit opt-out on create", async () => {
			await setPlan("enterprise");
			const res = await createCustom({ forwardCacheControl: false });
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.forwardCacheControl).toBe(false);
			const row = await db.query.providerKey.findFirst({
				where: { id: { eq: json.providerKey.id } },
			});
			expect(row?.forwardCacheControl).toBe(false);
		});

		test("stays off for catalogue provider keys and pre-existing rows", async () => {
			const row = await db.query.providerKey.findFirst({
				where: { id: { eq: "test-provider-key-id" } },
			});
			expect(row?.forwardCacheControl).toBe(false);
		});

		test("rejects the flag on a catalogue provider", async () => {
			const res = await app.request("/keys/provider", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					provider: "anthropic",
					token: "test-token",
					organizationId: "test-org-id",
					forwardCacheControl: true,
				}),
			});
			expect(res.status).toBe(400);
			const patch = await patchKey("test-provider-key-id", true);
			expect(patch.status).toBe(400);
			const json = await patch.json();
			expect(json.message).toContain(
				"forwardCacheControl can only be set on custom provider keys",
			);
		});

		test("PATCH toggles the flag and audits the change", async () => {
			await setPlan("enterprise");
			const created = await createCustom({ forwardCacheControl: false });
			const { providerKey } = await created.json();

			const on = await patchKey(providerKey.id, true);
			expect(on.status).toBe(200);
			expect((await on.json()).providerKey.forwardCacheControl).toBe(true);

			const entries = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: "test-org-id" },
					action: { eq: "provider_key.update" },
				},
			});
			const change = entries
				.map(
					(e) =>
						(
							e.metadata as {
								changes?: Record<string, { old: unknown; new: unknown }>;
							}
						)?.changes?.forwardCacheControl,
				)
				.find(Boolean);
			expect(change).toEqual({ old: false, new: true });

			const off = await patchKey(providerKey.id, false);
			expect((await off.json()).providerKey.forwardCacheControl).toBe(false);
		});
	});

	describe("PATCH /keys/provider/{id} rename", () => {
		async function seedCustomKey(id = "test-custom-key-id", name = "mycustom") {
			await setPlan("enterprise");
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("test-custom-token", id, "test-org-id"),
				provider: "custom",
				name,
				baseUrl: "https://example.com",
				organizationId: "test-org-id",
			});
		}

		async function patchName(id: string, name: string) {
			return await app.request(`/keys/provider/${id}`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({ name }),
			});
		}

		test("renames a custom provider key", async () => {
			await seedCustomKey();

			const res = await patchName("test-custom-key-id", "renamed-provider");
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.name).toBe("renamed-provider");

			const providerKey = await db.query.providerKey.findFirst({
				where: { id: { eq: "test-custom-key-id" } },
			});
			expect(providerKey?.name).toBe("renamed-provider");
		});

		test("rejects rename on a non-custom key", async () => {
			const res = await patchName("test-provider-key-id", "somename");
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain(
				"name can only be changed on custom provider keys",
			);
		});

		test("rejects a name already used by another custom provider", async () => {
			await seedCustomKey();
			await seedCustomKey("test-custom-key-id-two", "othercustom");

			const res = await patchName("test-custom-key-id", "othercustom");
			expect(res.status).toBe(400);
			const json = await res.json();
			expect(json.message).toContain(
				"A custom provider named 'othercustom' already exists",
			);
		});

		test("allows resubmitting the current name", async () => {
			await seedCustomKey();

			const res = await patchName("test-custom-key-id", "mycustom");
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.name).toBe("mycustom");
		});

		test("allows reusing the name of a soft-deleted custom provider", async () => {
			await seedCustomKey();
			await db.insert(tables.providerKey).values({
				id: "test-custom-key-deleted",
				...encryptProviderKeyForStorage(
					"test-custom-token-two",
					"test-custom-key-deleted",
					"test-org-id",
				),
				provider: "custom",
				name: "freedname",
				baseUrl: "https://example.com",
				organizationId: "test-org-id",
				status: "deleted",
			});

			const res = await patchName("test-custom-key-id", "freedname");
			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.providerKey.name).toBe("freedname");
		});

		test("rejects invalid name formats", async () => {
			await seedCustomKey();

			for (const name of ["My-Provider", "my_provider", "-my-provider", ""]) {
				const res = await patchName("test-custom-key-id", name);
				expect(res.status).toBe(400);
			}
		});

		test("rejects reserved and built-in provider names", async () => {
			await seedCustomKey();

			for (const name of ["dynamic", "custom", "openai", "llmgateway"]) {
				const res = await patchName("test-custom-key-id", name);
				expect(res.status).toBe(400);
			}
		});

		test("writes an audit log entry with old and new name", async () => {
			await seedCustomKey();

			const res = await patchName("test-custom-key-id", "renamed-provider");
			expect(res.status).toBe(200);

			const entries = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: "test-org-id" },
					action: { eq: "provider_key.update" },
				},
			});
			const entry = entries.find(
				(e) =>
					(
						e.metadata as {
							changes?: Record<string, { old: unknown; new: unknown }>;
						}
					)?.changes?.name,
			);
			expect(entry).toBeDefined();
			const change = (
				entry!.metadata as {
					changes: Record<string, { old: unknown; new: unknown }>;
				}
			).changes.name;
			expect(change.old).toBe("mycustom");
			expect(change.new).toBe("renamed-provider");
		});
	});

	describe("custom providers outside enterprise", () => {
		beforeEach(async () => {
			await db.insert(tables.providerKey).values({
				id: "test-custom-key-id",
				...encryptProviderKeyForStorage(
					"test-custom-token",
					"test-custom-key-id",
					"test-org-id",
				),
				provider: "custom",
				name: "mycustom",
				baseUrl: "https://example.com",
				organizationId: "test-org-id",
			});
		});

		async function patchCustomKey(body: Record<string, unknown>) {
			return await app.request("/keys/provider/test-custom-key-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify(body),
			});
		}

		test.each(["free", "pro"] as const)(
			"rejects creating a custom provider on the %s plan",
			async (plan) => {
				await setPlan(plan);
				const res = await app.request("/keys/provider", {
					method: "POST",
					headers: { "Content-Type": "application/json", Cookie: token },
					body: JSON.stringify({
						provider: "custom",
						token: "new-custom-token",
						name: "newcustom",
						baseUrl: "https://example-2.com",
						organizationId: "test-org-id",
					}),
				});
				expect(res.status).toBe(403);
				expect((await res.json()).message).toContain("enterprise plan");
			},
		);

		test.each(["free", "pro"] as const)(
			"rejects a base URL on a built-in provider on the %s plan",
			async (plan) => {
				await setPlan(plan);
				const res = await app.request("/keys/provider", {
					method: "POST",
					headers: { "Content-Type": "application/json", Cookie: token },
					body: JSON.stringify({
						provider: "xai",
						token: "new-xai-token",
						baseUrl: "https://example-2.com",
						organizationId: "test-org-id",
					}),
				});
				expect(res.status).toBe(403);
				expect((await res.json()).message).toContain("enterprise plan");
				const stored = await db.query.providerKey.findFirst({
					where: { provider: { eq: "xai" } },
				});
				expect(stored).toBeUndefined();
			},
		);

		test.each([
			{ name: "renamed" },
			{ description: "label" },
			{ usageLimit: "10" },
			{ customModelsOnly: true },
		])("rejects editing an existing custom provider: %o", async (body) => {
			const res = await patchCustomKey(body);
			expect(res.status).toBe(403);
			expect((await res.json()).message).toContain("enterprise plan");
		});

		test("still allows toggling status and deleting", async () => {
			const off = await patchCustomKey({ status: "inactive" });
			expect(off.status).toBe(200);
			const on = await patchCustomKey({ status: "active" });
			expect(on.status).toBe(200);

			const del = await app.request("/keys/provider/test-custom-key-id", {
				method: "DELETE",
				headers: { Cookie: token },
			});
			expect(del.status).toBe(200);
		});

		test("allows editing on the enterprise plan", async () => {
			await setPlan("enterprise");
			const res = await patchCustomKey({ description: "label" });
			expect(res.status).toBe(200);
		});
	});

	// The gateway resolves provider keys through a cached select (cdb) wrapped
	// in an SWR fallback mirror, both indexed by the provider_key table (see
	// apps/gateway/src/lib/cached-queries.ts). Mutations must go through cdb so
	// its onMutate busts both layers; otherwise the gateway serves stale keys
	// until the cache TTL expires.
	//
	// Each test uses its own org so the cache keys (SWR key and Drizzle query
	// hash, which includes the bind params) are unique per run — cached entries
	// in Redis outlive deleteAll() and would otherwise leak between runs.
	async function createCacheTestOrg() {
		const orgId = `cache-test-org-${crypto.randomUUID()}`;
		await db.insert(tables.organization).values({
			id: orgId,
			name: "Cache Test Organization",
			billingEmail: "cache-test@example.com",
			plan: "pro",
		});
		await db.insert(tables.userOrganization).values({
			id: `${orgId}-membership`,
			userId: "test-user-id",
			organizationId: orgId,
			role: "owner",
		});
		await db.insert(tables.project).values({
			id: `${orgId}-project`,
			name: "Cache Test Project",
			organizationId: orgId,
		});
		return orgId;
	}

	async function readActiveProviderKeys(orgId: string, provider: string) {
		const keys = await swrWrap(
			`providerKey:${orgId}:${provider}`,
			[getTableName(tables.providerKey)],
			async () =>
				await cdb
					.select()
					.from(tables.providerKey)
					.where(
						and(
							eq(tables.providerKey.status, "active"),
							eq(tables.providerKey.organizationId, orgId),
							eq(tables.providerKey.provider, provider),
						),
					),
		);
		await waitForSwrMirrorWrites();
		return keys;
	}

	test("POST /keys/provider makes the new key visible to cached lookups", async () => {
		const orgId = await createCacheTestOrg();

		// Prime both cache layers with the "no key" result.
		expect(await readActiveProviderKeys(orgId, "anthropic")).toHaveLength(0);
		expect(
			await redisClient.get(swrMirrorKey(`providerKey:${orgId}:anthropic`)),
		).not.toBeNull();

		const res = await app.request("/keys/provider", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				provider: "anthropic",
				token: "anthropic-test-token",
				organizationId: orgId,
			}),
		});
		expect(res.status).toBe(200);

		// The SWR mirror for the provider_key table must be gone...
		expect(
			await redisClient.get(swrMirrorKey(`providerKey:${orgId}:anthropic`)),
		).toBeNull();
		// ...and the cached select must serve the new key, not the stale miss.
		expect(await readActiveProviderKeys(orgId, "anthropic")).toHaveLength(1);
	});

	test("PATCH /keys/provider/{id} busts cached lookups of the key", async () => {
		const orgId = await createCacheTestOrg();
		await db.insert(tables.providerKey).values({
			id: `${orgId}-provider-key`,
			...encryptProviderKeyForStorage(
				"cache-test-provider-token",
				`${orgId}-provider-key`,
				orgId,
			),
			provider: "openai",
			organizationId: orgId,
		});

		// Prime both cache layers with the key still active.
		expect(await readActiveProviderKeys(orgId, "openai")).toHaveLength(1);
		expect(
			await redisClient.get(swrMirrorKey(`providerKey:${orgId}:openai`)),
		).not.toBeNull();

		const res = await app.request(`/keys/provider/${orgId}-provider-key`, {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				status: "inactive",
			}),
		});
		expect(res.status).toBe(200);

		// The SWR mirror for the provider_key table must be gone...
		expect(
			await redisClient.get(swrMirrorKey(`providerKey:${orgId}:openai`)),
		).toBeNull();
		// ...and the cached select must reflect the deactivation immediately.
		expect(await readActiveProviderKeys(orgId, "openai")).toHaveLength(0);
	});

	/**
	 * Order decides which key the gateway prefers: it tries index 0 first and
	 * only moves off it when that key is unhealthy.
	 */
	describe("PUT /keys/provider/order", () => {
		// The suite's beforeEach seeds "test-provider-key-id" for test-org-id, and
		// the endpoint requires the complete set for a scope, so cases against
		// that org drop it first rather than having to list it every time.
		async function seedKeys(orgId: string, ids: string[]) {
			if (orgId === "test-org-id") {
				await db
					.delete(tables.providerKey)
					.where(eq(tables.providerKey.id, "test-provider-key-id"));
			}
			for (const id of ids) {
				await db.insert(tables.providerKey).values({
					id,
					...encryptProviderKeyForStorage(`token-${id}`, id, orgId),
					provider: "openai",
					organizationId: orgId,
					status: "active",
				});
			}
		}

		async function reorder(body: Record<string, unknown>, cookie = token) {
			return await app.request("/keys/provider/order", {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		}

		// Mirrors the gateway's findProviderKey exactly — same SWR key, same
		// ORDER BY — so the assertion is about the order the gateway would
		// actually serve, not just about row presence.
		async function readGatewayOrder(orgId: string) {
			const keys = await swrWrap(
				`providerKey:${orgId}:openai`,
				[getTableName(tables.providerKey)],
				async () =>
					await cdb
						.select()
						.from(tables.providerKey)
						.where(
							and(
								eq(tables.providerKey.status, "active"),
								eq(tables.providerKey.organizationId, orgId),
								eq(tables.providerKey.provider, "openai"),
							),
						)
						.orderBy(
							asc(tables.providerKey.sortOrder),
							asc(tables.providerKey.createdAt),
							asc(tables.providerKey.id),
						),
			);
			await waitForSwrMirrorWrites();
			return keys.map((key) => key.id);
		}

		async function storedOrder(orgId: string) {
			const rows = await db.query.providerKey.findMany({
				where: { organizationId: { eq: orgId }, provider: { eq: "openai" } },
			});
			return (
				rows
					.slice()
					// id tiebreak: the rejection cases assert every key is still
					// unpositioned, so every sortOrder is null and the numeric compare
					// returns 0 for every pair. Without it the assertion depends on
					// Postgres heap order.
					.sort(
						(a, b) =>
							(a.sortOrder ?? 99) - (b.sortOrder ?? 99) ||
							a.id.localeCompare(b.id),
					)
					.map((row) => [row.id, row.sortOrder] as const)
			);
		}

		test("requires authentication", async () => {
			const res = await app.request("/keys/provider/order", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					organizationId: "test-org-id",
					provider: "openai",
					providerKeyIds: ["a"],
				}),
			});
			expect(res.status).toBe(401);
		});

		test("persists the submitted order and serves it from the list", async () => {
			await seedKeys("test-org-id", ["key-a", "key-b", "key-c"]);

			const res = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-c", "key-a", "key-b"],
			});
			expect(res.status).toBe(200);

			expect(await storedOrder("test-org-id")).toEqual([
				["key-c", 0],
				["key-a", 1],
				["key-b", 2],
			]);

			const listed = await app.request("/keys/provider", {
				headers: { Cookie: token },
			});
			const json = (await listed.json()) as {
				providerKeys: { id: string; provider: string }[];
			};
			expect(
				json.providerKeys
					.filter((key) => key.provider === "openai")
					.map((key) => key.id),
			).toEqual(["key-c", "key-a", "key-b"]);
		});

		test("rejects duplicate ids without writing", async () => {
			await seedKeys("test-org-id", ["key-a", "key-b"]);

			const res = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-a", "key-a"],
			});
			expect(res.status).toBe(400);
			expect(await storedOrder("test-org-id")).toEqual([
				["key-a", null],
				["key-b", null],
			]);
		});

		test("rejects an out-of-date list without writing", async () => {
			await seedKeys("test-org-id", ["key-a", "key-b", "key-c"]);

			const res = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-b", "key-a"],
			});
			expect(res.status).toBe(409);
			// Validate-before-write: a rejection must leave every position alone.
			expect(await storedOrder("test-org-id")).toEqual([
				["key-a", null],
				["key-b", null],
				["key-c", null],
			]);
		});

		test("hides another organization's keys behind the same 404 as an unknown id", async () => {
			await seedKeys("test-org-id", ["key-a", "key-b"]);
			await db.insert(tables.organization).values({
				id: "other-org-id",
				name: "Other Organization",
				billingEmail: "other@example.com",
				plan: "pro",
			});
			await db.insert(tables.providerKey).values({
				id: "other-org-key",
				...encryptProviderKeyForStorage(
					"token-other",
					"other-org-key",
					"other-org-id",
				),
				provider: "openai",
				organizationId: "other-org-id",
				status: "active",
			});

			const foreign = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-a", "other-org-key"],
			});
			const unknown = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-a", "does-not-exist"],
			});

			expect(foreign.status).toBe(404);
			expect(unknown.status).toBe(404);
			// Identical wording, so a probe cannot distinguish the two.
			expect(await foreign.text()).toBe(await unknown.text());

			const otherRow = await db.query.providerKey.findFirst({
				where: { id: { eq: "other-org-key" } },
			});
			expect(otherRow?.sortOrder).toBeNull();
		});

		test("refuses an organization the caller does not administer", async () => {
			await db.insert(tables.organization).values({
				id: "unrelated-org-id",
				name: "Unrelated Organization",
				billingEmail: "unrelated@example.com",
				plan: "pro",
			});
			await db.insert(tables.providerKey).values({
				id: "unrelated-key",
				...encryptProviderKeyForStorage(
					"token-unrelated",
					"unrelated-key",
					"unrelated-org-id",
				),
				provider: "openai",
				organizationId: "unrelated-org-id",
				status: "active",
			});

			const res = await reorder({
				organizationId: "unrelated-org-id",
				provider: "openai",
				providerKeyIds: ["unrelated-key"],
			});
			expect(res.status).toBe(404);
		});

		test("excludes deleted keys and keeps inactive ones orderable", async () => {
			await seedKeys("test-org-id", ["key-a", "key-b"]);
			await db.insert(tables.providerKey).values({
				id: "key-gone",
				...encryptProviderKeyForStorage(
					"token-gone",
					"key-gone",
					"test-org-id",
				),
				provider: "openai",
				organizationId: "test-org-id",
				status: "deleted",
			});
			await cdb
				.update(tables.providerKey)
				.set({ status: "inactive" })
				.where(eq(tables.providerKey.id, "key-b"));

			// A deleted key is neither required...
			const ok = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-b", "key-a"],
			});
			expect(ok.status).toBe(200);

			// ...nor accepted.
			const withDeleted = await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-b", "key-a", "key-gone"],
			});
			expect(withDeleted.status).toBe(404);
		});

		test("audits a real change once and skips a no-op resubmit", async () => {
			await seedKeys("test-org-id", ["key-a", "key-b"]);

			await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-b", "key-a"],
			});
			await reorder({
				organizationId: "test-org-id",
				provider: "openai",
				providerKeyIds: ["key-b", "key-a"],
			});

			const events = await db.query.auditLog.findMany({
				where: { action: { eq: "provider_key.reorder" } },
			});
			expect(events).toHaveLength(1);
			const changes = events[0].metadata?.changes as
				{ order?: { new?: string[] } } | undefined;
			expect(changes?.order?.new).toEqual(["key-b", "key-a"]);
		});

		test("busts the gateway's cached order", async () => {
			const orgId = await createCacheTestOrg();
			await seedKeys(orgId, ["cache-key-a", "cache-key-b"]);

			// Prime both cache layers with the pre-reorder order.
			expect(await readGatewayOrder(orgId)).toEqual([
				"cache-key-a",
				"cache-key-b",
			]);

			const res = await reorder({
				organizationId: orgId,
				provider: "openai",
				providerKeyIds: ["cache-key-b", "cache-key-a"],
			});
			expect(res.status).toBe(200);

			// Written through cdb, so both layers were invalidated and the gateway
			// sees the new primary immediately rather than after the cache TTL.
			expect(await readGatewayOrder(orgId)).toEqual([
				"cache-key-b",
				"cache-key-a",
			]);
		});
	});
});
