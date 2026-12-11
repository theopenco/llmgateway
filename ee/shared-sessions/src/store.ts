import { storageRedisClient } from "@llmgateway/cache";
import { randomToken } from "@llmgateway/shared/random";

import {
	MAX_ANSWER_CHARS,
	MAX_PROMPT_CHARS,
	MAX_TITLE_CHARS,
	digest,
	redactForStorage,
	sharedSessionId,
	truncate,
	truncateMiddle,
	type ConversationSnapshot,
} from "./extract.js";

const PREFIX = "shared_sessions";
const DAY_SECONDS = 24 * 60 * 60;
export const MAX_SESSION_TURNS = 30;
export const MAX_SESSION_FILES = 40;
const DAY_MS = DAY_SECONDS * 1000;
export const MAX_PROJECT_SESSIONS = 1000;
export const MAX_MEMBER_SESSIONS = 200;
// Not refreshed: a pin copies other sessions' text, so it must not outlive
// them. A long session rebuilds its context when the pin lapses.
export const CONTEXT_PIN_TTL_SECONDS = 2 * 60 * 60;
const GENERATION_TTL_SECONDS = 31 * DAY_SECONDS;
// Longer than any request can stay in flight.
const CLOSED_TTL_SECONDS = 6 * 60 * 60;

export interface SharedSessionTurn {
	kind: "prompt" | "answer";
	text: string;
	at: number;
}

export interface SharedSessionSummary {
	id: string;
	/** The session id the coding agent sent. */
	sessionId: string;
	/** The user who created the API key the session ran on. */
	ownerId: string;
	apiKeyId: string;
	/** Coding agent id from `CODING_AGENTS`. */
	agent: string;
	model: string | null;
	workspace: string | null;
	/** The first thing the developer asked for. */
	title: string;
	turnCount: number;
	requestCount: number;
	startedAt: number;
	updatedAt: number;
}

export interface SharedSession extends SharedSessionSummary {
	/** The most recent turns, oldest first. */
	turns: SharedSessionTurn[];
	files: string[];
}

/** What a session's system prompt carries from earlier sessions. */
export interface SharedSessionContext {
	text: string;
	sessionCount: number;
}

export interface RecordSharedSessionTurnInput {
	projectId: string;
	ownerId: string;
	apiKeyId: string;
	sessionId: string;
	agent: string;
	model: string | null;
	snapshot: ConversationSnapshot;
	/** The assistant's final answer of the turn, when this response was one. */
	answer: string | null;
	files: readonly string[];
	retentionDays: number;
	now?: number;
}

const keys = {
	meta: (projectId: string, id: string) =>
		`${PREFIX}:s:${projectId}:${id}:meta`,
	turns: (projectId: string, id: string) =>
		`${PREFIX}:s:${projectId}:${id}:turns`,
	files: (projectId: string, id: string) =>
		`${PREFIX}:s:${projectId}:${id}:files`,
	projectIndex: (projectId: string) => `${PREFIX}:idx:p:${projectId}`,
	memberIndex: (projectId: string, ownerId: string) =>
		`${PREFIX}:idx:m:${projectId}:${ownerId}`,
	context: (projectId: string, id: string) =>
		`${PREFIX}:ctx:${projectId}:${id}`,
	generation: (projectId: string) => `${PREFIX}:gen:${projectId}`,
	closed: (projectId: string) => `${PREFIX}:closed:${projectId}`,
	// Prefixes the record script completes with a session or owner id.
	sessionBase: (projectId: string) => `${PREFIX}:s:${projectId}:`,
	memberIndexBase: (projectId: string) => `${PREFIX}:idx:m:${projectId}:`,
	contextBase: (projectId: string) => `${PREFIX}:ctx:${projectId}:`,
};

