import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { UnifiedFinishReason } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	analyzeConversation,
	captureSharedSessionTurn,
	createSharedSessionRequest,
	getSharedSessionsAccess,
	isSharedSessionAgent,
	resolveSharedSessionContext,
	type SharedSessionContext,
	type SharedSessionRequest,
	type SharedSessionsAccessInput,
} from "@llmgateway/shared-sessions";

import type { LogInsertData } from "@llmgateway/db";
import type { BaseMessage } from "@llmgateway/models";
import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";

export interface PreparedSharedSession {
	request: SharedSessionRequest;
	/** Earlier sessions to add to this request's system prompt, when any. */
	context: SharedSessionContext | null;
}

/**
 * The project's shared-session settings when they apply to this key. Zero
 * data retention and the EU gateway never store content, so both switch the
 * feature off.
 */
export function resolveSharedSessionsAccess(
	input: Omit<SharedSessionsAccessInput, "contentStorageForbidden"> & {
		zeroDataRetentionEnabled: boolean;
	},
): SharedSessionsConfig | null {
	return getSharedSessionsAccess({
		...input,
		contentStorageForbidden:
			input.zeroDataRetentionEnabled || isEuGatewayMode(),
	});
}

/**
 * Decides whether a chat request belongs to a shared coding-agent session
 * and, on the session's first request, loads the earlier sessions it starts
 * with. Only tool-calling requests of a recognized coding agent qualify:
 * title, summary and quota helper calls carry no tools.
 */
export async function prepareSharedSession(input: {
	organization: SharedSessionsAccessInput["organization"];
	project: { id: string; sharedSessions: SharedSessionsConfig | null };
	apiKey: { id: string; createdBy: string; keyType: string; kind: string };
	source: string | undefined;
	sessionId: string | undefined;
	messages: readonly BaseMessage[];
	hasFunctionTools: boolean;
	zeroDataRetentionEnabled: boolean;
}): Promise<PreparedSharedSession | undefined> {
	if (
		!input.sessionId ||
		!input.hasFunctionTools ||
		!isSharedSessionAgent(input.source)
	) {
		return undefined;
	}
	const config = resolveSharedSessionsAccess(input);
	if (!config) {
		return undefined;
	}
	const snapshot = analyzeConversation(input.messages);
	if (!snapshot) {
		return undefined;
	}
	const request = createSharedSessionRequest({
		projectId: input.project.id,
		ownerId: input.apiKey.createdBy,
		apiKeyId: input.apiKey.id,
		sessionId: input.sessionId,
		agent: input.source,
		config,
		snapshot,
	});
	if (!config.injectContext) {
		return { request, context: null };
	}
	try {
		return { request, context: await resolveSharedSessionContext(request) };
	} catch (error) {
		// Fail open: the request is served without earlier sessions.
		logger.error("Failed to load shared session context", toError(error), {
			projectId: request.projectId,
		});
		return { request, context: null };
	}
}

/** Catalogue id of a logged `provider/model[:region]`. */
function loggedModelId(usedModel: string | null | undefined): string | null {
	if (!usedModel) {
		return null;
	}
	return usedModel.slice(usedModel.indexOf("/") + 1).split(":")[0] || null;
}

/**
 * Stores what a served request adds to its session, detached from the
 * response. Failed and canceled requests add nothing.
 */
export function captureSharedSession(
	prepared: PreparedSharedSession,
	log: Pick<
		LogInsertData,
		| "hasError"
		| "canceled"
		| "content"
		| "toolResults"
		| "unifiedFinishReason"
		| "usedModel"
	>,
): void {
	if (log.hasError || log.canceled) {
		return;
	}
	void trackPendingWork(
		captureSharedSessionTurn(prepared.request, {
			model: loggedModelId(log.usedModel),
			content: log.content ?? null,
			toolCalls: log.toolResults,
			completed: log.unifiedFinishReason === UnifiedFinishReason.COMPLETED,
		}).catch((error: unknown) => {
			logger.error("Failed to record shared session turn", toError(error), {
				projectId: prepared.request.projectId,
			});
		}),
	);
}
