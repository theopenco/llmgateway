import { z } from "zod";

import { raceClientAbort } from "@/lib/client-abort.js";
import { getEffectiveRetentionLevel } from "@/lib/compliance.js";
import { streamSSE, trackPendingWork } from "@/lib/pending-work.js";
import { createTimeoutSignal } from "@/lib/timeout-config.js";

import { and, db, eq, isNull, or, tables } from "@llmgateway/db";
import { logViolation } from "@llmgateway/guardrails";
import { logger } from "@llmgateway/logger";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import {
	fetchSafeUserUrl,
	parseGuardrailWebhookUrl,
} from "@llmgateway/shared/url-safety-node";

import { collapseChatSse } from "./collapse-chat-sse.js";

import type { prepareGuardrails, RuleViolation } from "@llmgateway/guardrails";

type Screening = NonNullable<
	Awaited<ReturnType<typeof prepareGuardrails>>["outputScreening"]
>;

interface Context {
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	logId: string;
	model: string;
	signal: AbortSignal;
	metadata: () => Record<string, unknown>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_EVENTS = 16_384;
const VERDICT_TIMEOUT_MS = 2_000;

export const blockedOutput = {
	error: {
		message: "Response blocked by content policy",
		type: "guardrail_violation",
		param: null,
		code: "content_policy_violation",
	},
};

export const blockedOutputLog = {
	hasError: true,
	finishReason: "client_error",
	unifiedFinishReason: "client_error",
	errorCategory: "guardrail",
	errorDetails: {
		statusCode: 400,
		statusText: "Bad Request",
		responseText: blockedOutput.error.message,
		cause: blockedOutput.error.type,
	},
} as const;

async function readLimitedText(
	response: Response,
	signal: AbortSignal,
	limit: number,
) {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error("Missing response body");
	}
	const cancel = () => {
		void reader.cancel().catch(() => logger.warn("guardrail_cancel_failed"));
	};
	signal.addEventListener("abort", cancel, { once: true });
	let size = 0;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "";
	try {
		signal.throwIfAborted();
		for (;;) {
			const { value, done } = await reader.read();
			signal.throwIfAborted();
			if (done) {
				return text + decoder.decode();
			}
			size += value.byteLength;
			if (size > limit) {
				throw new Error("Output screening size limit exceeded");
			}
			text += decoder.decode(value, { stream: true });
		}
	} catch {
		cancel();
		throw new Error("Failed to read screened response");
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

export function readScreenedResponse(response: Response, signal: AbortSignal) {
	return readLimitedText(
		response,
		AbortSignal.any([signal, createTimeoutSignal()]),
		MAX_BODY_BYTES,
	);
}

export async function readScreenedError(
	response: Response,
	signal: AbortSignal,
	controller?: AbortController,
) {
	try {
		return await readLimitedText(
			response,
			controller
				? AbortSignal.any([signal, createTimeoutSignal()])
				: createTimeoutSignal(),
			MAX_TEXT_BYTES,
		);
	} catch {
		return controller && signal.aborted
			? null
			: "Failed to read provider error";
	}
}

const webhookReply = z.strictObject({
	verdict: z.enum(["allow", "redact", "block"]),
});

// An in-flight request must not export text after an administrator has
// removed the endpoint, disabled retention or revoked access.
async function verifyExport(context: Context, webhookUrl: string) {
	const { guardrailConfig, project, organization, apiKey } = tables;
	const configs = await db
		.select({
			projectId: guardrailConfig.projectId,
			inheritOrganization: guardrailConfig.inheritOrganization,
			enabled: guardrailConfig.enabled,
			output: guardrailConfig.outputScreening,
			organization: {
				id: organization.id,
				plan: organization.plan,
				enterpriseFeatures: organization.enterpriseFeatures,
				retentionLevel: organization.retentionLevel,
				providerCompliancePolicy: organization.providerCompliancePolicy,
			},
			keyPolicy: apiKey.providerCompliancePolicy,
		})
		.from(guardrailConfig)
		.innerJoin(
			organization,
			eq(guardrailConfig.organizationId, organization.id),
		)
		.innerJoin(project, eq(project.organizationId, organization.id))
		.innerJoin(apiKey, eq(apiKey.projectId, project.id))
		.where(
			and(
				eq(organization.id, context.organizationId),
				eq(organization.status, "active"),
				eq(project.id, context.projectId),
				eq(project.status, "active"),
				eq(apiKey.id, context.apiKeyId),
				eq(apiKey.status, "active"),
				or(
					isNull(guardrailConfig.projectId),
					eq(guardrailConfig.projectId, context.projectId),
				),
			),
		)
		.limit(2);
	const current =
		configs.find((row) => row.projectId && !row.inheritOrganization) ??
		configs.find((row) => row.projectId === null);
	if (
		!current?.enabled ||
		!current.output?.enabled ||
		current.output.webhookUrl !== webhookUrl ||
		!hasOrganizationEnterpriseFeature(current.organization, "guardrails") ||
		getEffectiveRetentionLevel(current.organization, {
			providerCompliancePolicy: current.keyPolicy,
		}) !== "retain"
	) {
		throw new Error("Verdict endpoint unavailable");
	}
}

async function customerVerdict(
	context: Context,
	webhookUrl: string,
	text: string[],
) {
	const controller = new AbortController();
	const signal = AbortSignal.any([
		context.signal,
		AbortSignal.timeout(VERDICT_TIMEOUT_MS),
	]);
	const url = parseGuardrailWebhookUrl(webhookUrl);
	const body = JSON.stringify({ stage: "output", choices: text });
	if (Buffer.byteLength(body) > MAX_TEXT_BYTES) {
		throw new Error("Verdict payload too large");
	}
	signal.throwIfAborted();
	await raceClientAbort(verifyExport(context, webhookUrl), signal, controller);
	signal.throwIfAborted();
	const response = await raceClientAbort(
		fetchSafeUserUrl(url, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.any([controller.signal, signal]),
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body,
		}),
		signal,
		controller,
	);
	if (
		response.status !== 200 ||
		response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
			"application/json"
	) {
		controller.abort();
		void response.body
			?.cancel()
			.catch(() => logger.warn("guardrail_cancel_failed"));
		throw new Error("Verdict request failed");
	}
	const raw = await readLimitedText(response, signal, 1024);
	return webhookReply.parse(JSON.parse(raw)).verdict;
}

const usageSchema = z.object({
	prompt_tokens: z.number().optional(),
	completion_tokens: z.number().optional(),
	total_tokens: z.number().optional(),
	cost: z.number().nullish(),
	prompt_tokens_details: z
		.object({
			cached_tokens: z.number().nullish(),
			cache_write_tokens: z.number().nullish(),
		})
		.nullish(),
	completion_tokens_details: z
		.object({ reasoning_tokens: z.number().nullish() })
		.nullish(),
});

const completionSchema = z.object({
	choices: z
		.array(
			z.object({
				index: z.number().int().min(0).max(127).optional(),
				message: z.object({
					content: z.string(),
					tool_calls: z.tuple([]).nullish(),
					function_call: z.null().optional(),
					images: z.tuple([]).nullish(),
					anthropic_native_blocks: z.tuple([]).nullish(),
					audio: z.null().optional(),
				}),
				finish_reason: z.enum(["stop", "length", "content_filter"]).nullish(),
			}),
		)
		.min(1)
		.max(16),
	usage: usageSchema.nullish(),
	error: z.null().optional(),
});

export function createOutputGuardrail(policy: Screening, context: Context) {
	const record = (violation: RuleViolation) => {
		void trackPendingWork(
			logViolation(context.organizationId, violation, {
				logId: context.logId,
				apiKeyId: context.apiKeyId,
				model: context.model,
				retainSensitiveContent: false,
			}).catch(() =>
				logger.warn("output_guardrail_audit_failed", { logId: context.logId }),
			),
		);
	};
	const policyEvent = (action: "redact" | "block", webhook: boolean) =>
		record({
			ruleId: webhook ? "system:output_webhook" : "system:output_screening",
			ruleName: webhook ? "Output verdict webhook" : "Output screening",
			category: webhook ? "output:webhook" : "output:screening",
			action,
		});

	async function screen(completion: unknown, unsupported = false) {
		let webhook = false;
		try {
			if (unsupported) {
				throw new Error("Unsupported output");
			}
			const { choices, usage } = completionSchema.parse(completion);
			const texts = choices.map((choice) => choice.message.content);
			if (
				texts.reduce((size, text) => size + Buffer.byteLength(text), 0) >
				MAX_TEXT_BYTES
			) {
				throw new Error("Output too large");
			}
			const local = await policy.screen(texts);
			local.violations.slice(0, 16).forEach(record);
			if (!local.text) {
				return null;
			}
			const safe = local.text;
			if (
				safe.reduce((size, text) => size + Buffer.byteLength(text), 0) >
				MAX_TEXT_BYTES
			) {
				throw new Error("Redacted output too large");
			}
			if (policy.webhookUrl !== undefined) {
				webhook = true;
				const verdict = await customerVerdict(context, policy.webhookUrl, safe);
				if (verdict !== "allow") {
					policyEvent(verdict, true);
					if (verdict === "block") {
						return null;
					}
					safe.fill("[REDACTED]");
				}
			}
			// Rebuild rather than patch: provider extensions, logprobs, replay
			// payloads and annotations can each duplicate the original text.
			return {
				id: `chatcmpl-${context.logId}`,
				object: "chat.completion",
				created: Math.floor(Date.now() / 1000),
				model: context.model,
				choices: choices.map((choice, index) => ({
					index: choice.index ?? index,
					message: { role: "assistant", content: safe[index] },
					finish_reason: choice.finish_reason ?? "stop",
				})),
				usage,
				metadata: context.metadata(),
			};
		} catch {
			policyEvent("block", webhook);
			return null;
		}
	}

	const frames: string[] = [];
	let rawBytes = 0;
	let frameBytes = 0;
	let done = false;
	let failed = false;
	function collect({
		data,
		event,
	}: {
		data: string;
		event?: string;
		id?: string;
	}) {
		if (done || event === "error" || frames.length >= MAX_EVENTS) {
			failed = true;
		}
		if (data === "[DONE]") {
			done = true;
			return;
		}
		frameBytes += Buffer.byteLength(data);
		if (!failed && frameBytes <= MAX_BODY_BYTES) {
			frames.push(`data: ${data}\n\n`);
		}
	}

	let reply: Awaited<ReturnType<typeof screen>> | undefined;
	async function screenStream(unsupported: boolean) {
		if (
			!unsupported &&
			done &&
			!failed &&
			frameBytes <= MAX_BODY_BYTES &&
			rawBytes <= MAX_BODY_BYTES
		) {
			try {
				reply = await screen(collapseChatSse(frames.join("")));
				return reply !== null;
			} catch {
				failed = true;
			}
		}
		policyEvent("block", false);
		reply = null;
		return false;
	}

	const stream: typeof streamSSE = (c, run, onError) =>
		streamSSE(
			c,
			async (writer) => {
				await run(writer);
				if (reply === undefined) {
					policyEvent("block", false);
				}
				if (reply) {
					const { choices, usage, metadata, ...base } = reply;
					const header = { ...base, object: "chat.completion.chunk" };
					await writer.writeSSE({
						data: JSON.stringify({
							...header,
							choices: choices.map(({ index, message }) => ({
								index,
								delta: message,
								finish_reason: null,
							})),
						}),
					});
					await writer.writeSSE({
						data: JSON.stringify({
							...header,
							choices: choices.map(({ index, finish_reason }) => ({
								index,
								delta: {},
								finish_reason,
							})),
							usage,
							metadata,
						}),
					});
				} else {
					await writer.writeSSE({
						event: "error",
						data: JSON.stringify(blockedOutput),
					});
				}
				await writer.writeSSE({ event: "done", data: "[DONE]" });
			},
			onError,
		);
	return {
		screen,
		stream,
		collect,
		screenStream,
		withinLimit(chunk: string) {
			rawBytes += Buffer.byteLength(chunk);
			return rawBytes <= MAX_BODY_BYTES;
		},
	};
}
