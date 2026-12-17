import { createHmac } from "node:crypto";

import { z } from "@hono/zod-openapi";
import { sign, verify } from "hono/jwt";

import {
	getApiKeyHashSecret,
	getApiKeyHashSecrets,
} from "@llmgateway/shared/api-key-hash";

import type { requireAgent } from "./access.js";

type Access = Awaited<ReturnType<typeof requireAgent>>;
const identifier = z.string().min(1).max(256);
const envelope = z.strictObject({
	jsonrpc: z.literal("2.0"),
	id: z.union([identifier, z.number().int()]),
	method: z.string().min(1).max(80),
	params: z.unknown().optional(),
});
const textPart = z.strictObject({
	kind: z.literal("text"),
	text: z.string().min(1),
});
const send = z.strictObject({
	message: z.strictObject({
		kind: z.literal("message"),
		messageId: identifier,
		role: z.literal("user"),
		parts: z.array(textPart).min(1).max(32),
	}),
	configuration: z
		.strictObject({
			blocking: z.boolean().optional(),
			historyLength: z.literal(0).optional(),
			acceptedOutputModes: z
				.array(z.enum(["text/plain", "text"]))
				.min(1)
				.max(2)
				.optional(),
		})
		.optional(),
});
const poll = z.strictObject({
	id: z.string().min(1).max(8192),
	historyLength: z.literal(0).optional(),
});
const taskBinding = z.object({
	task: identifier,
	context: identifier,
	exp: z.number().int(),
});
const parts = z.array(z.object(textPart.shape)).min(1).max(64);
const message = z.object({
	kind: z.literal("message"),
	messageId: identifier,
	role: z.literal("agent"),
	parts,
});
const task = z.object({
	kind: z.literal("task"),
	id: identifier,
	contextId: identifier,
	status: z.object({
		state: z.enum([
			"submitted",
			"working",
			"completed",
			"failed",
			"canceled",
			"input-required",
			"rejected",
			"auth-required",
			"unknown",
		]),
		message: message.optional(),
		timestamp: identifier.optional(),
	}),
	artifacts: z
		.array(
			z.object({
				artifactId: identifier,
				name: identifier.optional(),
				description: z.string().optional(),
				parts,
			}),
		)
		.max(64)
		.optional(),
});
const response = z.strictObject({
	jsonrpc: envelope.shape.jsonrpc,
	id: envelope.shape.id,
	result: z.discriminatedUnion("kind", [message, task]).optional(),
	error: z.object({ code: z.number().int(), message: z.string() }).optional(),
});

type Id = z.infer<typeof envelope>["id"];
export function rpcError(id: Id | null, code: number, message: string) {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function scopedHash(
	{ keyId, agent }: Access,
	purpose: string,
	secret: string,
	value?: string,
) {
	return createHmac("sha256", secret)
		.update(
			JSON.stringify([
				"a2a:v1",
				purpose,
				agent.projectId,
				agent.id,
				keyId,
				value,
			]),
		)
		.digest("hex");
}

async function readTask(handle: string, access: Access) {
	const signatures = getApiKeyHashSecrets().map((secret) =>
		verify(handle, scopedHash(access, "task", secret), "HS256"),
	);
	try {
		const binding = taskBinding.safeParse(await Promise.any(signatures));
		return binding.success ? binding.data : null;
	} catch (error) {
		if (error instanceof AggregateError) {
			return null;
		}
		throw error;
	}
}

export async function prepareRpc(input: unknown, access: Access) {
	const parsed = envelope.safeParse(input);
	if (!parsed.success) {
		return rpcError(null, -32600, "Invalid Request");
	}
	const { id, method, params } = parsed.data;
	if (method === "message/send") {
		const request = send.safeParse(params);
		if (!request.success) {
			return rpcError(id, -32602, "Invalid message parameters");
		}
		// A remote deduplication cache must not hand another project the first sender's task.
		const { message, configuration } = request.data;
		message.messageId = scopedHash(
			access,
			"message",
			getApiKeyHashSecret(),
			message.messageId,
		);
		if (configuration?.acceptedOutputModes) {
			configuration.acceptedOutputModes = ["text/plain"];
		}
		return {
			body: { jsonrpc: "2.0", id, method, params: request.data },
			binding: null,
		};
	}
	if (method === "tasks/get") {
		const request = poll.safeParse(params);
		if (!request.success) {
			return rpcError(id, -32602, "Invalid task parameters");
		}
		const binding = await readTask(request.data.id, access);
		if (!binding) {
			return rpcError(id, -32001, "Task not found");
		}
		return {
			body: {
				jsonrpc: "2.0",
				id,
				method,
				params: { id: binding.task, historyLength: 0 },
			},
			binding: { ...binding, handle: request.data.id },
		};
	}
	return rpcError(id, -32601, "Method not found");
}

export async function parseAgentReply(
	input: unknown,
	request: Extract<Awaited<ReturnType<typeof prepareRpc>>, { body: unknown }>,
	access: Access,
) {
	const { id } = request.body;
	const { binding } = request;
	const reply = response.parse(input);
	if (reply.id !== id || Boolean(reply.result) === Boolean(reply.error)) {
		throw new Error("Invalid RPC response");
	}
	if (reply.error) {
		return rpcError(id, reply.error.code, "Agent returned an error");
	}
	const result = reply.result;
	if (
		!result ||
		(binding &&
			(result.kind !== "task" ||
				result.id !== binding.task ||
				result.contextId !== binding.context))
	) {
		throw new Error("Unexpected agent task");
	}
	if (result.kind === "task") {
		result.id =
			binding?.handle ??
			(await sign(
				{
					task: result.id,
					context: result.contextId,
					exp: Math.floor(Date.now() / 1000) + 3600,
				},
				scopedHash(access, "task", getApiKeyHashSecret()),
				"HS256",
			));
	}
	return { jsonrpc: "2.0", id, result };
}

export const rpcRequestSchema = z.discriminatedUnion("method", [
	envelope.extend({ method: z.literal("message/send"), params: send }),
	envelope.extend({ method: z.literal("tasks/get"), params: poll }),
]);

export const rpcFailure = z
	.object({
		jsonrpc: envelope.shape.jsonrpc,
		id: envelope.shape.id.nullable(),
		error: response.shape.error.unwrap(),
	})
	.openapi("A2ARpcError");

export const rpcReplySchema = z.union([
	z.object({
		jsonrpc: envelope.shape.jsonrpc,
		id: envelope.shape.id,
		result: z.discriminatedUnion("kind", [
			message,
			task.extend({ id: poll.shape.id }),
		]),
	}),
	rpcFailure,
]);
