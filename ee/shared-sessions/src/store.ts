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

import type {
	SharedSessionScope,
	SharedSessionsConfig,
} from "@llmgateway/shared/shared-sessions";

const PREFIX = "shared_sessions";
const DAY_SECONDS = 24 * 60 * 60;
const DAY_MS = DAY_SECONDS * 1000;
export const MAX_SESSION_TURNS = 30;
export const MAX_SESSION_FILES = 40;
export const MAX_PROJECT_SESSIONS = 1000;
export const MAX_MEMBER_SESSIONS = 200;
// Not refreshed: a pin copies other sessions' text, so it must not outlive
// them. A long session rebuilds its context when the pin lapses.
export const CONTEXT_PIN_TTL_SECONDS = 2 * 60 * 60;
// Outlasts any request still in flight (deploys and restarts end streams
// first) and any session, which lives thirty days at most past its last write.
const POLICY_TTL_SECONDS = 31 * DAY_SECONDS;
// The client's session id is hashed whole; this caps the copy kept for display.
const MAX_SESSION_ID_CHARS = 256;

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
	// The sharing settings last saved for the project, for requests that
	// started under older ones. A hash: `g` changes with every save, `scope`
	// is the sharing scope, `ttl` the seconds a write may live, 0 while
	// sharing is off or once the project is deleted. `closed` marks a deleted
	// project, whose policy no save replaces.
	policy: (projectId: string) => `${PREFIX}:policy:${projectId}`,
	// Prefixes the record script completes with a session or owner id.
	sessionBase: (projectId: string) => `${PREFIX}:s:${projectId}:`,
	memberIndexBase: (projectId: string) => `${PREFIX}:idx:m:${projectId}:`,
	contextBase: (projectId: string) => `${PREFIX}:ctx:${projectId}:`,
};

// drop(projectIndex, sessionBase, memberIndexBase, contextBase, id) deletes a
// session with its content, its own pin and its index entries. The keys are
// built from the bases, which the standalone storage Redis allows.
const DROP_SESSION_LUA = `
local function drop(projectIndex, sessionBase, memberIndexBase, contextBase, id)
	local meta = sessionBase .. id .. ':meta'
	local owner = redis.call('HGET', meta, 'ownerId')
	redis.call('DEL', meta, sessionBase .. id .. ':turns', sessionBase .. id .. ':files', contextBase .. id)
	redis.call('ZREM', projectIndex, id)
	if owner then
		redis.call('ZREM', memberIndexBase .. owner, id)
	end
end`;

// KEYS: meta, turns, files, project index, member index, saved policy.
// ARGV: threadKey, multiTurn, now, ttlSeconds, id, promptKey, promptEntry,
// title, answerKey, answerEntry, maxTurns, maxFiles, maxProjectSessions,
// maxMemberSessions, sessionId, ownerId, apiKeyId, agent, model, workspace,
// session key base, member index base, context key base, index ttlSeconds,
// then file paths. Returns 0 when nothing was recorded: a side thread, or a
// project that stopped sharing or was deleted since the request started.
//
// The request carries the retention it started under. A shorter one saved
// since then wins, so a late write never outlives the current policy. The
// indexes expire on their own clock, after every session they can list.
//
// A session's first request claims its thread. A request from another thread
// is a subagent or helper call, unless it holds several developer messages:
// only the main conversation does, and after a compaction its first message
// changes, so it re-anchors the thread.
//
// A session pushed out of a full index is deleted with its content, so the
// indexes always list everything that is stored.
const RECORD_TURN_SCRIPT = `${DROP_SESSION_LUA}
local ttl = tonumber(ARGV[4])
local saved = tonumber(redis.call('HGET', KEYS[6], 'ttl'))
if saved == 0 then
	return 0
end
if saved and saved < ttl then
	ttl = saved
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
for i = 25, #ARGV do
	redis.call('ZADD', KEYS[3], ARGV[3], ARGV[i])
end
redis.call('ZREMRANGEBYRANK', KEYS[3], 0, -(tonumber(ARGV[12]) + 1))
redis.call('ZADD', KEYS[4], ARGV[3], ARGV[5])
redis.call('ZADD', KEYS[5], ARGV[3], ARGV[5])
local function trim(index, max)
	local extra = redis.call('ZCARD', index) - max
	if extra > 0 then
		for _, id in ipairs(redis.call('ZRANGE', index, 0, extra - 1)) do
			drop(KEYS[4], ARGV[21], ARGV[22], ARGV[23], id)
			redis.call('ZREM', index, id)
		end
	end
end
trim(KEYS[4], tonumber(ARGV[13]))
trim(KEYS[5], tonumber(ARGV[14]))
for i = 1, 3 do
	redis.call('EXPIRE', KEYS[i], ttl)
end
redis.call('EXPIRE', KEYS[4], ARGV[24])
redis.call('EXPIRE', KEYS[5], ARGV[24])
return 1
`;

