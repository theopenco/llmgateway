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
	CONTEXT_PIN_TTL_SECONDS,
	listRecentSharedSessions,
	readSharedSessionContextPin,
	recordSharedSessionTurn,
	writeSharedSessionContextPin,
	type SharedSessionContext,
} from "./store.js";

import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";

const DAY_MS = 24 * 60 * 60 * 1000;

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
	return { ...input, id: sharedSessionId(input.ownerId, input.sessionId) };
}

/**
 * The earlier sessions this session starts with. Built on the session's
 * first request and pinned, so every later turn sends the same text and the
 * provider's prompt cache stays warm. The pin copies other sessions' text, so
 * it lapses after two hours, or sooner when one of them is gone or the
 * project's sharing changes, and is then rebuilt. Null with nothing to share.
 *
 * `confirmAccess` is asked before other sessions are read to build a
 * context. A pinned one is returned without it: it repeats what this member
 * already received in this session.
 */
export async function resolveSharedSessionContext(
	request: SharedSessionRequest,
	options: { now?: number; confirmAccess?: () => Promise<boolean> } = {},
): Promise<SharedSessionContext | null> {
	const now = options.now ?? Date.now();
	const { scope } = request.config;
	const { pin, generation, superseded } = await readSharedSessionContextPin(
		request.projectId,
		request.id,
		scope,
	);
	// The request started under settings that were replaced since.
	if (superseded) {
		return null;
	}
	if (pin) {
		return pin.text ? pin : null;
	}
	if (options.confirmAccess && !(await options.confirmAccess())) {
		return null;
	}
	const retentionMs = request.config.retentionDays * DAY_MS;
	const candidates = await listRecentSharedSessions({
		projectId: request.projectId,
		ownerId: scope === "member" ? request.ownerId : undefined,
		limit: CONTEXT_CANDIDATE_SESSIONS,
		turns: CONTEXT_TURNS_PER_SESSION,
	});
	const selected = selectSharedSessions(
		// A session past the current retention is gone, whatever its key says.
		candidates.filter((session) => session.updatedAt + retentionMs > now),
		{ id: request.id, workspace: request.snapshot.workspace },
	);
	const context = renderSharedSessionContext(selected, request.ownerId);
	// The block quotes the leading sessions that fit its size.
	const quoted = selected.slice(0, context?.sessionCount ?? 0);
	const firstExpiry = Math.min(
		...quoted.map((session) => session.updatedAt + retentionMs),
	);
	const pinned = await writeSharedSessionContextPin(
		request.projectId,
		request.id,
		{
			generation,
			scope,
			context: context ?? { text: "", sessionCount: 0 },
			sessions: quoted,
			// Never past the retention of a session it quotes.
			ttlSeconds: Math.max(
				1,
				Math.min(
					CONTEXT_PIN_TTL_SECONDS,
					Math.floor((firstExpiry - now) / 1000),
				),
			),
		},
	);
	// Without a pin the settings changed underneath: nothing is shared now.
	return pinned?.text ? pinned : null;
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
