import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

interface SharedSnapshot {
	id: string;
	allowDiscovery: boolean;
	allowForking: boolean;
	messages: Array<{ content: string }>;
}

describe("chat sharing permissions", () => {
	let token: string;
	let chatId: string;

	beforeEach(async () => {
		// The public share endpoints are rate limited per IP and every request
		// here shares one address, so clear the windows between tests.
		const keys = await redisClient.keys("chat_share_rate_limit:*");
		if (keys.length > 0) {
			await redisClient.del(...keys);
		}
		token = await createTestUser();
		const [chat] = await db
			.insert(tables.chat)
			.values({
				userId: "test-user-id",
				title: "Test conversation",
				model: "gpt-4o-mini",
			})
			.returning();
		chatId = chat.id;
		await db.insert(tables.message).values({
			chatId,
			role: "user",
			content: "A conversation shared with consent",
			sequence: 0,
		});
	});

	afterEach(deleteAll);

	function createShare(body: Record<string, unknown>) {
		return app.request(`/chats/${chatId}/share`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify(body),
		});
	}

	async function share(body: Record<string, unknown> = {}) {
		const response = await createShare({ visibility: "public", ...body });
		expect(response.status).toBe(200);
		const data = (await response.json()) as { share: { id: string } };
		return data.share.id;
	}

	function fork(shareId: string, cookie = token) {
		return app.request(`/chats/share/${shareId}/fork`, {
			method: "POST",
			headers: { Cookie: cookie },
		});
	}

	async function viewerToken() {
		const account = await db.query.account.findFirst({
			where: { userId: "test-user-id" },
		});
		await db.insert(tables.user).values({
			id: "other-user-id",
			name: "Other User",
			email: "other@example.com",
			emailVerified: true,
		});
		await db.insert(tables.account).values({
			id: "other-account-id",
			accountId: "other-user-id",
			providerId: "credential",
			userId: "other-user-id",
			password: account!.password,
		});
		const response = await app.request("/auth/sign-in/email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: "other@example.com",
				password: "admin@example.com1A",
			}),
		});
		expect(response.status).toBe(200);
		return response.headers.get("set-cookie")!;
	}

	async function organization() {
		await db.insert(tables.organization).values({
			id: "share-org",
			name: "Test Organization",
			billingEmail: "admin@example.com",
		});
		await db
			.insert(tables.userOrganization)
			.values({ organizationId: "share-org", userId: "test-user-id" });
	}

	test("forks stay in the original organization and pinning keeps the conversation date", async () => {
		await organization();
		const date = new Date("2025-01-02T03:04:05.000Z");
		await db
			.update(tables.chat)
			.set({ organizationId: "share-org", updatedAt: date })
			.where(eq(tables.chat.id, chatId));
		const headers = { Cookie: token, "Content-Type": "application/json" };
		const forked = await app.request(`/chats/${chatId}/fork`, {
			method: "POST",
			headers,
		});
		expect(forked.status).toBe(201);
		const { chat } = (await forked.json()) as { chat: { id: string } };
		const listed = await app.request("/chats?organizationId=share-org", {
			headers,
		});
		expect(await listed.json()).toMatchObject({
			chats: expect.arrayContaining([expect.objectContaining({ id: chat.id })]),
		});
		for (const pinned of [true, false]) {
			const patch = await app.request(`/chats/${chatId}`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ pinned }),
			});
			expect(await patch.json()).toMatchObject({
				chat: { pinned, updatedAt: date.toISOString() },
			});
		}
	});

	test.each(["revision", "legacy"])(
		"a %s edit preserves the original and its replies in the same workspace",
		async (shape) => {
			await organization();
			await db
				.update(tables.chat)
				.set({ organizationId: "share-org" })
				.where(eq(tables.chat.id, chatId));
			const [original] = await db
				.select()
				.from(tables.message)
				.where(eq(tables.message.chatId, chatId));
			await db.insert(tables.message).values({
				id: "pending-tool-reply",
				chatId,
				role: "assistant",
				content: "An answer",
				sequence: 1,
				tools: JSON.stringify([
					{
						type: "dynamic-tool",
						toolCallId: "action",
						state: "approval-requested",
						approval: { id: "approval" },
					},
				]),
			});
			const result = await app.request(
				"/chats/" + chatId + "/messages/" + original.id,
				{
					method: "PATCH",
					headers: { Cookie: token, "Content-Type": "application/json" },
					body: JSON.stringify(
						shape === "revision"
							? { revision: { content: "An edit" } }
							: { content: "An edit" },
					),
				},
			);
			expect(result.status).toBe(200);
			const { previousChatId } = (await result.json()) as {
				previousChatId: string;
			};
			expect(previousChatId).toBeTruthy();
			const previous = await db.query.chat.findFirst({
				where: { id: previousChatId },
			});
			expect(previous).toMatchObject({
				organizationId: "share-org",
				title: "Test conversation v2",
				userId: "test-user-id",
			});
			const rows = await db
				.select()
				.from(tables.message)
				.where(eq(tables.message.chatId, previousChatId))
				.orderBy(tables.message.sequence);
			expect(rows.map((row) => row.content)).toEqual([
				original.content,
				"An answer",
			]);
			const edited = await db
				.select()
				.from(tables.message)
				.where(eq(tables.message.chatId, chatId));
			expect(edited.map((row) => row.content)).toEqual(["An edit"]);
			const answer = (replyToId?: string) =>
				app.request(`/chats/${chatId}/messages`, {
					method: "POST",
					headers: { Cookie: token, "Content-Type": "application/json" },
					body: JSON.stringify({
						role: "assistant",
						content: "New answer",
						replyToId,
					}),
				});
			expect(rows[1].id).toBe("pending-tool-reply");
			expect(rows[1].tools).toContain("approval-requested");
			const update = await app.request(`/chats/${previousChatId}/messages`, {
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({
					role: "assistant",
					id: rows[1].id,
					content: "Updated answer",
					metadata: { usedModel: "auto" },
				}),
			});
			expect(update.status).toBe(201);
			for (const expectedChat of [chatId, undefined]) {
				const approval = await app.request(
					"/connectors/gmail/tools/search_messages",
					{
						method: "POST",
						headers: {
							Cookie: token,
							"Content-Type": "application/json",
							"x-tool-message-id": "pending-tool-reply",
							"x-tool-call-id": "action",
							"x-tool-approved": "false",
							...(expectedChat ? { "x-tool-chat-id": expectedChat } : {}),
						},
						body: JSON.stringify({ input: {} }),
					},
				);
				expect(approval.status).toBe(409);
			}
			expect((await answer(original.id)).status).toBe(409);
			if (shape === "legacy") {
				expect((await answer()).status).toBe(201);
			} else {
				const stale = await app.request(
					`/chats/${chatId}/messages/${edited[0].id}`,
					{
						method: "PATCH",
						headers: { Cookie: token, "Content-Type": "application/json" },
						body: JSON.stringify({ content: "Old client" }),
					},
				);
				expect(stale.status).toBe(409);
				expect((await answer()).status).toBe(409);
				expect((await answer(edited[0].id)).status).toBe(201);
			}
		},
	);

	test("rejects a missing request body", async () => {
		const response = await app.request(`/chats/${chatId}/share`, {
			method: "POST",
			headers: { Cookie: token },
		});
		expect(response.status).toBe(400);
		expect(await db.query.chatShare.findMany()).toHaveLength(0);
	});

	test.each([false, true])(
		"retries preserve existing consent: %s",
		async (consent) => {
			const shareId = await share({
				allowDiscovery: consent,
				allowForking: consent,
			});
			const response = await createShare({
				visibility: "public",
				allowDiscovery: !consent,
				allowForking: !consent,
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				share: { id: shareId, allowDiscovery: consent, allowForking: consent },
			});
			const snapshot = await db.query.chatShare.findFirst({
				where: { id: shareId },
			});
			expect(snapshot).toMatchObject({
				allowDiscovery: consent,
				allowForking: consent,
			});
		},
	);

	test.each([
		{},
		{ organizationId: "share-org" },
		{ visibility: "organization" },
		{ visibility: "public", organizationId: "share-org" },
		{
			visibility: "organization",
			organizationId: "share-org",
			allowDiscovery: true,
		},
	])("rejects missing or contradictory audience: %j", async (body) => {
		expect((await createShare(body)).status).toBe(400);
		expect(await db.query.chatShare.findMany()).toHaveLength(0);
	});

	test("public links stay readable, unlisted, and non-forkable by default", async () => {
		const shareId = await share();
		const response = await app.request(`/public/chats/share/${shareId}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
		const data = (await response.json()) as { share: SharedSnapshot };
		expect(data.share).toMatchObject({
			allowDiscovery: false,
			allowForking: false,
		});
		expect(data.share.messages[0].content).toBe(
			"A conversation shared with consent",
		);
		const listing = await app.request("/public/chats/share");
		expect(await listing.json()).toEqual({ shares: [] });
		expect((await fork(shareId, await viewerToken())).status).toBe(403);
		expect(
			await db.query.chat.findMany({ where: { userId: "other-user-id" } }),
		).toHaveLength(0);
	});

	test("database defaults keep shares without consent unlisted and non-forkable", async () => {
		const [snapshot] = await db
			.insert(tables.chatShare)
			.values({
				chatId,
				userId: "test-user-id",
				title: "Legacy snapshot",
				model: "gpt-4o-mini",
				messages: [],
			})
			.returning();
		expect(snapshot.allowDiscovery).toBe(false);
		expect(snapshot.allowForking).toBe(false);
		expect((await fork(snapshot.id)).status).toBe(403);
		expect(await (await app.request("/public/chats/share")).json()).toEqual({
			shares: [],
		});
	});

	async function addAssistantReply() {
		await db.insert(tables.message).values({
			chatId,
			role: "assistant",
			content:
				"Here is a reply long enough to clear the index threshold for shared conversations.",
			sequence: 1,
		});
	}

	test("discovery opt-in lists the share without enabling forks", async () => {
		await addAssistantReply();
		const shareId = await share({ allowDiscovery: true });
		const listing = (await (
			await app.request("/public/chats/share")
		).json()) as { shares: Array<{ id: string }> };
		expect(listing.shares.map((item) => item.id)).toEqual([shareId]);
		expect(
			(await app.request(`/public/chats/share/${shareId}`)).headers.get(
				"X-Robots-Tag",
			),
		).toBe("index, follow");
		expect((await fork(shareId)).status).toBe(403);
	});

	test("discovery opt-in keeps thin conversations out of the listing", async () => {
		const shareId = await share({ allowDiscovery: true });
		expect(await (await app.request("/public/chats/share")).json()).toEqual({
			shares: [],
		});
		expect((await app.request(`/public/chats/share/${shareId}`)).status).toBe(
			200,
		);
	});

	test("fork consent allows an independent copy without enabling discovery", async () => {
		const shareId = await share({ allowForking: true });
		const viewer = await viewerToken();
		const response = await fork(shareId, viewer);
		expect(response.status).toBe(201);
		const { chat } = (await response.json()) as { chat: { id: string } };
		expect(await (await app.request("/public/chats/share")).json()).toEqual({
			shares: [],
		});
		await app.request(`/chats/${chatId}/share`, {
			method: "DELETE",
			headers: { Cookie: token },
		});
		expect((await fork(shareId, viewer)).status).toBe(404);
		expect((await app.request(`/public/chats/share/${shareId}`)).status).toBe(
			404,
		);
		await db.delete(tables.chat).where(eq(tables.chat.id, chatId));
		expect(
			await db.query.message.findMany({ where: { chatId: chat.id } }),
		).toMatchObject([{ content: "A conversation shared with consent" }]);
	});

	test("organization shares require membership for reading and opted-in forks", async () => {
		await organization();
		const shareId = await share({
			visibility: "organization",
			organizationId: "share-org",
			allowForking: true,
		});
		const viewer = await viewerToken();
		expect((await app.request(`/public/chats/share/${shareId}`)).status).toBe(
			404,
		);
		expect((await app.request(`/chats/org-share/${shareId}`)).status).toBe(401);
		expect(
			(
				await app.request(`/chats/org-share/${shareId}`, {
					headers: { Cookie: viewer },
				})
			).status,
		).toBe(404);
		expect((await fork(shareId, viewer)).status).toBe(404);
		expect(
			(
				await app.request(`/chats/org-share/${shareId}`, {
					headers: { Cookie: token },
				})
			).status,
		).toBe(200);
		expect((await fork(shareId)).status).toBe(201);
		expect(await (await app.request("/public/chats/share")).json()).toEqual({
			shares: [],
		});
	});

	test("organization shares cannot be forked after the organization is deleted", async () => {
		await organization();
		const shareId = await share({
			visibility: "organization",
			organizationId: "share-org",
			allowForking: true,
		});
		await db
			.update(tables.organization)
			.set({ status: "deleted" })
			.where(eq(tables.organization.id, "share-org"));
		const chatsBefore = await db.query.chat.findMany();

		expect((await fork(shareId)).status).toBe(404);
		expect(await db.query.chat.findMany()).toHaveLength(chatsBefore.length);
	});

	test("shared chat forks close open tool requests like own forks do", async () => {
		const open = {
			type: "dynamic-tool",
			toolName: "gmail__search_messages",
			toolCallId: "action",
			state: "approval-requested",
			input: { query: "invoices" },
			approval: { id: "approval", signature: "signature" },
		};
		const done = {
			type: "dynamic-tool",
			toolName: "gmail__search_messages",
			toolCallId: "finished",
			state: "output-available",
			input: { query: "receipts" },
			output: "none",
		};
		await db.insert(tables.message).values({
			chatId,
			role: "assistant",
			content: "Searching",
			sequence: 1,
			tools: JSON.stringify([open, done]),
		});
		const shareId = await share({ allowForking: true });
		const viewer = await viewerToken();

		const forked = await fork(shareId, viewer);
		expect(forked.status).toBe(201);
		const { chat } = (await forked.json()) as { chat: { id: string } };
		const reply = await db.query.message.findFirst({
			where: { chatId: { eq: chat.id }, role: { eq: "assistant" } },
		});
		const parts = JSON.parse(reply!.tools!) as Record<string, unknown>[];
		expect(parts[0]).toMatchObject({
			toolCallId: "action",
			state: "output-error",
		});
		expect(parts[0]).not.toHaveProperty("approval");
		expect(parts[1]).toEqual(done);

		const answer = await app.request(
			"/connectors/gmail/tools/search_messages",
			{
				method: "POST",
				headers: {
					Cookie: viewer,
					"Content-Type": "application/json",
					"x-tool-message-id": reply!.id,
					"x-tool-call-id": "action",
					"x-tool-approved": "false",
				},
				body: JSON.stringify({ input: open.input }),
			},
		);
		expect(answer.status).toBe(409);
	});

	test("organization shares deny member forks without consent", async () => {
		await organization();
		const shareId = await share({
			visibility: "organization",
			organizationId: "share-org",
		});
		expect((await fork(shareId)).status).toBe(403);
	});

	test("only the owner can create a share", async () => {
		const viewer = await viewerToken();
		const response = await app.request(`/chats/${chatId}/share`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: viewer },
			body: JSON.stringify({
				visibility: "public",
				allowForking: true,
				allowDiscovery: true,
			}),
		});
		expect(response.status).toBe(404);
		expect(await db.query.chatShare.findMany()).toHaveLength(0);
	});

	test("archived originals disappear from discovery and cannot be read or forked", async () => {
		await addAssistantReply();
		const shareId = await share({ allowDiscovery: true, allowForking: true });
		await db
			.update(tables.chat)
			.set({ status: "archived" })
			.where(eq(tables.chat.id, chatId));
		expect((await app.request(`/public/chats/share/${shareId}`)).status).toBe(
			404,
		);
		expect((await fork(shareId)).status).toBe(404);
		expect(await (await app.request("/public/chats/share")).json()).toEqual({
			shares: [],
		});
	});
});
