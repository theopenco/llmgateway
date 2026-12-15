import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exceedsJsonDepth, MAX_JSON_DEPTH } from "@/lib/json-depth.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { MemoryResponsesStorage } from "@/test-utils/memory-responses-storage.js";

import { logger } from "@llmgateway/logger";

import { conversations } from "./conversations.js";
import { responses } from "./responses.js";
import { CONVERSATION_MAX_ITEMS } from "./tools/conversation-state.js";
import { setResponsesStorageForTesting } from "./tools/response-storage.js";

/** The fields these tests read from a reply. */
interface Body {
	id?: string;
	status?: string;
	conversation?: { id: string };
	output?: { id: string }[];
	error?: { code: string; message: string };
	[key: string]: unknown;
}

const ZDR_ORGANIZATION = {
	id: "org",
	plan: "enterprise",
	status: "active",
	providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
};

const state = vi.hoisted(() => ({
	forward: vi.fn(),
	readAccess: vi.fn(),
	organization: { id: "org", status: "active" } as Record<string, unknown>,
}));

vi.mock("@/lib/gateway-read-access.js", () => ({
	getAuthenticatedReadAccess: state.readAccess,
}));
vi.mock("@/app.js", () => ({ app: { request: state.forward } }));
vi.mock("@/lib/cached-queries.js", () => ({
	// `other-token` belongs to another project; `sdk-token` is an SDK session.
	findApiKeyByToken: vi.fn((token: string) => ({
		id: token,
		projectId: token === "other-token" ? "other" : "project",
		keyType: token === "sdk-token" ? "platform" : "user",
		status: "active",
		expiresAt: null,
		...(token === "sdk-token" && {
			endUserSession: {
				id: "session",
				walletId: "wallet",
				endCustomerId: "customer",
				expiresAt: new Date(Date.now() + 60_000),
				scope: { models: ["gpt-4o"] },
				walletStatus: "active",
				endCustomerStatus: "active",
				projectStatus: "active",
			},
		}),
	})),
	findProjectById: vi.fn((id: string) => ({
		id,
		organizationId: "org",
		status: "active",
	})),
	findOrganizationById: vi.fn(() => state.organization),
	findWalletById: vi.fn(() => ({
		id: "wallet",
		status: "active",
		balance: "1",
		mode: "live",
	})),
}));
vi.mock("@/lib/api-key-usage-limits.js", () => ({
	assertMemberProjectAccess: vi.fn(),
	assertMemberWithinBudget: vi.fn(),
	assertApiKeyWithinUsageLimits: vi.fn(),
	assertProjectWithinBudget: vi.fn(),
}));
vi.mock("@/lib/client-error-log.js", () => ({
	logGatewayClientError: vi.fn(),
}));
vi.mock("@/lib/prompt-template.js", () => ({
	PROMPT_RESPONSE_HEADERS: [],
	resolvePromptModel: vi.fn(),
}));
vi.mock("@llmgateway/db", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	const rows = { $withCache: vi.fn().mockResolvedValue([]) };
	return {
		...actual,
		cdb: {
			select: () => ({
				from: () => ({
					where: () => ({
						limit: () => rows,
						orderBy: () => ({ limit: () => rows }),
					}),
				}),
			}),
		},
	};
});
vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {},
	storageRedisClient: {},
	swrWrap: async <T>(
		_key: string,
		_tables: string[],
		fetcher: () => Promise<T>,
	) => await fetcher(),
}));
vi.mock("@llmgateway/logger", () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

interface ListBody extends Body {
	object: string;
	data: Record<string, unknown>[];
	first_id: string | null;
	last_id: string | null;
	has_more: boolean;
}

async function call(
	router: typeof conversations,
	path: string,
	method = "GET",
	body?: unknown,
	token = "test-token",
) {
	const response = await router.request(path, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		...(body !== undefined &&
			method !== "GET" && { body: JSON.stringify(body) }),
	});
	// Thrown HTTP exceptions reach the test as text: the app's JSON error
	// handler is not mounted on the routers.
	const text = await response.text();
	return {
		status: response.status,
		body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Body,
	};
}

const conv = (path: string, method?: string, body?: unknown, token?: string) =>
	call(conversations, path, method, body, token);
const resp = (body: unknown, token?: string) =>
	call(responses, "/", "POST", body, token);