// KEYS: meta, turns, files, project index, member index, closed marker.
// ARGV: threadKey, multiTurn, now, ttlSeconds, id, promptKey, promptEntry,
// title, answerKey, answerEntry, maxTurns, maxFiles, maxProjectSessions,
// maxMemberSessions, sessionId, ownerId, apiKeyId, agent, model, workspace,
// session key base, member index base, context key base, then file paths.
// Returns 0 when nothing was recorded: a side thread, or a closed project.
//
// A session's first request claims its thread. A request from another thread
// is a subagent or helper call, unless it holds several developer messages:
// only the main conversation does, and after a compaction its first message
// changes, so it re-anchors the thread.
//
// A session pushed out of a full index is deleted with its content, so the
// indexes always list everything that is stored. Those keys are built from
// the bases, which the standalone storage Redis allows.
const RECORD_TURN_SCRIPT = `
if redis.call('EXISTS', KEYS[6]) == 1 then
	return 0
end
local thread = redis.call('HGET', KEYS[1], 'thread')
if thread and thread ~= ARGV[1] and ARGV[2] ~= '1' then
	return 0
end
if not thread then
	redis.call('HSET', KEYS[1], 'startedAt', ARGV[3], 'sessionId', ARGV[15], 'ownerId', ARGV[16])
end
redis.call('HSET', KEYS[1], 'thread', ARGV[1], 'updatedAt', ARGV[3], 'apiKeyId', ARGV[17], 'agent', ARGV[18], 'model', ARGV[19])
if ARGV[20] ~= '' then
	redis.call('HSET', KEYS[1], 'workspace', ARGV[20])
end
redis.call('HINCRBY', KEYS[1], 'requests', 1)
if redis.call('HGET', KEYS[1], 'promptKey') ~= ARGV[6] then
	redis.call('HSET', KEYS[1], 'promptKey', ARGV[6])
	redis.call('HSETNX', KEYS[1], 'title', ARGV[8])
	redis.call('HINCRBY', KEYS[1], 'turns', 1)
	redis.call('RPUSH', KEYS[2], ARGV[7])
end
if ARGV[10] ~= '' and redis.call('HGET', KEYS[1], 'answerKey') ~= ARGV[9] then
	redis.call('HSET', KEYS[1], 'answerKey', ARGV[9])
	redis.call('RPUSH', KEYS[2], ARGV[10])
end
redis.call('LTRIM', KEYS[2], -tonumber(ARGV[11]), -1)
for i = 24, #ARGV do
	redis.call('ZADD', KEYS[3], ARGV[3], ARGV[i])
end
redis.call('ZREMRANGEBYRANK', KEYS[3], 0, -(tonumber(ARGV[12]) + 1))
redis.call('ZADD', KEYS[4], ARGV[3], ARGV[5])
redis.call('ZADD', KEYS[5], ARGV[3], ARGV[5])
local function drop(id)
	local meta = ARGV[21] .. id .. ':meta'
	local owner = redis.call('HGET', meta, 'ownerId')
	redis.call('DEL', meta, ARGV[21] .. id .. ':turns', ARGV[21] .. id .. ':files', ARGV[23] .. id)
	redis.call('ZREM', KEYS[4], id)
	if owner then
		redis.call('ZREM', ARGV[22] .. owner, id)
	end
end
local function trim(index, max)
	local extra = redis.call('ZCARD', index) - max
	if extra > 0 then
		for _, id in ipairs(redis.call('ZRANGE', index, 0, extra - 1)) do
			drop(id)
			redis.call('ZREM', index, id)
		end
	end
end
trim(KEYS[4], tonumber(ARGV[13]))
trim(KEYS[5], tonumber(ARGV[14]))
for i = 1, 5 do
	redis.call('EXPIRE', KEYS[i], ARGV[4])
end
return 1
`;

// KEYS: any. ARGV: ttlSeconds. Lowers a TTL, never raises it.
const SHORTEN_TTL_SCRIPT = `
for i = 1, #KEYS do
	local ttl = redis.call('TTL', KEYS[i])
	if ttl > tonumber(ARGV[1]) then
		redis.call('EXPIRE', KEYS[i], ARGV[1])
	end
end
return 1
`;

type PipelineResult = [Error | null, unknown][] | null;

/** Values of a pipeline, throwing the first command error. */
function pipelineValues(results: PipelineResult): unknown[] {
	if (!results) {
		throw new Error("Shared sessions storage returned no result");
	}
	return results.map(([error, value]) => {
		if (error) {
			throw error;
		}
		return value;
	});
}

