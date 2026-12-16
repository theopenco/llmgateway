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

async function upstream(target: string | URL, init?: RequestInit) {
	const { id, method, params } = JSON.parse(String(init?.body));
	calls.push({
		url: String(target),
		headers: new Headers(init?.headers),
		method,
		params,
	});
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
			if (JSON.parse(String(init?.body)).method === "tools/list") {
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
			expect(remote).toHaveBeenCalledTimes(3);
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
			const message = JSON.parse(String(init?.body));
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
		expect(remote).toHaveBeenCalledTimes(5);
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
				if (JSON.parse(String(init?.body)).method === "tools/list") {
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

	test("bounds upstream bodies and suppresses upstream secrets and failures", async () => {
		for (const result of [
			() => new Response("x".repeat(1024 * 1024)),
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