async function createConversation(body: unknown = {}) {
	const created = await conv("/", "POST", body);
	expect(created.status).toBe(200);
	return created.body.id as string;
}

async function listItems(id: string, query = "order=asc&limit=100") {
	return (await conv(`/${id}/items?${query}`)).body as ListBody;
}

function chatCompletion(text = "Hello") {
	return Response.json({
		id: "chat",
		model: "gpt-4o",
		choices: [
			{ message: { role: "assistant", content: text }, finish_reason: "stop" },
		],
		usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
	});
}

function streamedCompletion(text: string) {
	const chunk = (delta: Record<string, unknown>, finishReason?: string) =>
		`data: ${JSON.stringify({
			id: "chat",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o",
			choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
		})}\n\n`;
	const body =
		chunk({ role: "assistant", content: text }) +
		chunk({}, "stop") +
		"data: [DONE]\n\n";
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(body));
				controller.close();
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

/** The chat messages the inner chat completions call was sent. */
function forwardedMessages(call = 0) {
	const init = state.forward.mock.calls[call]![1] as { body: string };
	return (JSON.parse(init.body) as { messages: unknown[] }).messages;
}

let memory: MemoryResponsesStorage;

beforeEach(() => {
	memory = new MemoryResponsesStorage();
	setResponsesStorageForTesting(memory);
	state.forward.mockReset();
	state.forward.mockImplementation(() => chatCompletion());
	state.readAccess.mockReset();
	state.organization = { id: "org", status: "active" };
});

afterEach(async () => {
	expect(await waitForPendingWork(5_000)).toBe(0);
	setResponsesStorageForTesting(undefined);
});