// KEYS: project index, saved policy. ARGV: session key base, member index
// base, context key base, retentionMs, now, policy ttlSeconds, generation,
// scope, write ttlSeconds. Returns 0, changing nothing, for a closed project.
// Saves the policy for requests still in flight, then judges each session by
// the updatedAt it holds at that moment, so one a request has just refreshed
// is never deleted on an older reading: past the retention it is deleted,
// otherwise its TTL is lowered to what the retention leaves, never raised.
const SAVE_POLICY_SCRIPT = `${DROP_SESSION_LUA}
if redis.call('HEXISTS', KEYS[2], 'closed') == 1 then
	return 0
end
redis.call('HSET', KEYS[2], 'g', ARGV[7], 'scope', ARGV[8], 'ttl', ARGV[9])
redis.call('EXPIRE', KEYS[2], ARGV[6])
for _, id in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
	local base = ARGV[1] .. id
	local updatedAt = tonumber(redis.call('HGET', base .. ':meta', 'updatedAt'))
	if not updatedAt then
		redis.call('ZREM', KEYS[1], id)
	else
		local remaining = math.floor((updatedAt + tonumber(ARGV[4]) - tonumber(ARGV[5])) / 1000)
		if remaining <= 0 then
			drop(KEYS[1], ARGV[1], ARGV[2], ARGV[3], id)
		else
			for _, suffix in ipairs({ ':meta', ':turns', ':files' }) do
				if redis.call('TTL', base .. suffix) > remaining then
					redis.call('EXPIRE', base .. suffix, remaining)
				end
			end
		end
	end
end
return 1
`;

// KEYS: pin, saved policy. ARGV: session key base. Returns the pin and the
// policy's generation, scope and write ttl. A pin quotes sessions as
// "id:startedAt". One whose session is no longer stored, or was stored again
// since, is deleted, so what an eviction, an expiry or a deletion removed is
// never sent again.
const READ_PIN_SCRIPT = `
local pin = redis.call('GET', KEYS[1])
if pin then
	local ok, stored = pcall(cjson.decode, pin)
	if ok and type(stored) == 'table' and type(stored.q) == 'table' then
		for _, quote in ipairs(stored.q) do
			local id, startedAt = string.match(quote, '^(.*):(%d+)$')
			if not id or redis.call('HGET', ARGV[1] .. id .. ':meta', 'startedAt') ~= startedAt then
				redis.call('DEL', KEYS[1])
				pin = false
				break
			end
		end
	end
end
local policy = redis.call('HMGET', KEYS[2], 'g', 'scope', 'ttl')
return { pin, policy[1], policy[2], policy[3] }
`;

// KEYS: pin, saved policy. ARGV: the writer's generation and scope, its pin,
// ttlSeconds. Returns the pin in force, or false when the settings changed
// while the writer built its context: what it built is then not to be used.
// A pin already written for the same binding wins, so requests that open a
// session together all send the same text; any other is replaced.
const WRITE_PIN_SCRIPT = `
if (redis.call('HGET', KEYS[2], 'g') or '') ~= ARGV[1] then
	return false
end
local existing = redis.call('GET', KEYS[1])
if existing then
	local ok, stored = pcall(cjson.decode, existing)
	if ok and type(stored) == 'table' and stored.g == ARGV[1] and stored.s == ARGV[2] then
		return existing
	end
end
redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
return ARGV[3]
`;

