import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import {
	recordDbFailure,
	redisClient,
	resetDbCircuit,
} from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	EMAIL_NOT_VERIFIED_CODE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
	SIGN_IN_PROTECTION_SETTING_ID,
} from "@llmgateway/shared/unverified-accounts";

import { app } from "./app.js";
import { assertKeyCreatorVerified } from "./lib/unverified-account.js";
import { MAX_BODY_BYTES } from "./middleware/request-body.js";
import { authorizeAccount } from "./realtime/account-gate.js";
import { createClientSecret } from "./realtime/client-secrets.js";
import { runRealtimePreflight } from "./realtime/preflight.js";
import { attachRealtimeServer } from "./realtime/server.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { inferencePaths } from "./test-utils/gateway-security-paths.js";
import { clearCache } from "./test-utils/test-helpers.js";

import type { AddressInfo } from "node:net";

const REALTIME_MODEL = "gpt-realtime-2.1-mini";

/** Opens a realtime socket and returns the refusal, or "connected". */
async function connectRealtime(headers: Record<string, string>) {
	const server = createServer();
	attachRealtimeServer(server);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		return await new Promise<{ status: number; body: string } | "connected">(
			(resolve, reject) => {
				const upgrade = httpRequest({
					host: "127.0.0.1",
					port: (server.address() as AddressInfo).port,
					path: `/v1/realtime?model=${REALTIME_MODEL}`,
					headers: {
						Connection: "Upgrade",
						Upgrade: "websocket",
						"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
						"Sec-WebSocket-Version": "13",
						...headers,
					},
				});
				upgrade.on("response", (res) => {
					let body = "";
					res.setEncoding("utf8");
					res.on("data", (chunk: string) => {
						body += chunk;
					});
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
				});
				upgrade.on("upgrade", (_res, socket) => {
					socket.destroy();
					resolve("connected");
				});
				upgrade.on("error", reject);
				upgrade.end();
			},
		);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

describe("model requests on keys of an unverified account", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		vi.stubEnv("HOSTED", "true");
		// The mock provider is a base URL override, which hosted mode rejects.
		vi.stubEnv("ALLOW_PROVIDER_BASE_URL_OVERRIDE", "true");
		await db.insert(tables.apiKey).values(
			(["regular", "playground"] as const).map((kind) => ({
				id: `${kind}-key`,
				...hashApiKeyForStorage(`${kind}-token`),
				projectId: "project-id",
				createdBy: "user-id",
				description: kind,
				kind,
			})),
		);
		await db.insert(tables.providerKey).values({
			id: "unverified-provider-key",
			...encryptProviderKeyForStorage(
				"test-provider-key",
				"unverified-provider-key",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function setSetting(value: Record<string, unknown>) {
		await db
			.insert(tables.systemSetting)
			.values({
				id: SIGN_IN_PROTECTION_SETTING_ID,
				enabled: true,
				value: JSON.stringify(value),
			})
			.onConflictDoUpdate({
				target: tables.systemSetting.id,
				set: { value: JSON.stringify(value) },
			});
		await clearCache();
	}

	/** Switches the setting while credentials issued earlier stay in Redis. */
	async function enforceKeysKeeping(pattern: string) {
		const names = await redisClient.keys(pattern);
		expect(names).not.toEqual([]);
		const values = await redisClient.mget(names);
		await setSetting({ unverifiedKeys: "enforce" });
		for (const [index, name] of names.entries()) {
			await redisClient.set(name, values[index]!, "EX", 60);
		}
	}

	const complete = async (kind: "regular" | "playground") =>
		await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${kind}-token`,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "openai/gpt-4o-mini",
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

	async function expectRefused(response: Response) {
		expect(response.status).toBe(403);
		expect((await response.json()).error).toMatchObject({
			code: EMAIL_NOT_VERIFIED_CODE,
		});
	}

	test("work by default and while only monitored", async () => {
		expect((await complete("regular")).status).toBe(200);
		await setSetting({ unverifiedKeys: "monitor" });
		expect((await complete("regular")).status).toBe(200);
	});

	test("are refused when enforced, and work once the owner verifies", async () => {
		await setSetting({ unverifiedKeys: "enforce" });
		await expectRefused(await complete("regular"));
		const models = await app.request("/v1/models", {
			headers: { Authorization: "Bearer regular-token" },
		});
		expect(models.status).toBe(200);

		// No cache clear: the API verifies through a client that leaves it alone.
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, "user-id"));
		await vi.waitFor(
			async () => expect((await complete("regular")).status).toBe(200),
			{ timeout: 10_000, interval: 500 },
		);
	});

	test("are refused before their body is read, and the size limit stays behind that", async () => {
		const body = JSON.stringify({
			api_key: "regular-token",
			redirect_uris: [],
		});
		const post = async (path: string, declaredBytes: number) => {
			const request = new Request(`http://localhost${path}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": String(declaredBytes),
					Authorization: "Bearer regular-token",
				},
				body,
			});
			return { request, response: await app.request(request) };
		};
		const tooLarge = MAX_BODY_BYTES + 1;
		await setSetting({ unverifiedKeys: "enforce" });
		for (const size of [body.length, tooLarge]) {
			const { request, response } = await post("/v1/chat/completions", size);
			await expectRefused(response);
			expect(request.bodyUsed).toBe(false);
		}

		// Registration finds its key in the body, so there the limit comes first.
		const registration = await post("/oauth/register", tooLarge);
		expect(registration.response.status).toBe(413);
		expect(registration.request.bodyUsed).toBe(false);
		await expectRefused((await post("/oauth/register", body.length)).response);

		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, "user-id"));
		await clearCache();
		const verified = await post("/v1/chat/completions", tooLarge);
		expect(verified.response.status).toBe(413);
	});

	test("work once their organization has a verified owner", async () => {
		await db.insert(tables.user).values({
			id: "colleague",
			name: "Colleague",
			email: "colleague@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			id: "colleague-membership",
			userId: "colleague",
			organizationId: "org-id",
			role: "admin",
		});
		await setSetting({ unverifiedKeys: "enforce", unverifiedActions: "all" });
		await expectRefused(await complete("regular"));
		await db
			.update(tables.userOrganization)
			.set({ role: "owner" })
			.where(eq(tables.userOrganization.id, "colleague-membership"));
		await vi.waitFor(
			async () => expect((await complete("regular")).status).toBe(200),
			{ timeout: 10_000, interval: 500 },
		);
		// Chatting in the Lounge is the unverified member's own action.
		await expectRefused(await complete("playground"));
	});

	test("work for a creator who only signs in through their own company", async () => {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "company.example",
			providerId: "company-sso",
			organizationId: "org-id",
		});
		await db.insert(tables.account).values({
			id: "company-login",
			accountId: "colleague",
			providerId: "company-sso",
			userId: "user-id",
		});
		const setting = { unverifiedKeys: "enforce", unverifiedActions: "all" };
		await setSetting(setting);
		expect((await complete("regular")).status).toBe(200);
		expect((await complete("playground")).status).toBe(200);

		await db.insert(tables.account).values({
			id: "password-login",
			accountId: "user-id",
			providerId: "credential",
			userId: "user-id",
		});
		await setSetting(setting);
		await expectRefused(await complete("regular"));
		await expectRefused(await complete("playground"));
	});

	test.each(inferencePaths)(
		"$path is refused before any upstream call",
		async ({ path, body, multipart }) => {
			await setSetting({ unverifiedKeys: "enforce" });
			const response = await app.request(path, {
				method: "POST",
				headers: {
					Authorization: "Bearer regular-token",
					...(body && { "Content-Type": "application/json" }),
				},
				body: multipart ? multipart() : JSON.stringify(body),
			});
			expect(response.status).toBe(403);
			const refusal = JSON.stringify(await response.json());
			expect(refusal).toContain(KEY_EMAIL_NOT_VERIFIED_MESSAGE);
			expect(refusal).toContain(`"${EMAIL_NOT_VERIFIED_CODE}"`);
		},
	);

	test("an expired key is refused as expired, not as on hold", async () => {
		await setSetting({ unverifiedKeys: "enforce" });
		await db
			.update(tables.apiKey)
			.set({ expiresAt: new Date(Date.now() - 60_000) })
			.where(eq(tables.apiKey.id, "regular-key"));
		await clearCache();
		expect((await complete("regular")).status).toBe(401);
	});

	test("the account gate covers the Lounge key and leaves API keys working", async () => {
		await setSetting({ unverifiedActions: "all" });
		await expectRefused(await complete("playground"));
		expect((await complete("regular")).status).toBe(200);

		await setSetting({
			unverifiedActions: "new",
			unverifiedActionsSince: new Date(Date.now() + 60_000).toISOString(),
		});
		expect((await complete("playground")).status).toBe(200);
	});

	test("monitoring actions refuses nobody, not even in the Lounge", async () => {
		await setSetting({ unverifiedActions: "monitor" });
		const warn = vi.spyOn(logger, "warn");
		try {
			expect((await complete("playground")).status).toBe(200);
			expect((await complete("regular")).status).toBe(200);
			expect(
				warn.mock.calls.filter(
					([message]) => message === "API key of an unverified account used",
				),
			).toEqual([
				[
					expect.any(String),
					{
						apiKeyId: "playground-key",
						organizationId: "org-id",
						refused: false,
						path: "/v1/chat/completions",
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	test("the key measure alone covers the Lounge key until its member verifies", async () => {
		const setting = { unverifiedActions: "off", unverifiedKeys: "enforce" };
		await setSetting(setting);
		await expectRefused(await complete("playground"));

		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, "user-id"));
		await vi.waitFor(
			async () => expect((await complete("playground")).status).toBe(200),
			{ timeout: 10_000, interval: 500 },
		);
	});

	test("the key measure alone leaves the Lounge key to a verified owner", async () => {
		await db.insert(tables.user).values({
			id: "owner",
			name: "Owner",
			email: "owner@example.com",
			emailVerified: true,
		});
		const setting = { unverifiedActions: "off", unverifiedKeys: "enforce" };
		await setSetting(setting);
		await expectRefused(await complete("playground"));

		await db.insert(tables.userOrganization).values({
			id: "owner-membership",
			userId: "owner",
			organizationId: "org-id",
			role: "owner",
		});
		await setSetting(setting);
		expect((await complete("playground")).status).toBe(200);
	});

	test("monitoring keys alone lets the Lounge key through and logs it", async () => {
		await setSetting({ unverifiedActions: "off", unverifiedKeys: "monitor" });
		const warn = vi.spyOn(logger, "warn");
		expect((await complete("playground")).status).toBe(200);
		expect(warn).toHaveBeenCalledWith("API key of an unverified account used", {
			apiKeyId: "playground-key",
			organizationId: "org-id",
			refused: false,
			path: "/v1/chat/completions",
		});
	});

	test("monitoring keys names the organization that owns them", async () => {
		await setSetting({ unverifiedKeys: "monitor" });
		const warn = vi.spyOn(logger, "warn");
		try {
			expect((await complete("regular")).status).toBe(200);
			expect(warn).toHaveBeenCalledWith(
				"API key of an unverified account used",
				expect.objectContaining({ organizationId: "org-id", refused: false }),
			);
		} finally {
			warn.mockRestore();
		}
	});

	test("realtime sessions are refused before they connect, whatever carries the key", async () => {
		// Issued while the key still worked; browsers send it as a subprotocol.
		const secret = await createClientSecret({
			token: "regular-token",
			model: `openai/${REALTIME_MODEL}`,
			sessionType: "realtime",
			transcriptionModel: null,
			instructions: null,
			voice: null,
			source: null,
			safetyIdentifier: null,
			ttlSeconds: 60,
		});
		const ways: Record<string, string>[] = [
			{ Authorization: "Bearer regular-token" },
			{ "x-api-key": "regular-token" },
			{
				"Sec-WebSocket-Protocol": `realtime, openai-insecure-api-key.${secret.value}`,
			},
		];
		await enforceKeysKeeping("realtime:client-secrets:*");
		for (const headers of ways) {
			const refusal = await connectRealtime(headers);
			expect(refusal).toMatchObject({
				status: 403,
				body: expect.stringContaining(EMAIL_NOT_VERIFIED_CODE),
			});
		}
	});

	/** The `refused` of every line logged about an unverified account. */
	function watchWarnings() {
		const warn = vi.spyOn(logger, "warn");
		return () =>
			warn.mock.calls
				.filter(([text]) => text === "API key of an unverified account used")
				.map(([, details]) => (details as { refused: boolean }).refused);
	}

	test("every request is logged when only monitored", async () => {
		await setSetting({ unverifiedKeys: "monitor" });
		const refused = watchWarnings();
		await complete("regular");
		await complete("regular");
		expect(refused()).toEqual([false, false]);
	});

	test.each([
		{ model: REALTIME_MODEL },
		{ model: "gpt-live-1.2", live: true },
		{ model: "gpt-live-transcribe", intent: "transcription" },
		{ model: "gemini-3.8-live" },
		{ model: "scribe-v3-live", intent: "transcription" },
	])(
		"an open session is logged once when monitored, each refusal always: $model",
		async ({ model, ...connection }) => {
			vi.stubEnv("LLM_OPENAI_API_KEY", "test-provider-key");
			vi.stubEnv("LLM_GOOGLE_AI_STUDIO_API_KEY", "test-provider-key");
			vi.stubEnv("LLM_ELEVENLABS_API_KEY", "test-provider-key");
			await db
				.update(tables.project)
				.set({ mode: "credits" })
				.where(eq(tables.project.id, "project-id"));
			await setSetting({ unverifiedKeys: "monitor" });
			const refused = watchWarnings();
			const open = async () => {
				const preflight = await runRealtimePreflight({
					token: "regular-token",
					requestedModel: model,
					...connection,
				});
				return async () =>
					await authorizeAccount({
						preflight,
						gatewayToken: "regular-token",
						requestedModel: model,
						match: preflight.match,
					});
			};
			const check = await open();
			for (let i = 0; i < 3; i++) {
				expect(await check()).toMatchObject({ ok: true });
			}
			expect(refused()).toEqual([false]);

			const checkOther = await open();
			await checkOther();
			expect(refused()).toEqual([false, false]);

			await setSetting({ unverifiedKeys: "enforce" });
			for (let i = 0; i < 2; i++) {
				expect(await check()).toMatchObject({
					ok: false,
					code: EMAIL_NOT_VERIFIED_CODE,
					severity: "close",
				});
			}
			expect(refused()).toEqual([false, false, true, true]);
		},
	);

	test("a session that opened before monitoring is logged once it starts", async () => {
		await db
			.update(tables.project)
			.set({ mode: "credits" })
			.where(eq(tables.project.id, "project-id"));
		vi.stubEnv("LLM_OPENAI_API_KEY", "test-provider-key");
		const refused = watchWarnings();
		const preflight = await runRealtimePreflight({
			token: "regular-token",
			requestedModel: REALTIME_MODEL,
		});
		await setSetting({ unverifiedKeys: "monitor" });
		for (let i = 0; i < 2; i++) {
			await authorizeAccount({
				preflight,
				gatewayToken: "regular-token",
				requestedModel: REALTIME_MODEL,
				match: preflight.match,
			});
		}
		expect(refused()).toEqual([false]);
	});

	/** Lets a session complete one response, then checks that it gets no other. */
	async function expectNextResponseRefused(
		key: "unverified" | "expired",
		code: string,
	) {
		const received: string[] = [];
		const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		upstream.on("connection", (socket) => {
			socket.send(
				JSON.stringify({ type: "session.created", session: { id: "one" } }),
			);
			socket.on("message", (data) => {
				const { type } = JSON.parse(data.toString()) as { type: string };
				received.push(type);
				if (type === "response.create") {
					const usage = {
						input_tokens: 1,
						output_tokens: 1,
						total_tokens: 2,
						input_token_details: { text_tokens: 1 },
						output_token_details: { text_tokens: 1 },
					};
					for (const event of [
						{ type: "response.created", response: { id: "one" } },
						{
							type: "response.done",
							response: { id: "one", status: "completed", usage },
						},
					]) {
						socket.send(JSON.stringify(event));
					}
				}
			});
		});
		await once(upstream, "listening");
		// Realtime takes no provider key with its own base URL.
		vi.stubEnv("LLM_OPENAI_API_KEY", "test-provider-key");
		vi.stubEnv(
			"LLM_OPENAI_BASE_URL",
			`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
		);
		await db
			.update(tables.project)
			.set({ mode: "credits" })
			.where(eq(tables.project.id, "project-id"));
		const server = createServer();
		attachRealtimeServer(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const client = new WebSocket(
			`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/realtime?model=${REALTIME_MODEL}`,
			{ headers: { Authorization: "Bearer regular-token" } },
		);
		const events: { type: string; error?: { code: string } }[] = [];
		client.on("message", (data) => events.push(JSON.parse(data.toString())));
		const closed = once(client, "close");
		const respond = () =>
			client.send(JSON.stringify({ type: "response.create" }));
		const responses = () =>
			received.filter((type) => type === "response.create");
		try {
			await once(client, "open");
			respond();
			await vi.waitFor(() =>
				expect(events.map(({ type }) => type)).toContain("response.done"),
			);

			if (key === "expired") {
				await db
					.update(tables.apiKey)
					.set({ expiresAt: new Date(Date.now() - 60_000) })
					.where(eq(tables.apiKey.id, "regular-key"));
			}
			await setSetting({ unverifiedKeys: "enforce" });
			respond();
			await vi.waitFor(() =>
				expect(events.at(-1)).toMatchObject({
					type: "error",
					error: { code },
				}),
			);
			if (key === "unverified") {
				expect((await closed)[0]).toBe(1008);
			}
			expect(responses()).toHaveLength(1);
		} finally {
			client.terminate();
			upstream.close();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	}

	test("an open realtime session is refused its next response", async () => {
		await expectNextResponseRefused("unverified", EMAIL_NOT_VERIFIED_CODE);
	}, 20_000);

	test("an open realtime session is told that its key expired", async () => {
		await expectNextResponseRefused("expired", "api_key_limit");
	}, 20_000);

	test("MCP registration checks a key sent in the body, and its tokens stay refused", async () => {
		const register = async (headers: Record<string, string>, body: object) =>
			await app.request("/oauth/register", {
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify({
					client_name: "test-client",
					redirect_uris: ["http://127.0.0.1:53682/callback"],
					...body,
				}),
			});
		const before = await register({}, { api_key: "regular-token" });
		expect(before.status).toBe(201);
		const client = (await before.json()) as {
			client_id: string;
			client_secret: string;
		};
		const token = await app.request("/oauth/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: client.client_id,
				client_secret: client.client_secret,
			}).toString(),
		});
		const { access_token: accessToken } = (await token.json()) as {
			access_token: string;
		};

		await enforceKeysKeeping("*oauth*");
		await expectRefused(await register({}, { api_key: "regular-token" }));
		await expectRefused(
			await register({ Authorization: "Bearer regular-token" }, {}),
		);
		// The key it registers decides, not another one in the header.
		await db.insert(tables.user).values({
			id: "verified-user",
			name: "Verified",
			email: "verified@example.com",
			emailVerified: true,
		});
		await db.insert(tables.apiKey).values({
			id: "verified-key",
			...hashApiKeyForStorage("verified-token"),
			projectId: "project-id",
			createdBy: "verified-user",
			description: "verified",
		});
		const other = await register(
			{ Authorization: "Bearer regular-token" },
			{ api_key: "verified-token" },
		);
		expect(other.status).toBe(201);
		// The tool calls the API back over HTTPS; send that to the same app.
		vi.stubEnv("MCP_GATEWAY_URL", "https://gateway.test");
		const realFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				return url.startsWith("https://gateway.test/")
					? await app.request(url, init)
					: await realFetch(input, init);
			});
		const call = await app.request("https://gateway.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${accessToken}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "chat",
					arguments: {
						model: "openai/gpt-4o-mini",
						messages: [{ role: "user", content: "Hello" }],
					},
				},
			}),
		});
		const answer = await call.text();
		fetchSpy.mockRestore();
		expect(answer).toContain(KEY_EMAIL_NOT_VERIFIED_MESSAGE);
	});

	test("an outage lets keys through, even on a last known enforcing setting", async () => {
		await setSetting({ unverifiedKeys: "enforce" });
		await expectRefused(await complete("regular"));
		// Only the fallback copies are left, as when the query cache ran out.
		await vi.waitFor(async () => {
			const copies = (await redisClient.keys("swr:v2:*")).join();
			expect(copies).toContain(SIGN_IN_PROTECTION_SETTING_ID);
			expect(copies).toContain("userVerification:user-id");
		});
		const expired = (await redisClient.keys("*")).filter(
			(name) => !name.startsWith("swr:"),
		);
		await redisClient.del(expired);
		vi.stubEnv("DB_CIRCUIT_FAILURE_THRESHOLD", "1");
		recordDbFailure(new Error("connect ECONNREFUSED"));
		const warn = vi.spyOn(logger, "warn");
		try {
			await assertKeyCreatorVerified("regular-token", "/v1/chat/completions");
			expect(warn).toHaveBeenCalledWith(
				"serving SWR stale fallback",
				expect.objectContaining({
					key: expect.stringContaining(SIGN_IN_PROTECTION_SETTING_ID),
				}),
			);
		} finally {
			warn.mockRestore();
			resetDbCircuit();
		}
	});

	test("keep working on a self-hosted deployment whatever the setting says", async () => {
		await setSetting({ unverifiedKeys: "enforce", unverifiedActions: "all" });
		vi.stubEnv("HOSTED", "false");
		expect((await complete("regular")).status).toBe(200);
		expect((await complete("playground")).status).toBe(200);
	});
});