describe("conversations CRUD", () => {
	it("creates, reads, updates and deletes a conversation", async () => {
		const created = await conv("/", "POST", {
			metadata: { topic: "demo" },
			items: [{ type: "message", role: "user", content: "Hi" }],
		});
		expect(created.status).toBe(200);
		expect(created.body).toEqual({
			id: expect.stringMatching(/^conv_/),
			object: "conversation",
			created_at: expect.any(Number),
			metadata: { topic: "demo" },
		});
		const id = created.body.id as string;

		expect((await conv(`/${id}`)).body).toEqual(created.body);

		const updated = await conv(`/${id}`, "POST", {
			metadata: { topic: "other" },
		});
		expect(updated.body).toMatchObject({ id, metadata: { topic: "other" } });

		const deleted = await conv(`/${id}`, "DELETE");
		expect(deleted.body).toEqual({
			id,
			object: "conversation.deleted",
			deleted: true,
		});
		expect((await conv(`/${id}`)).status).toBe(404);
		expect((await conv(`/${id}/items`)).status).toBe(404);
		expect((await conv(`/${id}`, "DELETE")).status).toBe(404);
	});

	it("refreshes the TTL of the conversation and its items on every read", async () => {
		const id = await createConversation({
			items: [{ role: "user", content: "Hi" }],
		});
		memory.touched.clear();
		expect((await conv(`/${id}`)).status).toBe(200);
		const touched = [...memory.touched];
		expect(touched.some((key) => key.includes(`conv:project:${id}`))).toBe(
			true,
		);
		expect(
			touched.some((key) => key.includes(`conv-items:project:${id}`)),
		).toBe(true);
		expect(touched.some((key) => key.includes("item:project:"))).toBe(true);
	});

	it("renews the items it already held when items are added", async () => {
		const id = await createConversation({
			items: [{ role: "user", content: "Hi" }],
		});
		const [first] = [...memory.store.keys()].filter((key) =>
			key.startsWith("responses:item:project:"),
		);
		memory.touched.clear();
		const added = await conv(`/${id}/items`, "POST", {
			items: [{ role: "user", content: "Again" }],
		});
		expect(added.status).toBe(200);
		expect(memory.touched.has(first!)).toBe(true);
	});

	it("creates an empty conversation from an empty body", async () => {
		const response = await conversations.request("/", {
			method: "POST",
			headers: { Authorization: "Bearer test-token" },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ metadata: {} });
	});

	it.each([
		[
			"more than 20 items",
			{
				items: Array.from({ length: 21 }, () => ({
					role: "user",
					content: "x",
				})),
			},
		],
		[
			"more than 16 metadata keys",
			{
				metadata: Object.fromEntries(
					Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]),
				),
			},
		],
		["a non-string metadata value", { metadata: { k: 1 } }],
	])("rejects %s", async (_name, body) => {
		expect((await conv("/", "POST", body)).status).toBe(400);
	});

	it("requires metadata to update", async () => {
		const id = await createConversation();
		expect((await conv(`/${id}`, "POST", {})).status).toBe(400);
	});

	it("answers 404 for an unknown conversation", async () => {
		for (const [path, method, body] of [
			["/conv_missing", "GET"],
			["/conv_missing", "POST", { metadata: {} }],
			["/conv_missing/items", "GET"],
			[
				"/conv_missing/items",
				"POST",
				{ items: [{ role: "user", content: "x" }] },
			],
			["/conv_missing/items/msg_1", "GET"],
			["/conv_missing/items/msg_1", "DELETE"],
		] as const) {
			const response = await conv(path, method, body);
			expect(response.status, `${method} ${path}`).toBe(404);
			expect(response.body.error?.code).toBe("conversation_not_found");
		}
	});

	it("keeps conversations to the project of the key", async () => {
		const id = await createConversation({
			items: [{ role: "user", content: "secret" }],
		});
		for (const [path, method] of [
			[`/${id}`, "GET"],
			[`/${id}/items`, "GET"],
			[`/${id}`, "DELETE"],
		] as const) {
			expect((await conv(path, method, undefined, "other-token")).status).toBe(
				404,
			);
		}
		const turn = await resp(
			{ model: "gpt-4o", input: "hi", conversation: id },
			"other-token",
		);
		expect(turn.status).toBe(404);
		expect(state.forward).not.toHaveBeenCalled();
		expect((await conv(`/${id}`)).status).toBe(200);
	});

	it.each([
		["GET", "/conv_1"],
		["POST", "/"],
		["DELETE", "/conv_1"],
		["GET", "/conv_1/items"],
	])("refuses SDK sessions on %s %s", async (method, path) => {
		const response = await conv(path, method, {}, "sdk-token");
		expect(response.status).toBe(403);
		expect(state.readAccess).not.toHaveBeenCalled();
	});

	it("checks read access (key type, IP rules) on every route", async () => {
		await createConversation();
		expect(state.readAccess).toHaveBeenCalledOnce();
	});

	it("refuses to store conversations under zero data retention", async () => {
		const id = await createConversation();
		state.organization = ZDR_ORGANIZATION;
		expect((await conv("/", "POST", {})).body.error?.code).toBe(
			"zdr_storage_conflict",
		);
		expect(
			(
				await conv(`/${id}/items`, "POST", {
					items: [{ role: "user", content: "x" }],
				})
			).status,
		).toBe(400);
		expect((await conv(`/${id}`, "DELETE")).status).toBe(200);
	});
});

