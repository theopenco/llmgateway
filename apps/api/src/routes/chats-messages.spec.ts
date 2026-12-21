import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("chat assistant message ids", () => {
	let token: string;
	let chatId: string;

	beforeEach(async () => {
		token = await createTestUser();
		chatId = await createChat("First chat");
	});

	afterEach(deleteAll);

	async function createChat(title: string) {
		const [chat] = await db
			.insert(tables.chat)
			.values({ userId: "test-user-id", title, model: "gpt-4o-mini" })
			.returning();
		return chat.id;
	}

	function post(chat: string, body: Record<string, unknown>) {
		return app.request(`/chats/${chat}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ role: "assistant", ...body }),
		});
	}

	test("an off comparison keeps child replies without advertising or accepting automatic sends", async () => {
		const child = await createChat("Other model");
		await db
			.update(tables.chat)
			.set({ parentChatId: chatId })
			.where(eq(tables.chat.id, child));
		const detail = await app.request("/chats/" + chatId, {
			headers: { Cookie: token },
		});
		expect(await detail.json()).toMatchObject({
			comparisonChatIds: [],
			savedComparisonChatIds: [child],
		});
		expect(
			(await post(child, { role: "user", content: "Stale mirror" })).status,
		).toBe(409);
		expect(
			await db.query.message.findMany({ where: { chatId: child } }),
		).toHaveLength(0);
		expect(
			(await post(child, { role: "assistant", content: "Already generated" }))
				.status,
		).toBe(201);
	});
	test("rejects an assistant id that belongs to another chat", async () => {
		expect(
			(await post(chatId, { id: "shared-id", content: "first" })).status,
		).toBe(201);
		const otherChat = await createChat("Second chat");

		const response = await post(otherChat, { id: "shared-id", content: "x" });

		expect(response.status).toBe(409);
		expect(
			await db.query.message.findMany({ where: { chatId: otherChat } }),
		).toHaveLength(0);
		const original = await db.query.message.findFirst({
			where: { id: "shared-id" },
		});
		expect(original?.chatId).toBe(chatId);
		expect(original?.content).toBe("first");
	});

	test("resumes the same message on a retry and bumps the chat", async () => {
		expect(
			(await post(chatId, { id: "resume-id", content: "draft" })).status,
		).toBe(201);
		const before = await db.query.chat.findFirst({ where: { id: chatId } });
		await db
			.update(tables.chat)
			.set({ updatedAt: new Date(Date.now() - 60_000) })
			.where(eq(tables.chat.id, chatId));

		const response = await post(chatId, { id: "resume-id", content: "final" });

		expect(response.status).toBe(201);
		const { message } = await response.json();
		expect(message.id).toBe("resume-id");
		expect(message.content).toBe("final");
		expect(await db.query.message.findMany({ where: { chatId } })).toHaveLength(
			1,
		);
		const after = await db.query.chat.findFirst({ where: { id: chatId } });
		expect(after!.updatedAt.getTime()).toBeGreaterThanOrEqual(
			before!.updatedAt.getTime(),
		);
	});

	test("an older client continuing an answer cannot erase the recorded usage", async () => {
		const usage = {
			inputTokens: 25,
			cachedInputTokens: 5,
			outputTokens: 4,
			totalCost: 0.12,
		};
		const id = "web-answer";
		expect(
			(
				await post(chatId, {
					id,
					content: "Checking",
					metadata: { usage, toolContinuation: true },
				})
			).status,
		).toBe(201);
		const unchanged = await post(chatId, { id, content: "Checking" });
		expect((await unchanged.json()).message.metadata).toMatchObject({
			usage,
			toolContinuation: true,
		});
		const partial = await post(chatId, {
			id,
			content: "Checking",
			metadata: { model: "auto" },
		});
		expect((await partial.json()).message.metadata).toMatchObject({
			usage,
			model: "auto",
			toolContinuation: true,
		});
		const save = await post(chatId, {
			id,
			content: "Finished",
			metadata: { model: "auto", toolContinuation: false },
		});
		expect(save.status).toBe(201);
		expect((await save.json()).message.metadata).toMatchObject({
			usage,
			toolContinuation: false,
		});
		const update = await post(chatId, {
			id,
			content: "More",
			metadata: { usage: { ...usage, totalCost: 0.15, steps: 2 } },
		});
		expect((await update.json()).message.metadata.usage.totalCost).toBe(0.15);
	});
	test("rejects a client id that collides with a user message", async () => {
		await db.insert(tables.message).values({
			id: "user-id",
			chatId,
			role: "user",
			content: "hello",
			sequence: 1,
		});

		const response = await post(chatId, { id: "user-id", content: "reply" });

		expect(response.status).toBe(409);
		const stored = await db.query.message.findFirst({
			where: { id: "user-id" },
		});
		expect(stored?.role).toBe("user");
		expect(stored?.content).toBe("hello");
	});

	test("saves tool-only replies and clears text when replacing an assistant", async () => {
		const tools = JSON.stringify([
			{
				type: "dynamic-tool",
				toolName: "gmail__search_messages",
				toolCallId: "call",
				state: "approval-requested",
				input: { query: "demo" },
				approval: { id: "approval" },
			},
		]);
		expect(
			(
				await post(chatId, {
					id: "tool-reply",
					content: "Previous answer",
					reasoning: "Previous reasoning",
					sources: '[{"url":"https://example.com"}]',
				})
			).status,
		).toBe(201);
		const response = await post(chatId, {
			id: "tool-reply",
			content: "",
			reasoning: "",
			sources: "[]",
			tools,
		});
		expect(response.status).toBe(201);
		const saved = await db.query.message.findMany({ where: { chatId } });
		expect(saved).toHaveLength(1);
		expect(saved[0]).toMatchObject({
			content: "",
			reasoning: "",
			sources: "[]",
			tools,
		});
		expect(
			(await post(chatId, { content: "", reasoning: "", tools })).status,
		).toBe(201);
	});

	test("accepts a legacy reply to a later unedited prompt", async () => {
		await db.insert(tables.organization).values({
			id: "legacy-org",
			name: "Legacy",
			billingEmail: "admin@example.com",
		});
		await db
			.insert(tables.userOrganization)
			.values({ organizationId: "legacy-org", userId: "test-user-id" });
		await db.insert(tables.project).values({
			id: "legacy-project",
			organizationId: "legacy-org",
			name: "Chat",
		});
		await db.insert(tables.apiKey).values({
			projectId: "legacy-project",
			description: "Chat test",
			...hashApiKeyForStorage("legacy-test-token"),
			createdBy: "test-user-id",
		});
		await db.insert(tables.message).values([
			{
				chatId,
				role: "user",
				content: "Changed",
				sequence: 1,
				metadata: { revisedPrompt: true },
			},
			{ chatId, role: "user", content: "Another prompt", sequence: 2 },
		]);
		const answer = await post(chatId, { content: "Answer to another prompt" });
		expect(answer.status).toBe(201);
	});

	test("resumes an earlier answer only against its own prompt", async () => {
		await db.insert(tables.message).values([
			{ id: "before", chatId, role: "user", content: "Original", sequence: 1 },
			{
				id: "in-progress",
				chatId,
				role: "assistant",
				content: "Partial",
				sequence: 2,
			},
			{
				id: "after",
				chatId,
				role: "user",
				content: "Another prompt",
				sequence: 3,
			},
		]);
		const complete = (replyToId: string) =>
			post(chatId, { id: "in-progress", replyToId, content: "Finished" });
		expect((await complete("after")).status).toBe(409);
		expect((await complete("before")).status).toBe(201);
	});

	test("forking a pending tool does not copy an actionable approval", async () => {
		const tools = JSON.stringify([
			{
				type: "dynamic-tool",
				state: "approval-requested",
				toolCallId: "action",
				approval: { id: "approval", signature: "only-in-the-original" },
			},
		]);
		await db
			.insert(tables.message)
			.values({ chatId, role: "assistant", sequence: 1, tools });
		const response = await app.request(`/chats/${chatId}/fork`, {
			method: "POST",
			headers: { Cookie: token },
		});
		expect(response.status).toBe(201);
		const { chat } = await response.json();
		const fork = await db.query.message.findFirst({
			where: { chatId: chat.id },
		});
		expect(fork?.tools).toContain("output-error");
		expect(fork?.tools).not.toContain("only-in-the-original");
		expect(
			(await db.query.message.findFirst({ where: { chatId } }))?.tools,
		).toBe(tools);
	});

	test("rejects a reply with only empty fields", async () => {
		const response = await post(chatId, {
			content: "",
			reasoning: "",
			sources: "",
			tools: "",
		});
		expect(response.status).toBe(400);
		expect(await db.query.message.findMany({ where: { chatId } })).toHaveLength(
			0,
		);
	});
});
