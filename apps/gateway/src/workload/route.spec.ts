import { randomUUID } from "node:crypto";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { app } from "@/app.js";
import { openAIErrorSchema } from "@/lib/error-schemas.js";
import { runRealtimePreflight } from "@/realtime/preflight.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { inferencePaths } from "@/test-utils/gateway-security-paths.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyHashSecret,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

import type { JWK, JWTPayload } from "jose";

const binding = {
	id: "build",
	issuer: "https://issuer.example",
	subject: "repo:example/build:ref:refs/heads/main",
	audience: "gateway-build",
	projectId: "project-id",
	apiKeyId: "build-key",
	jwks: { keys: [] as JWK[] },
};
const trustedIp = "198.51.100.10";
const headers = {
	"Content-Type": "application/json",
	"X-Client-Ip": trustedIp,
};
const env = "GATEWAY_WORKLOAD_OIDC_BINDINGS";
const hashEnv = "GATEWAY_API_KEY_HASH_SECRET";
let signingKey: CryptoKey;

function assertion(
	claims: JWTPayload = {},
	key: CryptoKey | Uint8Array = signingKey,
	alg = "RS256",
	kid = "current",
	jku?: string,
) {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT({
		iss: binding.issuer,
		sub: binding.subject,
		aud: binding.audience,
		iat: now,
		exp: now + 1800,
		jti: randomUUID(),
		...claims,
	})
		.setProtectedHeader({ alg, kid, jku })
		.sign(key);
}

function exchange(subjectToken: string, extra = {}, ip = trustedIp) {
	return app.request("/v1/workload/token", {
		method: "POST",
		headers: { ...headers, "X-Client-Ip": ip, "X-Forwarded-For": trustedIp },
		body: JSON.stringify({
			binding_id: binding.id,
			subject_token: subjectToken,
			...extra,
		}),
	});
}

async function mint(claims?: JWTPayload) {
	const response = await exchange(await assertion(claims));
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toContain("no-store");
	const grant = (await response.json()) as {
		access_token: string;
		expires_in: number;
		token_type: string;
	};
	expect(grant.token_type).toBe("Bearer");
	expect(Object.keys(grant).sort()).toEqual([
		"access_token",
		"expires_in",
		"token_type",
	]);
	return grant;
}

function chat(token: string, ip = trustedIp, model = "openai/gpt-4o-mini") {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			...headers,
			Authorization: `Bearer ${token}`,
			"X-Client-Ip": ip,
			"X-Forwarded-For": trustedIp,
			"X-No-Fallback": "true",
		},
		body: JSON.stringify({
			model,
			messages: [{ role: "user", content: "Hello!" }],
		}),
	});
}