describe("conversation items", () => {
	const reasoning = {
		type: "reasoning",
		id: "rs_1",
		summary: [],
		encrypted_content: "secret",
	};

	it("lists items newest first with ids and content parts", async () => {
		const id = await createConversation({
			items: [
				{ role: "user", content: "Capital of France?" },
				reasoning,
				{
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "lookup",
					arguments: "{}",
				},
			],
		});
		const list = (await conv(`/${id}/items`)).body as ListBody;
		expect(list).toMatchObject({ object: "list", has_more: false });
		// Items keep their own ids; id-less ones get one.
		expect(list.data.map((item) => item.id)).toEqual([
			"fc_1",
			"rs_1",
			expect.stringMatching(/^msg_/),
		]);
		expect(list.data[2]).toMatchObject({
			type: "message",
			role: "user",
			status: "completed",
			content: [{ type: "input_text", text: "Capital of France?" }],
		});
		expect(list.data[1]).not.toHaveProperty("encrypted_content");
		expect(list.first_id).toBe("fc_1");
		expect(list.last_id).toBe(list.data[2]!.id);

		const included = await listItems(
			id,
			"order=asc&include[]=reasoning.encrypted_content",
		);
		expect(included.data[1]).toEqual(reasoning);
	});

	it("pages with limit and after", async () => {
		const id = await createConversation({
			items: ["a", "b", "c", "d", "e"].map((text) => ({
				role: "user",
				content: text,
			})),
		});
		const first = await listItems(id, "order=asc&limit=2");
		expect(first.data).toHaveLength(2);
		expect(first.has_more).toBe(true);
		const rest = await listItems(
			id,
			`order=asc&limit=10&after=${first.last_id}`,
		);
		expect(
			rest.data.map((item) => (item.content as { text: string }[])[0]!.text),
		).toEqual(["c", "d", "e"]);
		expect(rest.has_more).toBe(false);

		const all = await listItems(id, "");
		expect(all.data).toHaveLength(5);
		expect((all.data[0]!.content as { text: string }[])[0]!.text).toBe("e");
	});

	it.each(["limit=0", "limit=101", "order=sideways", "after=nope"])(
		"rejects %s",
		async (query) => {
			const id = await createConversation();
			expect((await conv(`/${id}/items?${query}`)).status).toBe(400);
		},
	);

	it("adds, retrieves and deletes items", async () => {
		const toolCall = {
			type: "function_call",
			id: "fc_a",
			call_id: "call_a",
			name: "lookup",
			arguments: "{}",
		};
		const id = await createConversation({ items: [toolCall] });
		const added = await conv(`/${id}/items`, "POST", {
			items: [
				{ role: "user", content: "B" },
				// An id the conversation already holds gets a new one.
				toolCall,
			],
		});
		expect(added.status).toBe(200);
		const addedList = added.body as ListBody;
		expect(addedList.data).toHaveLength(2);
		expect(addedList.data[1]!.id).toMatch(/^item_/);
		const itemId = addedList.data[0]!.id as string;

		const item = await conv(`/${id}/items/${itemId}`);
		expect(item.body).toMatchObject({
			id: itemId,
			type: "message",
			content: [{ type: "input_text", text: "B" }],
		});

		const deleted = await conv(`/${id}/items/${itemId}`, "DELETE");
		expect(deleted.body).toMatchObject({ id, object: "conversation" });
		expect((await conv(`/${id}/items/${itemId}`)).status).toBe(404);
		expect((await conv(`/${id}/items/${itemId}`, "DELETE")).status).toBe(404);
		expect((await listItems(id)).data.map((entry) => entry.id)).toEqual([
			"fc_a",
			addedList.data[1]!.id,
		]);
	});

	it("keeps an item id reused by another conversation or response separate", async () => {
		// Clients of one project (a reseller's customers) reusing an item id.
		const item = (owner: string) => ({
			type: "function_call",
			id: "fc_1",
			call_id: "call_1",
			name: "lookup",
			arguments: JSON.stringify({ owner }),
		});
		const ownersOf = (entries: Record<string, unknown>[]) =>
			entries.map((entry) => [entry.id, entry.arguments]);
		const a = await createConversation({ items: [item("A")] });
		const b = await createConversation();
		expect(
			(await conv(`/${b}/items`, "POST", { items: [item("B")] })).status,
		).toBe(200);
		// The same id as Responses input, stored with the response.
		const turn = await resp({ model: "gpt-4o", input: [item("C")] });
		expect(turn.status).toBe(200);

		expect(ownersOf((await listItems(a)).data)).toEqual([
			["fc_1", item("A").arguments],
		]);
		expect(ownersOf((await listItems(b)).data)).toEqual([
			["fc_1", item("B").arguments],
		]);
		const inputItems = await call(
			responses,
			`/${turn.body.id as string}/input_items`,
		);
		expect(ownersOf((inputItems.body as ListBody).data)).toEqual([
			["fc_1", item("C").arguments],
		]);

		// None of them is what an item_reference to fc_1 resolves to.
		await resp({
			model: "gpt-4o",
			input: [
				{ type: "item_reference", id: "fc_1" },
				{ role: "user", content: "next" },
			],
		});
		expect(forwardedMessages(1)).toEqual([{ role: "user", content: "next" }]);
	});

	it("rejects an empty or oversized items body", async () => {
		const id = await createConversation();
		expect((await conv(`/${id}/items`, "POST", { items: [] })).status).toBe(
			400,
		);
		expect(
			(
				await conv(`/${id}/items`, "POST", {
					items: Array.from({ length: 21 }, () => ({
						role: "user",
						content: "x",
					})),
				})
			).status,
		).toBe(400);
	});

	it(`caps a conversation at ${CONVERSATION_MAX_ITEMS} items`, async () => {
		const id = await createConversation();
		const batch = Array.from({ length: 20 }, () => ({
			role: "user",
			content: "x",
		}));
		for (let i = 0; i < CONVERSATION_MAX_ITEMS / 20; i++) {
			expect(
				(await conv(`/${id}/items`, "POST", { items: batch })).status,
			).toBe(200);
		}
		const full = await conv(`/${id}/items`, "POST", { items: batch.slice(1) });
		expect(full.status).toBe(400);
		expect(full.body.error?.message).toContain(`${CONVERSATION_MAX_ITEMS}`);

		const turn = await resp({ model: "gpt-4o", input: "hi", conversation: id });
		expect(turn.status).toBe(400);
		expect(state.forward).not.toHaveBeenCalled();
	});
});

