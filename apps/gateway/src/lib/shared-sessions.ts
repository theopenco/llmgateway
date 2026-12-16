import { confirmMemberProjectAccess } from "@/lib/cached-queries.js";
import { isRegionalGatewayMode } from "@/lib/eu-mode.js";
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
 * data retention and regional gateways never store content, so both switch the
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
			input.zeroDataRetentionEnabled || isRegionalGatewayMode(),
	});
}

/**
 * The settings when a chat request takes part in shared sessions: a
 * tool-calling request of a recognized coding agent with a session id.
 * Title, summary and quota helper calls carry no tools.
 */
export function resolveSharedSessionParticipation(
	input: Parameters<typeof resolveSharedSessionsAccess>[0] & {
		source: string | undefined;
		sessionId: string | undefined;
		hasFunctionTools: boolean;
	},
): SharedSessionsConfig | null {
	if (
		!input.sessionId ||
		!input.hasFunctionTools ||
		!isSharedSessionAgent(input.source)
	) {
		return null;
	}
	return resolveSharedSessionsAccess(input);
}

/**
 * Whether the database confirms that the key's creator can still reach the
 * project, failing closed. The request path serves a request from its last
 * known answer while Postgres is unavailable, which must not hand out stored
 * sessions.
 */
export async function hasConfirmedProjectAccess(
	apiKey: { createdBy: string; projectId: string },
	organizationId: string,
): Promise<boolean> {
	try {
		return await confirmMemberProjectAccess(
			apiKey.createdBy,
			organizationId,
			apiKey.projectId,
		);
	} catch (error) {
		logger.error(
			"Project access check unavailable, not sharing sessions",
			toError(error),
			{ projectId: apiKey.projectId },
		);
		return false;
	}
}

/**
 * Reads the developer's side of a participating request and, on the
 * session's first request, loads the earlier sessions it starts with.
 */
export async function prepareSharedSession(input: {
	config: SharedSessionsConfig | null;
	organizationId: string;
	apiKey: { id: string; createdBy: string; projectId: string };
	source: string | undefined;
	sessionId: string | undefined;
	messages: readonly BaseMessage[];
}): Promise<PreparedSharedSession | undefined> {
	const { config, apiKey } = input;
	if (!config || !input.sessionId || !input.source) {
		return undefined;
	}
	const snapshot = analyzeConversation(input.messages);
	if (!snapshot) {
		return undefined;
	}
	const request = createSharedSessionRequest({
		projectId: apiKey.projectId,
		ownerId: apiKey.createdBy,
		apiKeyId: apiKey.id,
		sessionId: input.sessionId,
		agent: input.source,
		config,
		snapshot,
	});
	if (!config.injectContext) {
		return { request, context: null };
	}
	try {
		return {
			request,
			context: await resolveSharedSessionContext(request, {
				confirmAccess: async () =>
					await hasConfirmedProjectAccess(apiKey, input.organizationId),
			}),
		};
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
			// A streamed call sits at its content block index, which leaves gaps.
			toolCalls: log.toolResults?.filter(Boolean),
			completed: log.unifiedFinishReason === UnifiedFinishReason.COMPLETED,
		}).catch((error: unknown) => {
			logger.error("Failed to record shared session turn", toError(error), {
				projectId: prepared.request.projectId,
			});
		}),
	);
}
