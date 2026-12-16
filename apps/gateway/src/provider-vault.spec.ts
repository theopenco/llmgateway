import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import * as context from "@/chat/tools/resolve-provider-context.js";
import * as limits from "@/lib/provider-rate-limit.js";
import { runRealtimePreflight } from "@/realtime/preflight.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { inferencePaths } from "@/test-utils/gateway-security-paths.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import {
	encryptProviderKeyForStorage,
	encryptVaultReferenceForStorage,
	ProviderVaultError,
} from "@llmgateway/actions";
import { cdb, db, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type * as SafetyModule from "@llmgateway/shared/url-safety-node";

vi.mock("@llmgateway/shared/url-safety-node", async (original) => ({
	...(await original<typeof SafetyModule>()),
	fetchSafeUserUrl: vi.fn(),
}));

const vault = vi.mocked(fetchSafeUserUrl);
const upstream = vi.fn<typeof fetch>();
const ref = "routing-fixture";
const org = "org-id";
const auth = randomUUID();
const gatewayKey = randomUUID();
const versions = [randomUUID(), randomUUID()];
const headers = {
	Authorization: `Bearer ${gatewayKey}`,
	"Content-Type": "application/json",
};

function leaked(value: unknown) {
	const serialized = JSON.stringify(value);
	return [auth, ref, ...versions].some((part) => serialized.includes(part));
}

function chat(content: string, stream = false) {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers,
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			messages: [{ role: "user", content }],
			stream,
		}),
	});
}

function completion(content: string) {
	return Response.json({
		id: randomUUID(),
		object: "chat.completion",
		model: "gpt-4o-mini",
		created: 1,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content },
				finish_reason: "stop",
			},
		],
		usage: { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 },
	});
}

async function addVault(provider = "openai", sortOrder = 0) {
	const id = `vault-${provider}`;
	await cdb.insert(tables.providerKey).values({
		id,
		provider,
		organizationId: org,
		sortOrder,
		...encryptVaultReferenceForStorage(ref, id, org, provider),
	});
}

