import { beforeEach, describe, expect, it } from "vitest";

import { storageRedisClient } from "@llmgateway/cache";

import { analyzeConversation, sharedSessionId } from "./extract.js";
import {
	createSharedSessionRequest,
	resolveSharedSessionContext,
} from "./session.js";
import {
	MAX_SESSION_TURNS,
	deleteSharedSession,
	deleteSharedSessions,
	getSharedSession,
	listRecentSharedSessions,
	listSharedSessionSummaries,
	readSharedSessionContextPin,
	recordSharedSessionTurn,
	writeSharedSessionContextPin,
	closeSharedSessions,
	saveSharedSessionPolicy,
	CONTEXT_PIN_TTL_SECONDS,
	MAX_MEMBER_SESSIONS,
} from "./store.js";

import type { BaseMessage } from "@llmgateway/models";
import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";

const PROJECT = "project-store-spec";
const DAY = 24 * 60 * 60;

/** The timestamp `days` days before `now`. */
function daysBefore(now: number, days: number): number {
	const elapsed = days * DAY * 1000;
	return now - elapsed;
}

async function clearSharedSessions() {
	const keys = await storageRedisClient.keys("shared_sessions:*");
	if (keys.length > 0) {
		await storageRedisClient.del(...keys);
	}
}

function conversation(...prompts: string[]): BaseMessage[] {
	return [
		{ role: "system", content: "Working directory: /repo/payments-api" },
		...prompts.flatMap((prompt, index): BaseMessage[] => [
			...(index > 0
				? [{ role: "assistant" as const, content: `answer ${index}` }]
				: []),
			{ role: "user", content: prompt },
		]),
	];
}

async function record(
	messages: BaseMessage[],
	overrides: Partial<Parameters<typeof recordSharedSessionTurn>[0]> = {},
) {
	const snapshot = analyzeConversation(messages);
	if (!snapshot) {
		throw new Error("conversation has no developer message");
	}
	return await recordSharedSessionTurn({
		projectId: PROJECT,
		ownerId: "alice",
		apiKeyId: "key-alice",
		sessionId: "session-1",
		agent: "claude.com/claude-code",
		model: "claude-sonnet-4-5",
		snapshot,
		answer: null,
		files: [],
		retentionDays: 30,
		...overrides,
	});
}

const settings: SharedSessionsConfig = {
	enabled: true,
	scope: "member",
	injectContext: true,
	retentionDays: 30,
};

function request(
	sessionId: string,
	config: Partial<SharedSessionsConfig> = {},
) {
	return createSharedSessionRequest({
		projectId: PROJECT,
		ownerId: "alice",
		apiKeyId: "key-alice",
		sessionId,
		agent: "codex",
		config: { ...settings, ...config },
		snapshot: analyzeConversation(conversation("continue"))!,
	});
}

/** Saves the project's settings, as the API does after writing them. */
async function save(change: Partial<SharedSessionsConfig> = {}, now?: number) {
	return await saveSharedSessionPolicy(
		PROJECT,
		{ ...settings, ...change },
		now,
	);
}

function pinKey(sessionId: string): string {
	return `shared_sessions:ctx:${PROJECT}:${sharedSessionId("alice", sessionId)}`;
}

