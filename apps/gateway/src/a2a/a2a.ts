import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { raceClientAbort } from "@/lib/client-abort.js";
import { extractApiToken } from "@/lib/extract-api-token.js";

import {
	agentTransport,
	resolveAgentEndpoint,
} from "@llmgateway/shared/a2a-node";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { getGatewayPublicBaseUrl } from "@llmgateway/shared/gateway-url";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import { accessibleAgents, requireAgent } from "./access.js";
import { parseAgentReply, prepareRpc, rpcError } from "./protocol.js";

import type { ServerTypes } from "@/vars.js";
import type { tables } from "@llmgateway/db";

export const a2a = new OpenAPIHono<ServerTypes>();

function discoveryCard({ card, agentId }: typeof tables.a2aAgent.$inferSelect) {
	const url = `${getGatewayPublicBaseUrl().replace(/\/+$/, "")}/v1/a2a/${encodeURIComponent(agentId)}`;
	return {
		...card,
		...agentTransport(url),
		securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
		security: [{ bearer: [] }],
	};
}

a2a.get("/", async (c) => {
	const { agents } = await accessibleAgents(c);
	return c.json({
		agents: agents.map((agent) => ({
			id: agent.agentId,
			card: discoveryCard(agent),
		})),
	});
});

a2a.get("/:agentId/.well-known/agent-card.json", async (c) => {
	const { agent } = await requireAgent(c, c.req.param("agentId"));
	return c.json(discoveryCard(agent));
});

async function readJson(
	body: ReadableStream<Uint8Array> | null,
	limit: number,
	signal: AbortSignal,
): Promise<unknown> {
	if (!body) {
		throw new SyntaxError("Missing JSON body");
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	// pipeTo cancels the active reader on abort or a failed write, even if fetch loses its signal.
	await body.pipeTo(
		new WritableStream<Uint8Array>({
			write(chunk) {
				size += chunk.byteLength;
				if (size > limit) {
					throw new HTTPException(413, { message: "Agent payload too large" });
				}
				chunks.push(chunk);
			},
		}),
		{ signal },
	);
	signal.throwIfAborted();
	return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

async function dispatch(
	endpoint: string,
	body: unknown,
	headers: Headers,
	signal: AbortSignal,
) {
	const url = await resolveAgentEndpoint(endpoint, signal);
	signal.throwIfAborted();
	const response = await fetchSafeUserUrl(url, {
		method: "POST",
		redirect: "error",
		credentials: "omit",
		signal,
		headers: {
			...forwardedIpHeaders(headers),
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify(body),
	});
	if (
		!response.ok ||
		response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
			"application/json"
	) {
		await response.body?.cancel();
		throw new Error("Invalid agent HTTP response");
	}
	return await readJson(response.body, 1024 * 1024, signal);
}

a2a.post("/:agentId", async (c) => {
	extractApiToken(c);
	const { headers, body, signal: client } = c.req.raw;
	const signal = AbortSignal.any([client, AbortSignal.timeout(10_000)]);
	let input: unknown;
	try {
		input = await readJson(body, 64 * 1024, signal);
	} catch (error) {
		if (error instanceof SyntaxError) {
			return c.json(rpcError(null, -32700, "Parse error"), 400);
		}
		if (signal.aborted) {
			return c.json(rpcError(null, -32000, "Request timed out"), 408);
		}
		throw error;
	}
	const access = await requireAgent(c, c.req.param("agentId"));
	const request = await prepareRpc(input, access);
	if ("error" in request) {
		return c.json(request);
	}
	const upstream = new AbortController();
	try {
		signal.throwIfAborted();
		const result = await raceClientAbort(
			dispatch(access.agent.endpoint, request.body, headers, upstream.signal),
			signal,
			upstream,
		);
		return c.json(await parseAgentReply(result, request, access));
	} catch {
		upstream.abort();
		if (signal.aborted) {
			return c.json(
				rpcError(request.body.id, -32000, "Agent request timed out"),
				504,
			);
		}
		return c.json(
			rpcError(request.body.id, -32000, "Agent request failed"),
			502,
		);
	}
});
