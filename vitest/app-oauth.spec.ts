import { createHash, randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient as authRedis } from "../apps/api/src/auth/config.js";
import { app, config } from "../apps/api/src/index.js";
import {
	createTestUser,
	deleteAll,
	getTestToken,
} from "../apps/api/src/testing.js";
import { app as gateway } from "../apps/gateway/src/app.js";
import { createGatewayApiTestHarness } from "../apps/gateway/src/test-utils/gateway-api-test-harness.js";
import { inferencePaths } from "../apps/gateway/src/test-utils/gateway-security-paths.js";
import { waitForLogs } from "../apps/gateway/src/test-utils/test-helpers.js";
import { redisClient } from "../packages/cache/src/index.js";
import {
	db,
	eq,
	tables,
	withDefaultSystemRules,
} from "../packages/db/src/index.js";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "../packages/shared/src/api-key-hash.js";
import { getClientIpHeaderName } from "../packages/shared/src/client-ip.js";

const origin = "https://auth.example.com";
const redirect = "https://editor.example.com/callback";
const client = {
	id: "editor",
	name: "Sample <Editor>",
	redirectUris: [redirect, `${redirect}/alternate`],
	model: "openai/gpt-4o-mini",
};
const projectId = "test-project-id";
const chat = "/v1/chat/completions";
const completion = {
	model: client.model,
	messages: [{ role: "user", content: "Hello!" }],
	max_tokens: 50,
};
const random = () => randomBytes(32).toString("base64url");

function authorization() {
	const verifier = random();
	const query = new URLSearchParams({
		response_type: "code",
		client_id: client.id,
		redirect_uri: redirect,
		scope: "inference:chat",
		state: random(),
		code_challenge_method: "S256",
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
	});
	return { verifier, query };
}

