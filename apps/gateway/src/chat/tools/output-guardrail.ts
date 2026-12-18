import { z } from "zod";

import { raceClientAbort } from "@/lib/client-abort.js";
import { getEffectiveRetentionLevel } from "@/lib/compliance.js";
import { streamSSE, trackPendingWork } from "@/lib/pending-work.js";
import { createTimeoutSignal, isTimeoutError } from "@/lib/timeout-config.js";

import {
	and,
	db,
	eq,
	exists,
	gt,
	isNull,
	ne,
	or,
	sql,
	tables,
} from "@llmgateway/db";
import { logViolation } from "@llmgateway/guardrails";
import { logger } from "@llmgateway/logger";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import {
	fetchSafeUserUrl,
	parseGuardrailWebhookUrl,
} from "@llmgateway/shared/url-safety-node";

import { collapseChatSse } from "./collapse-chat-sse.js";
import { completeTruncatedJson } from "./heal-json-response.js";

import type { prepareGuardrails, RuleViolation } from "@llmgateway/guardrails";

type Screening = NonNullable<
	Awaited<ReturnType<typeof prepareGuardrails>>["outputScreening"]
>;

interface Context {
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	endUserSessionId?: string;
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
				return { text: text + decoder.decode(), overflow: false };
			}
			size += value.byteLength;
			if (size > limit) {
				cancel();
				const prefix = value.subarray(0, value.byteLength - (size - limit));
				return {
					text: text + decoder.decode(prefix, { stream: true }),
					overflow: true,
				};
			}
			text += decoder.decode(value, { stream: true });
		}
	} catch (error) {
		cancel();
		if (isTimeoutError(signal.reason) || isTimeoutError(error)) {
			throw new DOMException("Screened response timed out", "TimeoutError");
		}
		throw new Error("Failed to read screened response");
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

function parseBillingPrefix(text: string): unknown {
	const completed = completeTruncatedJson(text, 64);
	if (completed) {
		try {
			return JSON.parse(completed);
		} catch (error) {
			if (!(error instanceof SyntaxError)) {
				throw error;
			}
		}
	}
	let quoted = false;
	let end = 0;
	let depth = 0;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (quoted && char === "\\") {
			index++;
		} else if (char === '"') {
			quoted = !quoted;
		} else if (!quoted) {
			if (char === ",") {
				end = index;
			} else if (char === "{" || char === "[") {
				if (++depth > 64) {
					break;
				}
			} else if (char === "}" || char === "]") {
				depth--;
				end = index + 1;
			}
		}
	}
	return JSON.parse(completeTruncatedJson(text.slice(0, end), 64) ?? "{}");
}

export async function readScreenedResponse(
	response: Response,
	signal: AbortSignal,
	stream: boolean,
) {
	const { text, overflow } = await readLimitedText(
		response,
		signal,
		MAX_BODY_BYTES,
	);
	const length = text.length;
	if (!overflow) {
		const json: unknown = stream ? collapseChatSse(text) : JSON.parse(text);
		return { json, length, overflow };
	}
	// The bounded prefix is only for billing. Never screen or deliver a repaired reply.
	try {
		const json: unknown = stream
			? collapseChatSse(text)
			: parseBillingPrefix(text);
		if (json && typeof json === "object" && !Array.isArray(json)) {
			return { json, length, overflow };
		}
	} catch {
		logger.warn("guardrail_overflow_usage_unavailable");
	}
	return { json: {}, length, overflow };
}

export function screenedProviderError(reason: unknown) {
	const type =
		reason === "client_error" ||
		reason === "gateway_error" ||
		reason === "upstream_timeout"
			? reason
			: "upstream_error";
	return {
		error: {
			message:
				type === "upstream_timeout"
					? "Upstream provider timeout"
					: "Provider request failed",
			type,
			param: null,
			code: type === "upstream_timeout" ? "timeout" : type,
		},
	};
}

