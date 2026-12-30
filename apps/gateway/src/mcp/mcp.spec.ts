import fs from "node:fs/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { clearCache } from "@/test-utils/test-helpers.js";

import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("MCP endpoint", () => {
	test("serves public discovery without credentials", async () => {
		const response = await app.request("/mcp");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			transport: "streamable-http",
			endpoint: "https://gateway.example.com/mcp",
			capabilities: { tools: {} },
		});
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const head = await app.request("/mcp", { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
	});

	test("supports the SDK Streamable HTTP client", async () => {
		await seedActiveKey();
		const client = new Client({ name: "protocol-test", version: "1.0.0" });
		const transport = new StreamableHTTPClientTransport(
			new URL("http://localhost/mcp"),
			{
				requestInit: { headers: { Authorization: "Bearer real-token" } },
				fetch: async (input, init) =>
					await app.request(new Request(input, init)),
			},
		);
		try {
			await client.connect(transport);
			expect(client.getServerVersion()?.name).toBe("llmgateway");
			const tools = await client.listTools();
			// New RPC tools need an explicit generation, catalogue or private-read review.
			expect(tools.tools.map((tool) => tool.name).sort()).toEqual(
				[
					"chat",
					"generate-image",
					"generate-audio",
					"generate-video",
					"get-video",
					"generate-nano-banana",
					"get-account",
					"get-shared-session",
					"get-usage",
					"get-usage-breakdown",
					"list-image-models",
					"list-models",
					"list-shared-sessions",
				].sort(),
			);
			const result = await client.callTool({
				name: "list-models",
				arguments: { limit: 1 },
			});
			expect(result.isError).not.toBe(true);
		} finally {
			await client.close();
		}
	});

	test("validates Streamable HTTP messages, origins, and versions", async () => {
		await seedActiveKey();
		const headers = {
			Authorization: "Bearer real-token",
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-11-25",
		};
		const notification = await app.request("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/initialized",
			}),
		});
		expect(notification.status).toBe(202);
		expect(await notification.text()).toBe("");
		for (const body of [
			"[{}]",
			"{",
			JSON.stringify({ jsonrpc: "2.0", method: "ping", id: null }),
		]) {
			const response = await app.request("/mcp", {
				method: "POST",
				headers,
				body,
			});
			expect(response.status).toBe(400);
		}
		const invalidVersion = await app.request("/mcp", {
			method: "POST",
			headers: { ...headers, "MCP-Protocol-Version": "unknown" },
			body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
		});
		expect(invalidVersion.status).toBe(400);
		for (const accept of ["application/json", "text/event-stream"]) {
			const invalidGetVersion = await app.request("/mcp", {
				headers: {
					...headers,
					Accept: accept,
					"MCP-Protocol-Version": "unknown",
				},
			});
			expect(invalidGetVersion.status).toBe(400);
			const get = await app.request("/mcp", {
				headers: { ...headers, Accept: accept },
			});
			expect(get.status).toBe(405);
		}
		const invalidOrigin = await app.request("/mcp", {
			headers: { Origin: "https://untrusted.example" },
		});
		expect(invalidOrigin.status).toBe(403);
		for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
			const response = await app.request("/mcp", { method, headers });
			expect(response.status, method).toBe(405);
			expect(response.headers.get("Allow"), method).toBe("POST");
		}
		const unauthenticated = await app.request("/mcp", {
			method: "POST",
			headers: { Accept: headers.Accept },
		});
		expect(unauthenticated.status).toBe(401);
		expect(unauthenticated.headers.get("WWW-Authenticate")).toContain(
			"oauth-protected-resource/mcp",
		);
	});
	async function seedActiveKey() {
		await db
			.insert(tables.user)
			.values({ id: "user-id", name: "user", email: "user" })
			.onConflictDoNothing();
		await db
			.insert(tables.organization)
			.values({
				id: "org-id",
				name: "Test Organization",
				billingEmail: "user",
				plan: "pro",
				retentionLevel: "retain",
				credits: "100.00",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.userOrganization)
			.values({
				id: "user-org-id",
				userId: "user-id",
				organizationId: "org-id",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.project)
			.values({
				id: "project-id",
				name: "Test Project",
				organizationId: "org-id",
				mode: "api-keys",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.apiKey)
			.values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			})
			.onConflictDoNothing();
	}

	async function reset() {
		await clearCache();
		await db.delete(tables.apiKey);
		await db.delete(tables.userOrganization);
		await db.delete(tables.project);
		await db.delete(tables.organization);
		await db.delete(tables.user);
	}

	beforeEach(async () => {
		vi.stubEnv("API_URL", "https://internal.example.com");
		vi.stubEnv("GATEWAY_URL", "https://gateway.example.com");
		vi.stubEnv("MCP_GATEWAY_URL", undefined);
		vi.stubEnv("GATEWAY_BACKEND_URL", undefined);
		vi.stubEnv("API_BACKEND_URL", undefined);
		await reset();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await reset();
	});

	const listModelsCall = {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "list-models", arguments: { limit: 5 } },
	};

	function rpc(
		method: string,
		params?: Record<string, unknown>,
		accept = "application/json",
	) {
		return app.request("/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				Accept: accept,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: "usage-request",
				method,
				params,
			}),
		});
	}

	test.each(["application/json", "application/json, text/event-stream"])(
		"returns playable audio, starts a video and reads the job under the same key (%s)",
		async (accept) => {
			await seedActiveKey();
			const fetcher = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(
					new Response(new Uint8Array([1, 2, 3]), {
						headers: { "content-type": "audio/mpeg" },
					}),
				)
				.mockResolvedValueOnce(
					Response.json({ id: "video_123", status: "queued" }),
				)
				.mockResolvedValueOnce(
					Response.json({
						id: "video_123",
						status: "completed",
						content: [{ url: "https://example.com/clip" }],
					}),
				);
			const call = async (name: string, args: Record<string, unknown>) =>
				(
					await (
						await rpc("tools/call", { name, arguments: args }, accept)
					).json()
				).result;
			expect(
				(await call("generate-audio", { model: "speech", input: "Hello" }))
					.content,
			).toEqual([{ type: "audio", data: "AQID", mimeType: "audio/mpeg" }]);
			expect(
				JSON.parse(
					(
						await call("generate-video", {
							model: "video",
							prompt: "Wave",
							seconds: 5,
						})
					).content[0].text,
				),
			).toMatchObject({ status: "queued" });
			expect(
				JSON.parse(
					(await call("get-video", { video_id: "video_123" })).content[0].text,
				),
			).toMatchObject({
				status: "completed",
				content: [{ url: "https://example.com/clip" }],
			});
			expect(
				fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname),
			).toEqual(["/v1/audio/speech", "/v1/videos", "/v1/videos/video_123"]);
			for (const [, init] of fetcher.mock.calls) {
				expect(
					new Headers(init?.headers).get("Authorization") ===
						"Bearer real-token",
				).toBe(true);
				expect(init?.redirect).toBe("error");
			}
			expect((await call("get-video", { video_id: "../other" })).isError).toBe(
				true,
			);
			expect(fetcher).toHaveBeenCalledTimes(3);
		},
	);
	test("recovers a lost submission with the same key without generating twice", async () => {
		await seedActiveKey();
		const submit = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValueOnce(new Error("lost response"));
		const body = await (
			await rpc("tools/call", {
				name: "generate-video",
				arguments: { model: "video", seconds: 5, prompt: "Wave" },
			})
		).json();
		const recovery = new Headers(submit.mock.calls[0]?.[1]?.headers).get(
			"x-request-id",
		);
		expect(recovery).toMatch(/^mcp-video-/);
		expect(body.result.isError).toBe(true);
		expect(body.result.content[0].text).toContain("Do not resubmit");
		expect(body.result.content[0].text).toContain(recovery);
		const poll = async () =>
			await (
				await rpc("tools/call", {
					name: "get-video",
					arguments: { video_id: recovery },
				})
			).json();
		await db.insert(tables.apiKey).values({
			id: "different-key",
			...hashApiKeyForStorage("other-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Other",
		});
		const video = {
			projectId: "project-id",
			organizationId: "org-id",
			requestId: recovery!,
			upstreamId: "test",
			mode: "credits" as const,
			usedMode: "credits" as const,
			model: "video",
			usedProvider: "demo",
			usedModel: "video",
			prompt: "Wave",
		};
		await db
			.insert(tables.videoJob)
			.values({ ...video, id: "other-video", apiKeyId: "different-key" });
		expect((await poll()).result.isError).toBe(true);
		expect(submit).toHaveBeenCalledOnce();
		await db
			.insert(tables.videoJob)
			.values({ ...video, id: "video_123", apiKeyId: "token-id" });
		submit.mockResolvedValueOnce(
			Response.json({ id: "video_123", status: "queued" }),
		);
		expect((await poll()).result.content[0].text).toContain("video_123");
		expect(submit).toHaveBeenLastCalledWith(
			"https://gateway.example.com/v1/videos/video_123",
			expect.objectContaining({ method: "GET" }),
		);
	});
	test.each(["video_123", "mcp-video-00000000-1111-4222-8333-444444444444"])(
		"reads %s through the video route after a positive spend limit is reached",
		async (videoId) => {
			await seedActiveKey();
			await db
				.update(tables.apiKey)
				.set({ usage: "5", usageLimit: "5" })
				.where(eq(tables.apiKey.id, "token-id"));
			await db.insert(tables.videoJob).values({
				id: "video_123",
				apiKeyId: "token-id",
				projectId: "project-id",
				organizationId: "org-id",
				requestId: videoId,
				upstreamId: "demo",
				mode: "credits",
				usedMode: "credits",
				model: "video",
				usedProvider: "openai",
				usedModel: "video",
				prompt: "Wave",
			});
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(
					async (input, init) =>
						await app.request(new URL(String(input)).pathname, init),
				);
			const request = async () =>
				await (
					await rpc("tools/call", {
						name: "get-video",
						arguments: { video_id: videoId },
					})
				).json();
			const result = await request();
			expect(result.result.isError).not.toBe(true);
			expect(JSON.parse(result.result.content[0].text)).toMatchObject({
				id: "video_123",
				status: "queued",
			});
			expect(upstream).toHaveBeenCalledOnce();
			await db
				.update(tables.apiKey)
				.set({ usageLimit: "0" })
				.where(eq(tables.apiKey.id, "token-id"));
			await clearCache();
			expect((await request()).result.isError).toBe(true);
		},
	);
	test("retains intentional indentation in text answers", async () => {
		await seedActiveKey();
		const value = "    return 42\n";
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({ choices: [{ message: { content: value } }] }),
		);
		const json = await (
			await rpc("tools/call", {
				name: "chat",
				arguments: {
					model: "text",
					messages: [{ role: "user", content: "Code" }],
				},
			})
		).json();
		expect(json.result.content[0].text).toBe(value);
	});
	const paths: Record<string, string> = {
		"generate-audio": "audio/speech",
		"generate-video": "videos",
		"get-video": "videos/video_123",
	};
	test("preserves media validation messages and failed job details", async () => {
		await seedActiveKey();
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				Response.json(
					{ error: { message: "Unsupported duration" } },
					{ status: 400 },
				),
			)
			.mockResolvedValueOnce(
				Response.json({
					id: "clip",
					status: "failed",
					error: { message: "No frames" },
				}),
			);
		const invalid = await (
			await rpc("tools/call", {
				name: "generate-video",
				arguments: { model: "video", prompt: "wave", seconds: 3 },
			})
		).json();
		expect(invalid.result.isError).toBe(true);
		expect(invalid.result.content[0].text).toContain("Unsupported duration");
		const job = await (
			await rpc("tools/call", {
				name: "get-video",
				arguments: { video_id: "clip" },
			})
		).json();
		expect(JSON.parse(job.result.content[0].text).error.message).toBe(
			"No frames",
		);
	});
	test.each(["generate-video", "generate-audio"])(
		"reports a preflight refusal without starting %s",
		async (name) => {
			await seedActiveKey();
			await db
				.update(tables.apiKey)
				.set({ usage: "5", usageLimit: "5" })
				.where(eq(tables.apiKey.id, "token-id"));
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValue(new Error("Unexpected request"));
			const args =
				name === "generate-video"
					? { model: "video", prompt: "Wave", seconds: 5 }
					: { model: "speech", input: "Hi" };
			const response = await (
				await rpc("tools/call", { name, arguments: args })
			).json();
			expect(response.result.isError).toBe(true);
			expect(response.result.content[0].text).toContain("usage limit");
			expect(upstream).not.toHaveBeenCalled();
		},
	);
	const generationCalls = [
		{
			name: "chat",
			arguments: {
				model: "gpt-4o",
				messages: [{ role: "user", content: "hi" }],
			},
		},
		{ name: "generate-image", arguments: { prompt: "a blue circle" } },
		{
			name: "generate-audio",
			arguments: { model: "speech", input: "Welcome" },
		},
		{
			name: "generate-video",
			arguments: { model: "video", prompt: "A wave", seconds: 5 },
		},
		{ name: "generate-nano-banana", arguments: { prompt: "a blue circle" } },
	];

	test.each(["MCP_GATEWAY_URL", "GATEWAY_URL"])(
		"rejects non-HTTPS or invalid %s before generation requests",
		async (variable) => {
			await seedActiveKey();
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValue(new Error("Unexpected request"));
			for (const url of [
				"http://gateway.example.com",
				"http://localhost:4001",
				"ftp://gateway.example.com",
				"invalid-url",
			]) {
				vi.stubEnv(variable, url);
				for (const params of generationCalls) {
					const body = await (await rpc("tools/call", params)).json();
					expect(body.result.isError).toBe(true);
				}
			}
			expect(fetchSpy).not.toHaveBeenCalled();
		},
	);

	test("takes as many images as the model draws in one request", async () => {
		await seedActiveKey();
		vi.stubEnv("MCP_GATEWAY_URL", "https://mcp.example.com");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => Response.json({ choices: [] }));
		const draw = async (model: string, n: number) => {
			const body = await (
				await rpc("tools/call", {
					name: "generate-image",
					arguments: { prompt: "a blue circle", model, n },
				})
			).json();
			return body.result;
		};

		expect((await draw("qwen-image-3.5", 6)).isError).not.toBe(true);
		expect(JSON.parse(String(fetchSpy.mock.lastCall?.[1]?.body))).toMatchObject(
			{ model: "qwen-image-3.5", image_config: { n: 6 } },
		);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		const refused = await draw("alibaba/qwen-image-3.5", 7);
		expect(refused.isError).toBe(true);
		expect(refused.content[0].text).toContain(
			"n 7 is unsupported (at most 6 per request)",
		);
		expect((await draw("wan-2-7-image", 5)).isError).toBe(true);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	test("rejects non-HTTPS or invalid API URLs before analytics requests", async () => {
		await seedActiveKey();
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("Unexpected request"));
		for (const url of [
			"http://internal.example.com",
			"http://localhost:4002",
			"ftp://internal.example.com",
			"invalid-url",
		]) {
			vi.stubEnv("API_URL", url);
			const body = await (
				await rpc("tools/call", { name: "get-account", arguments: {} })
			).json();
			expect(body.result.isError).toBe(true);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("disables redirects on all authenticated MCP requests", async () => {
		await seedActiveKey();
		vi.stubEnv("MCP_GATEWAY_URL", "https://mcp.example.com");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(null, {
				status: 307,
				headers: { Location: "https://redirect.example.com" },
			}),
		);

		for (const params of [
			...generationCalls,
			{ name: "get-video", arguments: { video_id: "video_123" } },
			{ name: "get-account", arguments: {} },
		]) {
			const body = await (await rpc("tools/call", params)).json();
			expect(body.result.isError).toBe(true);
			expect(fetchSpy).toHaveBeenLastCalledWith(
				params.name === "get-account"
					? new URL("https://internal.example.com/mcp/account")
					: `https://mcp.example.com/v1/${paths[params.name] ?? "chat/completions"}`,
				expect.objectContaining({
					redirect: "error",
					headers: expect.objectContaining({
						Authorization: "Bearer real-token",
					}),
				}),
			);
		}
		expect(fetchSpy).toHaveBeenCalledTimes(generationCalls.length + 2);
	});

	test("advertises private reads with read-only annotations and output schemas", async () => {
		await seedActiveKey();
		const body = await (await rpc("tools/list")).json();
		for (const name of [
			"get-account",
			"get-usage",
			"get-usage-breakdown",
			"list-shared-sessions",
			"get-shared-session",
		]) {
			expect(body.result.tools).toContainEqual(
				expect.objectContaining({
					name,
					annotations: expect.objectContaining({
						readOnlyHint: true,
						destructiveHint: false,
					}),
					outputSchema: expect.objectContaining({ type: "object" }),
				}),
			);
		}
		expect(body.result.tools).toHaveLength(13);
	});

	test("allows account inspection at the key spending limit and returns structured data", async () => {
		await seedActiveKey();
		await db
			.update(tables.apiKey)
			.set({ usage: "10", usageLimit: "10" })
			.where(eq(tables.apiKey.id, "token-id"));
		const account = {
			user: { id: "user-id", name: "user" },
			organization: {
				id: "org-id",
				name: "Test Organization",
				kind: "default",
			},
			project: { id: "project-id", name: "Test Project" },
			role: "owner",
			usageScope: { type: "project", projectId: "project-id", userId: null },
			apiKey: {
				id: "token-id",
				name: "Test API Key",
				usageUsd: 10,
				usageLimitUsd: 10,
				periodUsageUsd: 0,
				periodUsageLimitUsd: null,
				periodStartedAt: null,
				expiresAt: null,
			},
			creditsBalanceUsd: 100,
		};
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json(account));
		const response = await rpc("tools/call", {
			name: "get-account",
			arguments: {},
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.result.structuredContent).toEqual(account);
		expect(JSON.parse(body.result.content[0].text)).toEqual(account);
		expect(fetchSpy).toHaveBeenCalledWith(
			expect.any(URL),
			expect.objectContaining({
				method: "GET",
				headers: expect.objectContaining({
					Authorization: "Bearer real-token",
				}),
			}),
		);
		fetchSpy.mockClear();
		const generation = await (
			await rpc("tools/call", {
				name: "chat",
				arguments: {
					model: "gpt-4o",
					messages: [{ role: "user", content: "hi" }],
				},
			})
		).json();
		expect(generation.result.isError).toBe(true);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("rejects analytics scope overrides and invalid parameters before querying the API", async () => {
		await seedActiveKey();
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		for (const args of [
			{ projectId: "other-project" },
			{ from: "2026-02-30" },
		]) {
			const body = await (
				await rpc("tools/call", { name: "get-usage", arguments: args })
			).json();
			expect(body.result.isError).toBe(true);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("returns an explicit tool error instead of fabricated zero usage on API failure", async () => {
		await seedActiveKey();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("private backend details", { status: 503 }),
		);
		const body = await (
			await rpc("tools/call", { name: "get-usage", arguments: {} })
		).json();
		expect(body.result.isError).toBe(true);
		expect(body.result.structuredContent).toBeUndefined();
		expect(body.result.content[0].text).toContain("temporarily unavailable");
		expect(JSON.stringify(body)).not.toContain("private backend details");
	});

	test("rejects expired keys for analytics discovery", async () => {
		await seedActiveKey();
		await db
			.update(tables.apiKey)
			.set({ expiresAt: new Date("2020-01-01") })
			.where(eq(tables.apiKey.id, "token-id"));
		expect((await rpc("tools/list")).status).toBe(401);
	});

	describe.each([
		{ accept: undefined, backend: "https://backend.example.com" },
		{
			accept: "application/json, text/event-stream",
			backend: "https://backend.example.com",
		},
		{ accept: undefined, backend: "http://localhost:4301" },
		{
			accept: "application/json, text/event-stream",
			backend: "http://localhost:4301",
		},
	])(
		"MCP IP forwarding through $backend with Accept $accept",
		({ accept, backend }) => {
			test.each(["192.0.2.1", undefined])(
				"preserves only the trusted IP: %s",
				async (ip) => {
					await seedActiveKey();
					vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
					vi.stubEnv("GATEWAY_BACKEND_URL", backend);
					vi.stubEnv("API_BACKEND_URL", backend);
					const upstream = vi
						.spyOn(globalThis, "fetch")
						.mockImplementation(
							async () => new Response(null, { status: 503 }),
						);
					for (const params of [
						...generationCalls,
						{ name: "get-account", arguments: {} },
						{ name: "get-usage", arguments: {} },
						{ name: "get-usage-breakdown", arguments: { group_by: "model" } },
					]) {
						upstream.mockClear();
						await app.request("/mcp", {
							method: "POST",
							headers: {
								Authorization: "Bearer real-token",
								"Content-Type": "application/json",
								"x-forwarded-for": "198.51.100.1",
								"x-real-ip": "198.51.100.2",
								...(ip ? { "x-client-ip": ip } : {}),
								...(accept ? { Accept: accept } : {}),
							},
							body: JSON.stringify({
								jsonrpc: "2.0",
								id: 1,
								method: "tools/call",
								params,
							}),
						});
						expect(upstream, params.name).toHaveBeenCalledOnce();
						const [url, init] = upstream.mock.calls[0];
						expect(init?.redirect).toBe("error");
						if (params.name.startsWith("get-")) {
							expect(new URL(String(url)).origin).toBe(backend);
						}
						const forwarded = new Headers(init?.headers);
						expect(forwarded.get("x-client-ip")).toBe(ip ?? null);
						expect(forwarded.get("x-forwarded-for")).toBeNull();
						expect(forwarded.get("x-real-ip")).toBeNull();
						if (!params.name.startsWith("get-")) {
							expect(url).toBe(
								`${backend}/v1/${paths[params.name] ?? "chat/completions"}`,
							);
						}
					}
				},
			);
		},
	);

	test("preserves client attribution on generation calls", async () => {
		await seedActiveKey();
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				Response.json({ choices: [{ message: { content: "hello" } }] }),
			);
		const response = await app.request("/mcp", {
			method: "POST",
			headers: {
				Authorization: "Bearer real-token",
				"Content-Type": "application/json",
				"x-source": "codex",
				"user-agent": "codex_cli_rs/1.0",
				"x-unrelated": "do-not-forward",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "chat",
					arguments: {
						model: "gpt-4o",
						messages: [{ role: "user", content: "hi" }],
					},
				},
			}),
		});
		expect((await response.json()).result.content[0].text).toBe("hello");
		expect(fetchSpy).toHaveBeenCalledWith(
			expect.stringContaining("/v1/chat/completions"),
			expect.objectContaining({
				headers: {
					Authorization: "Bearer real-token",
					"Content-Type": "application/json",
					"x-source": "codex",
					"user-agent": "codex_cli_rs/1.0",
				},
			}),
		);
	});

	test("rejects requests without an API key", async () => {
		const res = await app.request("/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(listModelsCall),
		});

		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.error.code).toBe(-32001);
	});

	test("rejects an arbitrary unvalidated API key (GHSA-8h26-h6v8-f9cg)", async () => {
		const res = await app.request("/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer fake-key-any-string",
			},
			body: JSON.stringify(listModelsCall),
		});

		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.error.code).toBe(-32001);
		expect(JSON.stringify(json)).not.toContain("list-models");
	});

	test("accepts a valid active API key and returns the model catalog", async () => {
		await seedActiveKey();

		const res = await app.request("/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify(listModelsCall),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.error).toBeUndefined();
		expect(json.result).toBeDefined();
	});

	async function callNanoBananaWithUploadDir() {
		const previousUploadDir = process.env.UPLOAD_DIR;
		process.env.UPLOAD_DIR = "/tmp/llmgateway-zdr-mcp-test";
		const mkdirSpy = vi.spyOn(fs, "mkdir").mockResolvedValue(undefined);
		const writeFileSpy = vi.spyOn(fs, "writeFile").mockResolvedValue();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								images: [
									{
										type: "image_url",
										image_url: {
											url: "data:image/png;base64,aGVsbG8=",
										},
									},
								],
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		try {
			const res = await app.request("/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "generate-nano-banana",
						arguments: { prompt: "hello" },
					},
				}),
			});
			return {
				status: res.status,
				mkdirCalls: mkdirSpy.mock.calls.length,
				writeFileCalls: writeFileSpy.mock.calls.length,
			};
		} finally {
			fetchSpy.mockRestore();
			writeFileSpy.mockRestore();
			mkdirSpy.mockRestore();
			if (previousUploadDir === undefined) {
				delete process.env.UPLOAD_DIR;
			} else {
				process.env.UPLOAD_DIR = previousUploadDir;
			}
		}
	}

	test("does not save generated images to disk under ZDR", async () => {
		await seedActiveKey();
		await db
			.update(tables.organization)
			.set({
				retentionLevel: "none",
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "org-id"));

		const result = await callNanoBananaWithUploadDir();

		expect(result.status).toBe(200);
		expect(result.mkdirCalls).toBe(0);
		expect(result.writeFileCalls).toBe(0);
	});

	test("saves generated images to disk for a metadata-only org without ZDR", async () => {
		await seedActiveKey();
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none", providerCompliancePolicy: null })
			.where(eq(tables.organization.id, "org-id"));

		const result = await callNanoBananaWithUploadDir();

		expect(result.status).toBe(200);
		expect(result.mkdirCalls).toBe(1);
		expect(result.writeFileCalls).toBe(1);
	});

	test("rejects an inactive API key", async () => {
		await seedActiveKey();
		await db
			.update(tables.apiKey)
			.set({ status: "inactive" })
			.where(
				eq(
					tables.apiKey.tokenHash,
					hashApiKeyForStorage("real-token").tokenHash,
				),
			);

		const res = await app.request("/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
			},
			body: JSON.stringify(listModelsCall),
		});

		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.error.code).toBe(-32001);
	});

	test("returns correlated timeouts without logging a server error", async () => {
		await seedActiveKey();

		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const callToolSpy = vi
			.spyOn(Client.prototype, "callTool")
			.mockRejectedValue(
				new McpError(ErrorCode.RequestTimeout, "Request timed out", {
					timeout: 60_000,
				}),
			);

		try {
			const makeRequest = (id: string | number) => ({
				jsonrpc: "2.0",
				id,
				method: "tools/call",
				params: {
					name: "chat",
					arguments: {
						model: "gpt-4o-mini",
						messages: [{ role: "user", content: "hello" }],
					},
				},
			});
			const request = (body: unknown) =>
				app.request("/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token",
					},
					body: JSON.stringify(body),
				});

			const response = await request(makeRequest(1));
			const json = await response.json();

			expect(response.status).toBe(200);
			expect(json).toMatchObject({
				id: 1,
				error: {
					code: -32001,
					message: "Request timed out",
					data: { timeout: 60_000 },
				},
			});

			const batchResponse = await request([
				makeRequest(2),
				makeRequest("three"),
			]);
			const batchJson = await batchResponse.json();

			expect(batchResponse.status).toBe(200);
			expect(batchJson).toMatchObject([
				{
					id: 2,
					error: {
						code: -32001,
						message: "Request timed out",
					},
				},
				{
					id: "three",
					error: {
						code: -32001,
						message: "Request timed out",
					},
				},
			]);
			expect(warnSpy).toHaveBeenCalledTimes(3);
			expect(warnSpy).toHaveBeenCalledWith("MCP request timeout", {
				message: "MCP error -32001: Request timed out",
				data: { timeout: 60_000 },
			});
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			callToolSpy.mockRestore();
			warnSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
});