describe("runtime provider vault", () => {
	const harness = createGatewayApiTestHarness();
	beforeEach(async () => {
		await harness.setProjectMode("hybrid");
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage(gatewayKey),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		vi.stubEnv("LLM_OPENAI_API_KEY", randomUUID());
		vi.stubEnv("PROVIDER_KEY_VAULT_ADDR", "https://vault.example.com");
		vi.stubEnv("PROVIDER_KEY_VAULT_TOKEN", auth);
		vi.stubEnv(
			"PROVIDER_KEY_VAULT_SCOPES",
			`${org}/openai/${ref},${org}/xai/${ref}`,
		);
		vault
			.mockReset()
			.mockImplementation(async () =>
				Response.json({ data: { data: { token: versions[0] } } }),
			);
		upstream.mockReset().mockImplementation(async () => completion("ok"));
		vi.stubGlobal("fetch", upstream);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	test("resolves again on a warm key cache, attributes actual usage and never retains the value", async () => {
		await addVault();
		const stored = await db.query.providerKey.findFirst();
		for (const [i, token] of versions.entries()) {
			vault.mockResolvedValueOnce(Response.json({ data: { data: { token } } }));
			const raw = await completion(`ok ${token}`).text();
			upstream.mockResolvedValueOnce(
				new Response(i ? raw.replaceAll("-", "\\u002d") : raw, {
					headers: { "content-type": "application/json" },
				}),
			);
			const response = await chat(`version ${i}`);
			expect(response.status).toBe(200);
			expect(leaked(await response.text())).toBe(false);
			const [url, init] = upstream.mock.calls[i];
			expect(
				new Headers(init?.headers).get("Authorization") === `Bearer ${token}`,
			).toBe(true);
			expect(leaked([url, init?.body])).toBe(false);
		}
		expect(vault.mock.calls.length).toBe(2);
		const logs = await waitForLogs(2);
		expect(leaked(logs)).toBe(false);
		expect(
			logs.every(
				(row) =>
					row.usedMode === "api-keys" &&
					row.providerKeyId === stored?.id &&
					Number(row.promptTokens) === 17,
			),
		).toBe(true);
		expect(
			logs.map((row) => row.routingMetadata?.usedApiKeyHash).sort(),
		).toEqual(versions.map((version) => getApiKeyFingerprint(version)).sort());
		const after = await db.query.providerKey.findFirst();
		expect(
			after?.tokenCiphertext === stored?.tokenCiphertext && !leaked(after),
		).toBe(true);
		vi.stubEnv("PROVIDER_KEY_VAULT_TOKEN", undefined);
		const disabled = await chat("disabled");
		expect(disabled.status).toBe(503);
		expect(vault.mock.calls.length).toBe(2);
		expect(upstream.mock.calls.length).toBe(2);
	});

	test.each([false, true])(
		"a denied read rejects before egress, including streaming=%s",
		async (stream) => {
			await addVault();
			vault.mockRejectedValueOnce(new Error(`${auth} ${ref} ${versions[0]}`));
			const response = await chat("denied", stream);
			expect(response.status).toBe(503);
			expect(leaked(await response.text())).toBe(false);
			expect(upstream.mock.calls.length).toBe(0);
			expect(leaked(await waitForLogs(1))).toBe(false);
		},
	);

	test("does not retry a rejected vault key with platform credits or retain provider diagnostics", async () => {
		await addVault();
		upstream.mockResolvedValueOnce(
			Response.json({ error: { message: versions[0] } }, { status: 401 }),
		);
		const response = await chat("reject");
		expect(response.ok).toBe(false);
		expect(leaked(await response.text())).toBe(false);
		expect(upstream.mock.calls.length).toBe(1);
		expect(leaked(await waitForLogs(1))).toBe(false);
	});

	test.each([false, true])(
		"denied fallback resolution spends no provider quota (stream=%s)",
		async (stream) => {
			await harness.setProjectMode("api-keys");
			for (const provider of ["together-ai", "novita"]) {
				await cdb.insert(tables.providerKey).values({
					id: provider,
					organizationId: org,
					provider,
					...encryptProviderKeyForStorage(randomUUID(), provider, org),
				});
			}
			const reserve = vi.spyOn(limits, "checkProviderRateLimit");
			const original = context.resolveProviderContext;
			const resolve = vi
				.spyOn(context, "resolveProviderContext")
				.mockImplementation(async (...args) => {
					if (args[0].providerId !== reserve.mock.calls[0]?.[1]) {
						throw new ProviderVaultError();
					}
					return await original(...args);
				});
			upstream.mockResolvedValueOnce(
				Response.json(
					{ error: { message: "temporarily unavailable" } },
					{ status: 500 },
				),
			);
			try {
				const response = await app.request("/v1/chat/completions", {
					method: "POST",
					headers,
					body: JSON.stringify({
						model: "glm-4.7",
						stream,
						messages: [{ role: "user", content: "fallback quota" }],
					}),
				});
				await response.text();
				if (!stream) {
					expect(response.status).toBe(503);
				}
				expect(
					resolve.mock.calls.filter(
						([candidate]) =>
							candidate.providerId !== reserve.mock.calls[0]?.[1],
					).length,
				).toBe(1);
				expect(reserve.mock.calls.length).toBe(1);
				expect(upstream.mock.calls.length).toBe(1);
			} finally {
				reserve.mockRestore();
				resolve.mockRestore();
			}
		},
	);

	test.each([true, false])(
		"a retry after an inline key uses its selected vault key or stops (available=%s)",
		async (available) => {
			const inline = randomUUID();
			await cdb.insert(tables.providerKey).values({
				id: "inline",
				organizationId: org,
				provider: "openai",
				sortOrder: 0,
				...encryptProviderKeyForStorage(inline, "inline", org),
			});
			await addVault("openai", 1);
			upstream.mockResolvedValueOnce(
				Response.json({ error: { message: "denied" } }, { status: 401 }),
			);
			if (!available) {
				vault.mockResolvedValueOnce(new Response(auth, { status: 403 }));
			}
			const response = await chat("retry");
			expect(response.status).toBe(available ? 200 : 503);
			expect(leaked(await response.text())).toBe(false);
			expect(vault.mock.calls.length).toBe(1);
			expect(upstream.mock.calls.length).toBe(available ? 2 : 1);
			expect(
				new Headers(upstream.mock.calls[0][1]?.headers).get("Authorization") ===
					`Bearer ${inline}`,
			).toBe(true);
			if (available) {
				expect(
					new Headers(upstream.mock.calls[1][1]?.headers).get(
						"Authorization",
					) === `Bearer ${versions[0]}`,
				).toBe(true);
			}
		},
	);

	test.each(
		inferencePaths.filter(({ path }) =>
			[
				"/v1/responses",
				"/v1/messages",
				"/v1/embeddings",
				"/v1/moderations",
				"/v1/audio/transcriptions",
				"/v1/ai/language-model",
				"/v2/ai/language-model",
				"/v3/ai/language-model",
				"/v4/ai/language-model",
			].includes(path),
		),
	)(
		"$path refuses an out-of-scope reference on a cached row",
		async ({ path, body, multipart }) => {
			await harness.setProjectMode("api-keys");
			await addVault(multipart ? "xai" : "openai");
			vi.stubEnv("PROVIDER_KEY_VAULT_SCOPES", `other/openai/${ref}`);
			const response = await app.request(path, {
				method: "POST",
				headers: {
					Authorization: headers.Authorization,
					...(!multipart ? { "Content-Type": "application/json" } : {}),
					...(path.includes("/ai/language-model")
						? { "ai-language-model-id": "gpt-4o-mini" }
						: {}),
				},
				body: multipart ? multipart() : JSON.stringify(body),
			});
			const text = await response.text();
			expect(text.includes("vault credential is unavailable")).toBe(true);
			expect(leaked(text)).toBe(false);
			expect(vault.mock.calls.length + upstream.mock.calls.length).toBe(0);
		},
	);

	test("realtime preflight checks scope before upgrading", async () => {
		await addVault();
		vi.stubEnv("PROVIDER_KEY_VAULT_SCOPES", "");
		await expect(
			runRealtimePreflight({
				token: gatewayKey,
				requestedModel: "gpt-realtime",
			}),
		).rejects.toMatchObject({ code: "provider_vault_unavailable" });
		expect(vault.mock.calls.length + upstream.mock.calls.length).toBe(0);
	});
});
