import { once } from "node:events";
import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { MAX_MCP_SERVERS, mcpCredentialScope } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { encryptProviderKey } from "@llmgateway/shared/provider-key-crypto";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

vi.mock(import("@llmgateway/shared/url-safety-node"), async (load) => ({
	...(await load()),
	fetchSafeUserUrl: vi.fn(),
}));

const grant = {
	projectId: "project-id",
	teamId: "research",
	apiKeyId: "approved",
	tools: ["search"],
};
const endpoint = "https://tools.example.com/mcp";
const server = {
	organizationId: "org-id",
	alias: "docs",
	url: endpoint,
	grants: [grant],
	enabled: true,
};
const tool = "mcp_docs__search";
const auth = crypto.randomUUID();
const remote = vi.mocked(fetchSafeUserUrl);
const calls: {
	url: string;
	headers: Headers;
	method: string;
	params: unknown;
}[] = [];
const schema = {
	type: "object",
	properties: { term: { type: "string" } },
	required: ["term"],
};

function remoteMessage(init?: RequestInit) {
	return init?.method === "DELETE"
		? { method: "DELETE" }
		: JSON.parse(String(init?.body));
}

async function upstream(target: string | URL, init?: RequestInit) {
	const { id, method, params } = remoteMessage(init);
	calls.push({
		url: String(target),
		headers: new Headers(init?.headers),
		method,
		params,
	});
	if (method === "DELETE") {
		return new Response(null, { status: 204 });
	}
	if (method === "notifications/initialized") {
		return new Response(null, { status: 202 });
	}
	if (method === "initialize") {
		return Response.json(
			{
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "test", version: "1" },
				},
			},
			{ headers: { "mcp-session-id": "upstream-session" } },
		);
	}
	if (method === "tools/list") {
		return Response.json({
			jsonrpc: "2.0",
			id,
			result: {
				tools: ["search", "secret", "chat"].map((name) => ({
					name,
					description: `Remote ${name}`,
					inputSchema: schema,
					annotations: { readOnlyHint: true },
				})),
			},
		});
	}
	if (method !== "tools/call") {
		throw new Error("Unexpected RPC");
	}
	return Response.json({
		jsonrpc: "2.0",
		id,
		result: {
			content: [{ type: "text", text: "found" }],
			_meta: { private: "hidden" },
		},
	});
}

function rpc(
	name?: string,
	streamable = true,
	token = "test-token",
	ip = "192.0.2.5",
	signal?: AbortSignal,
) {
	return app.request("/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: streamable
				? "application/json, text/event-stream"
				: "application/json",
			Authorization: `Bearer ${token}`,
			Cookie: "client=private",
			"X-Client-Ip": ip,
			"X-Forwarded-For": "192.0.2.6",
			"X-Custom": "private",
			"mcp-session-id": "inbound-session",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: name ? "tools/call" : "tools/list",
			params: name
				? { name, arguments: { term: "hello" }, _meta: { private: "redacted" } }
				: {},
		}),
		signal,
	});
}

async function names(streamable = true, token?: string) {
	const response = await rpc(undefined, streamable, token);
	expect(response.status).toBe(200);
	const { result } = await response.json();
	return result.tools.map((entry: { name: string }) => entry.name) as string[];
}

async function denied(name = tool, streamable = true, token?: string) {
	const response = await rpc(name, streamable, token);
	if (response.status === 401 || response.status === 403) {
		return;
	}
	expect((await response.json()).result.isError).toBe(true);
}

async function batch(methods: string[]) {
	const response = await app.request("/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
			Authorization: "Bearer test-token",
		},
		body: JSON.stringify(
			methods.map((method, id) => ({
				jsonrpc: "2.0",
				id,
				method,
				params: method === "tools/call" ? { name: tool } : undefined,
			})),
		),
	});
	expect(response.status).toBe(200);
	return await response.json();
}