function parseTurn(raw: string): SharedSessionTurn | null {
	try {
		const entry = JSON.parse(raw) as { k?: unknown; t?: unknown; at?: unknown };
		if (
			(entry.k !== "p" && entry.k !== "a") ||
			typeof entry.t !== "string" ||
			typeof entry.at !== "number"
		) {
			return null;
		}
		return {
			kind: entry.k === "p" ? "prompt" : "answer",
			text: entry.t,
			at: entry.at,
		};
	} catch {
		return null;
	}
}

function toSummary(
	id: string,
	meta: Record<string, string>,
): SharedSessionSummary | null {
	if (!meta.sessionId || !meta.ownerId || !meta.title) {
		return null;
	}
	return {
		id,
		sessionId: meta.sessionId,
		ownerId: meta.ownerId,
		apiKeyId: meta.apiKeyId ?? "",
		agent: meta.agent ?? "",
		model: meta.model || null,
		workspace: meta.workspace || null,
		title: meta.title,
		turnCount: Number(meta.turns) || 0,
		requestCount: Number(meta.requests) || 0,
		startedAt: Number(meta.startedAt) || 0,
		updatedAt: Number(meta.updatedAt) || 0,
	};
}

/**
 * Sessions by id, in the given order; ids with no stored session are left
 * out. `turns` caps how many of the latest turns are read (0 reads none, and
 * no files).
 */
async function readSessions(
	projectId: string,
	ids: readonly string[],
	turns: number,
): Promise<SharedSession[]> {
	if (ids.length === 0) {
		return [];
	}
	const pipeline = storageRedisClient.pipeline();
	for (const id of ids) {
		pipeline.hgetall(keys.meta(projectId, id));
		if (turns > 0) {
			pipeline.lrange(keys.turns(projectId, id), -turns, -1);
			pipeline.zrevrange(keys.files(projectId, id), 0, -1);
		}
	}
	const values = pipelineValues(await pipeline.exec());
	const width = turns > 0 ? 3 : 1;
	const sessions: SharedSession[] = [];
	ids.forEach((id, index) => {
		const offset = index * width;
		const summary = toSummary(
			id,
			(values[offset] ?? {}) as Record<string, string>,
		);
		if (!summary) {
			return;
		}
		sessions.push({
			...summary,
			turns:
				turns > 0
					? (values[offset + 1] as string[])
							.map(parseTurn)
							.filter((turn): turn is SharedSessionTurn => turn !== null)
					: [],
			files: turns > 0 ? (values[offset + 2] as string[]) : [],
		});
	});
	return sessions;
}

function indexKey(projectId: string, ownerId: string | undefined): string {
	return ownerId
		? keys.memberIndex(projectId, ownerId)
		: keys.projectIndex(projectId);
}

/** Index entries whose session expired are dropped as they are found. */
async function pruneIndex(
	index: string,
	ids: readonly string[],
	found: readonly SharedSession[],
): Promise<void> {
	const alive = new Set(found.map((session) => session.id));
	const stale = ids.filter((id) => !alive.has(id));
	if (stale.length > 0) {
		await storageRedisClient.zrem(index, ...stale);
	}
}

/**
 * Records one served request of a coding-agent session. Returns false when
 * the request belongs to a side thread (subagent or helper call) and was
 * left out.
 */