describe("POST /v1/responses with conversation", () => {
	it("prepends the conversation and appends the turn", async () => {
		const id = await createConversation({
			items: [{ role: "user", content: "My name is Ada." }],
		});

		const first = await resp({
			model: "gpt-4o",
			input: "What is my name?",
			conversation: id,
		});
		expect(first.status).toBe(200);
		expect(first.body.conversation).toEqual({ id });
		expect(forwardedMessages()).toEqual([
			{ role: "user", content: "My name is Ada." },
			{ role: "user", content: "What is my name?" },
		]);

		state.forward.mockImplementation(() => chatCompletion("Second"));
		const second = await resp({
			model: "gpt-4o",
			input: [{ role: "user", content: "Again?" }],
			conversation: { id },
		});
		expect(second.status).toBe(200);
		expect(forwardedMessages(1)).toHaveLength(4);

		const items = await listItems(id);
		expect(items.data.map((item) => [item.role, item.type])).toEqual([
			["user", "message"],
			["user", "message"],
			["assistant", "message"],
			["user", "message"],
			["assistant", "message"],
		]);
		expect(items.data[2]!.id).toBe(first.body.output?.[0]?.id);

		// The stored response echoes the conversation too.
		const stored = await call(responses, `/${first.body.id as string}`);
		expect(stored.body.conversation).toEqual({ id });
	});

	it("appends a streamed turn once it completes", async () => {
		const id = await createConversation();
		state.forward.mockImplementation(() => streamedCompletion("Streamed"));
		const response = await responses.request("/", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o",
				input: "hi",
				stream: true,
				conversation: id,
			}),
		});
		const events = (await response.text())
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)) as { response?: Body });
		expect(events[0]!.response?.conversation).toEqual({ id });
		expect(events.at(-1)).toMatchObject({ type: "response.completed" });

		const items = await listItems(id);
		expect(items.data).toHaveLength(2);
		expect(items.data[1]).toMatchObject({
			role: "assistant",
			content: [{ type: "output_text", text: "Streamed" }],
		});
	});

	it("appends a streamed turn and stores it before the completion event is sent", async () => {
		const id = await createConversation();
		state.forward.mockImplementation(() => streamedCompletion("Streamed"));
		// Hold the append until the test has looked at what the client got.
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const append = memory.appendToList.bind(memory);
		const appendCalled = vi.fn();
		vi.spyOn(memory, "appendToList").mockImplementation(async (...args) => {
			appendCalled();
			await gate;
			return await append(...args);
		});

		const response = await responses.request("/", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o",
				input: "hi",
				stream: true,
				conversation: id,
			}),
		});
		let received = "";
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		const done = (async () => {
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) {
					return;
				}
				received += decoder.decode(chunk.value, { stream: true });
			}
		})();

		await vi.waitFor(() => expect(appendCalled).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(received).toContain("response.output_item.done");
		expect(received).not.toContain("response.completed");
		// The stored response is already readable.
		expect(
			[...memory.store.keys()].some((key) =>
				key.startsWith("responses:resp:project:"),
			),
		).toBe(true);

		release();
		await done;
		expect(received).toContain("response.completed");
		expect((await listItems(id)).data).toHaveLength(2);
	});

	it("keeps room for a running turn, so it is never refused after it ran", async () => {
		const id = await createConversation();
		const batch = Array.from({ length: 20 }, () => ({
			role: "user",
			content: "x",
		}));
		// Three slots left: the turn reserves its input and one output item.
		for (let i = 0; i < (CONVERSATION_MAX_ITEMS - 20) / 20; i++) {
			await conv(`/${id}/items`, "POST", { items: batch });
		}
		await conv(`/${id}/items`, "POST", { items: batch.slice(3) });

		const during: number[] = [];
		state.forward.mockImplementation(async () => {
			// Items added while the turn runs must leave its room.
			during.push(
				(await conv(`/${id}/items`, "POST", { items: batch.slice(0, 2) }))
					.status,
				(await conv(`/${id}/items`, "POST", { items: batch.slice(0, 1) }))
					.status,
			);
			return chatCompletion();
		});
		const turn = await resp({ model: "gpt-4o", input: "hi", conversation: id });
		expect(turn.status).toBe(200);
		expect(during).toEqual([400, 200]);
		const list = memory.lists.get(`responses:conv-items:project:${id}`)!;
		expect(list).toHaveLength(CONVERSATION_MAX_ITEMS);
		expect(JSON.parse(list.at(-1)!).id).toBe(turn.body.output?.[0]?.id);
		expect(
			memory.reservations.get(`responses:conv-reserved:project:${id}`)?.size ??
				0,
		).toBe(0);
	});

	it("still names the conversation, and logs an error, when a billed turn cannot be appended", async () => {
		const id = await createConversation();
		state.forward.mockImplementation(async () => {
			await conv(`/${id}`, "DELETE");
			return chatCompletion();
		});
		vi.mocked(logger.error).mockClear();
		const turn = await resp({ model: "gpt-4o", input: "hi", conversation: id });
		expect(turn.status).toBe(200);
		expect(turn.body.conversation).toEqual({ id });
		expect(logger.error).toHaveBeenCalledWith(
			"Billed response not appended to its conversation",
			expect.objectContaining({ conversationId: id, result: "missing" }),
		);
	});

	it("releases a failed turn's reservation", async () => {
		const id = await createConversation();
		state.forward.mockImplementation(() =>
			Response.json({ error: { message: "Upstream down" } }, { status: 503 }),
		);
		await resp({ model: "gpt-4o", input: "hi", conversation: id });
		expect(
			memory.reservations.get(`responses:conv-reserved:project:${id}`)?.size,
		).toBe(0);
	});

	it("resolves an item_reference to a turn's generated output", async () => {
		const id = await createConversation();
		const first = await resp({
			model: "gpt-4o",
			input: "hi",
			conversation: id,
		});
		const outputId = first.body.output?.[0]?.id as string;
		await resp({
			model: "gpt-4o",
			input: [{ type: "item_reference", id: outputId }],
		});
		expect(forwardedMessages(1)).toEqual([
			{ role: "assistant", content: [{ type: "text", text: "Hello" }] },
		]);
	});

	it("appends a background turn when its run finishes", async () => {
		const id = await createConversation();
		const queued = await resp({
			model: "gpt-4o",
			input: "hi",
			background: true,
			conversation: id,
		});
		expect(queued.body).toMatchObject({
			status: "queued",
			conversation: { id },
		});
		expect(await waitForPendingWork(5_000)).toBe(0);
		expect((await listItems(id)).data).toHaveLength(2);
	});

	it("does not append a failed turn", async () => {
		const id = await createConversation();
		state.forward.mockImplementation(() =>
			Response.json({ error: { message: "Upstream down" } }, { status: 503 }),
		);
		expect(
			(await resp({ model: "gpt-4o", input: "hi", conversation: id })).status,
		).toBe(503);
		expect((await listItems(id)).data).toHaveLength(0);
	});

	it("keeps every append of concurrent turns", async () => {
		const id = await createConversation();
		const turns = await Promise.all(
			Array.from({ length: 5 }, (_, i) =>
				resp({ model: "gpt-4o", input: `turn ${i}`, conversation: id }),
			),
		);
		expect(turns.map((turn) => turn.status)).toEqual([200, 200, 200, 200, 200]);
		const items = await listItems(id);
		expect(items.data).toHaveLength(10);
		expect(new Set(items.data.map((item) => item.id)).size).toBe(10);
	});

	it.each([
		["previous_response_id", { previous_response_id: "resp_1" }],
		["store false", { store: false }],
	])("rejects a conversation with %s", async (_name, fields) => {
		const id = await createConversation();
		const response = await resp({
			model: "gpt-4o",
			input: "hi",
			conversation: id,
			...fields,
		});
		expect(response.status).toBe(400);
		expect(state.forward).not.toHaveBeenCalled();
	});

	it("rejects a conversation while zero data retention forbids storage", async () => {
		const id = await createConversation();
		state.organization = ZDR_ORGANIZATION;
		for (const store of [undefined, false]) {
			const response = await resp({
				model: "gpt-4o",
				input: "hi",
				conversation: id,
				store,
			});
			expect(response.status).toBe(400);
		}
		expect(state.forward).not.toHaveBeenCalled();
	});

	it("answers 404 for an unknown conversation", async () => {
		const response = await resp({
			model: "gpt-4o",
			input: "hi",
			conversation: "conv_missing",
		});
		expect(response.status).toBe(404);
		expect(response.body.error?.code).toBe("conversation_not_found");
		expect(state.forward).not.toHaveBeenCalled();
	});

	it("refuses SDK sessions", async () => {
		const response = await resp(
			{ model: "gpt-4o", input: "hi", conversation: "conv_1" },
			"sdk-token",
		);
		expect(response.status).toBe(403);
		expect(state.forward).not.toHaveBeenCalled();
	});
});

