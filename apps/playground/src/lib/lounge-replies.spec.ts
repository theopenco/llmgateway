import { afterEach, describe, expect, it, vi } from "vitest";

import {
	claimReplies,
	createLoungeSession,
	discardReplies,
	discardReply,
	findLiveReply,
	type LoungeSession,
	type ReplyEnd,
} from "./lounge-replies";

const userId = "user-a";

// Stands in for /api/chat with a response the test writes chunk by chunk.
function openStream() {
	const encoder = new TextEncoder();
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const body = new ReadableStream<Uint8Array>({
		start: (started) => {
			controller = started;
		},
	});
	const requested = vi.fn();
	vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
		requested();
		init?.signal?.addEventListener("abort", () =>
			controller?.error(new DOMException("Aborted", "AbortError")),
		);
		return new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
	});
	return {
		requested,
		beginTool: () =>
			controller?.enqueue(
				encoder.encode(
					'data: {"type":"tool-input-start","toolCallId":"call","toolName":"gmail__search_messages","dynamic":true}\n\n',
				),
			),
		finish: (text: string) => {
			for (const chunk of [
				{ type: "start" },
				{ type: "text-start", id: "t" },
				{ type: "text-delta", id: "t", delta: text },
				{ type: "text-end", id: "t" },
				{ type: "finish", finishReason: "stop" },
			]) {
				controller?.enqueue(
					encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`),
				);
			}
			controller?.close();
		},
	};
}

function ask(session: LoungeSession) {
	void session.chat.sendMessage({
		id: "u1",
		role: "user",
		parts: [{ type: "text", text: "Hi" }],
	});
}

// A view that records what the session tells it and saves when released.
function view(session: LoungeSession) {
	const saved = Promise.withResolvers<null>();
	const ended = Promise.withResolvers<ReplyEnd>();
	const onIdle = vi.fn();
	session.bind({
		onEnd: async (end) => {
			ended.resolve(end);
			await saved.promise;
		},
		onIdle,
	});
	return { ended: ended.promise, onIdle, save: () => saved.resolve(null) };
}

it("restores the original when a retry stops during incomplete tool input", async () => {
	const stream = openStream();
	const session = createLoungeSession();
	session.chat.messages = [
		{
			id: "question",
			role: "user",
			parts: [{ type: "text", text: "Get mail" }],
		},
		{
			id: "answer",
			role: "assistant",
			parts: [{ type: "text", text: "Original" }],
		},
	];
	const pending = session.regenerate();
	await vi.waitFor(() => expect(stream.requested).toHaveBeenCalled());
	stream.beginTool();
	await vi.waitFor(() =>
		expect(session.chat.messages.at(-1)?.parts).toContainEqual(
			expect.objectContaining({ state: "input-streaming" }),
		),
	);
	session.stop();
	await pending;
	expect(session.chat.messages.at(-1)?.id).toBe("answer");
});

afterEach(() => {
	discardReplies();
	vi.unstubAllGlobals();
});

describe("lounge sessions", () => {
	it("owe a reply from the prompt until the reply is saved", async () => {
		const stream = openStream();
		const session = createLoungeSession();
		const shown = view(session);
		expect(findLiveReply("chat-owed", userId)).toBeUndefined();

		// The prompt is being saved: nothing streams yet.
		session.track({ chatId: "chat-owed", isNewChat: true }, userId);
		expect(findLiveReply("chat-owed", userId)).toBe(session);

		ask(session);
		stream.finish("Hello");
		const end = await shown.ended;
		expect(end.reply).toEqual({ chatId: "chat-owed", isNewChat: true });
		expect(end.error).toBeNull();
		expect(end.result.message.parts).toContainEqual(
			expect.objectContaining({ type: "text", text: "Hello" }),
		);

		// The stream is over, the save is not.
		expect(session.chat.status).toBe("ready");
		expect(findLiveReply("chat-owed", userId)).toBe(session);
		expect(shown.onIdle).not.toHaveBeenCalled();

		shown.save();
		await vi.waitFor(() => expect(shown.onIdle).toHaveBeenCalledOnce());
		expect(findLiveReply("chat-owed", userId)).toBeUndefined();
		expect(session.replying()).toBe(false);
	});

	it("are resumed only by the user who asked", () => {
		const session = createLoungeSession();
		session.track({ chatId: "chat-private", isNewChat: false }, userId);

		expect(findLiveReply("chat-private", "user-b")).toBeUndefined();
		expect(findLiveReply("chat-private", undefined)).toBeUndefined();
		expect(findLiveReply("chat-other", userId)).toBeUndefined();
	});

	it("tell the view that took over when the reply is settled", async () => {
		const stream = openStream();
		const session = createLoungeSession();
		const left = view(session);
		session.track({ chatId: "chat-resumed", isNewChat: false }, userId);
		ask(session);
		stream.finish("Hello");
		await left.ended;

		// Another page opens the chat while the first one is still saving.
		const resumed = view(findLiveReply("chat-resumed", userId)!);
		left.save();

		await vi.waitFor(() => expect(resumed.onIdle).toHaveBeenCalledOnce());
		expect(left.onIdle).not.toHaveBeenCalled();
	});

	it("stop a discarded reply and leave it nowhere to be saved", async () => {
		openStream();
		const session = createLoungeSession();
		const shown = view(session);
		session.track({ chatId: "chat-deleted", isNewChat: false }, userId);
		ask(session);
		await vi.waitFor(() => expect(session.chat.status).toBe("submitted"));

		discardReply("chat-deleted");
		expect(shown.onIdle).toHaveBeenCalledOnce();
		expect(findLiveReply("chat-deleted", userId)).toBeUndefined();

		const end = await shown.ended;
		expect(end.result.isAbort).toBe(true);
		expect(end.reply).toBeNull();
	});

	it("cancel a prompt still being saved when stopped", () => {
		const session = createLoungeSession();
		const shown = view(session);
		session.track({ chatId: "chat-left", isNewChat: false }, userId);
		const wanted = session.sending();

		session.stop();
		expect(wanted()).toBe(false);
		expect(shown.onIdle).toHaveBeenCalledOnce();
		expect(findLiveReply("chat-left", userId)).toBeUndefined();
		// A send begun after the stop is not affected.
		expect(session.sending()()).toBe(true);
	});

	it("never retries a failed save after its chat is discarded", async () => {
		const stream = openStream();
		const session = createLoungeSession();
		const write = vi.fn().mockRejectedValue(new Error("unavailable"));
		session.bind({ onIdle: vi.fn(), onEnd: ({ save }) => save(write) });
		session.track({ chatId: "chat-unsaved", isNewChat: false }, userId);
		ask(session);
		stream.finish("Hello");
		const retry = await vi.waitFor(() => {
			const action = session.getRetrySave();
			if (typeof action !== "function") {
				throw new Error("Expected a retryable save");
			}
			return action;
		});
		session.stop();
		expect(findLiveReply("chat-unsaved", userId)).toBe(session);
		expect(findLiveReply("chat-unsaved", "someone-else")).toBeUndefined();
		discardReply("chat-unsaved");
		retry();
		expect(write).toHaveBeenCalledOnce();
		expect(session.getRetrySave()).toBeNull();
		expect(findLiveReply("chat-unsaved", userId)).toBeUndefined();
	});

	it("keep a reply being saved when stopped", async () => {
		const stream = openStream();
		const session = createLoungeSession();
		const shown = view(session);
		session.track({ chatId: "chat-saving", isNewChat: false }, userId);
		ask(session);
		stream.finish("Hello");
		await shown.ended;

		session.stop();
		expect(findLiveReply("chat-saving", userId)).toBe(session);
		shown.save();
		await vi.waitFor(() =>
			expect(findLiveReply("chat-saving", userId)).toBeUndefined(),
		);
	});

	it("become resumable once the user who asked is known", () => {
		const early = createLoungeSession();
		const other = createLoungeSession();
		early.track({ chatId: "chat-early", isNewChat: false });
		other.track({ chatId: "chat-other", isNewChat: false }, "user-b");
		expect(findLiveReply("chat-early", userId)).toBeUndefined();
		expect(findLiveReply("chat-early", undefined)).toBeUndefined();

		claimReplies(userId);
		expect(findLiveReply("chat-early", userId)).toBe(early);
		expect(findLiveReply("chat-other", userId)).toBeUndefined();

		// A reply its view tracks without a user after they loaded is theirs.
		const late = createLoungeSession();
		late.track({ chatId: "chat-late", isNewChat: false });
		expect(findLiveReply("chat-late", userId)).toBe(late);

		// Signing out forgets them.
		discardReplies();
		const next = createLoungeSession();
		next.track({ chatId: "chat-next", isNewChat: false });
		expect(findLiveReply("chat-next", userId)).toBeUndefined();
	});

	it("stop comparison replies with their deleted parent", () => {
		const parent = createLoungeSession();
		const child = createLoungeSession();
		const other = createLoungeSession();
		parent.track({ chatId: "chat-parent", isNewChat: false }, userId);
		child.track(
			{ chatId: "chat-child", isNewChat: false, parentChatId: "chat-parent" },
			userId,
		);
		other.track({ chatId: "chat-other", isNewChat: false }, userId);

		discardReply("chat-parent");
		expect(findLiveReply("chat-parent", userId)).toBeUndefined();
		expect(findLiveReply("chat-child", userId)).toBeUndefined();
		expect(findLiveReply("chat-other", userId)).toBe(other);
		other.track(null);
	});

	it("stop a temporary chat's reply on sign-out", async () => {
		const stream = openStream();
		const session = createLoungeSession();
		const shown = view(session);
		ask(session);
		await vi.waitFor(() => expect(stream.requested).toHaveBeenCalled());

		discardReplies();
		const end = await shown.ended;
		expect(end.result.isAbort).toBe(true);
		expect(end.reply).toBeNull();
	});

	it("pass a failed stream's error to the view", async () => {
		vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }));
		const session = createLoungeSession();
		const shown = view(session);
		session.track({ chatId: "chat-failed", isNewChat: false }, userId);
		ask(session);

		const end = await shown.ended;
		expect(end.result.isError).toBe(true);
		expect(end.error?.message).toBe("nope");
		expect(end.reply?.chatId).toBe("chat-failed");
	});
});
