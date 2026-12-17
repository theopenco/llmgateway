import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertSandboxEnabled, MAX_MOUNTS } from "@/batches/project-files.js";
import { getFinishReasonFromError } from "@/chat/tools/get-finish-reason-from-error.js";
import { fetchProvider } from "@/lib/fetch-provider.js";
import { hasInvalidProviderCredentialError } from "@/lib/provider-auth-errors.js";
import {
	hasBlockedSafetyIdentifierError,
	SAFETY_IDENTIFIER_BLOCKED_CODE,
} from "@/lib/safety-identifier-errors.js";

import { hasFeatureAccessDeniedError } from "@llmgateway/actions";
import { logger } from "@llmgateway/logger";

import type { getAuthenticatedReadAccess } from "@/lib/gateway-read-access.js";

const MODEL = "gpt-5.4";
const OPENAI = "https://api.openai.com/v1";
const MAX_CALLS = 4;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const sandboxRequest = z.strictObject({
	model: z.literal(`openai/${MODEL}`),
	store: z.literal(false),
	stream: z.literal(false).optional(),
	background: z.literal(false).optional(),
	input: z.string().min(1).max(32000),
	instructions: z.string().max(8000).optional(),
	safety_identifier: z.string().max(128).optional(),
	max_output_tokens: z.number().int().min(16).max(8192).optional(),
	tool_choice: z.enum(["auto", "required"]).optional(),
	include: z.tuple([z.literal("code_interpreter_call.outputs")]).optional(),
	tools: z.tuple([
		z.strictObject({
			type: z.literal("code_interpreter"),
			container: z.strictObject({
				type: z.literal("auto"),
				file_ids: z
					.array(z.string().regex(/^file-[a-zA-Z0-9]{24}$/))
					.min(1)
					.max(MAX_MOUNTS),
			}),
		}),
	]),
});

const toolText = z.string().max(65536);
const logOutput = z.object({ type: z.literal("logs"), logs: toolText });
const interpreterCall = z.object({
	type: z.literal("code_interpreter_call"),
	id: z.string().max(128),
	status: z.enum([
		"in_progress",
		"completed",
		"incomplete",
		"interpreting",
		"failed",
	]),
	code: toolText.nullable().catch(null),
	outputs: z.unknown().transform((outputs) => {
		if (!Array.isArray(outputs)) {
			return null;
		}
		return outputs.slice(0, 16).flatMap((item) => {
			const output = logOutput.safeParse(item);
			return output.success ? [output.data] : [];
		});
	}),
});

export interface SandboxRequest {
	projectId: string;
	organizationId: string;
	apiKeyId: string;
	fileIds: string[];
	toolChoice: "auto" | "required";
	calls: z.infer<typeof interpreterCall>[];
	include?: ["code_interpreter_call.outputs"];
	rejection?: { finishReason: string; skipKeyPenalty: boolean };
}

export function parseSandboxRequest(
	body: unknown,
	access: Awaited<ReturnType<typeof getAuthenticatedReadAccess>>,
): SandboxRequest {
	assertSandboxEnabled(access);
	const result = sandboxRequest.safeParse(body);
	if (!result.success) {
		throw new HTTPException(400, {
			message: `Use openai/${MODEL}, store: false, plain text input and a single code_interpreter with container: { type: 'auto', file_ids: [...] }. Streaming and history are not supported.`,
		});
	}
	return {
		projectId: access.project.id,
		organizationId: access.project.organizationId,
		apiKeyId: access.apiKey.id,
		fileIds: result.data.tools[0].container.file_ids,
		toolChoice: result.data.tool_choice ?? "auto",
		include: result.data.include,
		calls: [],
	};
}

export function supportsSandbox(
	provider: string,
	model: string,
	url: string | undefined,
) {
	return (
		provider === "openai" && model === MODEL && url === `${OPENAI}/responses`
	);
}

