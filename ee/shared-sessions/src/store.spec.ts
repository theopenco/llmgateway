import { beforeEach, describe, expect, it } from "vitest";

import { storageRedisClient } from "@llmgateway/cache";

import { analyzeConversation, sharedSessionId } from "./extract.js";
import {
	MAX_SESSION_TURNS,
	deleteSharedSession,
	deleteSharedSessions,
	getSharedSession,
	invalidateSharedSessionContexts,
	listRecentSharedSessions,
	listSharedSessionSummaries,
	readSharedSessionContextPin,
	recordSharedSessionTurn,
	shortenSharedSessionRetention,
	writeSharedSessionContextPin,
} from "./store.js";

import type { BaseMessage } from "@llmgateway/models";

const PROJECT = "project-store-spec";
const DAY = 24 * 60 * 60;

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

	it("expires sessions and applies a shorter retention to stored ones", async () => {
		await record(conversation("alice one"), { retentionDays: 30 });
		const key = `shared_sessions:s:${PROJECT}:${sharedSessionId("alice", "session-1")}:meta`;
		const initial = await storageRedisClient.ttl(key);
		expect(initial).toBeGreaterThan(29 * DAY);
		expect(initial).toBeLessThanOrEqual(30 * DAY);

		await shortenSharedSessionRetention(PROJECT, 7);
		expect(await storageRedisClient.ttl(key)).toBeLessThanOrEqual(7 * DAY);
		// Never raises a TTL.
		await shortenSharedSessionRetention(PROJECT, 14);
		expect(await storageRedisClient.ttl(key)).toBeLessThanOrEqual(7 * DAY);
	});

	it("pins a session's context until the project's generation changes", async () => {
		const id = sharedSessionId("alice", "session-1");
		const empty = await readSharedSessionContextPin(PROJECT, id);
		expect(empty.pin).toBeUndefined();

		await writeSharedSessionContextPin(PROJECT, id, empty.generation, {
			text: "<shared_sessions>…</shared_sessions>",
			sessionCount: 2,
		});
		expect((await readSharedSessionContextPin(PROJECT, id)).pin).toEqual({
			text: "<shared_sessions>…</shared_sessions>",
			sessionCount: 2,
		});

		// A request that opened the session at the same moment keeps the first pin.
		expect(
			await writeSharedSessionContextPin(PROJECT, id, empty.generation, {
				text: "built a moment later",
				sessionCount: 3,
			}),
		).toEqual({
			text: "<shared_sessions>…</shared_sessions>",
			sessionCount: 2,
		});

		await invalidateSharedSessionContexts(PROJECT);
		const invalidated = await readSharedSessionContextPin(PROJECT, id);
		expect(invalidated.pin).toBeUndefined();
		expect(invalidated.generation).not.toBe(empty.generation);

		// Deleting a session drops every pin that may quote it.
		await record(conversation("alice one"), { sessionId: "session-2" });
		await writeSharedSessionContextPin(PROJECT, id, invalidated.generation, {
			text: "quotes session-2",
			sessionCount: 1,
		});
		await deleteSharedSession(PROJECT, sharedSessionId("alice", "session-2"));
		expect(
			(await readSharedSessionContextPin(PROJECT, id)).pin,
		).toBeUndefined();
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