describe("deeply nested bodies", () => {
	// Parses fine, but JSON.stringify overflows the stack on it.
	const DEPTH = 20_000;
	const deepItem = `{"type":"web_search_call","action":${"[".repeat(DEPTH)}${"]".repeat(DEPTH)}}`;

	async function postRaw(
		router: typeof conversations,
		path: string,
		body: string,
	) {
		const response = await router.request(path, {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body,
		});
		return {
			status: response.status,
			body: (await response.json()) as Body,
		};
	}

	it("rejects them on create, add items and responses with a 400", async () => {
		const id = await createConversation();
		for (const [router, path, body] of [
			[conversations, "/", `{"items":[${deepItem}]}`],
			[conversations, `/${id}/items`, `{"items":[${deepItem}]}`],
			[responses, "/", `{"model":"gpt-4o","input":[${deepItem}]}`],
			[responses, "/compact", `{"model":"gpt-4o","input":[${deepItem}]}`],
		] as const) {
			const response = await postRaw(router, path, body);
			expect(response.status).toBe(400);
			expect(response.body.error?.code).toBe("invalid_request");
		}
		expect((await listItems(id)).data).toEqual([]);
		expect(state.forward).not.toHaveBeenCalled();
	});
});

describe("deep bodies within the limit", () => {
	function nestedArrays(depth: number): unknown {
		return JSON.parse(`${"[".repeat(depth)}${"]".repeat(depth)}`);
	}

	/** A tool schema nesting `levels` objects, as a real client could send. */
	function nestedSchema(levels: number): Record<string, unknown> {
		let schema: Record<string, unknown> = { type: "string" };
		for (let i = 0; i < levels; i++) {
			schema = { type: "object", properties: { a: schema } };
		}
		return schema;
	}

	it("forwards a Responses request nested exactly to the limit", async () => {
		// body > tools > tool > parameters: the innermost schema sits at 4 + 2 × 62.
		const parameters = nestedSchema(62);
		const body = {
			model: "gpt-4o",
			input: "hi",
			tools: [{ type: "function", name: "deep", parameters }],
		};
		expect(exceedsJsonDepth(body)).toBe(false);
		expect(exceedsJsonDepth(body, MAX_JSON_DEPTH - 1)).toBe(true);

		const response = await resp(body);
		expect(response.status).toBe(200);
		const init = state.forward.mock.calls[0]![1] as { body: string };
		const forwarded = JSON.parse(init.body) as {
			tools: { function: { parameters: unknown } }[];
		};
		expect(forwarded.tools[0]!.function.parameters).toEqual(parameters);
	});

	it("stores a conversation item nested exactly to the limit", async () => {
		// body > items > item > action: the innermost array sits at 3 + 125.
		const item = { type: "web_search_call", action: nestedArrays(125) };
		const body = { items: [item] };
		expect(exceedsJsonDepth(body)).toBe(false);
		expect(exceedsJsonDepth(body, MAX_JSON_DEPTH - 1)).toBe(true);

		const id = await createConversation();
		const added = await conv(`/${id}/items`, "POST", body);
		expect(added.status).toBe(200);
		const items = await listItems(id);
		expect(items.data).toHaveLength(1);
		expect(items.data[0]!.action).toEqual(item.action);
	});
});