describe("workload identity exchange", () => {
	const harness = createGatewayApiTestHarness();

	test("publishes the exchange and revocation contracts", async () => {
		const response = await app.request("/openapi.json");
		expect(response.status).toBe(200);
		const { paths } = (await response.json()) as {
			paths: Record<string, { post: Record<string, unknown> }>;
		};
		const exchangeRoute = paths["/v1/workload/token"].post;
		expect(exchangeRoute.security).toEqual([]);
		expect(exchangeRoute.requestBody).toMatchObject({
			required: true,
			content: {
				"application/json": {
					schema: {
						required: ["binding_id", "subject_token"],
						additionalProperties: false,
					},
				},
			},
		});
		expect(exchangeRoute.responses).toMatchObject({
			200: {
				content: {
					"application/json": {
						schema: {
							required: ["access_token", "token_type", "expires_in"],
							properties: { expires_in: { maximum: 900 } },
						},
					},
				},
			},
			401: expect.anything(),
		});
		expect(paths["/v1/workload/revoke"].post).toMatchObject({
			security: [{ bearerAuth: [] }],
			responses: { 204: expect.anything(), 401: expect.anything() },
		});
	});

	test("resolves and revokes older grants across rotation and rollback", async () => {
		const previous = getApiKeyHashSecret();
		const jwt = await assertion();
		const response = await exchange(jwt);
		expect(response.status).toBe(200);
		const { access_token } = (await response.json()) as {
			access_token: string;
		};
		vi.stubEnv(hashEnv, `${randomUUID()},${previous}`);
		expect((await exchange(jwt)).status).toBe(401);
		expect((await chat(access_token)).status).toBe(200);
		const revoked = await app.request("/v1/workload/revoke", {
			method: "POST",
			headers: { Authorization: `Bearer ${access_token}` },
		});
		expect(revoked.status).toBe(204);
		vi.stubEnv(hashEnv, previous);
		expect((await chat(access_token)).status).toBe(401);
		expect((await exchange(jwt)).status).toBe(401);
	});

	test("claims an assertion once across concurrent exchanges with overlapping keyrings", async () => {
		const previous = getApiKeyHashSecret();
		const jwt = await assertion();
		vi.stubEnv(hashEnv, `${randomUUID()},${previous}`);
		const evaluate = redisClient.eval.bind(redisClient);
		vi.spyOn(redisClient, "eval").mockImplementation((...args) => {
			if (String(args[2]).startsWith("workload:used:")) {
				vi.stubEnv(hashEnv, previous);
			}
			return evaluate(...args);
		});
		const responses = await Promise.all([exchange(jwt), exchange(jwt)]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
		expect((await exchange(jwt)).status).toBe(401);
	});

	test("rechecks the remaining grant lifetime after Redis acknowledges issuance", async () => {
		const now = Math.floor(Date.now() / 1000);
		vi.useFakeTimers({ toFake: ["Date"], now: now * 1000 });
		try {
			const evaluate = redisClient.eval.bind(redisClient);
			vi.spyOn(redisClient, "eval").mockImplementation(async (...args) => {
				const result = await evaluate(...args);
				if (String(args[2]).startsWith("workload:used:")) {
					vi.setSystemTime(Date.now() + 5000);
				}
				return result;
			});
			const expired = await exchange(await assertion({ exp: now + 5 }));
			expect(expired.status).toBe(401);
			expect(await expired.json()).not.toHaveProperty("access_token");
			expect((await mint()).expires_in).toBe(895);
		} finally {
			vi.useRealTimers();
		}
	});

	test("leaves the same assertion usable if Redis rejects the grant write", async () => {
		vi.stubEnv(hashEnv, `${randomUUID()},${getApiKeyHashSecret()}`);
		const jwt = await assertion();
		const evaluate = redisClient.eval.bind(redisClient);
		const fault = vi
			.spyOn(redisClient, "eval")
			.mockImplementation((...args) => {
				// Force the grant write to fail after all replay claims.
				if (String(args[2]).startsWith("workload:used:")) {
					args[args.length - 1] = "0";
				}
				return evaluate(...args);
			});
		expect((await exchange(jwt)).status).toBe(500);
		fault.mockRestore();
		const retry = await exchange(jwt);
		expect(retry.status).toBe(200);
		const { access_token } = (await retry.json()) as { access_token: string };
		expect((await chat(access_token)).status).toBe(200);
		expect((await exchange(jwt)).status).toBe(401);
	});

	test("accepts an assertion only from nbf and requires a fresh one after 15 minutes", async () => {
		const now = Math.floor(Date.now() / 1000);
		vi.useFakeTimers({ toFake: ["Date"], now: now * 1000 });
		try {
			const jwt = await assertion({ nbf: now + 1 });
			expect((await exchange(jwt)).status).toBe(401);
			vi.setSystemTime((now + 1) * 1000);
			const response = await exchange(jwt);
			expect(response.status).toBe(200);
			const { access_token } = (await response.json()) as {
				access_token: string;
			};
			vi.setSystemTime((now + 901) * 1000);
			expect((await chat(access_token)).status).toBe(401);
			expect((await exchange(jwt)).status).toBe(401);
			const fresh = await mint();
			expect((await chat(fresh.access_token)).status).toBe(200);
		} finally {
			vi.useRealTimers();
		}
	});
	beforeAll(async () => {
		const pair = await generateKeyPair("RS256");
		signingKey = pair.privateKey;
		binding.jwks.keys = [
			{
				...(await exportJWK(pair.publicKey)),
				alg: "RS256",
				kid: "current",
				use: "sig",
			},
		];
	});
	beforeEach(async () => {
		vi.stubEnv(env, JSON.stringify([binding]));
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		vi.stubEnv("LLM_OPENAI_BASE_URL", harness.mockServerUrl);
		await db.insert(tables.apiKey).values({
			id: binding.apiKeyId,
			...hashApiKeyForStorage(randomUUID()),
			projectId: binding.projectId,
			createdBy: "user-id",
			description: "Build workload",
		});
		await db.insert(tables.apiKeyIamRule).values([
			{
				apiKeyId: binding.apiKeyId,
				ruleType: "allow_models",
				ruleValue: { models: ["gpt-4o-mini"] },
			},
			{
				apiKeyId: binding.apiKeyId,
				ruleType: "allow_ip_cidrs",
				ruleValue: { ipCidrs: [`${trustedIp}/32`] },
			},
		]);
		await db.insert(tables.providerKey).values({
			id: "build-provider",
			...encryptProviderKeyForStorage(randomUUID(), "build-provider", "org-id"),
			organizationId: "org-id",
			provider: "openai",
			baseUrl: harness.mockServerUrl,
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	test("uses the existing scoped key and bills actual provider usage", async () => {
		const grant = await mint();
		expect(grant.expires_in).toBeGreaterThan(0);
		expect(grant.expires_in).toBeLessThanOrEqual(900);
		const response = await chat(grant.access_token);
		expect(response.status, await response.clone().text()).toBe(200);
		const { usage } = (await response.json()) as {
			usage: { prompt_tokens: number; completion_tokens: number };
		};
		const logs = await waitForLogs();
		expect(logs).toHaveLength(1);
		expect(logs[0].apiKeyId).toBe(binding.apiKeyId);
		expect(logs[0].projectId).toBe(binding.projectId);
		expect(Number(logs[0].promptTokens)).toBe(usage.prompt_tokens);
		expect(Number(logs[0].completionTokens)).toBe(usage.completion_tokens);
		expect(Number(logs[0].cost)).toBeGreaterThan(0);
	});

	test("pins the issuer, public key, algorithm and exact claims without network discovery", async () => {
		const now = Math.floor(Date.now() / 1000);
		const other = await generateKeyPair("RS256");
		const network = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("unexpected egress"));
		for (const jwt of [
			await assertion({ iss: "https://untrusted.example" }),
			await assertion({ sub: binding.subject + "x" }),
			await assertion({ aud: "wrong" }),
			await assertion({ aud: [binding.audience, "other"] }),
			await assertion({ exp: undefined }),
			await assertion({ exp: now }),
			await assertion({ iat: now + 30 }),
			await assertion({ nbf: now + 30 }),
			await assertion({}, other.privateKey),
			await assertion({ iat: now, exp: now + 3601 }),
			await assertion(
				{},
				signingKey,
				"RS256",
				"current",
				"https://untrusted.example/keys",
			),
			(await assertion()).split(".").slice(0, 2).join(".") + ".",
			await assertion({}, signingKey, "RS256", "missing"),
			await assertion(
				{},
				new TextEncoder().encode(JSON.stringify(binding.jwks)),
				"HS256",
			),
		]) {
			const result = await exchange(jwt);
			expect(result.status).toBe(401);
			const body = await result.text();
			expect(body.includes(jwt)).toBe(false);
			expect(openAIErrorSchema.safeParse(JSON.parse(body)).success).toBe(true);
		}
		expect(network).not.toHaveBeenCalled();
	});

	test("limits binding configuration to 128 KiB of UTF-8", async () => {
		const subject = "é";
		const config = JSON.stringify([{ ...binding, subject }]);
		const limit = 128 * 1024;
		const exact = config + " ".repeat(limit - Buffer.byteLength(config));
		const jwt = await assertion({ sub: subject });
		vi.stubEnv(env, exact + " ");
		expect((await exchange(jwt)).status).toBe(401);
		vi.stubEnv(env, exact);
		expect((await exchange(jwt)).status).toBe(200);
	});

	test("is opt-in, bounds the request, and rejects ambiguous and cross-project bindings", async () => {
		const jwt = await assertion();
		expect(
			(await exchange(jwt, { issuer: "https://untrusted.example" })).status,
		).toBe(400);
		expect(
			(await exchange(jwt, { projectId: "other", apiKeyId: "other" })).status,
		).toBe(400);
		expect((await exchange(jwt, { expires_in: 901 })).status).toBe(400);
		const oversized = await exchange("x".repeat(30_000));
		expect(oversized.status).toBe(413);
		expect(openAIErrorSchema.safeParse(await oversized.json()).success).toBe(
			true,
		);
		const revoke = await app.request("/v1/workload/revoke", { method: "POST" });
		expect(revoke.status).toBe(401);
		expect(openAIErrorSchema.safeParse(await revoke.json()).success).toBe(true);
		for (const config of [
			undefined,
			"{",
			JSON.stringify([binding, binding]),
			JSON.stringify([{ ...binding, projectId: "other" }]),
		]) {
			vi.stubEnv(env, config);
			expect((await exchange(jwt)).status).toBe(401);
		}
	});

	test("applies the configured IP header at exchange and inference, plus IAM and key budgets", async () => {
		const deniedIp = "203.0.113.1";
		expect((await exchange(await assertion(), {}, deniedIp)).status).toBe(403);
		const { access_token: token } = await mint();
		expect((await chat(token, deniedIp)).status).toBe(403);
		expect((await chat(token, trustedIp, "openai/gpt-4o")).status).toBe(403);
		await db
			.update(tables.apiKey)
			.set({ usageLimit: "1", usage: "1" })
			.where(eq(tables.apiKey.id, binding.apiKeyId));
		const res = await chat(token);
		expect(res.status).toBe(401);
		expect(await res.text()).toContain("usage limit");
	});

	test("caps the grant at the earlier of assertion and key expiry and rechecks time on use", async () => {
		const now = Math.floor(Date.now() / 1000);
		const grant = await mint({ exp: now + 60 });
		expect(grant.expires_in).toBeLessThanOrEqual(60);
		await db
			.update(tables.apiKey)
			.set({ expiresAt: new Date((now + 30) * 1000) })
			.where(eq(tables.apiKey.id, binding.apiKeyId));
		expect((await mint()).expires_in).toBeLessThanOrEqual(30);
		await db
			.update(tables.apiKey)
			.set({ expiresAt: null })
			.where(eq(tables.apiKey.id, binding.apiKeyId));
		vi.spyOn(Date, "now").mockReturnValue((now + 60) * 1000);
		expect((await chat(grant.access_token)).status).toBe(401);
	});

	test("consumes an assertion only once and revokes a grant without affecting its siblings", async () => {
		const jwt = await assertion();
		const responses = await Promise.all([exchange(jwt), exchange(jwt)]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
		const { access_token: token } = (await responses
			.find((r) => r.ok)!
			.json()) as { access_token: string };
		const sibling = await mint();
		const revoked = await app.request("/v1/workload/revoke", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(revoked.status).toBe(204);
		expect((await chat(token)).status).toBe(401);
		expect((await exchange(jwt)).status).toBe(401);
		expect((await chat(sibling.access_token)).status).toBe(200);
	});

	test("rejects changed trust, rolled or disabled keys, removed scope and lost project grants", async () => {
		const { access_token: token } = await mint();
		vi.stubEnv(env, JSON.stringify([{ ...binding, subject: "changed" }]));
		expect((await chat(token)).status).toBe(401);
		vi.stubEnv(env, JSON.stringify([binding]));
		await db
			.update(tables.apiKey)
			.set(hashApiKeyForStorage(randomUUID()))
			.where(eq(tables.apiKey.id, binding.apiKeyId));
		expect((await chat(token)).status).toBe(401);
		const next = await mint();
		for (const change of [
			{ status: "inactive" },
			{ status: "active", kind: "playground" },
			{ kind: "regular", keyType: "platform_secret" },
			{ keyType: "user", expiresAt: new Date(0) },
		] as const) {
			await db
				.update(tables.apiKey)
				.set(change)
				.where(eq(tables.apiKey.id, binding.apiKeyId));
			expect((await chat(next.access_token)).status).toBe(401);
			expect((await exchange(await assertion())).status).toBe(401);
		}
		await db
			.update(tables.apiKey)
			.set({ expiresAt: null })
			.where(eq(tables.apiKey.id, binding.apiKeyId));
		await db
			.update(tables.apiKeyIamRule)
			.set({ status: "inactive" })
			.where(eq(tables.apiKeyIamRule.ruleType, "allow_models"));
		expect((await chat(next.access_token)).status).toBe(401);
		await db
			.update(tables.apiKeyIamRule)
			.set({ status: "active" })
			.where(eq(tables.apiKeyIamRule.apiKeyId, binding.apiKeyId));
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, "user-id"));
		expect((await chat(next.access_token)).status).toBe(401);
	});

	test("refuses management, stored state, MCP, OAuth and realtime credentials", async () => {
		const { access_token: token } = await mint();
		for (const path of [
			"/v1/key",
			"/v1/credits",
			"/v1/models",
			"/v1/files",
			"/v1/batches",
			"/v1/conversations/id",
			"/v1/responses/id",
			"/mcp",
			"/oauth/authorize",
			"/v4/ai/config",
		]) {
			const response = await app.request(path, {
				headers: { "x-api-key": token },
			});
			expect(response.status, path).toBe(401);
		}
		for (const path of [
			"/v1/responses",
			"/v1/realtime/client_secrets",
			"/v1/files",
			"/v1/batches",
			"/v1/conversations",
			"/v1/videos",
			"/oauth/token",
			"/mcp",
		]) {
			const response = await app.request(path, {
				method: "POST",
				headers: { ...headers, Authorization: `Bearer ${token}` },
				body: "{}",
			});
			expect(response.status, path).toBe(401);
		}
		await expect(
			runRealtimePreflight({ token, requestedModel: "gpt-realtime-mini" }),
		).rejects.toMatchObject({ status: 401 });
	});

	test("keeps model restrictions across stateless inference, multipart and SDK aliases", async () => {
		const { access_token: token } = await mint();
		await db
			.update(tables.apiKeyIamRule)
			.set({ ruleValue: { models: ["none"] } })
			.where(eq(tables.apiKeyIamRule.ruleType, "allow_models"));
		const network = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("unexpected egress"));
		for (const endpoint of inferencePaths) {
			const path = endpoint.path;
			const result = await app.request(path, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"X-Client-Ip": trustedIp,
					...(path.includes("/ai/language-model")
						? { "ai-language-model-id": "gpt-4o-mini" }
						: {}),
					...(!endpoint.multipart
						? { "Content-Type": "application/json" }
						: {}),
				},
				body: endpoint.multipart?.() ?? JSON.stringify(endpoint.body),
			});
			const excluded =
				path.startsWith("/v1/responses") ||
				path === "/v1/videos" ||
				path === "/v1/realtime/client_secrets" ||
				path === "/v1/moderations";
			expect(result.status, path).toBe(excluded ? 401 : 403);
		}
		expect(network).not.toHaveBeenCalled();
	});
});
