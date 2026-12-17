import { isUtf8 } from "node:buffer";

import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { raceClientAbort } from "@/lib/client-abort.js";
import { buildOpenAIErrorBody } from "@/lib/error-response.js";
import {
	openAIErrorSchema,
	standardErrorResponses,
} from "@/lib/error-schemas.js";
import { extractApiToken } from "@/lib/extract-api-token.js";

import {
	agentTransport,
	resolveAgentEndpoint,
} from "@llmgateway/shared/a2a-node";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { getGatewayPublicBaseUrl } from "@llmgateway/shared/gateway-url";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import {
	accessibleAgents,
	requireAgent,
	reserveAgentDispatch,
} from "./access.js";
import {
	parseAgentReply,
	prepareRpc,
	rpcError,
	rpcRequestSchema,
	rpcReplySchema,
	rpcFailure,
} from "./protocol.js";

import type { ServerTypes } from "@/vars.js";
import type { tables } from "@llmgateway/db";
import type { Context } from "hono";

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
	const bytes = Buffer.concat(chunks, size);
	if (!isUtf8(bytes)) {
		throw new SyntaxError("Invalid UTF-8");
	}
	return JSON.parse(bytes.toString("utf8"));
}

async function dispatch(
	c: Context<ServerTypes>,
	access: Awaited<ReturnType<typeof requireAgent>>,
	request: Extract<Awaited<ReturnType<typeof prepareRpc>>, { body: unknown }>,
	signal: AbortSignal,
) {
	const retryAfter = await reserveAgentDispatch(access);
	if (retryAfter !== undefined) {
		return c.json(
			buildOpenAIErrorBody({
				status: 429,
				message: "Project agent rate limit exceeded",
			}),
			429,
			{ "Retry-After": String(retryAfter) },
		);
	}
	const url = await resolveAgentEndpoint(access.agent.endpoint, signal);
	signal.throwIfAborted();
	const current = await requireAgent(c, access.agent.agentId);
	if (
		current.keyId !== access.keyId ||
		current.agent.id !== access.agent.id ||
		current.agent.endpoint !== access.agent.endpoint
	) {
		throw new HTTPException(404, { message: "Agent not found" });
	}
	signal.throwIfAborted();
	if (request.binding && request.binding.exp * 1000 <= Date.now()) {
		return c.json(rpcError(request.body.id, -32001, "Task not found"));
	}
	const response = await fetchSafeUserUrl(url, {
		method: "POST",
		redirect: "error",
		credentials: "omit",
		signal,
		headers: {
			...forwardedIpHeaders(c.req.raw.headers),
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify(request.body),
	});
	if (
		!response.ok ||
		response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
			"application/json"
	) {
		await response.body?.cancel();
		throw new Error("Invalid agent HTTP response");
	}
	const result = await readJson(response.body, 1024 * 1024, signal);
	return c.json(await parseAgentReply(result, request, access));
}

a2a.post("/:agentId", async (c) => {
	extractApiToken(c);
	const { body, signal: client } = c.req.raw;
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
	const upstream = new AbortController();
	let access: Awaited<ReturnType<typeof requireAgent>>;
	let request: Awaited<ReturnType<typeof prepareRpc>>;
	try {
		access = await raceClientAbort(
			requireAgent(c, c.req.param("agentId")),
			signal,
			upstream,
		);
		signal.throwIfAborted();
		request = await raceClientAbort(
			prepareRpc(input, access),
			signal,
			upstream,
		);
	} catch (error) {
		if (signal.aborted) {
			return c.json(rpcError(null, -32000, "Agent request timed out"), 504);
		}
		throw error;
	}
	if ("error" in request) {
		return c.json(request);
	}
	try {
		signal.throwIfAborted();
		return await raceClientAbort(
			dispatch(c, access, request, upstream.signal),
			signal,
			upstream,
		);
	} catch (error) {
		upstream.abort();
		if (error instanceof HTTPException && error.status !== 413) {
			throw error;
		}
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

const agentId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const params = z.object({ agentId });
const card = z
	.object({
		name: z.string(),
		description: z.string(),
		version: z.string(),
		url: z.string(),
		protocolVersion: z.literal("0.3.0"),
		preferredTransport: z.literal("JSONRPC"),
		capabilities: z.object({
			streaming: z.literal(false),
			pushNotifications: z.literal(false),
		}),
		defaultInputModes: z.array(z.literal("text/plain")),
		defaultOutputModes: z.array(z.literal("text/plain")),
		skills: z.array(
			z.object({
				id: z.string(),
				name: z.string(),
				description: z.string(),
				tags: z.array(z.string()),
			}),
		),
		securitySchemes: z.object({
			bearer: z.object({
				type: z.literal("http"),
				scheme: z.literal("bearer"),
			}),
		}),
		security: z.array(z.object({ bearer: z.array(z.string()) })),
	})
	.openapi("A2AAgentCard");
const operation = { tags: ["A2A"], security: [{ bearerAuth: [] }] };
const failure = jsonResponse(
	"Authentication, access, rate limit or availability error",
	openAIErrorSchema,
);

function jsonResponse(description: string, schema: z.ZodType) {
	return { description, content: { "application/json": { schema } } };
}

a2a.openAPIRegistry.registerPath({
	...operation,
	method: "get",
	path: "/",
	operationId: "v1_a2a_list",
	summary: "List accessible project agents",
	responses: {
		200: jsonResponse(
			"Accessible agents",
			z.object({ agents: z.array(z.object({ id: agentId, card })) }),
		),
		default: failure,
	},
});

a2a.openAPIRegistry.registerPath({
	...operation,
	method: "get",
	path: "/{agentId}/.well-known/agent-card.json",
	operationId: "v1_a2a_card",
	summary: "Get the gateway-facing Agent Card",
	request: { params },
	responses: { 200: jsonResponse("Agent Card", card), default: failure },
});

// Keep the bounded stream reader and JSON-RPC error handling ahead of body validation.
a2a.openAPIRegistry.registerPath({
	...operation,
	method: "post",
	path: "/{agentId}",
	operationId: "v1_a2a_invoke",
	summary: "Send a text message or poll a signed task handle",
	request: {
		params,
		body: {
			required: true,
			content: { "application/json": { schema: rpcRequestSchema } },
		},
	},
	responses: {
		200: jsonResponse("A2A JSON-RPC result or error", rpcReplySchema),
		400: jsonResponse("Malformed JSON", rpcFailure),
		408: jsonResponse("Request body timed out", rpcFailure),
		413: jsonResponse("Request exceeds 64 KiB", openAIErrorSchema),
		429: standardErrorResponses()[429],
		502: jsonResponse("Agent request failed", rpcFailure),
		504: jsonResponse("Agent request timed out", rpcFailure),
		default: failure,
	},
});