// KEYS: index. ARGV: session key base, then ids. Removes the entries whose
// session is not stored, judged at that moment: one a request has just
// stored again keeps its entry.
const PRUNE_INDEX_SCRIPT = `
for i = 2, #ARGV do
	if redis.call('EXISTS', ARGV[1] .. ARGV[i] .. ':meta') == 0 then
		redis.call('ZREM', KEYS[1], ARGV[i])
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
	projectId: string,
	index: string,
	ids: readonly string[],
	found: readonly SharedSession[],
): Promise<void> {
	const alive = new Set(found.map((session) => session.id));
	const stale = ids.filter((id) => !alive.has(id));
	if (stale.length > 0) {
		await storageRedisClient.eval(
			PRUNE_INDEX_SCRIPT,
			1,
			index,
			keys.sessionBase(projectId),
			...stale,
		);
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
				keys.policy(input.projectId),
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
				input.sessionId.slice(0, MAX_SESSION_ID_CHARS),
				input.ownerId,
				input.apiKeyId,
				input.agent,
				input.model ?? "",
				snapshot.workspace ?? "",
				keys.sessionBase(input.projectId),
				keys.memberIndexBase(input.projectId),
				keys.contextBase(input.projectId),
				POLICY_TTL_SECONDS,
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
	await pruneIndex(options.projectId, index, ids, sessions);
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
	await pruneIndex(options.projectId, index, ids, sessions);
	return sessions;
}

export async function getSharedSession(
	projectId: string,
	id: string,
): Promise<SharedSession | null> {
	const [session] = await readSessions(projectId, [id], MAX_SESSION_TURNS);
	return session ?? null;
}

/** A value no earlier save of the project's settings had. */
function newGeneration(): string {
	return `${Date.now()}-${randomToken()}`;
}

/**
 * Deletes sessions with their content and index entries in one transaction.
 * A pin that quotes one of them stops being valid with it.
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
	await pruneIndex(projectId, index, ids, []);
	return sessions.length;
}

/**
 * Deletes a project's sessions for good: neither a request still in flight
 * nor a settings save that raced the deletion can write one back afterwards.
 * For a project that is being deleted.
 */
export async function closeSharedSessions(projectId: string): Promise<number> {
	const key = keys.policy(projectId);
	pipelineValues(
		await storageRedisClient
			.multi()
			.hset(key, "g", newGeneration(), "ttl", 0, "closed", 1)
			.expire(key, POLICY_TTL_SECONDS)
			.exec(),
	);
	return await deleteSharedSessions(projectId);
}

/**
 * Puts settings that were just saved into effect, in one step. Requests that
 * started under the earlier ones are held to these: they record nothing once
 * sharing is off, never write past the retention, and their pinned contexts
 * are rebuilt. The retention is applied to the sessions already stored,
 * counted from each session's last request: one past it is deleted, the
 * others never live longer than it allows. Safe to repeat. Returns false,
 * changing nothing, once the project's sessions are closed.
 */
export async function saveSharedSessionPolicy(
	projectId: string,
	config: SharedSessionsConfig,
	now = Date.now(),
): Promise<boolean> {
	const saved = await storageRedisClient.eval(
		SAVE_POLICY_SCRIPT,
		2,
		keys.projectIndex(projectId),
		keys.policy(projectId),
		keys.sessionBase(projectId),
		keys.memberIndexBase(projectId),
		keys.contextBase(projectId),
		config.retentionDays * DAY_MS,
		now,
		POLICY_TTL_SECONDS,
		newGeneration(),
		config.scope,
		config.enabled ? config.retentionDays * DAY_SECONDS : 0,
	);
	return saved === 1;
}

/** What makes a pinned context valid: it is rebuilt when either changes. */
interface PinBinding {
	/** Changes with the project's settings. */
	generation: string;
	/** The sharing scope the context was built for. */
	scope: SharedSessionScope;
}

/**
 * The context pinned for a session, or undefined when none is valid. An
 * empty text is a valid pin: the session started with nothing to share.
 * `superseded` says the caller's settings were replaced since its request
 * started: sharing was turned off, or the scope is no longer the one given.
 */
export async function readSharedSessionContextPin(
	projectId: string,
	id: string,
	scope: SharedSessionScope,
): Promise<{
	pin: SharedSessionContext | undefined;
	generation: string;
	superseded: boolean;
}> {
	const [[pinned, stored, savedScope, savedTtl]] = pipelineValues(
		await storageRedisClient
			.pipeline()
			.eval(
				READ_PIN_SCRIPT,
				2,
				keys.context(projectId, id),
				keys.policy(projectId),
				keys.sessionBase(projectId),
			)
			.exec(),
	) as [[string | null, string | null, string | null, string | null]];
	const generation = stored ?? "";
	return {
		pin: parsePin(pinned, { generation, scope }),
		generation,
		superseded:
			savedTtl === "0" || (savedScope !== null && savedScope !== scope),
	};
}

/** A stored pin with the given binding, else undefined. */
function parsePin(
	pinned: string | null,
	binding: PinBinding,
): SharedSessionContext | undefined {
	if (!pinned) {
		return undefined;
	}
	try {
		const stored = JSON.parse(pinned) as {
			g?: unknown;
			s?: unknown;
			text?: unknown;
			n?: unknown;
		};
		return stored.g === binding.generation &&
			stored.s === binding.scope &&
			typeof stored.text === "string" &&
			typeof stored.n === "number"
			? { text: stored.text, sessionCount: stored.n }
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Pins a session's context and returns the one in force. The first writer
 * wins, so requests that open a session together all send the same text; a
 * pin left over from another binding is replaced. `sessions` are those the
 * text quotes: the pin stops being valid when one is gone or stored again.
 * Undefined when the project's settings changed since `generation` was
 * read: the context was built for settings that no longer hold.
 */
export async function writeSharedSessionContextPin(
	projectId: string,
	id: string,
	pin: PinBinding & {
		context: SharedSessionContext;
		sessions: readonly Pick<SharedSessionSummary, "id" | "startedAt">[];
		ttlSeconds: number;
	},
): Promise<SharedSessionContext | undefined> {
	const [written] = pipelineValues(
		await storageRedisClient
			.pipeline()
			.eval(
				WRITE_PIN_SCRIPT,
				2,
				keys.context(projectId, id),
				keys.policy(projectId),
				pin.generation,
				pin.scope,
				JSON.stringify({
					g: pin.generation,
					s: pin.scope,
					q: pin.sessions.map(
						(session) => `${session.id}:${session.startedAt}`,
					),
					text: pin.context.text,
					n: pin.context.sessionCount,
				}),
				pin.ttlSeconds,
			)
			.exec(),
	) as [string | null];
	return parsePin(written, pin);
}
