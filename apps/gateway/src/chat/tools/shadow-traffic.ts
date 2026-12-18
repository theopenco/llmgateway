import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";

import { watchHopLog } from "@/lib/hop-log.js";
import { internalPrincipalHeaders } from "@/lib/internal-principal-headers.js";
import { internalRequest } from "@/lib/internal-request.js";
import { organizationBilledCost } from "@/lib/logs.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import { internalResponseDeadline } from "@/lib/response-cleanup.js";

import { logger } from "@llmgateway/logger";
import { randomFloat } from "@llmgateway/shared/random";

import { reserveShadowBudget } from "./shadow-budget.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";
import type { LogInsertData } from "@llmgateway/db";

interface ShadowContext {
	logId: string;
	target: string;
	maxTokens: number;
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	dispatched: boolean;
}

const shadow = new AsyncLocalStorage<ShadowContext>();
const MAX_PENDING = 8;
let pending = 0;

export function currentChatShadow() {
	return shadow.getStore();
}

export function isBoundedShadowBody(body: unknown, maxTokens: number): boolean {
	if (!body || typeof body !== "object" || body instanceof FormData) {
		return false;
	}
	if (
		("tools" in body && body.tools) ||
		("web_search_options" in body && body.web_search_options) ||
		("prompt_cache_key" in body && body.prompt_cache_key)
	) {
		return false;
	}
	const limit =
		("max_tokens" in body ? body.max_tokens : undefined) ??
		("max_completion_tokens" in body
			? body.max_completion_tokens
			: undefined) ??
		("max_output_tokens" in body ? body.max_output_tokens : undefined);
	return typeof limit === "number" && limit > 0 && limit <= maxTokens;
}

async function mirror(
	context: ShadowContext,
	options: NonNullable<CompletionsRequest["shadow"]>,
	body: string,
	headers: Record<string, string>,
) {
	await setImmediate();
	const signal = AbortSignal.timeout(options.timeout_ms ?? 15_000);
	const settle = await reserveShadowBudget({
		...context,
		maxCostUsd: options.max_cost_usd,
		signal,
	});
	if (!settle) {
		return;
	}
	if (signal.aborted) {
		await settle(0);
		return;
	}
	const watcher = watchHopLog(context.logId);
	let expire!: () => void;
	const deadline = new Promise<null>((resolve) => {
		expire = () => {
			if (!context.dispatched) {
				resolve(null);
			}
		};
	});
	signal.addEventListener("abort", expire, { once: true });
	try {
		// No internal-origin exemption: a copy needs its own request and
		// concurrency slots, authorization, policy checks and billing row.
		const request = internalResponseDeadline.run(deadline, () =>
			shadow.run(context, () =>
				internalRequest("/v1/chat/completions", {
					method: "POST",
					headers,
					body,
					signal,
				}),
			),
		);
		const response = await Promise.race([request, deadline]);
		if (!response) {
			return;
		}
		await response.body?.cancel();
		if (!response.ok) {
			logger.warn("Chat shadow rejected", {
				logId: context.logId,
				status: response.status,
			});
		}
		if (!context.dispatched) {
			return;
		}
		if (!(await watcher.settled(5000)) || watcher.unpublished) {
			logger.warn("Chat shadow billing unresolved", { logId: context.logId });
		} else if (watcher.row) {
			await settle(organizationBilledCost(watcher.row));
		} else {
			logger.warn("Chat shadow billing row missing", { logId: context.logId });
		}
	} finally {
		signal.removeEventListener("abort", expire);
		watcher.close();
		if (!context.dispatched) {
			await settle(0);
		}
	}
}

export function queueChatShadow(
	request: CompletionsRequest,
	primary: LogInsertData,
	token: string,
	incoming: Headers,
) {
	const options = request.shadow;
	if (
		!options?.enabled ||
		!process.env.CHAT_SHADOW_DAILY_BUDGET_USD ||
		pending >= MAX_PENDING ||
		currentChatShadow() ||
		randomFloat() >= options.sample_rate ||
		!primary.id ||
		!primary.apiKeyId ||
		primary.usedModel === options.model ||
		primary.hasError ||
		primary.canceled ||
		primary.cached ||
		primary.retried ||
		(primary.unifiedFinishReason !== "completed" &&
			primary.unifiedFinishReason !== "length_limit") ||
		primary.mode !== "credits" ||
		primary.endUserSessionId ||
		primary.endCustomerWalletId ||
		request.free_models_only ||
		request.prompt ||
		request.image_config ||
		request.plugins?.length ||
		request.tools?.length ||
		request.tool_choice ||
		request.web_search ||
		request.web_search_options ||
		request.messages.length === 0 ||
		request.messages.length > 32
	) {
		return;
	}
	const messages = [];
	let bytes = 0;
	for (const message of request.messages) {
		if (
			message.role === "tool" ||
			message.role === "function" ||
			typeof message.content !== "string" ||
			Object.keys(message).length !== 2
		) {
			return;
		}
		bytes += Buffer.byteLength(message.content);
		if (bytes > 16_384) {
			return;
		}
		messages.push({ role: message.role, content: message.content });
	}
	const maxTokens = Math.min(request.max_tokens ?? 512, 512);
	if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
		return;
	}
	const logId = `shadow_${primary.id}`;
	const context = {
		logId,
		target: options.model,
		maxTokens,
		organizationId: primary.organizationId,
		projectId: primary.projectId,
		apiKeyId: primary.apiKeyId,
		dispatched: false,
	};
	const body = JSON.stringify({
		model: options.model,
		messages,
		stream: false,
		max_tokens: maxTokens,
		temperature: request.temperature,
		top_p: request.top_p,
		seed: request.seed,
	});
	const headers = {
		...internalPrincipalHeaders(incoming),
		"content-type": "application/json",
		authorization: `Bearer ${token}`,
		"x-request-id": logId,
		"x-no-cache": "true",
		"x-no-fallback": "true",
	};
	pending++;
	void trackPendingWork(
		mirror(context, options, body, headers)
			.catch(() => logger.warn("Chat shadow failed", { logId }))
			.finally(() => {
				pending--;
			}),
	);
}