describe("shared MCP tools", () => {
	createGatewayApiTestHarness();
	beforeEach(async () => {
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		remote.mockReset().mockImplementation(upstream);
		calls.length = 0;
		await db.insert(tables.organizationTeam).values({
			id: grant.teamId,
			organizationId: server.organizationId,
			name: "Research",
		});
		await db
			.update(tables.userOrganization)
			.set({ role: "developer", teamId: grant.teamId })
			.where(eq(tables.userOrganization.id, "user-org-id"));
		await db.insert(tables.userProject).values({
			userOrganizationId: "user-org-id",
			projectId: grant.projectId,
		});
		await db
			.insert(tables.organizationTeamProject)
			.values({ teamId: grant.teamId, projectId: grant.projectId });
		await db.insert(tables.apiKey).values(
			["test-token", "other-token"].map((key, i) => ({
				id: i ? "other" : grant.apiKeyId,
				projectId: grant.projectId,
				createdBy: "user-id",
				description: "Test key",
				...hashApiKeyForStorage(key),
			})),
		);
		await db.insert(tables.mcpServer).values({
			...server,
			bearerCiphertext: encryptProviderKey(
				auth,
				mcpCredentialScope(server.alias, endpoint),
				server.organizationId,
			),
		});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	test.each([true, false])(
		"aggregates only approved names and calls the right server (streamable=%s)",
		async (streamable) => {
			await db.insert(tables.mcpServer).values([
				{
					...server,
					alias: "other",
					url: "https://other.example.com/mcp",
					grants: [
						{
							projectId: grant.projectId,
							teamId: grant.teamId,
							tools: ["search"],
						},
					],
				},
				{ ...server, alias: "off", enabled: false },
			]);
			const response = await rpc(undefined, streamable);
			const { result } = await response.json();
			expect(result.tools).toContainEqual(
				expect.objectContaining({ name: "chat" }),
			);
			const extra = result.tools.filter((item: { name: string }) =>
				item.name.startsWith("mcp_"),
			);
			expect(extra.map((item: { name: string }) => item.name)).toEqual([
				tool,
				"mcp_other__search",
			]);
			expect(extra[0].inputSchema).toEqual(schema);
			expect(extra[0].annotations).toBeUndefined();
			const output = await (await rpc(tool, streamable)).json();
			expect(output.result.content).toEqual([{ type: "text", text: "found" }]);
			expect(output.result._meta).toBeUndefined();
			const dispatches = calls.filter((call) => call.method === "tools/call");
			expect(dispatches).toHaveLength(1);
			expect(dispatches[0].url).toBe(endpoint);
			expect(dispatches[0].params).toEqual({
				name: "search",
				arguments: { term: "hello" },
			});
			for (const { url, headers, method } of calls) {
				expect(
					headers.get("authorization") ===
						(url === endpoint ? `Bearer ${auth}` : null),
				).toBe(true);
				expect(headers.get("x-client-ip")).toBe("192.0.2.5");
				for (const header of [
					"cookie",
					"x-api-key",
					"x-forwarded-for",
					"x-custom",
				]) {
					expect(headers.has(header)).toBe(false);
				}
				expect(headers.get("mcp-session-id")).toBe(
					method === "initialize" ? null : "upstream-session",
				);
			}
		},
	);

	test("shares concurrent exchange slots across servers, keys and transports", async () => {
		const grants = [
			{ projectId: grant.projectId, teamId: grant.teamId, tools: grant.tools },
		];
		await db.update(tables.mcpServer).set({ grants });
		await db.insert(tables.mcpServer).values(
			Array.from({ length: MAX_MCP_SERVERS - 1 }, (_, index) => ({
				...server,
				alias: `other-${index}`,
				grants,
			})),
		);
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		remote.mockImplementation(async (target, init) => {
			if (remoteMessage(init).method === "tools/list") {
				await held;
			}
			return await upstream(target, init);
		});
		const listing = names();
		try {
			await vi.waitFor(() =>
				expect(remote).toHaveBeenCalledTimes(MAX_MCP_SERVERS * 3),
			);
			await denied(tool, false, "other-token");
			expect(remote).toHaveBeenCalledTimes(MAX_MCP_SERVERS * 3);
		} finally {
			release();
			await listing;
		}
		expect(
			(await (await rpc(tool, false, "other-token")).json()).result.content[0]
				.text,
		).toBe("found");
	});

	test("counts each discovery against the organization window and fails closed on limiter errors", async () => {
		const key = `mcp:registry:rpm:${server.organizationId}`;
		await db.insert(tables.mcpServer).values({ ...server, alias: "other" });
		const now = Date.now();
		const seed = redisClient.pipeline().del(key);
		for (let i = 0; i < 59; i++) {
			seed.zadd(key, now, `request-${i}`);
		}
		await seed.exec();
		try {
			const list = await names(false);
			expect(list.filter((name) => name.startsWith("mcp_"))).toHaveLength(1);
			expect(list).toContain("chat");
			expect(remote).toHaveBeenCalledTimes(4);
			remote.mockClear();
			await denied();
			expect(await names()).toContain("chat");
			await redisClient.set(key, "invalid");
			await denied();
			expect(remote).not.toHaveBeenCalled();
		} finally {
			await redisClient.del(key);
		}
	});

	test("answers nine legacy pings in order without a registry", async () => {
		await db.delete(tables.mcpServer);
		const pings = Array.from({ length: 9 }, () => "ping");
		expect(await batch(pings)).toEqual(
			pings.map((_, id) => ({ jsonrpc: "2.0", id, result: {} })),
		);
		expect(remote).not.toHaveBeenCalled();
	});

	test("limits only registry work in mixed legacy batches", async () => {
		const replies = await batch([
			"ping",
			...Array.from({ length: 7 }, () => "tools/list"),
			"tools/call",
			"tools/list",
			"tools/call",
			"ping",
		]);
		expect(replies[0]).toMatchObject({ id: 0, result: {} });
		expect(replies[7].result.tools).toContainEqual(
			expect.objectContaining({ name: tool }),
		);
		expect(replies[8].result.content[0].text).toBe("found");
		expect(replies[9].result.tools).toContainEqual(
			expect.objectContaining({ name: "chat" }),
		);
		expect(replies[9].result.tools).not.toContainEqual(
			expect.objectContaining({ name: tool }),
		);
		expect(replies[10].result.isError).toBe(true);
		expect(replies[11]).toMatchObject({ id: 11, result: {} });
		expect(calls.filter(({ method }) => method === "initialize")).toHaveLength(
			8,
		);
	});

	test("checks each legacy batch call and only dispatches the granted name", async () => {
		const response = await app.request("/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify(
				[tool, "mcp_docs__secret"].map((name, id) => ({
					jsonrpc: "2.0",
					id: id + 1,
					method: "tools/call",
					params: { name, arguments: { term: "hello" } },
				})),
			),
		});
		expect(await response.json()).toMatchObject([
			{ id: 1, result: { content: [{ text: "found" }] } },
			{ id: 2, result: { isError: true } },
		]);
		expect(calls.map(({ method }) => method)).toEqual([
			"initialize",
			"notifications/initialized",
			"tools/list",
			"tools/call",
			"DELETE",
		]);
	});

	test.each([true, false])(
		"rejects guessed names, wrong principals and stale grants without egress (streamable=%s)",
		async (streamable) => {
			for (const name of [
				"mcp_docs__secret",
				"mcp_missing__search",
				"mcp_docs__Search",
				"mcp_docs__search__extra",
			]) {
				await denied(name, streamable);
			}
			expect(await names(streamable, "other-token")).not.toContain(tool);
			await denied(tool, streamable, "other-token");
			expect(remote).not.toHaveBeenCalled();
			expect(await names(streamable)).toContain(tool);
			remote.mockClear();
			await db.update(tables.mcpServer).set({ enabled: false });
			expect(await names(streamable)).not.toContain(tool);
			await denied(tool, streamable);
			await db.update(tables.mcpServer).set({
				enabled: true,
				grants: [{ ...grant, projectId: "other-project" }],
			});
			expect(await names(streamable)).not.toContain(tool);
			await denied(tool, streamable);
			await db.update(tables.mcpServer).set({ grants: [grant] });
			await db.update(tables.userOrganization).set({ teamId: null });
			expect(await names(streamable)).not.toContain(tool);
			await denied(tool, streamable);
			expect(remote).not.toHaveBeenCalled();
		},
	);

	test("supports key-only grants and omits withdrawn tools before dispatch", async () => {
		await db.update(tables.mcpServer).set({
			grants: [
				{
					projectId: grant.projectId,
					apiKeyId: grant.apiKeyId,
					tools: ["search"],
				},
			],
		});
		await db.update(tables.userOrganization).set({ teamId: null });
		expect(await names()).toContain(tool);
		remote.mockImplementation(async (url, init) => {
			const message = remoteMessage(init);
			if (message.method === "tools/list") {
				return Response.json({
					jsonrpc: "2.0",
					id: message.id,
					result: { tools: [], nextCursor: "more" },
				});
			}
			return await upstream(url, init);
		});
		remote.mockClear();
		await denied();
		expect(remote).toHaveBeenCalledTimes(6);
		expect(calls.some((call) => call.method === "tools/call")).toBe(false);
	});

	test("does not expose another organization's registry even with a matching grant", async () => {
		await db.insert(tables.organization).values({
			id: "foreign",
			name: "Other",
			billingEmail: "other@example.com",
		});
		await db
			.update(tables.mcpServer)
			.set({ organizationId: "foreign", bearerCiphertext: null });
		expect(await names()).not.toContain(tool);
		await denied();
		expect(remote).not.toHaveBeenCalled();
	});

	test.each(["tools/list", "tools/call"])(
		"rechecks the team grant during %s",
		async (method) => {
			remote.mockImplementation(async (url, init) => {
				const response = await upstream(url, init);
				if (remoteMessage(init).method === "tools/list") {
					await db.delete(tables.organizationTeamProject);
				}
				return response;
			});
			if (method === "tools/list") {
				expect(await names()).not.toContain(tool);
			} else {
				await denied();
			}
			expect(calls.some((call) => call.method === "tools/list")).toBe(true);
			expect(calls.some((call) => call.method === "tools/call")).toBe(false);
		},
	);

	test("honors trusted IP rules for both discovery and invocation", async () => {
		await db.insert(tables.organizationTeamIamRule).values({
			teamId: grant.teamId,
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
		});
		for (const name of [undefined, tool]) {
			expect((await rpc(name, true, "test-token", "198.51.100.1")).status).toBe(
				403,
			);
		}
		expect(remote).not.toHaveBeenCalled();
		expect(await names()).toContain(tool);
	});

	test("fails closed for key compliance, changed origins and unsafe stored URLs", async () => {
		await db.update(tables.apiKey).set({
			providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
		});
		expect(await names()).not.toContain(tool);
		await denied();
		await db.update(tables.apiKey).set({ providerCompliancePolicy: null });
		for (const url of [
			"https://other.example.com/mcp",
			"https://127.0.0.1/mcp",
			"http://tools.example.com/mcp",
		]) {
			await db.update(tables.mcpServer).set({ url });
			expect(await names()).not.toContain(tool);
			await denied();
		}
		expect(remote).not.toHaveBeenCalled();
	});

	test.each(["list", "call", "list recheck", "call recheck"])(
		"bounds stalled authorization during %s",
		async (phase) => {
			const deadline = new AbortController();
			const first = db.query.mcpServer.findMany();
			const stalled = db.query.mcpServer.findMany();
			vi.spyOn(stalled, "execute").mockImplementation(async () => {
				deadline.abort();
				return await new Promise<never>(() => {});
			});
			const lookup = vi.spyOn(db.query.mcpServer, "findMany");
			const recheck = phase.endsWith("recheck");
			if (recheck) {
				lookup.mockReturnValueOnce(first);
			}
			lookup.mockReturnValueOnce(stalled);
			const call = phase.startsWith("call");
			const response = await rpc(
				call ? tool : undefined,
				false,
				undefined,
				undefined,
				deadline.signal,
			);
			const { result } = await response.json();
			if (call) {
				expect(result.isError).toBe(true);
			} else {
				expect(result.tools).toContainEqual(
					expect.objectContaining({ name: "chat" }),
				);
				expect(result.tools).not.toContainEqual(
					expect.objectContaining({ name: tool }),
				);
			}
			expect(lookup).toHaveBeenCalledTimes(recheck ? 2 : 1);
			expect(calls.some(({ method }) => method === "tools/call")).toBe(false);
			if (!recheck) {
				expect(remote).not.toHaveBeenCalled();
			}
		},
		3000,
	);

	test("skips reauthorization when discovery exhausts the deadline", async () => {
		const deadline = new AbortController();
		const lookup = vi.spyOn(db.query.mcpServer, "findMany");
		remote.mockImplementation(async (url, init) => {
			if (remoteMessage(init).method === "tools/list") {
				deadline.abort();
			}
			return await upstream(url, init);
		});
		const response = await rpc(
			undefined,
			false,
			undefined,
			undefined,
			deadline.signal,
		);
		expect((await response.json()).result.tools).toContainEqual(
			expect.objectContaining({ name: "chat" }),
		);
		expect(lookup).toHaveBeenCalledTimes(1);
	});

	test.each([405, 500, "stalled", "deadline"])(
		"preserves completed calls when session cleanup returns %s",
		async (status) => {
			const deadline = new AbortController();
			let cleanup: RequestInit | undefined;
			let slots = 0;
			remote.mockImplementation(async (url, init) => {
				if (init?.method !== "DELETE") {
					return await upstream(url, init);
				}
				cleanup = init;
				slots = await redisClient.zcard(
					`mcp:registry:inflight:${server.organizationId}`,
				);
				if (status === "deadline") {
					deadline.abort();
				}
				if (typeof status === "string") {
					return await new Promise<never>(() => {});
				}
				return new Response(null, { status });
			});
			const response = await rpc(
				tool,
				false,
				undefined,
				undefined,
				deadline.signal,
			);
			expect((await response.json()).result.content[0].text).toBe("found");
			expect(slots).toBe(1);
			expect(cleanup?.body).toBeUndefined();
			expect(cleanup?.signal?.aborted).toBe(true);
			expect(new Headers(cleanup?.headers).get("mcp-session-id")).toBe(
				"upstream-session",
			);
			expect(
				remote.mock.calls.filter(([, init]) => init?.method === "DELETE"),
			).toHaveLength(1);
		},
		3000,
	);

	test.each(["headers", "body"])(
		"cancels stalled %s at the exchange deadline",
		async (phase) => {
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			const deadline = new AbortController();
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				ms === 8000 ? deadline.signal : timeout(ms),
			);
			const expire = () => {
				global.gc?.();
				deadline.abort();
			};
			let cancelled = false;
			const stalled = createServer((_request, response) => {
				response.on("close", () => {
					cancelled = true;
				});
				if (phase === "headers") {
					expire();
				} else {
					response.writeHead(200, { "Content-Type": "application/json" });
					response.write("{");
				}
			});
			stalled.listen(0, "127.0.0.1");
			await once(stalled, "listening");
			try {
				const address = stalled.address();
				if (!address || typeof address === "string") {
					throw new Error("Missing test server address");
				}
				remote.mockImplementationOnce(async (_url, init) => {
					const response = await fetch(`http://127.0.0.1:${address.port}`, {
						// An active reader must also be cancelled if fetch loses its signal.
						signal: phase === "headers" ? init?.signal : undefined,
					});
					setImmediate(expire);
					return response;
				});
				await denied();
				await vi.waitFor(() => expect(cancelled).toBe(true));
				expect(remote).toHaveBeenCalledTimes(1);
			} finally {
				stalled.closeAllConnections();
				stalled.close();
			}
		},
	);

	test.each(["content", "text", "inputSchema"])(
		"accepts fixed protocol fields matching %s",
		async (field) => {
			await db
				.update(tables.mcpServer)
				.set({
					bearerCiphertext: encryptProviderKey(
						field,
						mcpCredentialScope(server.alias, endpoint),
						server.organizationId,
					),
				});
			expect(await names()).toContain(tool);
			expect((await (await rpc(tool)).json()).result.content[0].text).toBe(
				"found",
			);
		},
	);

	test("rejects echoed credentials in valid call values and dynamic keys", async () => {
		for (const echo of ["control", "value", "key", "metadata"]) {
			remote.mockImplementation(async (url, init) => {
				const { method, id } = remoteMessage(init);
				if (method !== "tools/call") {
					return await upstream(url, init);
				}
				return Response.json({
					jsonrpc: "2.0",
					id,
					result: {
						content: [
							{
								type: "text",
								text: echo === "value" ? `found ${auth}` : "found",
								_meta: echo === "metadata" ? { [auth]: 1 } : {},
							},
						],
						structuredContent: {
							nested: { [echo === "key" ? auth : "content"]: true },
						},
					},
				});
			});
			const output = await (await rpc(tool)).json();
			expect(JSON.stringify(output).includes(auth)).toBe(false);
			expect(output.result.isError === true).toBe(echo !== "control");
		}
	});

	test("accepts exactly 512 KiB of valid responses and rejects one byte more", async () => {
		for (const excess of [0, 1]) {
			const limit = 512 * 1024;
			let remaining = limit + excess;
			remote.mockImplementation(async (url, init) => {
				const { method, id } = remoteMessage(init);
				if (method !== "tools/call") {
					const response = await upstream(url, init);
					remaining -= (await response.clone().arrayBuffer()).byteLength;
					return response;
				}
				const envelope = (text: string) => ({
					jsonrpc: "2.0",
					id,
					result: { content: [{ type: "text", text }] },
				});
				return Response.json(
					envelope(
						"x".repeat(
							remaining - Buffer.byteLength(JSON.stringify(envelope(""))),
						),
					),
				);
			});
			const { result } = await (await rpc(tool)).json();
			expect(result.isError === true).toBe(excess === 1);
			if (!excess) {
				expect(result.content[0].text.length).toBeGreaterThan(511 * 1024);
			}
		}
	});

	test("suppresses upstream failures and redirects", async () => {
		for (const result of [
			() => new Response(auth, { status: 500 }),
			() =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://example.org" },
				}),
		]) {
			remote.mockImplementation(async () => result());
			const response = await (await rpc(tool)).json();
			expect(response.result.isError).toBe(true);
			expect(JSON.stringify(response).includes(auth)).toBe(false);
			expect(await names()).not.toContain(tool);
		}
	});
});
