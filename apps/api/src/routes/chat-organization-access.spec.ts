import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { and, db, eq, tables } from "@llmgateway/db";

const USER = "test-user-id";
const MODEL = "gpt-4o-mini";

const roles = ["owner", "admin", "project_admin", "developer"] as const;

// Organizations the caller cannot use, whatever the reason.
const refused = [
	["not a member", "foreign"],
	["unknown organization", "unknown"],
	["deleted organization", "deleted"],
	["former member", "former"],
] as const;

describe("organization access for new chats and chat projects", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
		await db.insert(tables.organization).values(
			[
				{ id: "own", name: "Own" },
				{ id: "second", name: "Second" },
				{ id: "personal", name: "Chat", kind: "chat" as const },
				{ id: "foreign", name: "Foreign" },
				{ id: "deleted", name: "Deleted", status: "deleted" as const },
				{ id: "former", name: "Former" },
			].map((org) => ({ ...org, billingEmail: "admin@example.com" })),
		);
		await db.insert(tables.userOrganization).values(
			["own", "second", "personal", "deleted", "former"].map(
				(organizationId) => ({
					userId: USER,
					organizationId,
					role: "owner" as const,
				}),
			),
		);
	});

	afterEach(deleteAll);

	function send(method: string, path: string, body?: Record<string, unknown>) {
		return app.request(path, {
			method,
			headers: { "Content-Type": "application/json", Cookie: token },
			body: body && JSON.stringify(body),
		});
	}

	function createChat(body: Record<string, unknown> = {}) {
		return send("POST", "/chats", { title: "Hello", model: MODEL, ...body });
	}

	function createProject(body: Record<string, unknown> = {}) {
		return send("POST", "/chat-projects", { name: "Notes", ...body });
	}

	async function leave(organizationId: string) {
		await db
			.delete(tables.userOrganization)
			.where(
				and(
					eq(tables.userOrganization.userId, USER),
					eq(tables.userOrganization.organizationId, organizationId),
				),
			);
	}

	/** A chat stored under an organization, as one made before leaving it. */
	async function storedChat(organizationId: string | null) {
		const [chat] = await db
			.insert(tables.chat)
			.values({ userId: USER, title: "Stored", model: MODEL, organizationId })
			.returning();
		return chat.id;
	}

	async function storedMessages(chatId: string) {
		const [question] = await db
			.insert(tables.message)
			.values([
				{ chatId, role: "user" as const, content: "Question", sequence: 1 },
				{ chatId, role: "assistant" as const, content: "Answer", sequence: 2 },
			])
			.returning();
		return question.id;
	}

	async function expectRefused(response: Response) {
		expect(response.status).toBe(403);
		expect((await response.json()).message).toBe(
			"You do not have access to this organization",
		);
	}

	async function expectChat(
		response: Response,
		stored: Partial<typeof tables.chat.$inferSelect>,
	) {
		expect(response.status).toBe(201);
		const { chat } = await response.json();
		const row = await db.query.chat.findFirst({ where: { id: chat.id } });
		expect(row).toMatchObject(stored);
		return chat.id as string;
	}

	async function expectProject(
		response: Response,
		organizationId: string | null,
	) {
		expect(response.status).toBe(201);
		const { project } = await response.json();
		expect(project.organizationId).toBe(organizationId);
		return project.id as string;
	}

	describe("POST /chats", () => {
		test.each(roles)(
			"a member with the role %s creates a chat",
			async (role) => {
				await db
					.update(tables.userOrganization)
					.set({ role })
					.where(eq(tables.userOrganization.organizationId, "own"));
				await expectChat(await createChat({ organizationId: "own" }), {
					organizationId: "own",
				});
				expect(await db.query.loungePointEvent.findMany()).toHaveLength(1);
			},
		);

		test("no organization stores none", async () => {
			await expectChat(await createChat(), { organizationId: null });
		});

		test.each(refused)("%s: 403 and nothing written", async (_, id) => {
			await leave("former");
			await expectRefused(await createChat({ organizationId: id }));
			expect(await db.query.chat.findMany()).toEqual([]);
			expect(await db.query.loungePointEvent.findMany()).toEqual([]);
		});

		test("a refusal neither uses nor reports the chat limit", async () => {
			await createChat();
			await createChat();
			await expectRefused(await createChat({ organizationId: "foreign" }));
			await expectChat(await createChat(), { organizationId: null });
			await expectRefused(await createChat({ organizationId: "foreign" }));
		});
	});

	describe("POST /chats with a parent", () => {
		test.each([
			["no organization", undefined],
			["the parent's organization", "own"],
			["another organization of the caller", "second"],
			["an organization the caller cannot use", "foreign"],
		])(
			"stores the parent's organization when the body names %s",
			async (_, organizationId) => {
				const parentChatId = await storedChat("own");
				await expectChat(await createChat({ parentChatId, organizationId }), {
					parentChatId,
					organizationId: "own",
				});
			},
		);

		test("a parent without an organization keeps its child without one", async () => {
			const parentChatId = await storedChat(null);
			await expectChat(
				await createChat({ parentChatId, organizationId: "own" }),
				{ parentChatId, organizationId: null },
			);
		});

		test.each([
			["former member", "former"],
			["deleted organization", "deleted"],
		])("%s: 403 and nothing written", async (_, id) => {
			await leave("former");
			const parentChatId = await storedChat(id);
			await expectRefused(await createChat({ parentChatId }));
			await expectRefused(
				await createChat({ parentChatId, organizationId: "own" }),
			);
			expect(await db.query.chat.findMany()).toHaveLength(1);
			expect(await db.query.loungePointEvent.findMany()).toEqual([]);
		});
	});

	describe("copies of a chat", () => {
		test("a member's fork and edit keep the organization", async () => {
			const chatId = await storedChat("own");
			const messageId = await storedMessages(chatId);
			await expectChat(await send("POST", `/chats/${chatId}/fork`), {
				organizationId: "own",
			});
			const edited = await send(
				"PATCH",
				`/chats/${chatId}/messages/${messageId}`,
				{ revision: { content: "Better question" } },
			);
			expect(edited.status).toBe(200);
			const { previousChatId } = await edited.json();
			expect(
				await db.query.chat.findFirst({ where: { id: previousChatId } }),
			).toMatchObject({ organizationId: "own" });
		});

		test("a former member's fork and edit are refused and write nothing", async () => {
			const chatId = await storedChat("former");
			const messageId = await storedMessages(chatId);
			await leave("former");
			await expectRefused(await send("POST", `/chats/${chatId}/fork`));
			await expectRefused(
				await send("PATCH", `/chats/${chatId}/messages/${messageId}`, {
					revision: { content: "Better question" },
				}),
			);
			expect(await db.query.chat.findMany()).toHaveLength(1);
			const messages = await db.query.message.findMany({
				orderBy: { sequence: "asc" },
			});
			expect(messages.map(({ content }) => content)).toEqual([
				"Question",
				"Answer",
			]);
		});
	});

	describe("POST /chat-projects", () => {
		test.each(roles)(
			"a member with the role %s creates a project",
			async (role) => {
				await db
					.update(tables.userOrganization)
					.set({ role })
					.where(eq(tables.userOrganization.organizationId, "own"));
				await expectProject(
					await createProject({ organizationId: "own" }),
					"own",
				);
			},
		);

		test("no organization stores none", async () => {
			await expectProject(await createProject(), null);
		});

		test.each(refused)("%s: 403 and nothing written", async (_, id) => {
			await leave("former");
			await expectRefused(await createProject({ organizationId: id }));
			expect(await db.query.chatProject.findMany()).toEqual([]);
		});
	});

	// The bodies the web and the mobile chat send. Both take the organization
	// from GET /orgs?includeChat=true.
	describe("requests of the chat clients", () => {
		test("every listed organization is accepted", async () => {
			const response = await send("GET", "/orgs?includeChat=true");
			const { organizations } = await response.json();
			const ids = organizations.map((org: { id: string }) => org.id).sort();
			expect(ids).toEqual(expect.arrayContaining(["own", "personal"]));
			expect(ids).not.toContain("deleted");
			for (const organizationId of ids) {
				await expectProject(
					await createProject({ organizationId }),
					organizationId,
				);
				// Each chat is archived so that the free chat limit stays out of this.
				const id = await expectChat(await createChat({ organizationId }), {
					organizationId,
				});
				await send("PATCH", `/chats/${id}`, { status: "archived" });
			}
		});

		test("web: chat, comparison panel and project, across a switch", async () => {
			for (const organizationId of ["personal", "own"]) {
				const projectId = await expectProject(
					await createProject({
						description: "",
						instructions: "",
						organizationId,
					}),
					organizationId,
				);
				const parentChatId = await expectChat(
					await createChat({
						webSearch: false,
						comparisonEnabled: true,
						organizationId,
						projectId,
					}),
					{ organizationId, projectId },
				);
				await expectChat(await createChat({ webSearch: false, parentChatId }), {
					organizationId,
					parentChatId,
				});
			}
		});

		test("mobile: chat, comparison panels and project, across a switch", async () => {
			const projectId = await expectProject(
				await createProject({
					description: "",
					instructions: "",
					organizationId: "personal",
				}),
				"personal",
			);
			// The open project outlives the switch.
			for (const organizationId of ["personal", "own"]) {
				await expectChat(
					await createChat({ webSearch: true, organizationId, projectId }),
					{ organizationId, projectId },
				);
			}
			const parentChatId = await expectChat(
				await createChat({
					organizationId: "personal",
					comparisonEnabled: true,
				}),
				{ organizationId: "personal" },
			);
			// The second panel is created after the switch, so the body names the
			// new organization.
			for (const organizationId of ["personal", "own"]) {
				await expectChat(
					await createChat({
						organizationId,
						comparisonEnabled: false,
						parentChatId,
					}),
					{ organizationId: "personal", parentChatId },
				);
			}
		});
	});
});
