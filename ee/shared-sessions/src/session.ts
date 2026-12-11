import {
	CONTEXT_CANDIDATE_SESSIONS,
	CONTEXT_TURNS_PER_SESSION,
	renderSharedSessionContext,
	selectSharedSessions,
} from "./context.js";
import {
	extractTouchedFiles,
	sharedSessionId,
	type ConversationSnapshot,
} from "./extract.js";
import {
	listRecentSharedSessions,
	readSharedSessionContextPin,
	recordSharedSessionTurn,
	writeSharedSessionContextPin,
	type SharedSessionContext,
} from "./store.js";

import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";

const MAX_SESSION_ID_CHARS = 256;

/** One request of a coding-agent session that shared sessions apply to. */
export interface SharedSessionRequest {
	projectId: string;
	/** The user who created the API key: the member the session belongs to. */
	ownerId: string;
	apiKeyId: string;
	sessionId: string;
	id: string;
	agent: string;
	config: SharedSessionsConfig;
	snapshot: ConversationSnapshot;
}

export function createSharedSessionRequest(input: {
	projectId: string;
	ownerId: string;
	apiKeyId: string;
	sessionId: string;
	agent: string;
	config: SharedSessionsConfig;
	snapshot: ConversationSnapshot;
}): SharedSessionRequest {
	return {
		...input,
		sessionId: input.sessionId.slice(0, MAX_SESSION_ID_CHARS),
		id: sharedSessionId(input.ownerId, input.sessionId),
	};
}

/**
 * The earlier sessions this session starts with. Built on the session's
 * first request and pinned, so every later turn sends the same text and the
 * provider's prompt cache stays warm. Null with nothing to share.
 */
export async function resolveSharedSessionContext(
	request: SharedSessionRequest,
): Promise<SharedSessionContext | null> {
	const { pin, generation } = await readSharedSessionContextPin(
		request.projectId,
		request.id,
	);
	if (pin) {
		return pin.text ? pin : null;
	}
	const candidates = await listRecentSharedSessions({
		projectId: request.projectId,
		ownerId: request.config.scope === "member" ? request.ownerId : undefined,
		limit: CONTEXT_CANDIDATE_SESSIONS,
		turns: CONTEXT_TURNS_PER_SESSION,
	});
	const context = renderSharedSessionContext(
		selectSharedSessions(candidates, {
			id: request.id,
			workspace: request.snapshot.workspace,
		}),
		request.ownerId,
	);
	const pinned = await writeSharedSessionContextPin(
		request.projectId,
		request.id,
		generation,
		context ?? { text: "", sessionCount: 0 },
	);
	return pinned.text ? pinned : null;
}

/** Stores what a served request adds to its session. */
export async function captureSharedSessionTurn(
	request: SharedSessionRequest,
	response: {
		model: string | null;
		content: string | null;
		toolCalls:
			| readonly { function?: { name?: string; arguments?: string } }[]
			| null
			| undefined;
		/** The response ended the turn rather than calling tools. */
		completed: boolean;
	},
): Promise<boolean> {
	return await recordSharedSessionTurn({
		projectId: request.projectId,
		ownerId: request.ownerId,
		apiKeyId: request.apiKeyId,
		sessionId: request.sessionId,
		agent: request.agent,
		model: response.model,
		snapshot: request.snapshot,
		answer:
			response.completed && !response.toolCalls?.length
				? response.content
				: null,
		files: extractTouchedFiles(response.toolCalls),
		retentionDays: request.config.retentionDays,
	});
}
