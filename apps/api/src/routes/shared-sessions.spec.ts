import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { storageRedisClient } from "@llmgateway/cache";
import { db, eq, pool, sql, tables } from "@llmgateway/db";
import {
	analyzeConversation,
	captureSharedSessionTurn,
	closeSharedSessions,
	createSharedSessionRequest,
	sharedSessionId,
} from "@llmgateway/shared-sessions";

import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";

const organizationId = "shared-sessions-org";
const projectId = "shared-sessions-project";
const membershipId = "shared-sessions-membership";
const me = "test-user-id";
const teammate = "shared-sessions-teammate";
const DAY = 24 * 60 * 60;

const enabled: SharedSessionsConfig = {
	enabled: true,
	scope: "member",
	injectContext: true,
	retentionDays: 30,
};

interface SessionRow {
	id: string;
	title: string;
	agentLabel: string;
	ownerId: string;
	ownerName: string | null;
	ownerEmail: string | null;
	isOwn: boolean;
}

describe("shared sessions", () => {
	let cookie: string;

	async function clearSharedSessions() {
		const keys = await storageRedisClient.keys("shared_sessions:*");
		if (keys.length > 0) {
			await storageRedisClient.del(...keys);
		}
	}

	beforeEach(async () => {
		cookie = await createTestUser();
		await clearSharedSessions();
		await db.insert(tables.user).values({
			id: teammate,
			name: "Teammate",
			email: "teammate@example.com",
		});
		await db.insert(tables.organization).values({
			id: organizationId,
			name: "Shared Sessions Test",
			plan: "enterprise",
			billingEmail: "billing@example.com",
		});
		await db.insert(tables.userOrganization).values({
			id: membershipId,
			organizationId,
			userId: me,
			role: "owner",
		});
		await db.insert(tables.project).values({
			id: projectId,
			name: "Agents Project",
			organizationId,
		});
	});
	afterEach(async () => {
		await clearSharedSessions();
		await deleteAll();
	});

	function request(
		path = "",
		method = "GET",
		body?: unknown,
		project = projectId,
	) {
		return app.request(`/projects/${project}/shared-sessions${path}`, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	async function becomeDeveloper() {
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.id, membershipId));
		await db
			.insert(tables.userProject)
			.values({ userOrganizationId: membershipId, projectId });
	}

	async function seedSession(
		ownerId: string,
		sessionId: string,
		prompt: string,
		config = enabled,
	) {
		const snapshot = analyzeConversation([{ role: "user", content: prompt }]);
		if (!snapshot) {
			throw new Error("prompt has no developer text");
		}
		await captureSharedSessionTurn(
			createSharedSessionRequest({
				projectId,
				ownerId,
				apiKeyId: `key-${ownerId}`,
				sessionId,
				agent: ownerId === me ? "claude.com/claude-code" : "codex",
				config,
				snapshot,
			}),
			{
				model: "claude-sonnet-4-5",
				content: `Answer to: ${prompt}`,
				toolCalls: null,
				completed: true,
			},
		);
		return sharedSessionId(ownerId, sessionId);
	}

	async function listed(): Promise<{
		sessions: SessionRow[];
		visibility: string;
	}> {
		const response = await request();
		expect(response.status).toBe(200);
		return await response.json();
	}

	test("owners enable shared sessions and the change is audited", async () => {
		const initial = await request("/settings");
		expect(initial.status).toBe(200);
		expect(initial.headers.get("cache-control")).toBe("private, no-store");
		expect(await initial.json()).toEqual({
			settings: { ...enabled, enabled: false },
			available: true,
			zeroDataRetention: false,
			canManage: true,
		});

		const update = await request("/settings", "PUT", {
			...enabled,
			scope: "project",
			retentionDays: 7,
		});
		expect(update.status).toBe(200);
		const project = await db.query.project.findFirst({
			where: { id: { eq: projectId } },
		});
		expect(project?.sharedSessions).toEqual({
			...enabled,
			scope: "project",
			retentionDays: 7,
		});
		const [event] = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				action: { eq: "shared_sessions.update" },
			},
		});
		expect(event).toMatchObject({
			resourceType: "project",
			resourceId: projectId,
		});

		for (const invalid of [
			{ ...enabled, retentionDays: 0 },
			{ ...enabled, retentionDays: 31 },
			{ ...enabled, scope: "organization" },
			{ enabled: true },
		]) {
			expect((await request("/settings", "PUT", invalid)).status).toBe(400);
		}
	});

	test("only managers of an enterprise organization without zero data retention can enable them", async () => {
		await becomeDeveloper();
		expect((await request("/settings", "PUT", enabled)).status).toBe(403);
		expect((await (await request("/settings")).json()).canManage).toBe(false);

		await db
			.update(tables.userOrganization)
			.set({ role: "project_admin" })
			.where(eq(tables.userOrganization.id, membershipId));
		expect((await request("/settings", "PUT", enabled)).status).toBe(200);

		await db
			.update(tables.organization)
			.set({ plan: "pro" })
			.where(eq(tables.organization.id, organizationId));
		const downgraded = await request("/settings", "PUT", enabled);
		expect(downgraded.status).toBe(403);
		expect((await (await request("/settings")).json()).available).toBe(false);
		// An organization that lost the plan can still turn them off.
		const turnedOff = await request("/settings", "PUT", {
			...enabled,
			enabled: false,
		});
		expect(turnedOff.status).toBe(200);
		expect(await turnedOff.json()).toMatchObject({
			settings: { enabled: false },
			available: false,
		});

		await db
			.update(tables.organization)
			.set({
				plan: "enterprise",
				providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
			})
			.where(eq(tables.organization.id, organizationId));
		const conflict = await request("/settings", "PUT", enabled);
		expect(conflict.status).toBe(400);
		expect((await conflict.json()).message).toContain("Zero data retention");
		// Turning them off stays possible.
		expect(
			(await request("/settings", "PUT", { ...enabled, enabled: false }))
				.status,
		).toBe(200);
	});

	test("zero data retention cannot be enabled while a project shares sessions", async () => {
		expect((await request("/settings", "PUT", enabled)).status).toBe(200);
		const enableZdr = () =>
			app.request(`/orgs/${organizationId}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
				}),
			});
		const blocked = await enableZdr();
		expect(blocked.status).toBe(400);
		expect((await blocked.json()).message).toContain("shared sessions");

		expect(
			(await request("/settings", "PUT", { ...enabled, enabled: false }))
				.status,
		).toBe(200);
		expect((await enableZdr()).status).toBe(200);
	});

	test("a shorter retention applies to sessions already stored", async () => {
		const id = await seedSession(me, "session-1", "Add idempotency keys");
		const key = `shared_sessions:s:${projectId}:${id}:meta`;
		expect(await storageRedisClient.ttl(key)).toBeGreaterThan(29 * DAY);
		expect(
			(await request("/settings", "PUT", { ...enabled, retentionDays: 1 }))
				.status,
		).toBe(200);
		expect(await storageRedisClient.ttl(key)).toBeLessThanOrEqual(DAY);
	});

	test("a shorter retention deletes sessions already past it", async () => {
		const id = await seedSession(me, "session-1", "Add idempotency keys");
		const key = `shared_sessions:s:${projectId}:${id}:meta`;
		// Last request three days ago.
		const threeDaysMs = 3 * DAY * 1000;
		await storageRedisClient.hset(key, "updatedAt", Date.now() - threeDaysMs);
		expect(
			(await request("/settings", "PUT", { ...enabled, retentionDays: 1 }))
				.status,
		).toBe(200);
		expect(await storageRedisClient.exists(key)).toBe(0);
		expect((await listed()).sessions).toEqual([]);
	});

	test("turning sharing off stops a request still in flight from recording", async () => {
		expect((await request("/settings", "PUT", enabled)).status).toBe(200);
		expect(
			(await request("/settings", "PUT", { ...enabled, enabled: false }))
				.status,
		).toBe(200);
		// Started while sharing was on, finished after it was turned off.
		await seedSession(me, "late", "Finished after it was turned off");
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${projectId}:*`),
		).toEqual([]);
	});

	test("a save that raced the project's deletion is refused", async () => {
		expect((await request("/settings", "PUT", enabled)).status).toBe(200);
		// The deletion closes the sessions first, then marks the project
		// deleted: this save passed its access check in between.
		await closeSharedSessions(projectId);
		expect((await request("/settings", "PUT", enabled)).status).toBe(404);
		await seedSession(me, "late", "Finished after the project was deleted");
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${projectId}:*`),
		).toEqual([]);
	});

	test("a save waits for another save of the same project", async () => {
		expect((await request("/settings", "PUT", enabled)).status).toBe(200);
		const policyKey = `shared_sessions:policy:${projectId}`;
		let pending: Promise<Response> | undefined;
		await db.transaction(async (tx) => {
			// Another save holds the project's lock.
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`shared-sessions:${projectId}`}))`,
			);
			pending = Promise.resolve(
				request("/settings", "PUT", { ...enabled, retentionDays: 1 }),
			);
			await new Promise((resolve) => {
				setTimeout(resolve, 300);
			});
			// Nothing of the waiting save is written yet.
			const [row] = await tx
				.select({ sharedSessions: tables.project.sharedSessions })
				.from(tables.project)
				.where(eq(tables.project.id, projectId));
			expect(row.sharedSessions?.retentionDays).toBe(30);
			expect(await storageRedisClient.hget(policyKey, "ttl")).toBe(
				String(30 * DAY),
			);
		});
		expect((await pending)?.status).toBe(200);
		expect(await storageRedisClient.hget(policyKey, "ttl")).toBe(String(DAY));
	});

	test("a save holds one database connection", async () => {
		// Every connection but one is busy, as under load.
		const held = await Promise.all(
			Array.from({ length: pool.options.max - 1 }, () => pool.connect()),
		);
		try {
			expect((await request("/settings", "PUT", enabled)).status).toBe(200);
		} finally {
			for (const client of held) {
				client.release();
			}
		}
	});

	test("developers see their own sessions until the project shares them", async () => {
		const mine = await seedSession(me, "mine", "My refactor");
		const theirs = await seedSession(
			teammate,
			"theirs",
			"Teammate's migration",
		);

		const asOwner = await listed();
		expect(asOwner.visibility).toBe("project");
		expect(asOwner.sessions).toEqual([
			expect.objectContaining({
				id: theirs,
				title: "Teammate's migration",
				agentLabel: "Codex CLI",
				ownerName: "Teammate",
				ownerEmail: "teammate@example.com",
				isOwn: false,
			}),
			expect.objectContaining({
				id: mine,
				agentLabel: "Claude Code",
				isOwn: true,
			}),
		]);

		await becomeDeveloper();
		const asDeveloper = await listed();
		expect(asDeveloper.visibility).toBe("member");
		expect(asDeveloper.sessions.map((session) => session.id)).toEqual([mine]);
		expect((await request(`/${theirs}`)).status).toBe(404);
		const detail = await request(`/${mine}`);
		expect(detail.status).toBe(200);
		expect((await detail.json()).session).toMatchObject({
			title: "My refactor",
			turns: [
				{ kind: "prompt", text: "My refactor" },
				{ kind: "answer", text: "Answer to: My refactor" },
			],
			files: [],
		});

		await db
			.update(tables.project)
			.set({ sharedSessions: { ...enabled, scope: "project" } })
			.where(eq(tables.project.id, projectId));
		const shared = await listed();
		expect(shared.visibility).toBe("project");
		expect(shared.sessions.map((session) => session.id)).toEqual([
			theirs,
			mine,
		]);
		// A teammate's address stays with managers.
		expect(shared.sessions[0]).toMatchObject({
			ownerName: "Teammate",
			ownerEmail: null,
		});
		expect((await request(`/${theirs}`)).status).toBe(200);
	});

	test("members delete their own sessions and managers any", async () => {
		const mine = await seedSession(me, "mine", "My refactor");
		const second = await seedSession(me, "second", "My second task");
		const theirs = await seedSession(
			teammate,
			"theirs",
			"Teammate's migration",
		);
		await db
			.update(tables.project)
			.set({ sharedSessions: { ...enabled, scope: "project" } })
			.where(eq(tables.project.id, projectId));

		await becomeDeveloper();
		expect((await request(`/${theirs}`, "DELETE")).status).toBe(404);
		expect((await request(`/${mine}`, "DELETE")).status).toBe(200);
		expect((await request(`/${mine}`, "DELETE")).status).toBe(404);
		expect((await request("/not-a-session-id", "DELETE")).status).toBe(400);
		// "Delete all" for a developer covers only their own.
		const ownOnly = await request("", "DELETE");
		expect(await ownOnly.json()).toEqual({ deleted: 1 });
		expect((await listed()).sessions.map((session) => session.id)).toEqual([
			theirs,
		]);

		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.id, membershipId));
		expect((await request(`/${theirs}`, "DELETE")).status).toBe(200);
		expect((await listed()).sessions).toEqual([]);

		const events = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				action: { eq: "shared_sessions.delete" },
			},
		});
		expect(events).toHaveLength(3);
		expect(
			events.every((event) => {
				const logged = JSON.stringify(event.metadata);
				return !logged.includes("refactor") && !logged.includes("migration");
			}),
		).toBe(true);
		expect(second).not.toBe(mine);
	});

	test("another organization's project is not reachable", async () => {
		await db.insert(tables.organization).values({
			id: "shared-sessions-other-org",
			name: "Other",
			plan: "enterprise",
			billingEmail: "other@example.com",
		});
		await db.insert(tables.project).values({
			id: "shared-sessions-other-project",
			name: "Other Project",
			organizationId: "shared-sessions-other-org",
		});
		const other = "shared-sessions-other-project";
		expect((await request("/settings", "GET", undefined, other)).status).toBe(
			404,
		);
		expect((await request("/settings", "PUT", enabled, other)).status).toBe(
			404,
		);
		expect((await request("", "GET", undefined, other)).status).toBe(404);
		expect((await request("", "DELETE", undefined, other)).status).toBe(404);
		expect(
			(await request(`/${"a".repeat(32)}`, "GET", undefined, other)).status,
		).toBe(404);
	});

	test("deleting the project deletes its sessions", async () => {
		const id = await seedSession(me, "mine", "My refactor");
		const response = await app.request(`/projects/${projectId}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(response.status).toBe(200);
		expect(
			await storageRedisClient.exists(
				`shared_sessions:s:${projectId}:${id}:meta`,
			),
		).toBe(0);
		// A request that was still in flight writes nothing back.
		await seedSession(me, "late", "Late write");
		expect(
			await storageRedisClient.keys(`shared_sessions:s:${projectId}:*`),
		).toEqual([]);
	});

	test("requires a signed-in user", async () => {
		const response = await app.request(
			`/projects/${projectId}/shared-sessions/settings`,
		);
		expect(response.status).toBe(401);
	});
});