export async function readScreenedError(
	response: Response,
	signal: AbortSignal,
	controller?: AbortController,
) {
	try {
		const { text, overflow } = await readLimitedText(
			response,
			controller
				? AbortSignal.any([signal, createTimeoutSignal()])
				: createTimeoutSignal(),
			MAX_TEXT_BYTES,
		);
		return overflow ? "Provider error too large" : text;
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
	const {
		guardrailConfig,
		project,
		organization,
		apiKey,
		endUserSession,
		wallet,
		endCustomer,
	} = tables;
	const now = sql`clock_timestamp() AT TIME ZONE 'UTC'`;
	const credential = context.endUserSessionId
		? and(
				eq(apiKey.keyType, "end_user_customer"),
				eq(project.endUserEnabled, true),
				exists(
					db
						.select({ id: endUserSession.id })
						.from(endUserSession)
						.innerJoin(wallet, eq(wallet.id, endUserSession.walletId))
						.innerJoin(
							endCustomer,
							eq(endCustomer.id, endUserSession.endCustomerId),
						)
						.where(
							and(
								eq(endUserSession.id, context.endUserSessionId),
								eq(endUserSession.organizationId, organization.id),
								eq(endUserSession.projectId, project.id),
								eq(endUserSession.walletId, apiKey.endCustomerWalletId),
								eq(wallet.endCustomerId, endCustomer.id),
								eq(wallet.status, "active"),
								eq(endCustomer.status, "active"),
								eq(endUserSession.status, "active"),
								gt(endUserSession.expiresAt, now),
							),
						),
				),
			)
		: and(
				ne(apiKey.keyType, "end_user_customer"),
				or(isNull(apiKey.expiresAt), gt(apiKey.expiresAt, now)),
			);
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
				credential,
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
	const { text: raw, overflow } = await readLimitedText(response, signal, 1024);
	if (overflow) {
		throw new Error("Verdict response too large");
	}
	return webhookReply.parse(JSON.parse(raw)).verdict;
}

const usageSchema = z.object({
	prompt_tokens: z.number().optional(),
	completion_tokens: z.number().optional(),
	total_tokens: z.number().optional(),
	cost: z.number().nullish(),
	cost_details: z
		.object({
			upstream_inference_cost: z.number().nullish(),
			upstream_inference_prompt_cost: z.number().nullish(),
			upstream_inference_completions_cost: z.number().nullish(),
			total_cost: z.number().nullish(),
			input_cost: z.number().nullish(),
			output_cost: z.number().nullish(),
			cached_input_cost: z.number().nullish(),
			cache_write_input_cost: z.number().nullish(),
			request_cost: z.number().nullish(),
			web_search_cost: z.number().nullish(),
			image_input_cost: z.number().nullish(),
			image_output_cost: z.number().nullish(),
			audio_input_cost: z.number().nullish(),
			content_filter_cost: z.number().nullish(),
			data_storage_cost: z.number().nullish(),
		})
		.nullish(),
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
					content: z.string().nullable(),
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

	const canceled = { kind: "canceled" } as const;
	const blocked = { kind: "blocked" } as const;
	async function screen(completion: unknown, unsupported = false) {
		let webhook = false;
		try {
			context.signal.throwIfAborted();
			if (unsupported) {
				throw new Error("Unsupported output");
			}
			const { choices, usage } = completionSchema.parse(completion);
			const texts = choices.map(({ message, finish_reason }) => {
				if (message.content === null && finish_reason !== "content_filter") {
					throw new Error("Missing assistant text");
				}
				return message.content ?? "";
			});
			const filtered = choices.every(
				({ message, finish_reason }) =>
					finish_reason === "content_filter" && !message.content,
			);
			if (
				texts.reduce((size, text) => size + Buffer.byteLength(text), 0) >
				MAX_TEXT_BYTES
			) {
				throw new Error("Output too large");
			}
			const local = filtered
				? { text: texts, violations: [] }
				: await policy.screen(texts);
			context.signal.throwIfAborted();
			local.violations.slice(0, 16).forEach(record);
			if (!local.text) {
				return blocked;
			}
			const safe = local.text;
			if (
				safe.reduce((size, text) => size + Buffer.byteLength(text), 0) >
				MAX_TEXT_BYTES
			) {
				throw new Error("Redacted output too large");
			}
			if (!filtered && policy.webhookUrl !== undefined) {
				webhook = true;
				const verdict = await customerVerdict(context, policy.webhookUrl, safe);
				context.signal.throwIfAborted();
				if (verdict !== "allow") {
					policyEvent(verdict, true);
					if (verdict === "block") {
						return blocked;
					}
					safe.fill("[REDACTED]");
				}
			}
			// Rebuild rather than patch: provider extensions, logprobs, replay
			// payloads and annotations can each duplicate the original text.
			const reply = {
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
			return { kind: "allowed" as const, reply };
		} catch {
			if (context.signal.aborted) {
				return canceled;
			}
			policyEvent("block", webhook);
			return blocked;
		}
	}

	const frames: string[] = [];
	let rawBytes = 0;
	let frameBytes = 0;
	let done = false;
	let failed = false;
	let providerError: ReturnType<typeof screenedProviderError> | undefined;
	function collect({
		data,
		event,
	}: {
		data: string;
		event?: string;
		id?: string;
	}) {
		if (event === "error") {
			providerError = screenedProviderError(JSON.parse(data)?.error?.type);
			return;
		}
		if (!done && data === "[DONE]") {
			done = true;
			return;
		}
		if (done || frames.length >= MAX_EVENTS) {
			failed = true;
			return;
		}
		frameBytes += Buffer.byteLength(data);
		if (!failed && frameBytes <= MAX_BODY_BYTES) {
			frames.push(`data: ${data}\n\n`);
		}
	}

	let result: Awaited<ReturnType<typeof screen>> | undefined;
	async function screenStream(input: {
		canceled: boolean;
		failure: string | null;
		unsupported: boolean;
	}) {
		if (input.canceled || context.signal.aborted) {
			result = canceled;
		} else if (providerError || input.failure) {
			providerError ??= screenedProviderError(input.failure);
			return "failed";
		} else if (
			input.unsupported ||
			failed ||
			frameBytes > MAX_BODY_BYTES ||
			rawBytes > MAX_BODY_BYTES
		) {
			policyEvent("block", false);
			result = blocked;
		} else if (!done) {
			providerError = screenedProviderError("upstream_error");
			return "failed";
		} else {
			let completion;
			try {
				completion = collapseChatSse(frames.join(""));
			} catch {
				providerError = screenedProviderError("upstream_error");
				return "failed";
			}
			if (completion.error) {
				providerError = screenedProviderError("upstream_error");
				return "failed";
			}
			result = await screen(completion);
		}
		return result.kind;
	}

	const stream: typeof streamSSE = (c, run, onError) =>
		streamSSE(
			c,
			async (writer) => {
				await run(writer);
				if (context.signal.aborted || result?.kind === "canceled") {
					await writer.writeSSE({
						event: "canceled",
						data: JSON.stringify({ message: "Request canceled by client" }),
					});
				} else if (result?.kind === "allowed") {
					const { choices, usage, metadata, ...base } = result.reply;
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
						data: JSON.stringify(
							result?.kind === "blocked"
								? blockedOutput
								: (providerError ?? screenedProviderError("upstream_error")),
						),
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
		limitChunk(chunk: Uint8Array) {
			const remaining = Math.max(0, MAX_BODY_BYTES - rawBytes);
			rawBytes += chunk.byteLength;
			return chunk.subarray(0, remaining);
		},
		get overflow() {
			return rawBytes > MAX_BODY_BYTES;
		},
	};
}
