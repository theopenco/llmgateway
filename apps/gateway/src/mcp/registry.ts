import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	ListToolsRequestSchema,
	CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { authorizedServers } from "@/mcp/registry-access.js";
import { withRemoteTools } from "@/mcp/registry-client.js";

import { logger } from "@llmgateway/logger";

import type {
	RegistryContext,
	AuthorizedServer,
} from "@/mcp/registry-access.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

function sameTarget(
	server: AuthorizedServer,
	current: AuthorizedServer | undefined,
): current is AuthorizedServer {
	return (
		current?.id === server.id &&
		current.url === server.url &&
		current.bearerCiphertext === server.bearerCiphertext
	);
}

async function listBuiltins(server: McpServer) {
	const [local, remote] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "llmgateway", version: "1.0.0" });
	try {
		await server.connect(remote);
		await client.connect(local);
		return (await client.listTools()).tools;
	} finally {
		await client.close();
		await server.close();
	}
}

async function listRegistered(context: RegistryContext): Promise<Tool[]> {
	try {
		const servers = await authorizedServers(context);
		if (!servers.length) {
			return [];
		}
		const results = await Promise.allSettled(
			servers.map(
				async (server) =>
					await withRemoteTools(
						server,
						context.headers,
						context.signal,
						async (tools) => [...tools.entries()],
					),
			),
		);
		const current = await authorizedServers(context);
		const tools: Tool[] = [];
		for (const [index, result] of results.entries()) {
			if (result.status === "rejected") {
				logger.warn("Registered MCP server unavailable during discovery");
				continue;
			}
			const server = servers[index];
			const allowed = current.find((entry) => entry.id === server.id);
			if (sameTarget(server, allowed)) {
				for (const [name, tool] of result.value) {
					if (allowed.tools.has(name)) {
						tools.push(tool);
					}
				}
			}
		}
		return tools;
	} catch {
		logger.warn("Could not authorize registered MCP servers");
		return [];
	}
}

function unavailable(): CallToolResult {
	return {
		isError: true,
		content: [{ type: "text", text: "Registered MCP tool unavailable." }],
	};
}

async function invoke(
	context: RegistryContext,
	name: string,
	args: Record<string, unknown>,
): Promise<CallToolResult> {
	try {
		if (Buffer.byteLength(JSON.stringify(args)) > 64 * 1024) {
			return unavailable();
		}
		const [server] = await authorizedServers(context, name);
		if (!server) {
			return unavailable();
		}
		return await withRemoteTools(
			server,
			context.headers,
			context.signal,
			async (tools, client, signal) => {
				const [remoteName] = tools.keys();
				if (!remoteName) {
					return unavailable();
				}
				const [current] = await authorizedServers(context, name);
				if (!sameTarget(server, current)) {
					return unavailable();
				}
				signal.throwIfAborted();
				const result = await client.request(
					{
						method: "tools/call",
						params: { name: remoteName, arguments: args },
					},
					CallToolResultSchema,
					{ signal },
				);
				if (result.isError) {
					return unavailable();
				}
				return {
					content: result.content,
					structuredContent: result.structuredContent,
				};
			},
		);
	} catch {
		logger.warn("Registered MCP tool unavailable during invocation");
		return unavailable();
	}
}

const rpc = z.object({
	method: z.string(),
	id: z.union([z.string(), z.number()]),
	params: z.object({ name: z.string().optional() }).optional(),
});

export function withRegisteredTools(
	server: McpServer,
	body: unknown,
	context: RegistryContext,
): McpServer {
	const message = rpc.safeParse(body);
	if (!message.success) {
		return server;
	}
	const { method, params } = message.data;
	if (method === "tools/list") {
		if (context.signal.aborted || !context.consumeMessage()) {
			return server;
		}
		// Use the SDK's low-level listing handler so remote JSON schemas stay data, not executable validators.
		const catalogue = new McpServer({ name: "llmgateway", version: "1.0.0" });
		catalogue.server.registerCapabilities({ tools: {} });
		catalogue.server.setRequestHandler(ListToolsRequestSchema, async () => {
			const [builtin, registered] = await Promise.all([
				listBuiltins(server),
				listRegistered(context),
			]);
			return { tools: [...builtin, ...registered] };
		});
		return catalogue;
	}
	const name = params?.name;
	if (
		method === "tools/call" &&
		name &&
		/^mcp_[a-z][a-z0-9-]{0,19}__[a-zA-Z0-9_.-]{1,100}$/.test(name)
	) {
		server.registerTool(
			name,
			{ inputSchema: z.looseObject({}) },
			async (args) =>
				context.consumeMessage()
					? await invoke(context, name, args)
					: unavailable(),
		);
	}
	return server;
}