export async function recordSharedSessionTurn(
	input: RecordSharedSessionTurnInput,
): Promise<boolean> {
	const now = input.now ?? Date.now();
	const id = sharedSessionId(input.ownerId, input.sessionId);
	const { snapshot } = input;
	const prompt = truncate(
		redactForStorage(snapshot.latestPrompt),
		MAX_PROMPT_CHARS,
	);
	const title = truncate(
		redactForStorage(snapshot.firstPrompt).replace(/\s+/g, " "),
		MAX_TITLE_CHARS,
	);
	const answer = input.answer?.trim()
		? truncateMiddle(redactForStorage(input.answer.trim()), MAX_ANSWER_CHARS)
		: "";
	// A response callback may be the caller, where a bare auto-pipelined command
	// can wedge the shared client; an explicit pipeline does not.
	const values = pipelineValues(
		await storageRedisClient
			.pipeline()
			.eval(
				RECORD_TURN_SCRIPT,
				6,
				keys.meta(input.projectId, id),
				keys.turns(input.projectId, id),
				keys.files(input.projectId, id),
				keys.projectIndex(input.projectId),
				keys.memberIndex(input.projectId, input.ownerId),
				keys.closed(input.projectId),
				snapshot.threadKey,
				snapshot.multiTurn ? "1" : "0",
				now,
				input.retentionDays * DAY_SECONDS,
				id,
				snapshot.promptKey,
				JSON.stringify({ k: "p", t: prompt, at: now }),
				title,
				answer ? digest("answer", snapshot.promptKey, answer) : "",
				answer ? JSON.stringify({ k: "a", t: answer, at: now }) : "",
				MAX_SESSION_TURNS,
				MAX_SESSION_FILES,
				MAX_PROJECT_SESSIONS,
				MAX_MEMBER_SESSIONS,
				input.sessionId,
				input.ownerId,
				input.apiKeyId,
				input.agent,
				input.model ?? "",
				snapshot.workspace ?? "",
				keys.sessionBase(input.projectId),
				keys.memberIndexBase(input.projectId),
				keys.contextBase(input.projectId),
				...input.files,
			)
			.exec(),
	);
	return values[0] === 1;
}

/** Newest first, without turns. An `ownerId` restricts to that member. */
export async function listSharedSessionSummaries(options: {
	projectId: string;
	ownerId?: string;
	limit: number;
	offset?: number;
}): Promise<{ sessions: SharedSessionSummary[]; total: number }> {
	const index = indexKey(options.projectId, options.ownerId);
	const offset = options.offset ?? 0;
	const ids = await storageRedisClient.zrevrange(
		index,
		offset,
		offset + options.limit - 1,
	);
	const sessions = await readSessions(options.projectId, ids, 0);
	await pruneIndex(index, ids, sessions);
	return {
		sessions: sessions.map(
			({ turns: _turns, files: _files, ...summary }) => summary,
		),
		total: await storageRedisClient.zcard(index),
	};
}

/** Newest first, each with its latest `turns` turns and its files. */
export async function listRecentSharedSessions(options: {
	projectId: string;
	ownerId?: string;
	limit: number;
	turns: number;
}): Promise<SharedSession[]> {
	const index = indexKey(options.projectId, options.ownerId);
	const ids = await storageRedisClient.zrevrange(index, 0, options.limit - 1);
	const sessions = await readSessions(options.projectId, ids, options.turns);
	await pruneIndex(index, ids, sessions);
	return sessions;
}

export async function getSharedSession(
	projectId: string,
	id: string,
): Promise<SharedSession | null> {
	const [session] = await readSessions(projectId, [id], MAX_SESSION_TURNS);
	return session ?? null;
}

/**
 * Sessions pinned into a running session's prompt stay there until the pin
 * is rebuilt; bumping the generation discards every pin of the project.
 */
export async function invalidateSharedSessionContexts(
	projectId: string,
): Promise<void> {
	await storageRedisClient.set(
		keys.generation(projectId),
		newGeneration(),
		"EX",
		GENERATION_TTL_SECONDS,
	);
}

function newGeneration(): string {
	return `${Date.now()}-${randomToken()}`;
}

/**
 * Deletes sessions and drops every pin that may quote them in one
 * transaction: content never goes without the pins that copied it.
 */
async function removeSessions(
	projectId: string,
	sessions: readonly Pick<SharedSessionSummary, "id" | "ownerId">[],
): Promise<void> {
	if (sessions.length === 0) {
		return;
	}
	const transaction = storageRedisClient.multi();
	for (const session of sessions) {
		transaction.del(
			keys.meta(projectId, session.id),
			keys.turns(projectId, session.id),
			keys.files(projectId, session.id),
			keys.context(projectId, session.id),
		);
		transaction.zrem(keys.projectIndex(projectId), session.id);
		transaction.zrem(keys.memberIndex(projectId, session.ownerId), session.id);
	}
	transaction.set(
		keys.generation(projectId),
		newGeneration(),
		"EX",
		GENERATION_TTL_SECONDS,
	);
	pipelineValues(await transaction.exec());
}