function post(
	path: string,
	fields: Record<string, string>,
	headers: Record<string, string> = {},
) {
	return app.request(`/app-oauth/${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			...headers,
		},
		body: new URLSearchParams(fields),
	});
}

function inference(
	token: string,
	body: unknown = completion,
	headers: Record<string, string> = {},
) {
	return gateway.request(chat, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			...headers,
		},
		body: JSON.stringify(body),
	});
}

test("publishes app authorization, form exchange and revocation on the platform API", () => {
	const { paths } = app.getOpenAPIDocument(config);
	expect(paths["/app-oauth/authorize"]?.get?.parameters).toContainEqual(
		expect.objectContaining({ name: "code_challenge_method", required: true }),
	);
	for (const path of ["authorize", "token", "revoke"]) {
		expect(paths[`/app-oauth/${path}`]?.post?.requestBody).toMatchObject({
			content: {
				"application/x-www-form-urlencoded": { schema: { type: "object" } },
			},
		});
	}
	expect(paths["/app-oauth/token"]?.post?.responses[200]).toMatchObject({
		content: {
			"application/json": {
				schema: {
					required: expect.arrayContaining([
						"access_token",
						"scope",
						"expires_in",
						"token_type",
					]),
				},
			},
		},
	});
});

describe("third-party project authorization", () => {
	const harness = createGatewayApiTestHarness();
	let cookie: string;
	beforeEach(async () => {
		vi.stubEnv(
			"APP_OAUTH_CLIENTS",
			JSON.stringify([client, { ...client, id: "second" }]),
		);
		vi.stubEnv("API_URL", origin);
		vi.stubEnv("LLM_OPENAI_API_KEY", "test-token");
		vi.stubEnv("LLM_OPENAI_BASE_URL", harness.mockServerUrl);
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{
				id: "org-id",
				name: "Test Organization",
				billingEmail: "admin@example.com",
				plan: "pro",
				credits: "100.00",
			},
			{
				id: "other-org",
				name: "Other organization",
				billingEmail: "other@example.com",
			},
		]);
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: "org-id",
			role: "owner",
		});
		await db.insert(tables.project).values([
			{ id: projectId, name: "Example <Project>", organizationId: "org-id" },
			{
				id: "other-project",
				name: "Other project",
				organizationId: "other-org",
			},
			{
				id: "byok",
				name: "Provider only",
				organizationId: "org-id",
				mode: "api-keys",
			},
		]);
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	async function consent() {
		const { query, verifier } = authorization();
		const response = await app.request(`/app-oauth/authorize?${query}`, {
			headers: { cookie },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(response.headers.get("content-security-policy")).toContain(
			"frame-ancestors 'none'",
		);
		const page = await response.text();
		for (const text of [
			"Example &lt;Project&gt;",
			"Sample &lt;Editor&gt;",
			client.model,
			"Test Organization",
			"editor.example.com",
			"Allow",
			"Deny",
			"credits",
		]) {
			expect(page.includes(text), text).toBe(true);
		}
		expect(/Other project|Provider only|<Project>|<Editor>/.test(page)).toBe(
			false,
		);
		const csrf = page.match(/name="csrf" value="([\w-]+)"/)?.[1];
		if (!csrf) {
			throw new Error("Missing consent field");
		}
		return { csrf, verifier, state: query.get("state") };
	}
	test("allows the 51st project only on the page that showed it", async () => {
		await db.insert(tables.project).values(
			Array.from({ length: 50 }, (_, i) => ({
				id: `project-${i}`,
				name: `Project ${String(i).padStart(2, "0")}`,
				organizationId: "org-id",
			})),
		);
		const { query, verifier } = authorization();
		const first = await (
			await app.request(`/app-oauth/authorize?${query}`, {
				headers: { cookie },
			})
		).text();
		const next = first
			.match(/href="([^"]+)">Next<\/a>/)?.[1]
			?.replaceAll("&amp;", "&");
		if (!next) {
			throw new Error("Missing next page");
		}
		const fields = { decision: "allow", project_id: "project-49" };
		const csrf = (page: string) =>
			page.match(/name="csrf" value="([\w-]+)"/)?.[1] ?? "";
		expect(first.includes(fields.project_id)).toBe(false);
		expect(
			(
				await post(
					"authorize",
					{ ...fields, csrf: csrf(first) },
					{ cookie, origin },
				)
			).status,
		).toBe(403);
		const second = await (
			await app.request(next, { headers: { cookie } })
		).text();
		expect(second.includes(fields.project_id)).toBe(true);
		expect(second.includes("Previous")).toBe(true);
		const response = await post(
			"authorize",
			{ ...fields, csrf: csrf(second) },
			{ cookie, origin },
		);
		expect(response.status).toBe(303);
		const callback = new URL(response.headers.get("location")!);
		expect(callback.searchParams.get("state") === query.get("state")).toBe(
			true,
		);
		const result = await post("token", {
			grant_type: "authorization_code",
			client_id: client.id,
			redirect_uri: redirect,
			code: callback.searchParams.get("code")!,
			code_verifier: verifier,
		});
		expect(result.status).toBe(200);
		expect((await db.query.appOauthGrant.findFirst())?.projectId).toBe(
			fields.project_id,
		);
	});

	test("binds consent to one login and rechecks the project before approval", async () => {
		const { csrf } = await consent();
		const fields = { csrf, project_id: projectId, decision: "allow" };
		const otherLogin = await getTestToken(app);
		expect(
			(await post("authorize", fields, { cookie: otherLogin, origin })).status,
		).toBe(403);
		await db
			.update(tables.project)
			.set({ status: "inactive" })
			.where(eq(tables.project.id, projectId));
		expect((await post("authorize", fields, { cookie, origin })).status).toBe(
			403,
		);
		expect(await db.query.apiKey.findFirst()).toBeUndefined();
	});

	async function issue() {
		const { csrf, verifier, state } = await consent();
		const response = await post(
			"authorize",
			{ csrf, project_id: projectId, decision: "allow" },
			{ cookie, origin },
		);
		expect(response.status).toBe(303);
		const callback = new URL(response.headers.get("location")!);
		expect(callback.origin + callback.pathname).toBe(redirect);
		expect(callback.searchParams.get("state") === state).toBe(true);
		expect([...callback.searchParams.keys()].sort()).toEqual(["code", "state"]);
		return {
			client_id: client.id,
			redirect_uri: redirect,
			grant_type: "authorization_code",
			code: callback.searchParams.get("code")!,
			code_verifier: verifier,
		};
	}
	async function grant() {
		const response = await post("token", await issue());
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		const { access_token: token, ...meta } = (await response.json()) as {
			access_token: string;
		};
		expect(meta).toEqual({
			scope: "inference:chat",
			token_type: "Bearer",
			expires_in: 900,
		});
		return token;
	}

	test("refuses consent for virtual and retired model mappings", async () => {
		const { query } = authorization();
		for (const model of [
			"llmgateway/auto",
			"llmgateway/custom",
			"llmgateway/smart",
			"openai/gpt-4o-search-preview",
		]) {
			vi.stubEnv("APP_OAUTH_CLIENTS", JSON.stringify([{ ...client, model }]));
			const response = await app.request(`/app-oauth/authorize?${query}`, {
				headers: { cookie },
			});
			expect(response.status, model).toBe(400);
		}
	});

	test("fails closed on malformed registration without returning configuration details", async () => {
		const { query } = authorization();
		for (const value of [
			"invalid JSON",
			JSON.stringify([client, { id: "invalid" }]),
		]) {
			vi.stubEnv("APP_OAUTH_CLIENTS", value);
			const response = await app.request(`/app-oauth/authorize?${query}`, {
				headers: { cookie },
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "invalid_request" });
		}
	});

	test("rejects unauthenticated requests, unregistered redirects, duplicate parameters and scope or PKCE downgrade", async () => {
		const { query } = authorization();
		expect((await app.request(`/app-oauth/authorize?${query}`)).status).toBe(
			401,
		);
		for (const [key, value] of [
			["redirect_uri", redirect + "/"],
			["redirect_uri", redirect + "?code=x"],
			["redirect_uri", "http://editor.example.com/callback"],
			["code_challenge_method", "plain"],
			["code_challenge", "abc"],
			["state", ""],
			["scope", "inference:chat admin"],
			["client_id", "unknown"],
			["response_type", "token"],
			["project_id", projectId],
		]) {
			const params = new URLSearchParams(query);
			params.set(key, value);
			const response = await app.request(`/app-oauth/authorize?${params}`, {
				headers: { cookie },
			});
			expect(response.status, key).toBe(400);
			expect(response.headers.has("location")).toBe(false);
		}
		for (const key of ["code_challenge", "code_challenge_method"]) {
			const params = new URLSearchParams(query);
			params.delete(key);
			expect(
				(
					await app.request(`/app-oauth/authorize?${params}`, {
						headers: { cookie },
					})
				).status,
			).toBe(400);
		}
		expect(
			(
				await app.request(`/app-oauth/authorize?${query}&state=twice`, {
					headers: { cookie },
				})
			).status,
		).toBe(400);
		vi.stubEnv("APP_OAUTH_CLIENTS", "");
		expect(
			(
				await app.request(`/app-oauth/authorize?${query}`, {
					headers: { cookie },
				})
			).status,
		).toBe(400);
	});
	test("requires same-origin explicit consent, burns the nonce on denial and rejects a forged project", async () => {
		const { csrf, state } = await consent();
		const fields = { csrf, project_id: projectId, decision: "allow" };
		for (const headers of [
			{ cookie },
			{ cookie, origin: "https://other.example.com" },
		]) {
			expect((await post("authorize", fields, headers)).status).toBe(403);
		}
		expect(
			(
				await post(
					"authorize",
					{ ...fields, csrf: random() },
					{ cookie, origin },
				)
			).status,
		).toBe(403);
		const denied = await post(
			"authorize",
			{ csrf, decision: "deny" },
			{ cookie, origin },
		);
		expect(denied.status).toBe(303);
		const url = new URL(denied.headers.get("location")!);
		expect(url.searchParams.get("error")).toBe("access_denied");
		expect(url.searchParams.get("state") === state).toBe(true);
		expect(url.searchParams.has("code")).toBe(false);
		expect((await post("authorize", fields, { cookie, origin })).status).toBe(
			403,
		);
		expect(
			(
				await post(
					"authorize",
					{
						...fields,
						csrf: (await consent()).csrf,
						project_id: "other-project",
					},
					{ cookie, origin },
				)
			).status,
		).toBe(403);
		expect(await db.query.apiKey.findFirst()).toBeUndefined();
	});
	test("burns wrong client, redirect and verifier attempts; rechecks ownership at exchange", async () => {
		for (const changes of [
			{ client_id: "second" },
			{ redirect_uri: `${redirect}/alternate` },
			{ code_verifier: random() },
		]) {
			const fields = await issue();
			expect((await post("token", { ...fields, ...changes })).status).toBe(400);
			expect((await post("token", fields)).status).toBe(400);
		}
		const fields = await issue();
		await db.update(tables.userOrganization).set({ role: "developer" });
		expect((await post("token", fields)).status).toBe(400);
		expect(await db.query.apiKey.findFirst()).toBeUndefined();
	});
	test("rejects expired codes and never widens the scope at exchange", async () => {
		const fields = await issue();
		const key = `app_oauth:code:${getApiKeyFingerprint(`app-oauth:code::${fields.code}`)}`;
		expect(await authRedis.ttl(key)).toBeGreaterThan(0);
		await authRedis.expire(key, 0);
		expect(await (await post("token", fields)).json()).toEqual({
			error: "invalid_grant",
		});
		const current = await issue();
		expect((await post("token", { ...current, scope: "admin" })).status).toBe(
			400,
		);
		expect(await db.query.apiKey.findFirst()).toBeUndefined();
		expect((await post("token", current)).status).toBe(200);
	});
	test("requires new consent when the member's key cap blocks issuance", async () => {
		const fields = await issue();
		await db.update(tables.userOrganization).set({ maxApiKeys: 0 });
		expect((await post("token", fields)).status).toBe(400);
		await db.update(tables.userOrganization).set({ maxApiKeys: null });
		expect((await post("token", fields)).status).toBe(400);
		expect(await db.query.apiKey.findFirst()).toBeUndefined();
		expect(await db.query.appOauthGrant.findFirst()).toBeUndefined();
		expect((await post("token", await issue())).status).toBe(200);
	});
	test("consumes a code only once across concurrent exchanges and never through CLI", async () => {
		const fields = await issue();
		const cli = await app.request("/public/cli-auth/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				code: fields.code,
				code_verifier: fields.code_verifier,
			}),
		});
		expect(cli.status).toBe(400);
		const results = await Promise.all([
			post("token", fields),
			post("token", fields),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
		expect(
			await db.query.apiKey.findMany({ columns: { id: true } }),
		).toHaveLength(1);
	});
	test("limits pre-authentication checks per configured client IP before consuming grant attempts", async () => {
		const token = await grant();
		const ip = "192.0.2.23";
		const headers = { [getClientIpHeaderName()]: ip };
		await redisClient.set(`app_oauth:gateway:${ip}`, "119", "EX", 60);
		expect(
			(await inference(`llmgoa_${random()}`, completion, headers)).status,
		).toBe(401);
		expect((await inference(token, completion, headers)).status).toBe(429);
		expect((await db.query.appOauthGrant.findFirst())?.requestsRemaining).toBe(
			10,
		);
		expect(
			(
				await inference(token, completion, {
					[getClientIpHeaderName()]: "192.0.2.24",
				})
			).status,
		).toBe(200);
	});
	test("neither reads nor populates the project's shared response cache", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "retain" })
			.where(eq(tables.organization.id, "org-id"));
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, projectId));
		const token = await grant();
		const ordinary = random();
		await db.insert(tables.apiKey).values({
			...hashApiKeyForStorage(ordinary),
			projectId,
			description: "Cache control",
			createdBy: "test-user-id",
		});
		const payload = {
			...completion,
			messages: [{ role: "user", content: `Cache control ${random()}` }],
		};
		const request = async (credential: string) => {
			const response = await inference(credential, payload);
			expect(response.status).toBe(200);
			await response.text();
			return response.headers.get("x-llmgateway-cache");
		};
		vi.stubEnv("NODE_ENV", "development");
		expect(await request(token)).not.toBe("HIT");
		expect(await request(ordinary)).not.toBe("HIT");
		expect(await request(ordinary)).toBe("HIT");
		expect(await request(token)).not.toBe("HIT");
	});
	test("keeps billing metadata but drops chat payloads for a non-retaining organization", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		expect((await inference(await grant())).status).toBe(200);
		const [log] = await waitForLogs(1);
		expect(log.projectId).toBe(projectId);
		expect(log.usedMode).toBe("credits");
		expect(log.messages).toBeNull();
		expect(log.content).toBeNull();
	});
	test("uses the project's actual credits path and per-key logs, then revokes immediately", async () => {
		const token = await grant();
		const key = await db.query.apiKey.findFirst();
		expect(key?.tokenHash === getApiKeyFingerprint(token)).toBe(false);
		expect(key?.usageLimit).toBe("1");
		const response = await inference(token);
		expect(response.status).toBe(200);
		const { usage } = (await response.json()) as {
			usage: { prompt_tokens: number; completion_tokens: number };
		};
		const [log] = await waitForLogs(1);
		expect(log.apiKeyId).toBe(key?.id);
		expect(log.projectId).toBe(projectId);
		expect(log.usedMode).toBe("credits");
		expect(log.promptTokens).toBe(String(usage.prompt_tokens));
		expect(log.completionTokens).toBe(String(usage.completion_tokens));
		expect(Number(log.cost)).toBeGreaterThan(0);
		await post("revoke", { client_id: "second", token });
		expect(Boolean(await db.query.appOauthGrant.findFirst())).toBe(true);
		expect((await post("revoke", { client_id: client.id, token })).status).toBe(
			200,
		);
		expect((await inference(token)).status).toBe(401);
	});
	test("revokes the grant and key despite an unknown token type hint", async () => {
		const token = await grant();
		const response = await post("revoke", {
			client_id: client.id,
			token,
			token_type_hint: "unknown",
		});
		expect(response.status).toBe(200);
		expect(await db.query.appOauthGrant.findFirst()).toBeUndefined();
		expect((await db.query.apiKey.findFirst())?.status).toBe("deleted");
		expect((await inference(token)).status).toBe(401);
	});

	test("rejects delegated chat before inference when a classifier decision is required", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "org-id"));
		await db.insert(tables.guardrailConfig).values({
			organizationId: "org-id",
			systemRules: withDefaultSystemRules({
				harmful_content: { enabled: true, action: "block" },
			}),
		});
		const token = await grant();
		for (const stream of [false, true]) {
			const response = await inference(token, { ...completion, stream });
			expect(response.status).toBe(403);
		}
		const logs = await waitForLogs(2);
		expect(logs.map((log) => log.errorDetails?.cause)).toEqual([
			"app_guardrail_unsupported",
			"app_guardrail_unsupported",
		]);
	});

	test("denies non-chat surfaces, internal adapters and escapes from text-only scope", async () => {
		const token = await grant();
		for (const path of [
			"/v1/key",
			"/v1/credits",
			"/v1/models",
			"/v1/messages",
			"/v1/responses",
			"/v1/conversations",
			"/v1/decisions",
			"/v1/embeddings",
			"/v1/audio/transcriptions",
			"/v1/files",
			"/v1/batches",
			"/v1/realtime/client_secrets",
			"/v4/ai/language-model",
			"/mcp",
			"/oauth/token",
		]) {
			const response = await gateway.request(path, {
				method: ["/v1/key", "/v1/credits", "/v1/models"].includes(path)
					? "GET"
					: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type":
						path === "/v1/files" ? "multipart/form-data" : "application/json",
				},
			});
			expect(response.status, path).toBe(403);
		}
		for (const extra of [
			{ model: "auto" },
			{ model: "openai/gpt-4o" },
			{ max_tokens: 1025 },
			{ prompt: { id: "secret" } },
			{ tools: [] },
			{ user: "someone" },
		]) {
			expect((await inference(token, { ...completion, ...extra })).status).toBe(
				403,
			);
		}
		for (const header of ["x-session-id", "x-debug", "x-request-id"]) {
			expect(
				(await inference(token, completion, { [header]: "private" })).status,
				header,
			).toBe(403);
		}
		expect(
			(await inference(token, completion, { "x-api-key": token })).status,
		).toBe(403);
		vi.stubEnv("APP_OAUTH_CLIENTS", "");
		expect((await inference(token)).status).toBe(401);
	});
	test("honors live ownership, expiry, usage, dashboard deletion and project mode", async () => {
		const token = await grant();
		await db
			.update(tables.project)
			.set({ mode: "api-keys" })
			.where(eq(tables.project.id, projectId));
		expect((await inference(token)).status).toBe(401);
		await db
			.update(tables.project)
			.set({ mode: "credits" })
			.where(eq(tables.project.id, projectId));
		await db.update(tables.apiKey).set({ usage: "1", usageLimit: null });
		expect((await inference(token)).status).toBe(401);
		await db.update(tables.apiKey).set({ usage: "0", status: "deleted" });
		expect((await inference(token)).status).toBe(401);
		await db.update(tables.apiKey).set({ status: "active" });
		await db.update(tables.userOrganization).set({ role: "admin" });
		expect((await inference(token)).status).toBe(401);
		await db.update(tables.userOrganization).set({ role: "owner" });
		await db.update(tables.appOauthGrant).set({ expiresAt: new Date(0) });
		expect((await inference(token)).status).toBe(401);
	});
	test("enforces the selected project's IP rule and races only one last request", async () => {
		const token = await grant();
		const key = await db.query.apiKey.findFirst();
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: key!.id,
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.1/32"] },
			status: "active",
		});
		const ip = getClientIpHeaderName();
		expect(
			(await inference(token, completion, { [ip]: "198.51.100.1" })).status,
		).toBe(403);
		await db.update(tables.appOauthGrant).set({ requestsRemaining: 1 });
		const responses = await Promise.all(
			[1, 2].map(() => inference(token, completion, { [ip]: "192.0.2.1" })),
		);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
	});
});

test("rejects app credentials on every other inference transport before dispatch", async () => {
	const token = `llmgoa_${random()}`;
	for (const path of inferencePaths.filter(
		(endpoint) => endpoint.path !== chat,
	)) {
		const response = await gateway.request(path.path, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				...(!path.multipart && { "Content-Type": "application/json" }),
			},
			body: path.multipart?.() ?? JSON.stringify(path.body),
		});
		expect(response.status, path.path).toBe(403);
	}
});