describe("shared session store", () => {
	beforeEach(clearSharedSessions);

	it("records a prompt once per turn and the turn's final answer", async () => {
		const opening = conversation("Add idempotency keys");
		await record(opening, { files: ["src/refunds.ts"], now: 1000 });
		// Tool loop: same developer message, more tool traffic, no final answer.
		await record(
			[
				...opening,
				{ role: "assistant", content: "reading" },
				{ role: "tool", tool_call_id: "c1", content: "file" },
			],
			{ now: 2000 },
		);
		await record(opening, { answer: "Added the header check.", now: 3000 });
		await record(opening, { answer: "Added the header check.", now: 4000 });
		await record(conversation("Add idempotency keys", "Now add a test"), {
			answer: "Test added.",
			files: ["src/refunds.spec.ts"],
			now: 5000,
		});

		const session = await getSharedSession(
			PROJECT,
			sharedSessionId("alice", "session-1"),
		);
		expect(session).toMatchObject({
			sessionId: "session-1",
			ownerId: "alice",
			agent: "claude.com/claude-code",
			model: "claude-sonnet-4-5",
			workspace: "/repo/payments-api",
			title: "Add idempotency keys",
			turnCount: 2,
			requestCount: 5,
			startedAt: 1000,
			updatedAt: 5000,
		});
		expect(session?.turns.map((turn) => [turn.kind, turn.text])).toEqual([
			["prompt", "Add idempotency keys"],
			["answer", "Added the header check."],
			["prompt", "Now add a test"],
			["answer", "Test added."],
		]);
		expect(session?.files).toEqual(["src/refunds.spec.ts", "src/refunds.ts"]);
	});

	it("leaves subagent threads out and follows the main thread through a compaction", async () => {
		expect(await record(conversation("Refactor billing"))).toBe(true);
		// A subagent: its own first message, one developer-side turn.
		expect(
			await record(conversation("Search the repo for usages of charge()"), {
				answer: "Found 3 usages.",
			}),
		).toBe(false);
		// After a compaction the main thread opens with a summary.
		expect(
			await record(
				conversation("Summary of the session so far", "Rename charge to bill"),
				{ answer: "Renamed." },
			),
		).toBe(true);

		const session = await getSharedSession(
			PROJECT,
			sharedSessionId("alice", "session-1"),
		);
		expect(session?.title).toBe("Refactor billing");
		expect(session?.turns.map((turn) => turn.text)).toEqual([
			"Refactor billing",
			"Rename charge to bill",
			"Renamed.",
		]);
	});

	it("keeps only the latest turns", async () => {
		const prompts: string[] = [];
		for (let turn = 0; turn < MAX_SESSION_TURNS + 5; turn++) {
			prompts.push(`prompt ${turn}`);
			await record(conversation(...prompts));
		}
		const session = await getSharedSession(
			PROJECT,
			sharedSessionId("alice", "session-1"),
		);
		expect(session?.turns).toHaveLength(MAX_SESSION_TURNS);
		expect(session?.turns.at(-1)?.text).toBe(`prompt ${MAX_SESSION_TURNS + 4}`);
		expect(session?.title).toBe("prompt 0");
		expect(session?.turnCount).toBe(MAX_SESSION_TURNS + 5);
	});

	it("lists a member's sessions apart from the project's", async () => {
		await record(conversation("alice one"), { now: 1000 });
		await record(conversation("alice two"), {
			sessionId: "session-2",
			agent: "codex",
			now: 3000,
		});
		await record(conversation("bob one"), {
			ownerId: "bob",
			apiKeyId: "key-bob",
			now: 2000,
		});
		await record(conversation("other project"), {
			projectId: "project-other",
			now: 4000,
		});

		const project = await listSharedSessionSummaries({
			projectId: PROJECT,
			limit: 10,
		});
		expect(project.total).toBe(3);
		expect(project.sessions.map((session) => session.title)).toEqual([
			"alice two",
			"bob one",
			"alice one",
		]);
		const alice = await listRecentSharedSessions({
			projectId: PROJECT,
			ownerId: "alice",
			limit: 10,
			turns: 4,
		});
		expect(alice.map((session) => session.title)).toEqual([
			"alice two",
			"alice one",
		]);
		expect(alice[0].turns).toEqual([
			{ kind: "prompt", text: "alice two", at: 3000 },
		]);
		// Same client session id, different owner: a different session.
		expect(
			await getSharedSession(PROJECT, sharedSessionId("bob", "session-1")),
		).toMatchObject({ ownerId: "bob", title: "bob one" });
	});

	it("deletes one session, a member's sessions, or the whole project", async () => {
		await record(conversation("alice one"));
		await record(conversation("alice two"), { sessionId: "session-2" });
		await record(conversation("bob one"), { ownerId: "bob" });

		const first = sharedSessionId("alice", "session-1");
		expect(await deleteSharedSession(PROJECT, first)).toBe(true);
		expect(await deleteSharedSession(PROJECT, first)).toBe(false);
		expect(await getSharedSession(PROJECT, first)).toBeNull();

		expect(await deleteSharedSessions(PROJECT, "alice")).toBe(1);
		const remaining = await listSharedSessionSummaries({
			projectId: PROJECT,
			limit: 10,
		});
		expect(remaining.sessions.map((session) => session.ownerId)).toEqual([
			"bob",
		]);

		expect(await deleteSharedSessions(PROJECT)).toBe(1);
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${PROJECT}:*`),
		).toEqual([]);
	});

	it("expires sessions and counts a new retention from the last request", async () => {
		const now = Date.now();
		const metaKey = (sessionId: string) =>
			`shared_sessions:s:${PROJECT}:${sharedSessionId("alice", sessionId)}:meta`;
		await record(conversation("fresh"), { sessionId: "fresh", now });
		await record(conversation("two days old"), {
			sessionId: "recent",
			now: daysBefore(now, 2),
		});
		await record(conversation("ten days old"), {
			sessionId: "old",
			now: daysBefore(now, 10),
		});
		const initial = await storageRedisClient.ttl(metaKey("fresh"));
		expect(initial).toBeGreaterThan(29 * DAY);
		expect(initial).toBeLessThanOrEqual(30 * DAY);

		await save({ retentionDays: 7 }, now);
		// Past the new retention: gone at once, content and index entry.
		expect(await storageRedisClient.exists(metaKey("old"))).toBe(0);
		expect(
			(
				await listSharedSessionSummaries({ projectId: PROJECT, limit: 10 })
			).sessions.map((session) => session.title),
		).toEqual(["fresh", "two days old"]);
		// Inside it: what is left of seven days since its last request.
		const fiveDays = 5 * DAY;
		const recent = await storageRedisClient.ttl(metaKey("recent"));
		expect(recent).toBeGreaterThan(fiveDays - 60);
		expect(recent).toBeLessThanOrEqual(fiveDays);
		expect(await storageRedisClient.ttl(metaKey("fresh"))).toBeLessThanOrEqual(
			7 * DAY,
		);

		// A longer retention never raises a TTL, and repeating changes nothing.
		await save({ retentionDays: 14 }, now);
		await save({ retentionDays: 7 }, now);
		expect(await storageRedisClient.ttl(metaKey("recent"))).toBeLessThanOrEqual(
			5 * DAY,
		);
	});

	it("deletes the content of a session pushed out of a full index", async () => {
		for (let index = 0; index <= MAX_MEMBER_SESSIONS; index++) {
			await record(conversation(`task ${index}`), {
				sessionId: `session-${index}`,
				now: 1000 + index,
			});
		}
		const oldest = sharedSessionId("alice", "session-0");
		expect(await getSharedSession(PROJECT, oldest)).toBeNull();
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${PROJECT}:${oldest}:*`),
		).toEqual([]);
		const listed = await listSharedSessionSummaries({
			projectId: PROJECT,
			limit: 100,
		});
		expect(listed.total).toBe(MAX_MEMBER_SESSIONS);
		// Everything still stored is listed, so deleting all leaves nothing.
		expect(await deleteSharedSessions(PROJECT, "alice")).toBe(
			MAX_MEMBER_SESSIONS,
		);
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${PROJECT}:*`),
		).toEqual([]);
	});

	it("a closed project takes no late write", async () => {
		await record(conversation("before deletion"));
		expect(await closeSharedSessions(PROJECT)).toBe(1);
		// A request that was in flight when the project was deleted.
		expect(await record(conversation("late write"))).toBe(false);
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${PROJECT}:*`),
		).toEqual([]);
	});

	it("a save that raced the deletion leaves the project closed", async () => {
		await record(conversation("before deletion"));
		await closeSharedSessions(PROJECT);
		// Its access was checked before the deletion, its policy lands after.
		expect(await save({ retentionDays: 30 })).toBe(false);
		expect(await record(conversation("late write"))).toBe(false);
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${PROJECT}:*`),
		).toEqual([]);
		expect(await resolveSharedSessionContext(request("reader"))).toBeNull();
	});

	it("a pin never outlives the sessions it quotes", async () => {
		const now = Date.now();
		const pinTtl = async () => await storageRedisClient.ttl(pinKey("reader"));

		// One source expires in a minute: the pin goes with it.
		await record(conversation("almost expired"), {
			sessionId: "source",
			now: daysBefore(now, 30) + 60_000,
		});
		const context = await resolveSharedSessionContext(request("reader"), {
			now,
		});
		expect(context?.text).toContain("almost expired");
		expect(await pinTtl()).toBeGreaterThan(0);
		expect(await pinTtl()).toBeLessThanOrEqual(60);

		// A source past the retention is not quoted at all.
		await clearSharedSessions();
		await record(conversation("already expired"), {
			sessionId: "source",
			now: daysBefore(now, 31),
		});
		expect(
			await resolveSharedSessionContext(request("reader"), { now }),
		).toBeNull();

		// Fresh sources: two hours, and reading does not extend it.
		await clearSharedSessions();
		await record(conversation("fresh"), { sessionId: "source", now });
		await resolveSharedSessionContext(request("reader"), { now });
		const first = await pinTtl();
		expect(first).toBeLessThanOrEqual(CONTEXT_PIN_TTL_SECONDS);
		expect(first).toBeGreaterThan(CONTEXT_PIN_TTL_SECONDS - 60);
		await storageRedisClient.expire(pinKey("reader"), 100);
		await resolveSharedSessionContext(request("reader"), { now });
		expect(await pinTtl()).toBeLessThanOrEqual(100);
	});

	it("a context stops quoting a session once it is gone", async () => {
		const now = Date.now();
		await record(conversation("first source"), {
			sessionId: "source-1",
			now: now - 2000,
		});
		await record(conversation("second source"), {
			sessionId: "source-2",
			now: now - 1000,
		});
		const started = await resolveSharedSessionContext(request("reader"));
		expect(started?.text).toContain("first source");
		expect(started?.text).toContain("second source");
		// The same text on the next turn.
		expect(await resolveSharedSessionContext(request("reader"))).toEqual(
			started,
		);

		// Deleted by a member.
		await deleteSharedSession(PROJECT, sharedSessionId("alice", "source-1"));
		const afterDelete = await resolveSharedSessionContext(request("reader"));
		expect(afterDelete?.text).not.toContain("first source");
		expect(afterDelete?.text).toContain("second source");

		// Deleted and stored again under the same session id before the next
		// turn: what was deleted stays deleted.
		const again = await resolveSharedSessionContext(request("reader"));
		expect(again?.text).toContain("second source");
		await deleteSharedSession(PROJECT, sharedSessionId("alice", "source-2"));
		await record(conversation("second source, started over"), {
			sessionId: "source-2",
			now: now + 1,
		});
		const afterRestart = await resolveSharedSessionContext(request("reader"));
		expect(afterRestart?.text).toContain("second source, started over");
		expect(afterRestart).not.toEqual(again);

		// Pushed out of a full index.
		for (let index = 0; index < MAX_MEMBER_SESSIONS; index++) {
			await record(conversation(`newer ${index}`), {
				sessionId: `newer-${index}`,
				now: now + 2 + index,
			});
		}
		const afterEviction = await resolveSharedSessionContext(request("reader"));
		expect(afterEviction?.text).not.toContain("second source");
		expect(afterEviction?.text).toContain(`newer ${MAX_MEMBER_SESSIONS - 1}`);
	});

	it("a context built for one scope is not used for the other", async () => {
		const now = Date.now();
		await record(conversation("alice's own work"), {
			sessionId: "alice-source",
			now: now - 2000,
		});
		await record(conversation("bob's work"), {
			sessionId: "bob-source",
			ownerId: "bob",
			apiKeyId: "key-bob",
			now: now - 1000,
		});
		const shared = await resolveSharedSessionContext(
			request("reader", { scope: "project" }),
		);
		expect(shared?.text).toContain("bob's work");

		// Narrowed while the pins were not dropped, as when invalidation fails.
		const narrowed = await resolveSharedSessionContext(
			request("reader", { scope: "member" }),
		);
		expect(narrowed?.text).not.toContain("bob's work");
		expect(narrowed?.text).toContain("alice's own work");
	});

	it("asks for access before building a context, not for a pinned one", async () => {
		await record(conversation("source"), { sessionId: "source" });
		let asked = 0;
		const answer = (allowed: boolean) => () => {
			asked++;
			return Promise.resolve(allowed);
		};

		expect(
			await resolveSharedSessionContext(request("reader"), {
				confirmAccess: answer(false),
			}),
		).toBeNull();
		// Nothing was pinned, so the session shares once access is confirmed.
		expect(await storageRedisClient.exists(pinKey("reader"))).toBe(0);

		const built = await resolveSharedSessionContext(request("reader"), {
			confirmAccess: answer(true),
		});
		expect(built?.text).toContain("source");
		expect(asked).toBe(2);
		expect(
			await resolveSharedSessionContext(request("reader"), {
				confirmAccess: answer(false),
			}),
		).toEqual(built);
		expect(asked).toBe(2);
	});

	it("pins a session's context until the project's generation changes", async () => {
		const id = sharedSessionId("alice", "session-1");
		const empty = await readSharedSessionContextPin(PROJECT, id, "member");
		expect(empty.pin).toBeUndefined();
		const pin = {
			generation: empty.generation,
			scope: "member" as const,
			sessions: [],
			ttlSeconds: 600,
		};
		const first = {
			text: "<shared_sessions>…</shared_sessions>",
			sessionCount: 2,
		};

		await writeSharedSessionContextPin(PROJECT, id, { ...pin, context: first });
		expect(
			(await readSharedSessionContextPin(PROJECT, id, "member")).pin,
		).toEqual(first);

		// A request that opened the session at the same moment keeps the first pin.
		expect(
			await writeSharedSessionContextPin(PROJECT, id, {
				...pin,
				context: { text: "built a moment later", sessionCount: 3 },
			}),
		).toEqual(first);

		await save();
		const invalidated = await readSharedSessionContextPin(
			PROJECT,
			id,
			"member",
		);
		expect(invalidated.pin).toBeUndefined();
		expect(invalidated.generation).not.toBe(empty.generation);

		// A request that built its context before the settings changed pins
		// nothing, and does not replace what a current one pinned.
		const current = { text: "built for the new settings", sessionCount: 1 };
		await writeSharedSessionContextPin(PROJECT, id, {
			...pin,
			generation: invalidated.generation,
			context: current,
		});
		expect(
			await writeSharedSessionContextPin(PROJECT, id, {
				...pin,
				context: { text: "built for the old settings", sessionCount: 4 },
			}),
		).toBeUndefined();
		expect(
			(await readSharedSessionContextPin(PROJECT, id, "member")).pin,
		).toEqual(current);
	});

	it("a request in flight writes under the retention saved since it started", async () => {
		const now = Date.now();
		const metaKey = `shared_sessions:s:${PROJECT}:${sharedSessionId("alice", "session-1")}:meta`;
		await save({ retentionDays: 1 }, now);
		// Started under thirty days, finished after one day was saved.
		await record(conversation("late answer"), { retentionDays: 30, now });
		const ttl = await storageRedisClient.ttl(metaKey);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(DAY);

		// A longer retention saved later applies to the next request.
		await save({ retentionDays: 30 }, now);
		await record(conversation("late answer", "next request"), {
			retentionDays: 30,
			now,
		});
		expect(await storageRedisClient.ttl(metaKey)).toBeGreaterThan(29 * DAY);
	});

	it("a request in flight records nothing once sharing is off", async () => {
		await record(conversation("before"));
		await save({ enabled: false });
		expect(
			await record(conversation("before", "finished after it was turned off")),
		).toBe(false);
		// What was stored stays until it expires or is deleted.
		const { sessions } = await listSharedSessionSummaries({
			projectId: PROJECT,
			limit: 5,
		});
		expect(sessions.map((session) => session.turnCount)).toEqual([1]);

		await save({ enabled: true });
		expect(
			await record(conversation("before", "after it was turned on again")),
		).toBe(true);
	});

	it("a request that still carries replaced settings starts with nothing", async () => {
		const now = Date.now();
		await record(conversation("alice's own work"), {
			sessionId: "alice-source",
			now: now - 2000,
		});
		await record(conversation("bob's work"), {
			sessionId: "bob-source",
			ownerId: "bob",
			apiKeyId: "key-bob",
			now: now - 1000,
		});

		// Member scope is saved while a request that read project scope is in
		// flight.
		await save({ scope: "member" });
		expect(
			await resolveSharedSessionContext(
				request("reader", { scope: "project" }),
			),
		).toBeNull();
		expect(await storageRedisClient.exists(pinKey("reader"))).toBe(0);

		// One that carries the saved settings shares as usual.
		const current = await resolveSharedSessionContext(request("reader"));
		expect(current?.text).toContain("alice's own work");
		expect(current?.text).not.toContain("bob's work");

		// Turned off: nothing for a request that started while it was on.
		await save({ enabled: false });
		expect(await resolveSharedSessionContext(request("reader"))).toBeNull();
	});

	it("an index outlives every session it lists", async () => {
		await record(conversation("kept thirty days"), { sessionId: "long" });
		// A late write from a request that started under a one day retention.
		await record(conversation("kept one day"), {
			sessionId: "short",
			retentionDays: 1,
		});
		for (const index of [
			`shared_sessions:idx:p:${PROJECT}`,
			`shared_sessions:idx:m:${PROJECT}:alice`,
		]) {
			expect(await storageRedisClient.ttl(index)).toBeGreaterThan(30 * DAY);
		}
	});

	it("keeps sessions apart whatever the length of their client id", async () => {
		const prefix = "s".repeat(256);
		await record(conversation("long id one"), { sessionId: `${prefix}-one` });
		await record(conversation("long id two"), { sessionId: `${prefix}-two` });
		const { sessions } = await listSharedSessionSummaries({
			projectId: PROJECT,
			limit: 10,
		});
		expect(sessions.map((session) => session.title).sort()).toEqual([
			"long id one",
			"long id two",
		]);
		// The copy kept for display is capped.
		expect(sessions.every((session) => session.sessionId === prefix)).toBe(
			true,
		);

		// A session with a long id does not start with itself.
		const context = await resolveSharedSessionContext(request(`${prefix}-one`));
		expect(context?.text).toContain("long id two");
		expect(context?.text).not.toContain("long id one");
	});

	it("stores no credential a developer pasted", async () => {
		const token = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
		await record(conversation(`Deploy with ${token}`), {
			answer: `Deployed using ${token}.`,
		});
		const stored = JSON.stringify(
			await getSharedSession(PROJECT, sharedSessionId("alice", "session-1")),
		);
		expect(stored.includes(token)).toBe(false);
		expect(stored).toContain("Deploy with");
	});
});