/** False when the session does not exist (or belongs to another project). */
export async function deleteSharedSession(
	projectId: string,
	id: string,
): Promise<boolean> {
	const [session] = await readSessions(projectId, [id], 0);
	if (!session) {
		return false;
	}
	await removeSessions(projectId, [session]);
	return true;
}

/** Deletes every session of the project, or of one member. Returns the count. */
export async function deleteSharedSessions(
	projectId: string,
	ownerId?: string,
): Promise<number> {
	const index = indexKey(projectId, ownerId);
	const ids = await storageRedisClient.zrange(index, 0, -1);
	const sessions = await readSessions(projectId, ids, 0);
	await removeSessions(projectId, sessions);
	await pruneIndex(index, ids, []);
	return sessions.length;
}

/**
 * Deletes a project's sessions for good: a request still in flight cannot
 * write one back afterwards. For a project that is being deleted.
 */
export async function closeSharedSessions(projectId: string): Promise<number> {
	await storageRedisClient.set(
		keys.closed(projectId),
		"1",
		"EX",
		CLOSED_TTL_SECONDS,
	);
	return await deleteSharedSessions(projectId);
}

/**
 * Applies a retention to the sessions already stored, counted from each
 * session's last request: one past it is deleted, the others never live
 * longer than it allows. Safe to repeat.
 */
export async function applySharedSessionRetention(
	projectId: string,
	retentionDays: number,
	now = Date.now(),
): Promise<void> {
	const index = keys.projectIndex(projectId);
	const ids = await storageRedisClient.zrange(index, 0, -1);
	const sessions = await readSessions(projectId, ids, 0);
	const retentionMs = retentionDays * DAY_MS;
	const expired: SharedSession[] = [];
	const pipeline = storageRedisClient.pipeline();
	let shortened = 0;
	for (const session of sessions) {
		const remaining = Math.floor(
			(session.updatedAt + retentionMs - now) / 1000,
		);
		if (remaining <= 0) {
			expired.push(session);
			continue;
		}
		shortened++;
		pipeline.eval(
			SHORTEN_TTL_SCRIPT,
			3,
			keys.meta(projectId, session.id),
			keys.turns(projectId, session.id),
			keys.files(projectId, session.id),
			remaining,
		);
	}
	if (shortened > 0) {
		pipelineValues(await pipeline.exec());
	}
	await removeSessions(projectId, expired);
	await pruneIndex(index, ids, sessions);
}

/**
 * The context pinned for a session, or undefined when none is valid. An
 * empty text is a valid pin: the session started with nothing to share.
 */
export async function readSharedSessionContextPin(
	projectId: string,
	id: string,
): Promise<{ pin: SharedSessionContext | undefined; generation: string }> {
	const [pinned, stored] = await storageRedisClient.mget(
		keys.context(projectId, id),
		keys.generation(projectId),
	);
	const generation = stored ?? "";
	return { pin: parsePin(pinned, generation), generation };
}

/** A stored pin of the given generation, else undefined. */
function parsePin(
	pinned: string | null,
	generation: string,
): SharedSessionContext | undefined {
	if (!pinned) {
		return undefined;
	}
	try {
		const stored = JSON.parse(pinned) as {
			g?: unknown;
			text?: unknown;
			n?: unknown;
		};
		return stored.g === generation &&
			typeof stored.text === "string" &&
			typeof stored.n === "number"
			? { text: stored.text, sessionCount: stored.n }
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Pins a session's context for `ttlSeconds` and returns the pinned one. The
 * first writer wins, so requests that open a session together all send the
 * same text; a pin left over from an older generation is replaced.
 */
export async function writeSharedSessionContextPin(
	projectId: string,
	id: string,
	generation: string,
	context: SharedSessionContext,
	ttlSeconds: number,
): Promise<SharedSessionContext> {
	const key = keys.context(projectId, id);
	const value = JSON.stringify({
		g: generation,
		text: context.text,
		n: context.sessionCount,
	});
	const won = await storageRedisClient.set(key, value, "EX", ttlSeconds, "NX");
	if (won) {
		return context;
	}
	const existing = parsePin(await storageRedisClient.get(key), generation);
	if (existing) {
		return existing;
	}
	await storageRedisClient.set(key, value, "EX", ttlSeconds);
	return context;
}
