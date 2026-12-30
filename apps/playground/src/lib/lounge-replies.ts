import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { toast } from "sonner";

import type { ChatOnFinishCallback, UIMessage } from "ai";

export type ChatFinish = Parameters<ChatOnFinishCallback<UIMessage>>[0];

/** The saved chat a reply is owed to. */
export interface ReplyTarget {
	chatId: string;
	isNewChat: boolean;
	/** A comparison chat's primary chat: deleting it deletes this one too. */
	parentChatId?: string;
}

export interface ReplyEnd {
	result: ChatFinish;
	reply: ReplyTarget | null;
	error: Error | null;
	save: (write: () => Promise<unknown>) => Promise<void>;
}

/** The component showing a session. */
export interface ReplyView {
	/** A stream ended: save its reply and show the outcome. */
	onEnd: (end: ReplyEnd) => void | Promise<void>;
	/** The session no longer owes a reply. */
	onIdle: () => void;
}

export type RetrySave = (() => void) | "conflict" | null;

export interface LoungeSession {
	readonly chat: Chat<UIMessage>;
	regenerate: Chat<UIMessage>["regenerate"];
	getRetrySave: () => RetrySave;
	subscribeSave: (listener: () => void) => () => void;
	/** Hands the session to the view showing it; it outlives its views. */
	bind: (view: ReplyView) => void;
	/**
	 * Names the saved chat a reply is owed to, from before its prompt is saved
	 * until the reply itself is, or clears it. With a user, that user can
	 * resume the reply.
	 */
	track: (reply: ReplyTarget | null, userId?: string) => void;
	/** Names the user who asked, if they loaded after a reply was tracked. */
	own: (userId: string) => void;
	replying: () => boolean;
	/**
	 * Call as a send begins. The returned check turns false once the session
	 * is stopped, so a prompt saved after that starts no reply.
	 */
	sending: () => () => boolean;
	/**
	 * Stops the reply and the sends begun before. A reply streaming or being
	 * saved still saves what arrived; a prompt still being saved leaves
	 * nothing owed.
	 */
	stop: () => void;
}

// Sessions that owe a reply, by chat id. They live outside React so a reply
// keeps generating after its page unmounts, and the page that reopens the chat
// can show it again. A reply sent before the signed-in user loaded has no
// owner until claimReplies names one.
const replies = new Map<
	string,
	{ session: LoungeSession; userId?: string; parentChatId?: string }
>();
// Who is signed in to this tab, once a view has loaded them: the owner of a
// reply its view could not name.
let signedIn: string | undefined;

export function hasAssistantOutput(message: UIMessage): boolean {
	return message.parts.some((part) =>
		part.type === "text" || part.type === "reasoning"
			? part.text.trim().length > 0
			: part.type !== "step-start" &&
				!("state" in part && part.state === "input-streaming"),
	);
}

const requesting = new Set<LoungeSession>();

