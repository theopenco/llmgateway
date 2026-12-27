import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { openConnector, sealConnector } from "@/lib/connectors/crypto.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type * as UrlSafety from "@llmgateway/shared/url-safety-node";

vi.mock("@llmgateway/shared/url-safety-node", async (importOriginal) => ({
	...(await importOriginal<typeof UrlSafety>()),
	fetchSafeUserUrl: vi.fn(),
}));

describe("Lounge connector routes", () => {
	let cookie: string;
	beforeEach(async () => {
		cookie = await createTestUser();
		vi.stubEnv("LOUNGE_GOOGLE_CLIENT_ID", "fixture-client");
		vi.stubEnv("LOUNGE_GOOGLE_CLIENT_SECRET", "fixture-secret");
	});
	afterEach(async () => {
		await deleteAll();
		vi.unstubAllEnvs();
		vi.resetAllMocks();
	});

	function request(
		path: string,
		method = "GET",
		body?: unknown,
		sessionCookie = cookie,
	) {
		return app.request(`/connectors${path}`, {
			method,
			headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}
	async function begin() {
		const response = await request("/gmail/authorize", "POST", {});
		expect(response.status).toBe(200);
		const { url } = await response.json();
		return new URL(url).searchParams.get("state")!;
	}
	async function connect() {
		const state = await begin();
		vi.mocked(fetchSafeUserUrl).mockResolvedValue(
			Response.json({
				access_token: "fixture-access",
				refresh_token: "fixture-refresh",
				expires_in: 3600,
			}),
		);
		const response = await request(`/gmail/callback?state=${state}&code=code`);
		expect(response.status).toBe(302);
		return state;
	}
	it("requires a session and rejects custom connector IDs", async () => {
		expect((await request("", "GET", undefined, "")).status).toBe(401);
		expect((await request("/custom/authorize", "POST", {})).status).toBe(400);
	});
	it("lists all eleven connectors without credentials", async () => {
		const response = await request("");
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.connectors).toHaveLength(11);
		expect(JSON.stringify(body)).not.toContain("fixture-secret");
	});
	it("answers 404 on the callback of a connector that is not configured", async () => {
		vi.stubEnv("LOUNGE_POSTHOG_CLIENT_ID", "");
		vi.stubEnv("LOUNGE_POSTHOG_CLIENT_SECRET", "");
		const logError = vi.spyOn(logger, "error");
		const path = `/posthog/callback?code=code&state=${"s".repeat(43)}`;
		const response = await request(path);
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			message: "This connector is not configured yet",
		});
		expect(logError).not.toHaveBeenCalled();
		expect((await request(path, "GET", undefined, "")).status).toBe(401);
	});
	it("still validates the callback of a configured connector", async () => {
		vi.stubEnv("LOUNGE_POSTHOG_CLIENT_ID", "fixture-client");
		vi.stubEnv("LOUNGE_POSTHOG_CLIENT_SECRET", "fixture-secret");
		const path = "/posthog/callback?code=code";
		expect((await request(path)).status).toBe(400);
		const expired = await request(`${path}&state=${"s".repeat(43)}`);
		expect(expired.status).toBe(400);
		expect(await expired.json()).toMatchObject({
			message: "Authorization expired or already used. Try connecting again.",
		});
	});
	it("keeps the 503 when another connector action is not configured", async () => {
		vi.stubEnv("LOUNGE_POSTHOG_CLIENT_ID", "");
		vi.stubEnv("LOUNGE_POSTHOG_CLIENT_SECRET", "");
		expect((await request("/posthog/authorize", "POST", {})).status).toBe(503);
		expect(
			(
				await request("/posthog/complete", "POST", {
					callbackQuery: `code=code&state=${"s".repeat(43)}`,
				})
			).status,
		).toBe(503);
	});
	it("blocks existing connections when deployment credentials are removed", async () => {
		await connect();
		const state = await begin();
		vi.mocked(fetchSafeUserUrl).mockClear();
		vi.stubEnv("LOUNGE_GOOGLE_CLIENT_SECRET", "");
		const body = await (await request("")).json();
		expect(
			body.connectors.find((entry: { id: string }) => entry.id === "gmail"),
		).toMatchObject({
			available: false,
			connected: true,
			enabled: false,
		});
		expect((await request("/gmail/authorize", "POST", {})).status).toBe(503);
		expect(
			(await request(`/gmail/callback?state=${state}&code=code`)).status,
		).toBe(404);
		expect((await request("/gmail", "PATCH", { enabled: true })).status).toBe(
			503,
		);
		expect(
			(await request("/tools", "POST", { connectors: ["gmail"] })).status,
		).toBe(503);
		expect(
			(
				await request("/gmail/tools/search_messages", "POST", {
					input: { query: "test" },
				})
			).status,
		).toBe(503);
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
		expect((await request("/gmail", "PATCH", { enabled: false })).status).toBe(
			200,
		);
		expect((await request("/gmail", "DELETE")).status).toBe(200);
	});
	it("returns failed exchanges to the Lounge without changing an existing connection", async () => {
		await connect();
		const before = await db.query.loungeConnection.findFirst();
		const state = await begin();
		vi.mocked(fetchSafeUserUrl).mockResolvedValue(
			new Response("private upstream error", { status: 400 }),
		);
		const response = await request(
			`/gmail/callback?state=${state}&code=bad-code`,
		);
		expect(response.status).toBe(302);
		expect(
			new URL(response.headers.get("location")!).searchParams.get(
				"connector_status",
			),
		).toBe("failed");
		expect((await db.query.loungeConnection.findFirst())?.credentials).toBe(
			before?.credentials,
		);
		expect(
			(await request(`/gmail/callback?state=${state}&code=code`)).status,
		).toBe(400);
	});
	it("stores encrypted credentials, consumes OAuth state, and blocks replay", async () => {
		const state = await connect();
		const connection = await db.query.loungeConnection.findFirst();
		expect(connection).toBeDefined();
		expect(connection!.credentials).not.toContain("fixture-access");
		expect(
			openConnector(connection!.credentials, connection!.userId, "gmail"),
		).toMatchObject({ tokens: { access_token: "fixture-access" } });
		expect(
			(await request(`/gmail/callback?state=${state}&code=code`)).status,
		).toBe(400);
		expect(vi.mocked(fetchSafeUserUrl)).toHaveBeenCalledTimes(1);
	});
	it("binds authorization to its connector and session", async () => {
		const state = await begin();
		expect(
			(await request(`/google-drive/callback?state=${state}&code=code`)).status,
		).toBe(400);
		expect(vi.mocked(fetchSafeUserUrl)).not.toHaveBeenCalled();
		const hash = createHash("sha256").update(state).digest("hex");
		const pending = await db.query.loungeConnectorAuthorization.findFirst({
			where: { id: hash },
		});
		expect(pending?.consumed).toBe(false);
	});
	it("rejects expired authorization before contacting the provider", async () => {
		const state = await begin();
		await db
			.update(tables.loungeConnectorAuthorization)
			.set({ expiresAt: new Date(0) });
		expect(
			(await request(`/gmail/callback?state=${state}&code=code`)).status,
		).toBe(400);
		expect(vi.mocked(fetchSafeUserUrl)).not.toHaveBeenCalled();
	});
	it("preserves a working connection when reconnection is denied", async () => {
		await connect();
		const before = await db.query.loungeConnection.findFirst();
		const state = await begin();
		expect(
			(await request(`/gmail/callback?state=${state}&error=access_denied`))
				.status,
		).toBe(302);
		const after = await db.query.loungeConnection.findFirst();
		expect(after?.credentials).toBe(before?.credentials);
	});
	it("disconnect clears credentials and pending authorization", async () => {
		await connect();
		const state = await begin();
		expect((await request("/gmail", "DELETE")).status).toBe(200);
		expect(await db.query.loungeConnection.findFirst()).toBeUndefined();
		expect(
			(await request(`/gmail/callback?state=${state}&code=code`)).status,
		).toBe(400);
		expect(
			(
				await request("/gmail/tools/search_messages", "POST", {
					input: { query: "test" },
				})
			).status,
		).toBe(409);
	});
	it("cannot discover, use, change, or delete another user's connector", async () => {
		await db.insert(tables.user).values({
			id: "connector-other-user",
			email: "connector-other@example.com",
		});
		await db.insert(tables.loungeConnection).values({
			userId: "connector-other-user",
			connectorId: "gmail",
			credentials: sealConnector(
				{ tokens: { access_token: "fixture-other", token_type: "Bearer" } },
				"connector-other-user",
				"gmail",
			),
		});
		const body = await (await request("")).json();
		expect(
			body.connectors.find((entry: { id: string }) => entry.id === "gmail")
				.connected,
		).toBe(false);
		expect(
			(await request("/tools", "POST", { connectors: ["gmail"] })).status,
		).toBe(409);
		expect((await request("/gmail", "PATCH", { enabled: false })).status).toBe(
			404,
		);
		expect((await request("/gmail", "DELETE")).status).toBe(200);
		expect(await db.query.loungeConnection.findFirst()).toBeDefined();
	});

	it("claims a persisted approval once across concurrent clients", async () => {
		await connect();
		const chatResponse = await app.request("/chats", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Approval race", model: "auto" }),
		});
		const { chat } = await chatResponse.json();
		const part = {
			type: "dynamic-tool",
			toolName: "gmail__search_messages",
			toolCallId: "race-call",
			state: "approval-requested",
			input: { query: "fixture" },
			approval: { id: "race-approval", signature: "fixture-signature" },
		};
		await app.request(`/chats/${chat.id}/messages`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "race-message",
				role: "assistant",
				tools: JSON.stringify([
					part,
					{ type: "tool-other", state: "input-streaming" },
				]),
			}),
		});
		vi.mocked(fetchSafeUserUrl).mockClear();
		vi.mocked(fetchSafeUserUrl).mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 25));
			return Response.json({ messages: [] });
		});
		const approve = () =>
			app.request("/connectors/gmail/tools/search_messages", {
				method: "POST",
				headers: {
					Cookie: cookie,
					"Content-Type": "application/json",
					"x-tool-message-id": "race-message",
					"x-tool-call-id": "race-call",
					"x-tool-approved": "true",
				},
				body: JSON.stringify({ input: { query: "fixture" } }),
			});
		const responses = await Promise.all([approve(), approve()]);
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(1);
		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 409,
		]);
		for (const tools of [
			JSON.stringify([part]),
			"[]",
			JSON.stringify([
				{ ...part, state: "output-error", errorText: "stale result" },
			]),
		]) {
			const staleSave = await app.request(`/chats/${chat.id}/messages`, {
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ id: "race-message", role: "assistant", tools }),
			});
			expect(staleSave.status).toBe(201);
			const saved = await staleSave.json();
			expect(
				JSON.parse(saved.message.tools).find(
					(entry: { toolCallId?: string }) => entry.toolCallId === "race-call",
				).state,
			).toBe("output-available");
			expect((await approve()).status).toBe(409);
		}
		const malformedSave = await app.request(`/chats/${chat.id}/messages`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "race-message",
				role: "assistant",
				tools: "not json",
			}),
		});
		expect(malformedSave.status).toBe(400);
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(1);
	});
	it("withholds continuation until the last simultaneous tool call finishes", async () => {
		await connect();
		const chatResponse = await app.request("/chats", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Two saved actions", model: "auto" }),
		});
		const { chat } = await chatResponse.json();
		const part = {
			type: "dynamic-tool",
			toolName: "gmail__search_messages",
			toolCallId: "race-call",
			state: "approval-requested",
			input: { query: "fixture" },
			approval: { id: "race-approval", signature: "fixture-signature" },
		};
		await app.request(`/chats/${chat.id}/messages`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "two-actions",
				role: "assistant",
				tools: JSON.stringify([part, { ...part, toolCallId: "second" }]),
			}),
		});
		const approval = (call: string) =>
			app.request("/connectors/gmail/tools/search_messages", {
				method: "POST",
				headers: {
					Cookie: cookie,
					"Content-Type": "application/json",
					"x-tool-chat-id": chat.id,
					"x-tool-message-id": "two-actions",
					"x-tool-call-id": call,
					"x-tool-approved": "true",
				},
				body: JSON.stringify({ input: part.input }),
			});
		let started!: () => void;
		let finish!: (value: Response) => void;
		const running = new Promise<null>((resolve) => {
			started = () => resolve(null);
		});
		const result = new Promise<Response>((resolve) => {
			finish = resolve;
		});
		vi.mocked(fetchSafeUserUrl).mockClear();
		vi.mocked(fetchSafeUserUrl)
			.mockImplementationOnce(async () => {
				started();
				return await result;
			})
			.mockResolvedValueOnce(Response.json({ messages: [] }));
		const first = approval("race-call");
		await running;
		const second = await approval("second");
		finish(Response.json({ messages: [] }));
		expect((await first).status).toBe(200);
		expect(second.status).toBe(409);
		expect(await second.text()).toContain("still running");
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(2);
		const saved = await db.query.message.findFirst({
			where: { id: "two-actions" },
		});
		expect(saved?.metadata?.toolContinuation).toBe(true);
		expect(
			JSON.parse(saved!.tools!).map(
				(result: { state: string }) => result.state,
			),
		).toEqual(["output-available", "output-available"]);
	});
	it("keeps a completed tool in the saved version without continuing in the edited chat", async () => {
		await connect();
		const headers = { Cookie: cookie, "Content-Type": "application/json" };
		const created = await app.request("/chats", {
			method: "POST",
			headers,
			body: JSON.stringify({ title: "Edit during approval", model: "auto" }),
		});
		const { chat } = await created.json();
		await db.insert(tables.message).values([
			{
				id: "before-edit",
				chatId: chat.id,
				role: "user",
				content: "Find mail",
				sequence: 1,
			},
			{
				id: "approval-in-progress",
				chatId: chat.id,
				role: "assistant",
				sequence: 2,
				tools: JSON.stringify([
					{
						type: "dynamic-tool",
						toolName: "gmail__search_messages",
						toolCallId: "mail",
						state: "approval-requested",
						input: { query: "fixture" },
						approval: { id: "approval", signature: "fixture-signature" },
					},
				]),
			},
		]);
		let version: string | undefined;
		vi.mocked(fetchSafeUserUrl).mockClear();
		vi.mocked(fetchSafeUserUrl).mockImplementation(async () => {
			const edit = await app.request(`/chats/${chat.id}/messages/before-edit`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ revision: { content: "Revised" } }),
			});
			version = (await edit.json()).previousChatId;
			const running = await db.query.message.findFirst({
				where: { id: "approval-in-progress" },
			});
			expect(running?.metadata?.toolContinuation).toBe(false);
			const reload = async () => {
				const result = await app.request(`/chats/${version}`, { headers });
				const chatData = await result.json();
				return chatData.messages.at(-1)?.metadata?.toolContinuation;
			};
			expect(await reload()).toBe(false);
			const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
			try {
				expect(await reload()).toBe(true);
			} finally {
				clock.mockRestore();
			}
			return Response.json({ messages: [] });
		});
		const approve = () =>
			app.request("/connectors/gmail/tools/search_messages", {
				method: "POST",
				headers: {
					...headers,
					"x-tool-message-id": "approval-in-progress",
					"x-tool-call-id": "mail",
					"x-tool-approved": "true",
				},
				body: JSON.stringify({ input: { query: "fixture" } }),
			});
		const response = await approve();
		expect(response.status).toBe(409);
		expect(await response.text()).toContain("previous version");
		expect(version).toBeTruthy();
		const saved = await db.query.message.findFirst({
			where: { id: "approval-in-progress" },
		});
		expect(saved?.chatId).toBe(version);
		expect(saved?.metadata?.toolContinuation).toBe(true);
		expect(saved?.tools).toContain("output-available");
		expect((await approve()).status).toBe(409);
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(1);
	});

	it("keeps a failed persisted approval uncertain and claimed", async () => {
		await connect();
		const chatResponse = await app.request("/chats", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Approval failure", model: "auto" }),
		});
		const { chat } = await chatResponse.json();
		await app.request(`/chats/${chat.id}/messages`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "failed-message",
				role: "assistant",
				tools: JSON.stringify([
					{
						type: "dynamic-tool",
						toolName: "gmail__search_messages",
						toolCallId: "failed-call",
						state: "approval-requested",
						input: { query: "fixture" },
						approval: { id: "failed-approval", signature: "fixture-signature" },
					},
				]),
			}),
		});
		vi.mocked(fetchSafeUserUrl).mockClear();
		vi.mocked(fetchSafeUserUrl).mockRejectedValue(new Error("Connection lost"));
		const approve = () =>
			app.request("/connectors/gmail/tools/search_messages", {
				method: "POST",
				headers: {
					Cookie: cookie,
					"Content-Type": "application/json",
					"x-tool-message-id": "failed-message",
					"x-tool-call-id": "failed-call",
					"x-tool-approved": "true",
				},
				body: JSON.stringify({ input: { query: "fixture" } }),
			});
		expect((await request("/gmail", "PATCH", { enabled: false })).status).toBe(
			200,
		);
		expect((await approve()).status).toBe(409);
		const unclaimed = await db.query.message.findFirst({
			where: { id: "failed-message" },
		});
		expect(JSON.parse(unclaimed!.tools!)[0].state).toBe("approval-requested");
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
		expect((await request("/gmail", "PATCH", { enabled: true })).status).toBe(
			200,
		);
		expect((await approve()).status).toBe(502);
		const saved = await db.query.message.findFirst({
			where: { id: "failed-message" },
		});
		expect(JSON.parse(saved!.tools!)[0]).toMatchObject({
			state: "output-error",
			errorText: expect.stringContaining("could not be confirmed"),
		});
		expect((await approve()).status).toBe(409);
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(1);
	});

	it("updates an assistant approval message without duplicating history", async () => {
		const chatResponse = await app.request("/chats", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Connector chat", model: "auto" }),
		});
		expect(chatResponse.status).toBe(201);
		const { chat } = await chatResponse.json();
		const retained = {
			content: "I found some context.",
			reasoning: "Check the connected source.",
			images: "[]",
			audios: "[]",
			documents: "[]",
			sources: "[]",
			metadata: { source: "fixture" },
		};
		for (const state of [
			"approval-requested",
			"output-error",
			"output-available",
		]) {
			const response = await app.request(`/chats/${chat.id}/messages`, {
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					id: "fixture-assistant-message",
					...(state === "approval-requested" ? retained : {}),
					role: "assistant",
					tools: JSON.stringify([
						{
							type: "dynamic-tool",
							toolName: "gmail__search_messages",
							toolCallId: "fixture-call",
							state,
						},
					]),
				}),
			});
			expect(response.status).toBe(201);
		}
		const messages = await db.query.message.findMany({
			where: { chatId: chat.id },
		});
		expect(messages).toHaveLength(1);
		expect(messages[0].tools).toContain("output-available");
		expect(messages[0]).toMatchObject(retained);
	});

	it("returns to the chat after consent and rejects external return URLs", async () => {
		const response = await request("/gmail/authorize", "POST", {
			returnTo: "/?id=fixture-chat",
		});
		expect(response.status).toBe(200);
		const { url } = await response.json();
		const state = new URL(url).searchParams.get("state");
		const callback = await request(
			`/gmail/callback?state=${state}&error=access_denied`,
		);
		expect(
			new URL(callback.headers.get("location")!).searchParams.get("id"),
		).toBe("fixture-chat");
		for (const returnTo of [
			"https://evil.example",
			"//evil.example",
			"/\n/evil.example",
			"/\t/evil.example",
			"/\\evil.example",
		]) {
			expect(
				(await request("/gmail/authorize", "POST", { returnTo })).status,
			).toBe(400);
		}
	});

	it("pausing immediately blocks tool discovery and execution", async () => {
		await connect();
		expect((await request("/gmail", "PATCH", { enabled: false })).status).toBe(
			200,
		);
		expect(
			(await request("/tools", "POST", { connectors: ["gmail"] })).status,
		).toBe(409);
		expect(
			(
				await request("/gmail/tools/search_messages", "POST", {
					input: { query: "test" },
				})
			).status,
		).toBe(409);
	});
});