async function readBoundedBody(
	response: Response,
	signal: AbortSignal,
	maxBytes: number,
) {
	if (!response.body) {
		throw new Error("Empty sandbox response");
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	await response.body.pipeTo(
		new WritableStream({
			write(chunk) {
				size += chunk.byteLength;
				if (size > maxBytes) {
					throw new Error("Sandbox response too large");
				}
				chunks.push(chunk);
			},
		}),
		{ signal },
	);
	return Buffer.concat(chunks).toString("utf8");
}

const containerSchema = z.object({
	id: z.string().regex(/^cntr_[a-zA-Z0-9_-]{1,128}$/),
});
const fileSchema = z.object({
	object: z.literal("container.file"),
	container_id: z.string(),
	bytes: z.number(),
});

async function sandboxRejection(
	sandbox: SandboxRequest,
	response: Response,
	signal: AbortSignal,
	stage: "setup" | "inference",
) {
	const { status } = response;
	let text = "";
	if (response.body) {
		try {
			text = await readBoundedBody(response, signal, MAX_METADATA_BYTES);
		} catch {
			logger.warn("Unable to read sandbox rejection body", { status, stage });
		}
	}
	const finishReason = getFinishReasonFromError(status, text);
	const blocked = hasBlockedSafetyIdentifierError(text);
	const filtered = finishReason === "content_filter";
	sandbox.rejection = {
		finishReason: stage === "setup" && filtered ? "client_error" : finishReason,
		skipKeyPenalty: blocked || filtered || hasFeatureAccessDeniedError(text),
	};
	const code = blocked
		? SAFETY_IDENTIFIER_BLOCKED_CODE
		: hasInvalidProviderCredentialError(text)
			? "invalid_api_key"
			: undefined;
	return Response.json(
		{ error: { message: "OpenAI rejected the sandbox request.", code } },
		{ status },
	);
}

export async function fetchSandboxResponse(
	sandbox: SandboxRequest,
	files: File[],
	headers: Record<string, string>,
	body: object,
	signal: AbortSignal,
): Promise<Response> {
	const authorization = new Headers(headers).get("Authorization");
	if (
		!authorization ||
		body instanceof FormData ||
		!("model" in body) ||
		body.model !== MODEL
	) {
		throw new Error("Invalid sandbox provider context");
	}
	const auth = { Authorization: authorization };
	const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
	const upload = async (
		path: string,
		payload: string | FormData,
	): Promise<unknown> => {
		setupSignal.throwIfAborted();
		const response = await fetchProvider(`${OPENAI}/containers${path}`, {
			method: "POST",
			headers:
				typeof payload === "string"
					? { ...auth, "Content-Type": "application/json" }
					: auth,
			body: payload,
			signal: setupSignal,
			redirect: "error",
		});
		if (!response.ok) {
			return await sandboxRejection(sandbox, response, setupSignal, "setup");
		}
		return JSON.parse(
			await readBoundedBody(response, setupSignal, MAX_METADATA_BYTES),
		);
	};
	let containerId: string | undefined;
	let setupComplete = false;
	try {
		const created = await upload(
			"",
			JSON.stringify({
				name: "gateway-code-interpreter",
				expires_after: { anchor: "last_active_at", minutes: 20 },
			}),
		);
		if (created instanceof Response) {
			return created;
		}
		containerId = containerSchema.parse(created).id;
		for (const file of files) {
			const data = new FormData();
			data.set("file", file);
			const uploaded = await upload(`/${containerId}/files`, data);
			if (uploaded instanceof Response) {
				return uploaded;
			}
			const mounted = fileSchema.parse(uploaded);
			if (mounted.container_id !== containerId || mounted.bytes !== file.size) {
				throw new Error("Unconfirmed sandbox file");
			}
		}
		setupSignal.throwIfAborted();
		setupComplete = true;
		const response = await fetchProvider(`${OPENAI}/responses`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				...body,
				store: false,
				tools: [{ type: "code_interpreter", container: containerId }],
				tool_choice: sandbox.toolChoice,
				include: sandbox.include,
				max_tool_calls: MAX_CALLS,
			}),
			redirect: "error",
			signal,
		});
		if (!response.ok) {
			return await sandboxRejection(sandbox, response, signal, "inference");
		}
		const text = await readBoundedBody(response, signal, MAX_RESPONSE_BYTES);
		const result: unknown = JSON.parse(text);
		if (
			result &&
			typeof result === "object" &&
			"output" in result &&
			Array.isArray(result.output)
		) {
			result.output = result.output.filter((item: unknown) => {
				if (
					!item ||
					typeof item !== "object" ||
					!("type" in item) ||
					item.type !== "code_interpreter_call"
				) {
					return true;
				}
				if (sandbox.calls.length < MAX_CALLS) {
					const call = interpreterCall.safeParse(item);
					if (call.success) {
						sandbox.calls.push(call.data);
					}
				}
				return false;
			});
		}
		const requestId = response.headers.get("x-request-id");
		return Response.json(result, {
			headers: requestId ? { "x-request-id": requestId } : undefined,
		});
	} catch {
		if (!setupComplete) {
			setupSignal.throwIfAborted();
		}
		signal.throwIfAborted();
		throw new Error("OpenAI sandbox request failed");
	} finally {
		if (containerId) {
			try {
				const cleanup = await fetchProvider(
					`${OPENAI}/containers/${containerId}`,
					{
						method: "DELETE",
						headers: auth,
						redirect: "error",
						signal: AbortSignal.timeout(3000),
					},
				);
				await cleanup.body?.cancel();
				if (!cleanup.ok && cleanup.status !== 404) {
					logger.warn("OpenAI sandbox cleanup rejected", {
						status: cleanup.status,
					});
				}
			} catch {
				logger.warn("OpenAI sandbox cleanup failed; awaiting provider expiry");
			}
		}
	}
}