export function createLoungeSession(): LoungeSession {
	let reply: ReplyTarget | null = null;
	let error: Error | null = null;
	let view: ReplyView | undefined;
	let owner: string | undefined;
	let stops = 0;
	let saving = false;
	let beforeRetry: UIMessage[] | undefined;
	let retrySave: RetrySave = null;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	const listeners = new Set<() => void>();
	const setRetrySave = (retry: RetrySave) => {
		clearTimeout(retryTimer);
		retrySave = retry;
		listeners.forEach((listener) => listener());
	};
	const save: ReplyEnd["save"] = async (write) => {
		const target = reply;
		if (!target) {
			return;
		}
		const attempt = async (automatic: boolean) => {
			if (reply !== target || saving) {
				return;
			}
			saving = true;
			setRetrySave(null);
			try {
				await write();
				if (reply === target) {
					session.track(null);
				}
			} catch (error) {
				if (reply !== target) {
					return;
				}
				const retry = () => {
					if (retrySave === retry) {
						void attempt(false);
					}
				};
				const status =
					error instanceof Error && "status" in error
						? Number(error.status)
						: 0;
				setRetrySave(status === 409 ? "conflict" : retry);
				if (automatic && (!status || status >= 500 || status === 429)) {
					retryTimer = setTimeout(retry, 1500);
				}
			} finally {
				saving = false;
			}
		};
		await attempt(true);
	};
	const register = () => {
		if (reply) {
			replies.set(reply.chatId, {
				session,
				userId: owner ?? signedIn,
				parentChatId: reply.parentChatId,
			});
		}
	};
	const session: LoungeSession = {
		chat: new Chat<UIMessage>({
			transport: new DefaultChatTransport({
				fetch: async (input, init) => {
					requesting.add(session);
					const response = await fetch(input, init);
					if (response.headers.get("x-lounge-connectors") === "unavailable") {
						toast.warning(
							"Replying without connectors. Open Connectors to check your connections.",
						);
					}
					return response;
				},
			}),
			onError: (failure) => {
				error = failure;
			},
			onFinish: async (result) => {
				const original = beforeRetry;
				beforeRetry = undefined;
				if (
					original &&
					(result.isError ||
						result.isDisconnect ||
						(!result.isAbort && result.finishReason === undefined) ||
						!hasAssistantOutput(result.message))
				) {
					session.chat.messages = original;
					result = { ...result, messages: original, isError: true };
				}
				const end = { result, reply, error, save };
				error = null;
				try {
					await view?.onEnd(end);
				} finally {
					requesting.delete(session);
					if (reply === end.reply && !retrySave) {
						session.track(null);
					}
				}
			},
		}),
		regenerate: async (options) => {
			const messages = session.chat.messages;
			beforeRetry =
				messages.at(-1)?.role === "assistant" ? messages : undefined;
			try {
				await session.chat.regenerate(options);
			} finally {
				if (beforeRetry === messages) {
					beforeRetry = undefined;
				}
			}
		},
		getRetrySave: () => retrySave,
		subscribeSave: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		bind: (next) => {
			view = next;
		},
		track: (next, userId) => {
			const owed = reply;
			if (owed && replies.get(owed.chatId)?.session === session) {
				replies.delete(owed.chatId);
			}
			reply = next;
			if (retrySave) {
				setRetrySave(null);
			}
			owner = userId ?? owner;
			register();
			if (owed && !next) {
				view?.onIdle();
			}
		},
		own: (userId) => {
			owner = userId;
			register();
		},
		replying: () => reply !== null,
		sending: () => {
			const at = stops;
			return () => stops === at;
		},
		stop: () => {
			stops += 1;
			// With no reply streaming or being saved, only a prompt on its way is
			// owed, and the stop cancels it.
			if (!requesting.has(session) && !saving && !retrySave) {
				session.track(null);
			}
			void session.chat.stop();
		},
	};
	return session;
}

/** The session that owes this user a reply in the chat, if this tab has one. */
export function findLiveReply(
	chatId: string | null | undefined,
	userId: string | null | undefined,
): LoungeSession | undefined {
	const live = chatId ? replies.get(chatId) : undefined;
	return live && userId && live.userId === userId ? live.session : undefined;
}

/**
 * Names the signed-in user as the owner of the replies sent in this tab before
 * they loaded, whichever view sent them, and of those tracked later without
 * one.
 */
export function claimReplies(userId: string) {
	signedIn = userId;
	replies.forEach((live) => {
		if (!live.userId) {
			live.session.own(userId);
		}
	});
}

function discard(session: LoungeSession) {
	session.track(null);
	session.stop();
}

/**
 * Stops the replies of a chat that is gone, its comparison chats' included,
 * leaving nothing to save.
 */
export function discardReply(chatId: string) {
	for (const [id, live] of Array.from(replies)) {
		if (id === chatId || live.parentChatId === chatId) {
			discard(live.session);
		}
	}
}

/** Stops every reply in this tab, saved chat or not. */
export function discardReplies() {
	signedIn = undefined;
	const sessions = new Set(requesting);
	replies.forEach((live) => sessions.add(live.session));
	sessions.forEach(discard);
}
