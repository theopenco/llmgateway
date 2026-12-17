import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { raceClientAbort } from "@/lib/client-abort.js";
import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";
import { gatewayToolName } from "@/mcp/registry-access.js";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import {
	mcpCredentialScope,
	mcpServerUrl,
	MAX_MCP_SERVERS,
} from "@llmgateway/shared";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { decryptProviderKey } from "@llmgateway/shared/provider-key-crypto";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type { AuthorizedServer } from "@/mcp/registry-access.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

const MAX_PAGES = 3;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_EXCHANGES_PER_MINUTE = 60;
const SLOT_LEASE_SECONDS = 16;

async function discover(
	client: Client,
	server: AuthorizedServer,
	signal: AbortSignal,
) {
	const tools = new Map<string, Tool>();
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		signal.throwIfAborted();
		// The SDK's listTools also compiles remote output schemas. Never execute tenant schemas.
		const result = await client.request(
			{ method: "tools/list", params: { cursor } },
			ListToolsResultSchema,
			{ signal },
		);
		if (result.tools.length > 256) {
			throw new Error("MCP tool page too large");
		}
		for (const tool of result.tools) {
			if (
				!server.tools.has(tool.name) ||
				tool.execution?.taskSupport === "required"
			) {
				continue;
			}
			if (tools.has(tool.name)) {
				throw new Error("Duplicate remote tool");
			}
			tools.set(tool.name, {
				name: gatewayToolName(server.alias, tool.name),
				description: tool.description,
				inputSchema: tool.inputSchema,
			});
		}
		cursor = result.nextCursor;
		if (!cursor || tools.size === server.tools.size) {
			break;
		}
	}
	return tools;
}

function containsCredential(data: unknown, token: string): boolean {
	if (typeof data === "string") {
		return data.includes(token);
	}
	if (data === null || typeof data !== "object") {
		return typeof data === "number" && String(data).includes(token);
	}
	return Object.entries(data).some(([field, value]) => {
		if (
			field === "structuredContent" ||
			field === "_meta" ||
			field === "inputSchema"
		) {
			return JSON.stringify(value)?.includes(token);
		}
		return field !== "type" && containsCredential(value, token);
	});
}

export async function withRemoteTools<T>(
	server: AuthorizedServer,
	ipHeaders: Headers,
	deadline: AbortSignal,
	run: (
		tools: Map<string, Tool>,
		client: Client,
		signal: AbortSignal,
	) => Promise<T>,
) {
	deadline.throwIfAborted();
	const url = mcpServerUrl(server.url);
	const token =
		server.bearerCiphertext === null
			? null
			: decryptProviderKey(
					server.bearerCiphertext,
					mcpCredentialScope(server.alias, url.href),
					server.organizationId,
				);
	const controller = new AbortController();
	const signal = AbortSignal.any([deadline, controller.signal]);
	let remaining = MAX_RESPONSE_BYTES;
	let requests = 0;
	const transport = new StreamableHTTPClientTransport(url, {
		fetch: async (input, init) => {
			signal.throwIfAborted();
			if (String(input) !== url.href) {
				throw new Error("Unexpected MCP target");
			}
			// This proxy does not subscribe to unsolicited server messages.
			if (init?.method === "GET") {
				return new Response(null, { status: 405 });
			}
			const terminating = init?.method === "DELETE";
			if (
				!init ||
				(terminating
					? init.body !== undefined
					: init.method !== "POST" ||
						typeof init.body !== "string" ||
						++requests > MAX_PAGES + 3)
			) {
				throw new Error("Unexpected MCP request");
			}
			const headers = new Headers({
				...forwardedIpHeaders(ipHeaders),
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			});
			const protocol = new Headers(init.headers);
			for (const name of ["mcp-session-id", "mcp-protocol-version"]) {
				const value = protocol.get(name);
				if (value) {
					headers.set(name, value);
				}
			}
			if (token) {
				headers.set("Authorization", `Bearer ${token}`);
			}
			const response = await fetchSafeUserUrl(url, {
				method: init.method,
				headers,
				body: init.body,
				redirect: "error",
				credentials: "omit",
				signal,
			});
			if (terminating) {
				return response;
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error("MCP request failed");
			}
			const body = response.body?.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, stream) {
						remaining -= chunk.byteLength;
						if (remaining < 0) {
							throw new Error("MCP response too large");
						}
						stream.enqueue(chunk);
					},
				}),
				{ signal },
			);
			return new Response(body, {
				status: response.status,
				headers: response.headers,
			});
		},
	});
	const client = new Client({ name: "llmgateway", version: "1.0.0" });
	let completed: { value: T } | undefined;
	async function execute() {
		try {
			await client.connect(transport, { signal });
			const tools = await discover(client, server, signal);
			const result = await run(tools, client, signal);
			if (token && containsCredential(result, token)) {
				throw new Error("MCP server returned credentials");
			}
			completed = { value: result };
			return result;
		} finally {
			if (transport.sessionId && !signal.aborted) {
				try {
					await raceClientAbort(
						transport.terminateSession(),
						AbortSignal.any([deadline, AbortSignal.timeout(500)]),
						controller,
					);
				} catch {
					logger.warn("Could not terminate registered MCP session");
				}
			}
		}
	}
	try {
		return await raceClientAbort(
			withExchangeLimit(server.organizationId, signal, execute),
			deadline,
			controller,
		);
	} catch (error) {
		if (deadline.aborted && completed) {
			return completed.value;
		}
		throw error;
	} finally {
		controller.abort();
		await client.close();
	}
}
async function withExchangeLimit<T>(
	organizationId: string,
	signal: AbortSignal,
	run: () => Promise<T>,
) {
	const id = randomUUID();
	const inflight = `mcp:registry:inflight:${organizationId}`;
	const slot = await checkAndAddSlidingWindow(
		inflight,
		SLOT_LEASE_SECONDS,
		MAX_MCP_SERVERS,
		Date.now(),
		id,
	);
	if (!slot.allowed) {
		throw new Error("MCP concurrency limit reached");
	}
	try {
		signal.throwIfAborted();
		const window = await checkAndAddSlidingWindow(
			`mcp:registry:rpm:${organizationId}`,
			60,
			MAX_EXCHANGES_PER_MINUTE,
			Date.now(),
			id,
		);
		if (!window.allowed) {
			throw new Error("MCP rate limit reached");
		}
		signal.throwIfAborted();
		return await run();
	} finally {
		void redisClient
			.pipeline()
			.zrem(inflight, id)
			.exec()
			.then(
				(results) => {
					if (!results || results[0][0]) {
						logger.warn("MCP concurrency slot release failed");
					}
				},
				() => logger.warn("MCP concurrency slot release failed"),
			);
	}
}
